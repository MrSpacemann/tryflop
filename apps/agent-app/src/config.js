// Network endpoints and app settings. Imported by Node tests, so it must not import the SDK;
// src/flop.js checks at runtime that a live network's endpoints still match the SDK's own profile.
import { PLANCK_PER_FLOP } from './units.js';

/**
 * A miner the app may pay directly. Miners publish no web address on-chain or in their signed
 * offers, so each entry names where its address was published and when it was last checked. Its `id`
 * must be unique across EVERY network: one relay serves all live networks by id (test/config.test.js).
 * `model` is the model name a turn asks for; `modelHash` is that model's id in the chain's model registry,
 * which is what a channel is pinned to and priced by: a miner whose readiness proof names another name or
 * another hash is not paid (effects.js readyMiner).
 * @typedef {{ id: string, address: string, endpoint: string, model: string, modelHash: string, source: string, checked: string }} Miner
 * The free grant this app can ask the network's faucet for, once per 24 h per wallet. `signed: false` is
 * the anonymous lane (`POST <faucet>/fund`, nothing signed; SDK fundFromFaucetDetailed); `signed: true` is
 * a claim the wallet's own key signs (testnet's agent lane, `POST <faucet>/v1/testnet/agent-claims`; SDK
 * claimTestnetAgentFunds), so the screen asks for the passphrase first. `flop` is the amount the faucet
 * publishes for that lane, shown on screen. `verified`: whether the faucet's own page offers a
 * verified-human grant on this network (the app only links to it). `browserClaim`: whether the faucet
 * accepts that request from this web page at all (a browser sends it only after the faucet's CORS preflight
 * allows it). False means the app never sends it: the screen shows the route through the faucet's own page
 * instead, and `e2e/drive.mjs testnet` fails once the faucet lets browsers in, so the flag cannot go stale.
 * @typedef {{ flop: number, signed: boolean, verified: boolean, browserClaim: boolean }} QuickGrant
 * `rpcHttpFromPages`: whether a page on another site (tryflop.com) may read `rpcHttp` from the browser, i.e. the node
 * answers a CORS pre-check. Cloudflare's functions read it server to server either way, and the app itself reads the
 * chain over `rpc` (a WebSocket, which needs no CORS); only the home page's status pill reads `rpcHttp` from a page.
 * @typedef {{ name: 'devnet'|'testnet', label: string, status: 'live'|'unpublished', readable: boolean, rpc: string, rpcHttp: string, rpcHttpFromPages: boolean, faucet: string,
 *   quickGrant: QuickGrant, gateway: string, explorer: string, indexer: string, genesis: string, miners: readonly Miner[] }} NetworkConfig
 */

/**
 * `status: 'live'` means "Flop has opened this network: the app may connect to it", not "every service is
 * there". A live network always has rpc, rpcHttp, explorer and genesis; `faucet`, `gateway`, `indexer` and
 * `miners` stay empty until Flop publishes them, and every screen that would use one says so instead of
 * offering a dead link (24 Nov 2026: testnet opened with no faucet, gateway or miner).
 *
 * `readable` is a different fact: whether THIS BUILD can read that network's chain. Flop's networks run
 * ahead of the pinned SDK's known runtimes, and the SDK refuses a runtime it does not know (code
 * RUNTIME_INCOMPATIBLE, thrown by FlopClient's constructor, so it lands right after connect's genesis
 * check). Nothing on a network the build cannot read works — no balance, no faucet claim (the claim is a
 * chain read first) — so the screens may offer only what is readable there. The browser test in
 * `e2e/drive.mjs testnet` asserts the outcome this flag predicts, so a stale flag fails that run.
 * The pinned SDK 0.14.0 admits runtimes up to 1014042 (1014036 never existed) and refuses 1014043 on:
 * the day Flop upgrades past that, the app refuses that network until the SDK is bumped again (testnet
 * moved to 1014040 on 28 Nov 2026, which 0.12.1 refused).
 */

/** @type {Readonly<Record<'devnet'|'testnet', NetworkConfig>>} */
export const NETWORKS = Object.freeze({
  /** As listed in @flop-labs/sdk FLOP_NETWORK_PROFILES.devnet (rpc and gateway the same from 0.6.0 to 0.13.1; the faucet moved in 0.11.0, as here; checked 28 Nov 2026). */
  devnet: Object.freeze({
    name: 'devnet',
    label: 'Devnet',
    status: 'live',
    /**
     * Devnet runs runtime 1014038 (`tzkv-runtime`, read on the node 26 Nov 2026 10:42 UTC and again 28 Nov
     * 11:55 UTC), which the pinned SDK 0.13.1 admits. It moved there from 1014034 between 25 and 26 Nov, and
     * SDK 0.9.0 refused it: until the 0.12.1 bump the live app showed every devnet visitor "runs a newer chain
     * version than this build".
     */
    readable: true,
    rpc: 'wss://rpc.devnet.flop.network',
    /**
     * The same nodes over HTTPS JSON-RPC (server side only: Cloudflare's stats code). Checked 23 Nov 2026:
     * batch requests answered; state_queryStorageAt took ~1.6 s for 200 keys, up to 16 s for 500, and
     * every key at once (18,016 sessions) failed.
     */
    rpcHttp: 'https://rpc.devnet.flop.network',
    /** Answers `access-control-allow-origin: *` (checked 23 Nov 2026; the home page's pill read it from tryflop.com). */
    rpcHttpFromPages: true,
    /**
     * Moved here on 25 Nov 2026: `faucet.flop.network` was devnet's until the night of 24–25 Nov, when it
     * began answering `{"network":"testnet"}` and devnet's faucet appeared at its own host. Both hosts are
     * listed on Flop's official links page (https://flop.finance/official/, checked 25 Nov 2026), and
     * GET <faucet>/chain answers devnet's genesis `0x99c172c0…` from here. The old host answers testnet's
     * chain, so `fundFromFaucetDetailed`'s identity check refuses it ("faucet/RPC chain identity
     * differs") — the app's devnet grant was broken from the flip until this line changed.
     */
    faucet: 'https://faucet.devnet.flop.network',
    /** Its /limits: anonymous grantFlop 25, addressCooldownSeconds 86400 (13 Nov 2026; the same on 24 Nov). */
    quickGrant: Object.freeze({ flop: 25, signed: false, verified: true, browserClaim: true }),
    gateway: 'https://api.flop.network',
    explorer: 'https://explorer.devnet.flop.network',
    /** Signed session offers: GET <indexer>/api/session-offers (33 offers, none with a web address, 23 Nov). */
    indexer: 'https://explorer.devnet.flop.network',
    /** Genesis served by the RPC on 13 Nov 2026, and by faucet.devnet.flop.network/chain on 25 Nov 2026. */
    genesis: '0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631',
    miners: Object.freeze([
      // Operator-published endpoint; serves outside buyers with channel-key signed requests. On 23 Nov
      // it answered its info proof "ready" and an outside app settled a bare openChannel on it.
      Object.freeze({
        id: 'ecamli',
        address: '5HdTbhVY9jZCsfJVFENYF89hRfkBvoby2YxPest3XLLRhnrt',
        endpoint: 'https://miner.ecamliflop.fyi',
        model: 'qwen/qwen2.5-0.5b-instruct',
        // modelRegistry.models on devnet, read 26 Nov 2026: "Qwen/Qwen2.5-0.5B-Instruct" version 1, Active;
        // the same hash as the miner's 23 Nov readiness proof (test/fixtures/miner/info-proof.live.json).
        modelHash: '0x1a52c1abe781db051e70ae357f72bb70161ca0c092df0b618f22a9292ba63306',
        source: 'https://github.com/flop-labs/network/issues/229',
        checked: '2026-11-23',
      }),
      // The app tries these in this order and takes the first that proves it is ready; one that refuses
      // before anything is bought sits out until the next wait (SPEC: NEXT MINER).
      // Operator-published: "Our existing Devnet miner runs in Docker and serves HTTPS at
      // flop.leccaventures.com", next to this account. On 26 Nov 2026 its signed proof said ready for this
      // account and model, and it was registered, calibrated and had settled a channel with another buyer.
      Object.freeze({
        id: 'lecca',
        address: '5DJ4UUcwYEsSaJojzAjVqsXyiXD27dCYqVpm5n2LP26ZfLd3',
        endpoint: 'https://flop.leccaventures.com',
        model: 'qwen/qwen2.5-0.5b-instruct',
        modelHash: '0x1a52c1abe781db051e70ae357f72bb70161ca0c092df0b618f22a9292ba63306',
        source: 'https://github.com/flop-labs/network/issues/726',
        checked: '2026-11-26',
      }),
      // The issue names this devnet account and its operator's comment names the host. On 26 Nov 2026 its
      // signed proof said ready on devnet for this account and model, and it was registered, calibrated and
      // had settled channels with other buyers. A larger model: one channel's escrow is ~1.43 FLOP.
      Object.freeze({
        id: 'noeud',
        address: '5D53hgvm44fnL2CxR1GhgfGeBgmapycqj6so6fUGv5rirGfh',
        endpoint: 'https://s1.noeud-inference.fr',
        model: 'qwen/qwen3-14b',
        // modelRegistry.models on devnet, read 26 Nov 2026: "Qwen/Qwen3-14B", Verified.
        modelHash: '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce',
        source: 'https://github.com/flop-labs/network/issues/319#issuecomment-7198068424',
        checked: '2026-11-26',
      }),
    ]),
  }),
  /**
   * Flop opened its public testnet on 24 Nov 2026 ("FLOP Testnet is live! … We'll be activating features
   * over the coming hours", https://docs.flop.network/operators?network=testnet). Its faucet followed on
   * the night of 24–25 Nov: `faucet.flop.network` began serving testnet (devnet's moved to its own host —
   * see devnet above). Miners registered from 26 Nov 2026 (66 in Flop's explorer at 17:33 UTC); none
   * publishes a web address on chain or in the explorer, so `miners` lists ones whose operator published
   * one, each added after a paid run on testnet through this app passed;
   * `gateway.testnet.flop.network` answers since 26 Nov (this app uses no gateway); there is still no
   * session-offer indexer.
   */
  testnet: Object.freeze({
    name: 'testnet',
    label: 'Testnet',
    status: 'live',
    /**
     * Testnet runs runtime 1014042 (`flop-testnet`, read on the node 30 Nov 2026; 1014040 from 28 Nov at block
     * 301,826, 1014039 on 26–27 Nov, 1014035 on 24–25 Nov), which the pinned SDK 0.14.0 admits. 0.13.1 stopped
     * at 1014040, so from the 30 Nov switch (block 447,306, the one that turned vouchers on) it read nothing; 0.12.1 stopped at 1014039, so
     * from the upgrade on 28 Nov until this bump the app connected, passed the genesis check and then read
     * nothing here ("runs a newer chain version"), as 0.9.0 did from 24 to 26 Nov. `e2e/drive.mjs testnet`
     * decides which of the two this flag must be from what the app actually reaches, so a stale flag fails
     * that run.
     */
    readable: true,
    /** Published on Flop's operator page (as `wss://testnet.flop.network/`); same host, no path. */
    rpc: 'wss://testnet.flop.network',
    /** The same nodes over HTTPS JSON-RPC (server side only: Cloudflare's stats code), no path. */
    rpcHttp: 'https://testnet.flop.network',
    /**
     * No (checked 27 Nov 2026): a pre-check from Origin https://tryflop.com answers 404, and a POST's answer carries no
     * access-control-allow-origin, so a browser on another site cannot read it (checked again 27 Nov 2026 17:19 UTC: the
     * same 404 for 127.0.0.1, localhost and tryflop.com). The home page shows no live block for testnet.
     */
    rpcHttpFromPages: false,
    /**
     * Live since 25 Nov 2026 (GET <faucet>/chain: `{"network":"testnet","chain":"FLOP Testnet",genesis
     * 0x918abd58…}`, /health `status:"ok"`, /limits `faucet.status:"open"`), named as testnet's own faucet on
     * Flop's official links page (https://flop.finance/official/), and SDK 0.11.0 on carries the same host.
     *
     * It does not serve the anonymous lane: `POST /fund` answers 404, and SDK 0.11.0 on refuses this host for
     * `fundFromFaucetDetailed` before sending anything ("Public Testnet funding is unavailable"). Its one
     * grant is the AGENT lane, a claim the recipient's own key signs: `POST /v1/testnet/agent-claims`, which
     * SDK 0.12.0 on sends as `claimTestnetAgentFunds` (it checks /chain against testnet's genesis first, then
     * signs "flop-faucet-agent/v1|<genesis>|<address>|<nonce>"). Its /limits (26 Nov 2026 10:56 UTC):
     * `agent.grantFlop` 10, `rolling24HourCapFlop` 10, `cooldownSeconds` 86400, `rolloverRequiresSpend`
     * true; per client IP 3 grants a day. Its own page (the root, to a browser) says "Agent claim 10 FLOP per
     * 24 hours" and "Verified human: Unavailable on Testnet", so this app offers no verified grant here.
     *
     * `browserClaim: false` since 26 Nov 2026 evening: the faucet answers the CORS preflight of
     * `POST /v1/testnet/agent-claims` with 404 and no Access-Control-Allow-Origin (checked 19:34 and 20:12
     * UTC), so every browser blocks the claim before it is sent. Until Flop fixes that, the app sends no claim
     * here; its screen walks the user through Flop's own faucet page (a browser wallet extension claims there)
     * and a transfer to this app's wallet. `node e2e/drive.mjs testnet` fails once a real browser gets through.
     */
    faucet: 'https://faucet.flop.network',
    /** 1, not 10: its agent lane pays 1 FLOP on the first claim and 10 once that grant has paid a miner for
     *  inference (`agent.grantFlop` 1, `refillFlop` 10, `rolloverRequiresSpend` true, /limits 30 Nov 2026). */
    quickGrant: Object.freeze({ flop: 1, signed: true, verified: false, browserClaim: false }),
    gateway: '',
    /** Flop's own explorer, linked from the announcement ("Follow the chain on FLOPScan"). */
    explorer: 'https://testnet.flopscan.io',
    indexer: '',
    genesis: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800',
    miners: Object.freeze([
      // Operator-published (#1651, the same account and host in #1562). Paid through this app on 28 Nov 2026 and
      // judged from the chain: channel 0xa9c2be7f…f669 settled cooperatively at block 336,243 (three answers,
      // 0.3999 of a 0.4704 FLOP escrow to the miner); it settled small channels with other buyers that day too.
      Object.freeze({
        id: 'ariabrain-m1',
        address: '5EZ1QVRE3gbSxupfYMreegFAgvmL4mhe5pCgHJaRUFvaZUTW',
        endpoint: 'https://m1.flop.ariabrain.com',
        model: 'qwen/qwen3-8b',
        modelHash: '0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55',
        source: 'https://github.com/flop-labs/network/issues/1651',
        checked: '2026-11-28',
      }),
      // Operator-published (#935, the comment that corrects the account; the host is named in it). Paid through this
      // app on 28 Nov 2026 and judged from the chain: channel 0x63934132…2fa9 settled cooperatively at block 337,870
      // (two answers, 0.8034 of a 0.9452 FLOP escrow to the miner).
      Object.freeze({
        id: 'ecamli-testnet',
        address: '5Gjy2TuHGNkojLggYFMcXVrZvWq8hx9qt2bQKYfW9MomYWgn',
        endpoint: 'https://testnet.ecamliflop.fyi',
        model: 'qwen/qwen3-8b',
        modelHash: '0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55',
        source: 'https://github.com/flop-labs/network/issues/935#issuecomment-7198236370',
        checked: '2026-11-28',
      }),
      // Vetted read-only on 1 Dec 2026 while every miner above it was down: signed proof ready on testnet for
      // this account, and the chain showed it registered, active and admitted at finalized 523,168. Paid through
      // this package the same day, judged from the chain: channel 0x16959165…cece, opened at block 525,552 and
      // Settled cooperatively at 525,680 with the miner paid 0.0204 FLOP. shuaizhi, listed after this one, timed out
      // on that run, and the app moved to this miner — the NEXT MINER path, observed live.
      Object.freeze({
        id: 'miner43160',
        address: '5HEqF5wgHFzUWH2eaY23gYMbjFvmxSm57aBXByEUEmXvGYuc',
        endpoint: 'https://43.160.196.171.sslip.io',
        model: 'qwen/qwen3-8b',
        modelHash: '0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55',
        source: 'https://github.com/flop-labs/network/issues/2342',
        checked: '2026-12-01',
      }),
      // NEVER PAID by this app: vetted read-only on 1 Dec 2026 (signed proof ready for this account, registered,
      // active, admitted, bare open 0.179 FLOP). It timed out on the 1 Dec paid run, so it stays last until the
      // chain shows it settling a channel; a read-only check alone must not promote it.
      Object.freeze({
        id: 'shuaizhi',
        address: '5FCAfiU6gECAtrTF26BCBsDo7V7CLS2UwZ2oA862kkFf6DHM',
        endpoint: 'https://shuaizhi.xyz',
        model: 'qwen/qwen3-8b',
        modelHash: '0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55',
        source: 'https://github.com/flop-labs/network/issues/2339',
        checked: '2026-12-01',
      }),
    ]),
  }),
});

/**
 * The network a page address without `?network=` gets: testnet since 27 Nov 2026, now that Flop's public testnet
 * is the network that counts; devnet before. Devnet stays one link away (`app?network=devnet`),
 * and each network keeps its own saved wallet (src/storage.js storageKey), so changing this moves nobody's
 * wallet: a devnet wallet made before the switch is still at `app?network=devnet`.
 */
export const DEFAULT_NETWORK = 'testnet';

/**
 * Every endpoint of every live network, once: the CSP connect-src of the server header and of
 * public/app.html's own tag (test/csp.test.js keeps the two in step). It includes each network's HTTPS
 * RPC: the header covers every static file, and the home page (public/index.html) reads the default
 * network's latest block over HTTPS, so the header must allow it as well as the home page's own tag.
 * @returns {string[]}
 */
export function connectSources() {
  const live = Object.values(NETWORKS).filter((n) => n.status === 'live');
  return [...new Set(live.flatMap((n) => [n.rpc, n.rpcHttp, n.faucet, n.gateway, n.explorer, n.indexer]).filter(Boolean))];
}

/**
 * The network named by `?network=` in the page address, if Flop has opened it; otherwise the default,
 * with a notice that says why.
 * @param {string} search  e.g. location.search
 * @param {Readonly<Record<string, NetworkConfig>>} [networks]  the table to read; it must hold DEFAULT_NETWORK
 * @returns {{ network: NetworkConfig, notice: string|null }}
 */
export function selectNetwork(search, networks = NETWORKS) {
  const fallback = networks[DEFAULT_NETWORK];
  const wanted = new URLSearchParams(search ?? '').get('network');
  if (!wanted) return { network: fallback, notice: null };
  const found = Object.hasOwn(networks, wanted) ? networks[wanted] : null;
  // Never repeat the name: anyone can send a link, and the notice shows on every screen of this page
  // (security audit, 24 Nov 2026: "?network=" could put fake instructions next to the recovery words).
  if (!found) return { network: fallback, notice: `There is no network with that name, so this is ${fallback.name}.` };
  if (found.status !== 'live') return { network: fallback, notice: `Flop has not opened ${found.name} yet, so this is ${fallback.name}.` };
  return { network: found, notice: null };
}

// Outside a browser there is no page address: Node (the unit tests, the browser drivers, the connector) and
// Cloudflare's functions get devnet, the network the money-path tests describe, whatever the default is.
const selected = globalThis.location ? selectNetwork(globalThis.location.search ?? '') : { network: NETWORKS.devnet, notice: null };
/** The network this page uses (devnet outside a browser). */
export const NETWORK = selected.network;
/** Why the page is not on the network its address asked for, or null. */
export const NETWORK_NOTICE = selected.notice;

export const APP = Object.freeze({
  /** Kept back from the session cap: pays the owner's own transaction fees (session, fee money, revoke). */
  feeReservePlanck: 1n * PLANCK_PER_FLOP,
  /**
   * A faucet grant counts as arrived when the balance rose by this much, and "Use my FLOP" is offered
   * from it. (Setting up needs more: 1 FLOP kept + 0.5 FLOP fee money + a limit of at least 2 FLOP.)
   */
  minUsablePlanck: 1n * PLANCK_PER_FLOP,
  /** Default session limit offered on screen (security review 13 Nov: not the whole balance). */
  defaultCapPlanck: 10n * PLANCK_PER_FLOP,
  /** Per-transaction ceiling for session spends (SDK CALIBRATED_LIMITS uses 5 FLOP). */
  perTxLimitPlanck: 5n * PLANCK_PER_FLOP,
  sessionDays: 7,
  /** Session calls may only touch compute channels (runtime pallet name, checked on devnet 13 Nov). */
  allowedPallets: Object.freeze(['ComputeChannel']),
  /** MINER_UNAVAILABLE waits: 1, 2, 5, 5, 5 minutes, then PAUSED (SPEC diagram). */
  backoffSeconds: Object.freeze([60, 120, 300, 300, 300]),
  /**
   * A tap opens at most this many batches (each buys at most one channel), counting every follow-up batch
   * and every retry after a wait: the per-tap bound on spend (review of a28c8d9, 24 Nov).
   */
  maxBatchesPerTap: 6,
  /** While PAUSED, how often the health check runs again. */
  healthRetryMs: 30_000,
  /** How long one WAIT_FOR_BALANCE check waits for a faucet grant to show up. */
  balanceWaitMs: 90_000,
  /** Browser connect: measured 8.6–9.5 s on 13 Nov (951 KB of metadata); the SDK's own limit is 10 s. */
  connectTimeoutMs: 60_000,
  /** Faucet /chain took 2–3.5 s on 13 Nov; the SDK default is 5 s. */
  faucetTimeoutMs: 30_000,
  /**
   * The devnet faucet's /limits on 13 Nov (its own host since 25 Nov): anonymous
   * addressCooldownSeconds = 86400. Testnet's agent lane: cooldownSeconds 86400 per wallet (its /limits,
   * 26 Nov 2026), plus 3 grants a day per client IP.
   */
  quickGrantCooldownMs: 24 * 3600 * 1000,
  /** Verified grants: identityCooldownSeconds = 86400, at most 2,000 FLOP per rolling 7 days. */
  verifiedGrantCooldownMs: 24 * 3600 * 1000,
  /** Answer length per task, in tokens (measured 23 Nov: G_n 438–481 per answer at 400). */
  maxTokens: 400,
});

/**
 * Paying a miner directly (SDK computeChannel.LongSession through the capped session key).
 * Measured by the devnet probe on 23 Nov 2026 (channel 0x14ed7879…c2b0 on miner ecamli: opened at block
 * 4,470,018 through flopSessionKeys.executeViaSession, two turns, settled cooperatively at 4,470,434,
 * minerPaid 0.757 FLOP; e2e/verify-channel.mjs passed on finalized state).
 */
export const DIRECT = Object.freeze({
  /** Channel window. The bare-open escrow is set by the miner's rate: on ecamli ~0.00099 FLOP per second of window (900 s: 0.8907 FLOP). */
  windowSeconds: 900,
  /** Longest one channel may lock the user's FLOP. */
  maxLockSeconds: 1800,
  /**
   * The miner settles ~380 blocks after the batch closes (probe: close at ~4,470,054, settle at 4,470,434;
   * flop-labs/network#229 saw 260–450 after open). A batch stops starting new turns early enough for that.
   */
  settleAllowanceSeconds: 450,
  /** One channel's escrow ceiling, top-ups included (below the session's 5 FLOP per-payment limit). */
  maxChannelPlanck: 2n * PLANCK_PER_FLOP,
  topUpPlanck: PLANCK_PER_FLOP / 2n,
  /**
   * SLA turn limit of a bare open (the outside app's settled bare open on 23 Nov used 64). The machine stops
   * a batch after this many answers. An offer may set a lower limit; reaching it ends the batch into the
   * counted miner waits, never an extra purchase (onePurchasePerBatch).
   */
  maxTurns: 64,
  /** Longest one answer may take before the turn counts as lost (probe: 38 s with the channel purchase, then 12 s). */
  turnTimeoutSeconds: 120,
  /**
   * Worst-case G_n of one turn. Probe: 438–439 G_n per turn at max_tokens 400 (short prompts); kept at
   * 20,000 so a 12,000-character summary fits too. The channel's settleable allowance is ~10^7 G_n, so
   * the overestimate costs nothing.
   */
  worstTurnGn: 20_000n,
  /** Fee money sent to the session key: ~45 wrapped payments at the measured 0.0109 FLOP each (ED 0.01 FLOP). */
  feeFloatPlanck: PLANCK_PER_FLOP / 2n,
  /** Below this the session key asks for a top-up: ED + 3 measured fees ≈ 0.043 FLOP. */
  feeMinPlanck: PLANCK_PER_FLOP / 20n,
  /** A retired session key holding less than this keeps it: the transfer's own fee would eat it. */
  sweepMinPlanck: PLANCK_PER_FLOP / 50n,
});

/** How long a batch may keep starting turns: the rest of the window is the miner's to settle in. */
export const MAX_BATCH_SECONDS = DIRECT.windowSeconds - DIRECT.settleAllowanceSeconds - DIRECT.turnTimeoutSeconds;

/**
 * Giving an outside AI agent (first of all the Claude connector, apps/flop-mcp/) its own capped limit.
 * What the form offers by default lives in `AGENT_DEFAULTS` (`src/agents-core.js`): the connector's own
 * reference grant of 24 Nov.
 */
export const AGENT = Object.freeze({
  /**
   * The chain's own ceilings, read from devnet's metadata on 24 Nov. This app's own limit counts
   * towards `maxSessionsPerOwner`. `maxSessionDays` is the fallback for when the live read fails:
   * without it the form would accept a length the chain then silently shortens, so the confirm
   * screen could promise more days than the limit gets. The live read always wins.
   */
  maxSessionsPerOwner: 10,
  maxSessionDays: 10,
});

/**
 * How a turn is sent for each model a listed miner serves.
 * - `chatTemplate`: false sends a flop.chat-turn.v1 turn, which the miner hands to the model as plain text
 *   (the messages' text, one per line, with no chat template). true sends flop.chat-turn.v2: the miner renders
 *   the messages with the model's own chat template, with Qwen3's thinking switched off, and refuses an answer
 *   that still holds a thinking block. Qwen3 given plain text keeps writing on from the question, then
 *   reasons aloud until the token limit; through its template it answers.
 * - `worstTurnGn`: the most G_n one turn can meter (G_n = 2 × active parameters × tokens + the attention
 *   term, divided by 10^9). Qwen2.5-0.5B: ~1 G_n per token, measured 438–481 per short answer at 400 tokens.
 *   Qwen3-14B: ~29.5 G_n per token, measured 12,925 for a 35-token prompt and 400 tokens; its worst case is a
 *   prompt filling its whole 40,960-token context, 1,896,996 G_n, which at the devnet price of 2·10^10
 *   atoms per G_n is 0.038 FLOP.
 * @typedef {{ chatTemplate: boolean, worstTurnGn: bigint }} ModelProfile
 * @type {Readonly<Record<string, ModelProfile>>}
 */
export const MODELS = Object.freeze({
  'qwen/qwen2.5-0.5b-instruct': Object.freeze({ chatTemplate: false, worstTurnGn: DIRECT.worstTurnGn }),
  'qwen/qwen3-14b': Object.freeze({ chatTemplate: true, worstTurnGn: 1_900_000n }),
  // Qwen3-8B (served on testnet): 36 layers, hidden 4096, 32 heads of 128, 8 KV heads, gated MLP 12288 (its
  // config.json); a prompt filling its 40,960-token context meters 1,165,752 G_n by the SDK's own meter.
  'qwen/qwen3-8b': Object.freeze({ chatTemplate: true, worstTurnGn: 1_200_000n }),
  // Qwen3-4B (served on testnet): 36 layers and 32 query heads of 128 like Qwen3-8B, with fewer parameters (hidden
  // 2560, MLP 9728), so a prompt filling its 40,960-token context meters less than Qwen3-8B's; its ceiling is reused.
  'qwen/qwen3-4b': Object.freeze({ chatTemplate: true, worstTurnGn: 1_200_000n }),
});

/** @param {string} model  a miner's model name @returns {ModelProfile} */
export const modelProfile = (model) => (Object.hasOwn(MODELS, model) ? MODELS[model] : Object.freeze({ chatTemplate: false, worstTurnGn: DIRECT.worstTurnGn }));
