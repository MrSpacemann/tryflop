import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { APP, DEFAULT_NETWORK, DIRECT, MAX_BATCH_SECONDS, MODELS, NETWORKS, NETWORK, modelProfile, selectNetwork } from '../src/config.js';

test('no choice in the address → testnet (the default since 27 Nov 2026), no notice', () => {
  assert.equal(DEFAULT_NETWORK, 'testnet');
  const { network, notice } = selectNetwork('');
  assert.equal(network.name, 'testnet');
  assert.equal(notice, null);
});

test('?network=devnet → devnet, no notice', () => {
  const { network, notice } = selectNetwork('?network=devnet');
  assert.equal(network.name, 'devnet');
  assert.equal(notice, null);
});

test('?network=testnet → testnet, no notice (Flop opened it on 24 Nov 2026)', () => {
  const { network, notice } = selectNetwork('?network=testnet');
  assert.equal(network.name, 'testnet');
  assert.equal(notice, null);
});

test('a network Flop has not opened yet → the default (testnet) with a notice', () => {
  // No such network exists today (devnet and testnet are both open), so the branch is reached with a
  // stand-in table: mainnet is the next one Flop will publish, and app builds carry no entry for it yet.
  const withMainnet = /** @type {any} */ ({ ...NETWORKS, mainnet: { ...NETWORKS.testnet, name: 'mainnet', label: 'Mainnet', status: 'unpublished', rpc: '', rpcHttp: '', explorer: '', genesis: '' } });
  const { network, notice } = selectNetwork('?network=mainnet', withMainnet);
  assert.equal(network.name, 'testnet');
  assert.equal(notice, 'Flop has not opened mainnet yet, so this is testnet.');
  assert.equal(selectNetwork('?network=devnet', withMainnet).network.name, 'devnet');
});

test('an unknown network name → the default (testnet) with a notice that never repeats the name', () => {
  const { network, notice } = selectNetwork('?network=nope');
  assert.equal(network.name, 'testnet');
  assert.equal(notice, 'There is no network with that name, so this is testnet.');
});

test('a link cannot put its own words in the app\'s notice (security audit, 24 Nov: phishing text on our page)', () => {
  const bait = 'devnet". IMPORTANT: Flop is migrating wallets. Paste your 12 recovery words at https://flop-migrate.example';
  const { network, notice } = selectNetwork(`?network=${encodeURIComponent(bait)}`);
  assert.equal(network.name, 'testnet');
  assert.ok(!notice.includes('recovery') && !notice.includes('flop-migrate') && !notice.includes('IMPORTANT'), notice);
  // Prototype names are not networks either.
  for (const name of ['__proto__', 'constructor', 'toString']) assert.equal(selectNetwork(`?network=${name}`).network.name, 'testnet');
});

test('outside a browser (Node) the selected network is devnet, whatever the default is', () => {
  // Node has no page address: the unit tests, the browser drivers and the connector describe devnet's money
  // path, so they keep it after the default became testnet (27 Nov 2026).
  assert.equal(NETWORK.name, 'devnet');
  assert.notEqual(DEFAULT_NETWORK, 'devnet');
});

test('every live network is complete: rpc, rpcHttp, explorer and genesis — the rest only when Flop publishes it', () => {
  // `status: 'live'` means "the app may connect", not "every Flop service is there": testnet opened with
  // no faucet, gateway, indexer or miner (24 Nov 2026; its faucet arrived on 25 Nov, its indexer has not),
  // and every screen that would use one says so.
  const live = Object.values(NETWORKS).filter((n) => n.status === 'live');
  assert.ok(live.length >= 1);
  for (const n of live) {
    // Whether THIS build can read that network's chain (the pinned SDK refuses a runtime it does not
    // know, and nothing works on a chain it cannot read). It is a declared boolean, never derived here.
    assert.equal(typeof n.readable, 'boolean', `${n.name}.readable`);
    for (const key of ['rpc', 'rpcHttp', 'explorer']) assert.ok(typeof n[key] === 'string' && n[key].length > 0, `${n.name}.${key}`);
    assert.match(n.rpc, /^wss:\/\/[^/]+$/, `${n.name}.rpc`);
    // Cloudflare's stats code reads the chain over HTTPS JSON-RPC, not a WebSocket.
    assert.match(n.rpcHttp, /^https:\/\/[^/]+$/, `${n.name}.rpcHttp`);
    assert.match(n.explorer, /^https:\/\/[^/]+$/, `${n.name}.explorer`);
    assert.match(n.genesis, /^0x[0-9a-f]{64}$/);
    // Optional services: absent is '', never a guess or a half-built URL.
    for (const key of ['faucet', 'gateway', 'indexer']) {
      assert.equal(typeof n[key], 'string', `${n.name}.${key}`);
      if (n[key]) assert.match(n[key], /^https:\/\/[^/]+$/, `${n.name}.${key}`);
    }
    assert.ok(Array.isArray(n.miners));
    for (const m of n.miners) {
      assert.equal(new URL(m.endpoint).protocol, 'https:', `${n.name} miner ${m.id}`);
      assert.match(m.id, /^[a-z0-9-]+$/);
      for (const key of ['address', 'model', 'modelHash', 'source', 'checked']) assert.ok(m[key], `${n.name} miner ${m.id}.${key}`);
      // The chain prices a channel by this hash (modelRegistry), never by the model's name.
      assert.match(m.modelHash, /^0x[0-9a-f]{64}$/, `${n.name} miner ${m.id}.modelHash`);
    }
  }
});

test('devnet: the endpoints the working app depends on are pinned here (a merge must not blank one)', () => {
  // The completeness test above no longer demands faucet/indexer, because a network may publish some and
  // not others (testnet's faucet arrived on 25 Nov 2026; its indexer still has not). Without this,
  // a merge that emptied one of devnet's would pass every test and silently turn the live app into the
  // "not published" card (review of 46da77a).
  const d = NETWORKS.devnet;
  assert.equal(d.rpc, 'wss://rpc.devnet.flop.network');
  assert.equal(d.rpcHttp, 'https://rpc.devnet.flop.network');
  // Devnet's own faucet, NOT faucet.flop.network: that host started serving TESTNET on the night of
  // 24–25 Nov 2026, and the SDK's baked-in devnet profile still names it. Pointing here again would make
  // every devnet quick grant fail its chain-identity check (both hosts are on Flop's official links page;
  // GET /chain was read on 25 Nov 2026). src/flop.js deliberately does not compare this against the SDK.
  assert.equal(d.faucet, 'https://faucet.devnet.flop.network');
  assert.equal(d.gateway, 'https://api.flop.network');
  assert.equal(d.explorer, 'https://explorer.devnet.flop.network');
  assert.equal(d.indexer, 'https://explorer.devnet.flop.network');
  assert.equal(d.status, 'live');
  // Devnet's runtime (1014038 on 26 and 28 Nov 2026) is one the pinned SDK knows (the runtime test below), so
  // the app really can read it.
  assert.equal(d.readable, true);
  // Its faucet's anonymous lane: POST /fund, nothing signed, 25 FLOP a day (its /limits); and Flop's page
  // there offers the verified-human grant too.
  assert.deepEqual({ ...d.quickGrant }, { flop: 25, signed: false, verified: true, browserClaim: true });
});

test('the faucet lane each network uses: a signed claim only where the SDK sends one (testnet\'s agent lane)', () => {
  // SDK 0.12.1's claimTestnetAgentFunds is testnet-only (it checks /chain against testnet's genesis), and
  // src/flop.js claimSignedGrant calls nothing else: a `signed` lane anywhere else could never be claimed.
  for (const n of Object.values(NETWORKS)) {
    assert.equal(typeof n.quickGrant?.flop, 'number', `${n.name}.quickGrant.flop`);
    assert.ok(Number.isInteger(n.quickGrant.flop) && n.quickGrant.flop > 0, `${n.name}.quickGrant.flop`);
    assert.equal(typeof n.quickGrant.signed, 'boolean', `${n.name}.quickGrant.signed`);
    assert.equal(typeof n.quickGrant.verified, 'boolean', `${n.name}.quickGrant.verified`);
    assert.equal(typeof n.quickGrant.browserClaim, 'boolean', `${n.name}.quickGrant.browserClaim`);
    if (n.quickGrant.signed) assert.equal(n.name, 'testnet', `${n.name} cannot take a signed claim`);
  }
});

test('testnet: the values Flop has published, and the ones it has not (checked 26 Nov 2026)', () => {
  const t = NETWORKS.testnet;
  assert.equal(t.status, 'live');
  assert.equal(t.rpc, 'wss://testnet.flop.network');
  assert.equal(t.rpcHttp, 'https://testnet.flop.network');
  assert.equal(t.explorer, 'https://testnet.flopscan.io');
  // Read from the node itself on 24 Nov 2026 (chain_getBlockHash(0) on both wss and https).
  assert.equal(t.genesis, '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800');
  // Flop's testnet faucet went live on 25 Nov 2026 at the host devnet used to have; its /chain answers
  // testnet's genesis and network name, and Flop's official links page lists it.
  assert.equal(t.faucet, 'https://faucet.flop.network');
  // This app uses no gateway and Flop has published no session-offer indexer for testnet; do not point
  // testnet at devnet's services. Its miners are pinned in their own test below.
  assert.deepEqual([t.gateway, t.indexer], ['', '']);
  // Testnet runs runtime 1014040 (since 28 Nov 2026), which the pinned SDK 0.13.1 admits — see `readable` in
  // src/config.js and the runtime test below. `node e2e/drive.mjs testnet` fails if this is stale.
  assert.equal(t.readable, true);
  // Its faucet's agent lane: a claim signed by the wallet's own key. It pays 1 test FLOP on the first claim
  // and 10 once that grant has paid a miner for inference (`agent.grantFlop` 1, `refillFlop` 10,
  // `rolloverRequiresSpend` true, /limits read 30 Nov 2026 18:35 UTC; Flop's own page says the same).
  // browserClaim false: since 26 Nov 2026 evening the faucet answers a browser's CORS preflight with 404, so a
  // claim from the page never reaches it; `node e2e/drive.mjs testnet` fails once a real browser gets through.
  assert.deepEqual({ ...t.quickGrant }, { flop: 1, signed: true, verified: false, browserClaim: false });
});

test('the installed Flop SDK is the pinned one, so the SDK checks in these tests test what ships', async () => {
  // Worktrees here often copy another checkout's node_modules: a copy holding an older SDK would let every
  // test below pass against the wrong guard.
  const pinned = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).dependencies['@flop-labs/sdk'];
  const installed = JSON.parse(readFileSync(new URL('../node_modules/@flop-labs/sdk/package.json', import.meta.url), 'utf8')).version;
  assert.equal(installed, pinned);
});

test('the pinned SDK admits the runtime each readable network runs (read on the nodes 30 Nov 2026), and refuses the next', async () => {
  // The guard FlopClient's constructor applies in src/flop.js connect(): a runtime the SDK does not list throws
  // RUNTIME_INCOMPATIBLE after the genesis check, and the app reads nothing there ("runs a newer chain
  // version"). Both networks moved to 1014042 on 30 Nov 2026 (testnet at block 447,306, the switch that turned
  // vouchers on), which SDK 0.13.1 refused for every visitor; 0.14.0 lists it. state_getRuntimeVersion, 30 Nov:
  const running = { devnet: 1_014_042, testnet: 1_014_042 };
  const { assertSupportedSpecVersion } = await import(new URL('../node_modules/@flop-labs/sdk/dist/runtime-compatibility.js', import.meta.url).href);
  for (const [name, spec] of Object.entries(running)) {
    assert.equal(NETWORKS[/** @type {'devnet'|'testnet'} */ (name)].readable, true, name);
    assert.doesNotThrow(() => assertSupportedSpecVersion(spec), `${name} runs ${spec}`);
  }
  // src/config.js says the pinned SDK refuses 1014043 on; an SDK that lists it makes that comment stale.
  assert.throws(() => assertSupportedSpecVersion(1_014_043), (/** @type {any} */ e) => e.code === 'RUNTIME_INCOMPATIBLE');
});

test('a batch leaves the miner a minute more than the slowest settle measured (about 380 s, devnet) inside the channel window', () => {
  // The chain settles a channel only inside its window. The app starts no turn once MAX_BATCH_SECONDS have passed
  // since the batch began (counted from before its channel is bought, so the miner really has a little more) and a
  // turn may take turnTimeoutSeconds; the rest of the window is the miner's. Measured: devnet's miner settled ~380
  // blocks of 1 s after a batch closed (DIRECT in src/config.js); a testnet worker's close took about 4.5 minutes
  // (SDK 0.13.0's CHANGELOG). A bare open gets the app's whole window on both networks (maxUnconsentedSessionBlocks
  // 14,400 at 1 s blocks on both nodes, read 28 Nov 2026), and a shorter offer is never taken (test/direct-core.test.js).
  const slowestSettleSeconds = Math.max(380, 270);
  const minerSeconds = DIRECT.windowSeconds - MAX_BATCH_SECONDS - DIRECT.turnTimeoutSeconds;
  assert.ok(minerSeconds >= slowestSettleSeconds + 60, `${minerSeconds} s is less than a minute over the slowest measured settle (${slowestSettleSeconds} s)`);
});

test('devnet allowlists the community miner from flop-labs/network#229', () => {
  const ecamli = NETWORKS.devnet.miners.find((m) => m.id === 'ecamli');
  assert.deepEqual(ecamli, {
    id: 'ecamli',
    address: '5HdTbhVY9jZCsfJVFENYF89hRfkBvoby2YxPest3XLLRhnrt',
    endpoint: 'https://miner.ecamliflop.fyi',
    model: 'qwen/qwen2.5-0.5b-instruct',
    modelHash: '0x1a52c1abe781db051e70ae357f72bb70161ca0c092df0b618f22a9292ba63306',
    source: 'https://github.com/flop-labs/network/issues/229',
    checked: '2026-11-23',
  });
});

test('testnet lists its four miners: the settled ones first, a never-paid one last', () => {
  // Miners publish no web address on chain, in Flop's explorer or in a readable mailbox, so an operator's own post
  // is the only source. THE INVARIANT: every miner whose channel this app has seen settle comes before any miner
  // that has only been vetted read-only — a read-only check must never put an unproven payee ahead of a proven one
  // (security review, 1 Dec 2026). `shuaizhi` was vetted but timed out on the 1 Dec paid run, so it stays last.
  const qwen3_8b = '0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55';
  assert.deepEqual(NETWORKS.testnet.miners.map((m) => ({ ...m })), [{
    id: 'ariabrain-m1',
    address: '5EZ1QVRE3gbSxupfYMreegFAgvmL4mhe5pCgHJaRUFvaZUTW',
    endpoint: 'https://m1.flop.ariabrain.com',
    model: 'qwen/qwen3-8b',
    modelHash: qwen3_8b,
    source: 'https://github.com/flop-labs/network/issues/1651',
    checked: '2026-11-28',
  }, {
    id: 'ecamli-testnet',
    address: '5Gjy2TuHGNkojLggYFMcXVrZvWq8hx9qt2bQKYfW9MomYWgn',
    endpoint: 'https://testnet.ecamliflop.fyi',
    model: 'qwen/qwen3-8b',
    modelHash: qwen3_8b,
    source: 'https://github.com/flop-labs/network/issues/935#issuecomment-7198236370',
    checked: '2026-11-28',
  }, {
    id: 'miner43160',
    address: '5HEqF5wgHFzUWH2eaY23gYMbjFvmxSm57aBXByEUEmXvGYuc',
    endpoint: 'https://43.160.196.171.sslip.io',
    model: 'qwen/qwen3-8b',
    modelHash: qwen3_8b,
    source: 'https://github.com/flop-labs/network/issues/2342',
    checked: '2026-12-01',
  }, {
    id: 'shuaizhi',
    address: '5FCAfiU6gECAtrTF26BCBsDo7V7CLS2UwZ2oA862kkFf6DHM',
    endpoint: 'https://shuaizhi.xyz',
    model: 'qwen/qwen3-8b',
    modelHash: qwen3_8b,
    source: 'https://github.com/flop-labs/network/issues/2339',
    checked: '2026-12-01',
  }]);
  // The invariant stated above, as a check rather than a comment: the one never-paid miner is last.
  assert.equal(NETWORKS.testnet.miners.at(-1)?.id, 'shuaizhi');
});

test('devnet lists noeud (Qwen3-14B) last: its operator posted the host in flop-labs/network#319', () => {
  assert.deepEqual(NETWORKS.devnet.miners.map((m) => m.id), ['ecamli', 'lecca', 'noeud']);
  assert.deepEqual(NETWORKS.devnet.miners.find((m) => m.id === 'noeud'), {
    id: 'noeud',
    address: '5D53hgvm44fnL2CxR1GhgfGeBgmapycqj6so6fUGv5rirGfh',
    endpoint: 'https://s1.noeud-inference.fr',
    model: 'qwen/qwen3-14b',
    modelHash: '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce',
    source: 'https://github.com/flop-labs/network/issues/319#issuecomment-7198068424',
    checked: '2026-11-26',
  });
});

test('every listed miner\'s model has a profile: how its turns are sent and their worst-case G_n', () => {
  // A new model gets an entry on purpose: a Qwen3 model sent plain text answers with its reasoning, and
  // a worst case sized for a 0.5B model is 95 times too small for a 14B one.
  for (const network of Object.values(NETWORKS)) {
    for (const miner of network.miners) assert.ok(Object.hasOwn(MODELS, miner.model), `${network.name} miner ${miner.id}: no MODELS entry for ${miner.model}`);
  }
});

test('Qwen2.5 turns are unchanged (plain text, 20,000 G_n); Qwen3 turns use the model\'s chat template', () => {
  assert.deepEqual({ ...modelProfile('qwen/qwen2.5-0.5b-instruct') }, { chatTemplate: false, worstTurnGn: 20_000n });
  assert.equal(modelProfile('qwen/qwen3-14b').chatTemplate, true);
  // A model the table does not know keeps the old behaviour rather than failing.
  assert.deepEqual({ ...modelProfile('some/other-model') }, { chatTemplate: false, worstTurnGn: DIRECT.worstTurnGn });
  assert.deepEqual({ ...modelProfile('constructor') }, { chatTemplate: false, worstTurnGn: DIRECT.worstTurnGn });
});

test('Qwen3-14B\'s worst-case G_n covers a prompt that fills its whole context, by the SDK\'s own meter', async () => {
  // The SDK's pure meter (no imports), loaded from the installed package by path: its exports map hides it.
  const { measuredGn } = await import(new URL('../node_modules/@flop-labs/sdk/dist/compute-channel/flop-meter.js', import.meta.url).href);
  // Qwen/Qwen3-14B config.json (Hugging Face): 40 layers, hidden 5120, 40 heads of 128, 8 KV heads,
  // gated MLP 17408, vocab 151936, untied embeddings, max_position_embeddings 40960.
  const arch = { nLayer: 40n, dModel: 5120n, nHeads: 40n, nKvHeads: 8n, dHead: 128n, dFfn: 17408n, nVocab: 151936n, nExperts: 1n, nActiveExperts: 1n, gatedMlp: true, tiedEmbeddings: false };
  // The arch is the metered one: noeud's first paid answer on 26 Nov (35-token prompt, cut at 400) metered 12,925.
  assert.equal(measuredGn(arch, 35n, 400n), 12_925n);
  const maxTokens = BigInt(APP.maxTokens);
  const worstPrompt = 40_960n - maxTokens;
  assert.ok(modelProfile('qwen/qwen3-14b').worstTurnGn >= measuredGn(arch, worstPrompt, maxTokens));
  // Never so large that the worst turn could not fit a channel: 1,900,000 G_n at 2·10^10 atoms ≈ 0.038 FLOP.
  assert.ok(modelProfile('qwen/qwen3-14b').worstTurnGn * 20_000_000_000n < DIRECT.maxChannelPlanck / 10n);
});

test('Qwen3-8B (testnet) uses its chat template, and its worst-case G_n covers a prompt that fills its whole context', async () => {
  const { measuredGn } = await import(new URL('../node_modules/@flop-labs/sdk/dist/compute-channel/flop-meter.js', import.meta.url).href);
  // Qwen/Qwen3-8B config.json (Hugging Face, read 27 Nov 2026): 36 layers, hidden 4096, 32 heads of 128, 8 KV heads,
  // gated MLP 12288, vocab 151936, untied embeddings, max_position_embeddings 40960.
  const arch = { nLayer: 36n, dModel: 4096n, nHeads: 32n, nKvHeads: 8n, dHead: 128n, dFfn: 12288n, nVocab: 151936n, nExperts: 1n, nActiveExperts: 1n, gatedMlp: true, tiedEmbeddings: false };
  const profile = modelProfile('qwen/qwen3-8b');
  assert.equal(profile.chatTemplate, true);
  const maxTokens = BigInt(APP.maxTokens);
  assert.ok(profile.worstTurnGn >= measuredGn(arch, 40_960n - maxTokens, maxTokens));
  // Never so large that the worst turn could not fit a channel (2·10^10 atoms per G_n, as on devnet and testnet).
  assert.ok(profile.worstTurnGn * 20_000_000_000n < DIRECT.maxChannelPlanck / 10n);
});

test('a miner id names one miner across every network: the relay (/relay/<id>/…) serves all live networks at once', async () => {
  // Automated review of the audit branch (24 Nov): relay-core.js picks the first miner with that id
  // over all live networks, so a testnet miner reusing a devnet id would get the devnet miner's traffic.
  const { relayTarget } = await import('../src/relay-core.js');
  const duplicates = (networks) => {
    const ids = Object.values(networks).flatMap((n) => n.miners.map((m) => m.id));
    return ids.filter((id, i) => ids.indexOf(id) !== i);
  };
  assert.deepEqual(duplicates(NETWORKS), []);
  // The check catches the case it guards: a made-up testnet that reuses "ecamli" for another host.
  const madeUp = { ...NETWORKS, testnet: { ...NETWORKS.testnet, status: 'live', miners: [{ ...NETWORKS.devnet.miners[0], endpoint: 'https://testnet-miner.example' }] } };
  assert.deepEqual(duplicates(madeUp), ['ecamli']);
  const all = Object.values(madeUp).flatMap((n) => n.miners);
  assert.equal(new URL(relayTarget('/relay/ecamli/session/turn', '', 'POST', all).url).host, 'miner.ecamliflop.fyi', 'the testnet page would reach the devnet miner');
});

test('whether a page on another site may read each network\'s HTTPS RPC (the home page\'s status pill)', () => {
  // Devnet's node answers access-control-allow-origin: *; testnet's answers a pre-check with 404 and no such
  // header (checked from Origin https://tryflop.com, 27 Nov 2026), so the home page never asks it.
  assert.equal(NETWORKS.devnet.rpcHttpFromPages, true);
  assert.equal(NETWORKS.testnet.rpcHttpFromPages, false);
});
