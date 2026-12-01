// Direct-pay probe (dev only): runs the app's real payment code once on devnet, in a real browser,
// before the state machine is rebuilt on top of it. It makes a throwaway devnet wallet (never saved),
// takes the quick faucet grant, creates a capped session, sends the session key its fee money, then
// pays an allowlisted miner for two short answers through LongSession and settles. Everything it
// measures is printed as one "[probe-result]" JSON line; e2e/verify-channel.mjs then judges the
// channel from the chain. Built and driven by `node e2e/drive.mjs probe` (needs `PROBE=1 npm start`).
import { DIRECT, NETWORK } from '../../src/config.js';
import { closeDirect, openDirect, readInfoProof, runTurn } from '../../src/direct.js';
import * as flop from '../../src/flop.js';
import { IdbSpendJournal } from '../../src/journal.js';
import { installMinerFetch } from '../../src/miner-fetch.js';
import { PLANCK_PER_FLOP } from '../../src/units.js';
import { newMnemonic, newSessionKey, pairFromMnemonic, pairFromSessionSeed, ready as walletReady } from '../../src/wallet.js';

const FLOP = PLANCK_PER_FLOP;
const log = (...parts) => console.log('[probe]', ...parts);
const started = Date.now();
const since = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
/** JSON with bigints and byte arrays as strings. */
const json = (value) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? `0x${Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('')}` : v));

async function main() {
  await walletReady();
  installMinerFetch(NETWORK.miners, location.origin);
  const client = await flop.connect();
  const api = client.api;
  const block = async () => Number((await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toString());
  const result = { network: NETWORK.name, startedAt: new Date(started).toISOString(), steps: [] };
  const step = (name, data = {}) => { result.steps.push({ name, at: since(), ...data }); log(since(), name, json(data).slice(0, 300)); };

  const owner = pairFromMnemonic(newMnemonic()); // throwaway devnet wallet, kept in memory only
  result.owner = owner.address;
  result.existentialDeposit = /** @type {any} */ (api.consts.balances).existentialDeposit.toString();
  result.basePerTurn = /** @type {any} */ (api.consts.computeChannel).basePerTurn.toString();
  step('wallet', { owner: owner.address, ed: result.existentialDeposit, basePerTurn: result.basePerTurn });

  const grant = await flop.claimQuickGrant(api, owner.address);
  step('faucet asked', grant);
  const funded = await flop.waitForBalance(api, owner.address, 20n * FLOP, 180_000);
  step('faucet balance', { arrived: funded.arrived, planck: funded.planck });
  if (!funded.arrived) throw new Error('the faucet grant did not arrive within 3 minutes');

  const key = newSessionKey();
  const sessionPair = pairFromSessionSeed(key.seed);
  result.delegate = key.delegate;
  const granted = await flop.grantSession(api, owner, { delegate: key.delegate, capPlanck: (5n * FLOP).toString(), perTxPlanck: (2n * FLOP).toString(), dailyPlanck: (5n * FLOP).toString() });
  const onChain = await flop.findSession(api, owner.address, key.delegate);
  step('session', { granted, onChain });
  if (!onChain.active) throw new Error('the session is not active on-chain');

  const ownerBeforeFee = await flop.freeBalance(api, owner.address);
  const prep = await flop.prepareFeeTransfer(api, owner, key.delegate, DIRECT.feeFloatPlanck);
  step('fee money signed', { txHash: prep.txHash, eraBirth: prep.eraBirth, eraPeriod: prep.eraPeriod });
  const sent = await prep.send();
  const delegateAfterFee = await flop.freeBalance(api, key.delegate);
  const ownerAfterFee = await flop.freeBalance(api, owner.address);
  result.fee = { txHash: prep.txHash, ...sent, delegateAfterFee, ownerFeeForTransfer: ownerBeforeFee - ownerAfterFee - DIRECT.feeFloatPlanck };
  step('fee money sent', result.fee);
  if (sent.outcome !== 'ok') throw new Error(`fee transfer ${sent.outcome}: ${sent.message}`);

  const wanted = new URLSearchParams(location.search).get('miner');
  const miner = wanted ? NETWORK.miners.find((m) => m.id === wanted) : NETWORK.miners[0];
  if (!miner) throw new Error(`no allowlisted miner ${wanted}`);
  const { enclaveKey, modelIdentity } = await readInfoProof(miner);
  result.miner = { id: miner.id, address: miner.address, enclaveKey, model: modelIdentity.requestedSlug };
  step('miner ready', result.miner);

  const journal = await IdbSpendJournal.open({ idb: indexedDB, locks: navigator.locks, genesis: NETWORK.genesis, owner: owner.address });
  const session = await openDirect({ api, owner: owner.address, sessionPair, journal, miner, enclaveKey, modelIdentity, budgetPlanck: 5n * FLOP });
  step('long session open (nothing bought yet)', { block: await block() });

  const ownerBeforeTurns = await flop.freeBalance(api, owner.address);
  const delegateBeforeTurns = await flop.freeBalance(api, key.delegate);
  result.turns = [];
  for (const [i, prompt] of ['In one sentence, what does a blockchain validator do?', 'Name two uses of a GPU, in one short sentence.'].entries()) {
    const t0 = Date.now();
    const turn = await runTurn(session, modelIdentity.requestedSlug, { prompt }, `probe-${started}-${i}`);
    result.turns.push({ ms: Date.now() - t0, block: await block(), ...turn, answer: turn.answer.slice(0, 4000) });
    step(`turn ${i + 1} answered`, result.turns[i]);
  }
  result.journalBeforeClose = journal.state();
  const ownerAfterTurns = await flop.freeBalance(api, owner.address);
  const delegateAfterTurns = await flop.freeBalance(api, key.delegate);

  const t0 = Date.now();
  result.close = { ...(await closeDirect(api, session)), ms: Date.now() - t0, block: await block() };
  step('closed', result.close);

  result.balances = {
    ownerBeforeTurns, ownerAfterTurns, ownerAfterClose: await flop.freeBalance(api, owner.address),
    delegateBeforeTurns, delegateAfterTurns, delegateAfterClose: await flop.freeBalance(api, key.delegate),
  };
  step('done', { balances: result.balances });
  return result;
}

main().then(
  (result) => console.log('[probe-result]', json(result)),
  (error) => console.log('[probe-error]', error?.stack ?? String(error), error?.code ? `code=${error.code}` : ''),
);
