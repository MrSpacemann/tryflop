// Boot: one tab at a time, load the saved context, resume half-finished work safely, render.
import { NETWORK } from './config.js';
import { installMinerFetch } from './miner-fetch.js';
import { createEffectRunner } from './effects.js';
import * as direct from './direct.js';
import * as flop from './flop.js';
import { IdbSpendJournal, journalSummary, wipeJournals } from './journal.js';
import { resume, startFromLink, transition } from './machine.js';
import { loadState, saveState, withoutSecrets } from './storage.js';
import { mount } from './ui.js';
import { ready as walletReady } from './wallet.js';

const root = /** @type {HTMLElement} */ (document.getElementById('app'));

/**
 * What a chain runtime this build cannot read looks like to the user. The SDK refuses it while building
 * its client (`FlopClient`'s constructor asserts the runtime), i.e. after the WebSocket is up and
 * `connect()` has checked the genesis — so it is never a network problem and must not be reported as one.
 * It is what every Testnet visitor saw from 24 Nov 2026 (SDK 0.9.0 admitted runtimes up to 1014034, testnet
 * ran 1014035; flop-labs/network#820), and every Devnet visitor once devnet moved to 1014038 (26 Nov), until
 * the bump to SDK 0.12.1 (admits up to 1014039); and every Testnet visitor again once testnet moved to 1014040
 * (28 Nov, 04:48 UTC), until the bump to SDK 0.13.1 (admits up to 1014040). It comes back whenever Flop
 * upgrades past the pinned SDK.
 */
const runtimeMismatch = () => `Flop's ${NETWORK.label} network runs a newer chain version than this build of the app can talk to. Please wait for an app update.`;

/** Only one tab may act on the wallet: two would race on the same saved state. Fails CLOSED. */
function holdTabLock() {
  if (!window.isSecureContext || !navigator.locks?.request) return Promise.resolve(null);
  return new Promise((resolve) => {
    navigator.locks.request('flop-agent-app', { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(false); return undefined; }
      resolve(true);
      return new Promise(() => {}); // held until this tab closes
    });
  });
}

async function boot() {
  const lock = await holdTabLock();
  if (lock !== true) {
    root.replaceChildren(Object.assign(document.createElement('p'), {
      className: 'notice', id: lock === null ? 'insecure' : 'other-tab',
      textContent: lock === null
        ? 'This app only runs on a secure page (https:// or localhost) in a current browser, so it can stop two tabs from acting at once.'
        : 'This app is already open in another tab. Close that tab, then reload this one.',
    }));
    return;
  }
  await walletReady();
  // The SDK's requests to allowlisted miners go through this page's own relay (miners allow no CORS).
  installMinerFetch(NETWORK.miners, location.origin);

  let ctx = loadState(localStorage, Date.now());
  let clientPromise = null;
  const connectClient = () => {
    if (!clientPromise) clientPromise = flop.connect().catch((error) => { clientPromise = null; throw error; });
    return clientPromise;
  };

  /** @type {ReturnType<typeof mount>} */
  let ui;
  /** Which red banner is up. "Forget this device" clears only the storage one: it restarts saving. */
  let fatalKind = null;
  const showFatal = (kind, message) => {
    // The storage message stays while saving is refused (it says what to do); the network one
    // comes back on the first chain call after "Forget this device".
    if (kind === 'runtime' && fatalKind === 'storage') return;
    fatalKind = kind;
    ui.fatal(message, kind);
  };
  /** @param {import('./machine.js').Event} event */
  const dispatch = async (event) => {
    const prev = ctx.state;
    const result = transition(ctx, event, Date.now());
    if (result.ctx === ctx && result.effects.length === 0) return;
    ctx = result.ctx;
    ui.onStateChange(prev, ctx.state);
    ui.render(ctx);
    await runner.run(result.effects);
  };

  const runner = createEffectRunner({
    getCtx: () => ctx,
    dispatch,
    persist: (c) => saveState(localStorage, c),
    flop,
    connectClient,
    direct,
    // The spend journals behind every direct payment (IndexedDB; one spender per wallet via Web Locks).
    journals: {
      open: ({ genesis, owner }) => IdbSpendJournal.open({ idb: indexedDB, locks: navigator.locks, genesis, owner }),
      summary: ({ genesis, owner }) => journalSummary({ idb: indexedDB, genesis, owner }),
      wipe: (genesis) => wipeJournals(indexedDB, genesis),
    },
    registerStats: async (payload) => {
      const response = await fetch('api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!response.ok) throw new Error(`stats registration HTTP ${response.status}`);
    },
    store: localStorage,
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (id) => clearTimeout(id),
    // The screen is frozen exactly while the runner is stopped, whichever banner text is showing.
    onFatal: (error) => { ui.setStopped(true); showFatal('storage', `${error.message} Use a normal (not private) window with storage allowed.`); },
    onWiped: () => { ui.setStopped(false); if (fatalKind === 'storage') { fatalKind = null; ui.fatal(null); } },
    onBusy: (types) => ui.setBusy(types),
    onWarn: (what, error) => {
      const message = error instanceof Error ? error.message : String(error);
      // eslint-disable-next-line no-console
      console.warn(`[flop-agent-app] ${what}:`, message);
      // The SDK refuses a runtime it does not know (SPEC: "Flop upgraded its network"); name the network.
      if (/** @type {any} */ (error)?.code === 'RUNTIME_INCOMPATIBLE') showFatal('runtime', runtimeMismatch());
      else if (what === 'balance') ui.warn(`Can't reach Flop's chain right now (${message}). Retrying when you act.`);
    },
  });

  ui = mount(root, {
    dispatch,
    unlockFor: (pair) => runner.unlocked.set(pair),
    now: () => Date.now(),
    // "Forget this device" names payments whose recovery data only this browser holds.
    journalSummary: () => (ctx.wallet ? journalSummary({ idb: indexedDB, genesis: NETWORK.genesis, owner: ctx.wallet.address }) : Promise.resolve(null)),
  });

  // Read-only hook for the end-to-end driver, with every secret taken out (the keystore, the session
  // seed, retired keys' seeds): page scripts could read localStorage anyway, but no need to hand them out.
  /** @type {any} */ (window).__flopAgentApp = {
    getCtx: () => withoutSecrets(ctx),
    idle: () => runner.idle(),
  };

  const resumed = resume(ctx, Date.now());
  ctx = resumed.ctx;
  ui.render(ctx);
  await runner.run(resumed.effects);
  // The home page's "Start for free" opens /app#start: a first visit goes straight to "Make your
  // wallet". The mark is dropped from the address so "Back" and a reload show the app's own start page.
  const fromLink = startFromLink(ctx, location.hash);
  if (location.hash === '#start') history.replaceState(null, '', location.pathname + location.search);
  if (fromLink) await dispatch(fromLink);
  if (ctx.wallet) {
    connectClient().catch((error) => {
      // "Can't reach Flop's chain" would be a lie when the chain answered and only its runtime is too new.
      if (/** @type {any} */ (error)?.code === 'RUNTIME_INCOMPATIBLE') showFatal('runtime', runtimeMismatch());
      else ui.warn(`Can't reach Flop's chain yet: ${error.message}`);
    });
  }
}

boot().catch((error) => {
  root.replaceChildren(Object.assign(document.createElement('p'), { className: 'error fatal', textContent: `The app failed to start: ${error.message}` }));
});
