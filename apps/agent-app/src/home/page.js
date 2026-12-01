// The home page's behaviour beyond its pictures: the status pill, the public numbers, the way back to a
// saved wallet, the two doors, copying a prompt, and sections that rise in as they scroll into view.
// Every word it shows is either in the HTML already or comes from the chain or the stats API as data,
// written with textContent; nothing here builds HTML from text.
import { flopFromPlanck, groupDigits, readAt } from './format.js';
import { heroLinks, savedWalletNetwork } from './saved-wallet.js';

const COPIED_MS = 2000;

/**
 * @param {{ doc: Document, win: Window & typeof globalThis, fetchImpl: typeof fetch, network: { name: string, label: string } }} deps
 * @returns {{ showHead(view: import('./chain-head.js').HeadView): void }}
 */
export function setupPage({ doc, win, fetchImpl, network }) {
  const byId = (/** @type {string} */ id) => doc.getElementById(id);
  const reduced = win.matchMedia('(prefers-reduced-motion: reduce)');

  // ── A returning visitor: one tap back to the wallet this browser already holds ──────────────────
  /** @type {Pick<Storage, 'getItem'>} */
  let storage = { getItem: () => null };
  try { storage = win.localStorage; } catch { /* storage blocked: treat as a first visit */ }
  const links = heroLinks(savedWalletNetwork(storage), network.name);
  const start = byId('start');
  const back = byId('back-to-wallet');
  if (links.back && start && back) {
    back.setAttribute('href', links.back);
    back.hidden = false;
    start.hidden = true;
  }
  // Every way into the app (data-app-link) leads where the hero's main button does: back to the default network's
  // wallet, to the plain address for a browser holding only another network's wallet (its first screen links that
  // wallet), or straight to "Make your wallet" (/app#start) on a first visit.
  for (const link of doc.querySelectorAll('[data-app-link]')) link.setAttribute('href', links.back ?? links.start);

  // ── The two doors ────────────────────────────────────────────────────────────────────────────
  const humanButton = byId('door-human');
  const agentButton = byId('door-agent');
  const humanPanel = byId('panel-human');
  const agentPanel = byId('panel-agent');
  const doorSwitch = doc.querySelector('#agents .switch');
  /** @param {'human'|'agent'} side */
  const select = (side) => {
    if (!humanButton || !agentButton || !humanPanel || !agentPanel) return;
    const agent = side === 'agent';
    humanButton.setAttribute('aria-pressed', String(!agent));
    agentButton.setAttribute('aria-pressed', String(agent));
    humanPanel.hidden = agent;
    agentPanel.hidden = !agent;
  };
  if (doorSwitch instanceof HTMLElement && humanButton && agentButton) {
    doorSwitch.hidden = false;
    // Agent first: that is the route this page sells, and the link box sits right above the tabs.
    select(win.location.hash === '#human' ? 'human' : 'agent');
    // Pressing the side already chosen changes nothing.
    humanButton.addEventListener('click', () => { if (humanButton.getAttribute('aria-pressed') !== 'true') select('human'); });
    agentButton.addEventListener('click', () => { if (agentButton.getAttribute('aria-pressed') !== 'true') select('agent'); });
    // Every click on a way to the agents' door opens that door, even when the address already says #agents.
    for (const link of doc.querySelectorAll('a.to-agents')) link.addEventListener('click', () => select('agent'));
  }

  // ── Copying a prompt: any button[data-copy] copies the text of the element it names ──────────────
  const status = byId('copy-status');
  /** @type {Map<Element, number>} */
  const restoring = new Map();
  const say = (/** @type {string} */ words) => {
    if (!status) return;
    // Cleared first, so the same words are read out again on a second press.
    status.textContent = '';
    win.setTimeout(() => { status.textContent = words; }, 50);
  };
  doc.addEventListener('click', async (event) => {
    const button = event.target instanceof Element ? event.target.closest('button[data-copy]') : null;
    if (!(button instanceof HTMLElement)) return;
    const source = byId(button.dataset.copy ?? '');
    if (!source) return;
    if (button.dataset.label === undefined) button.dataset.label = button.textContent ?? '';
    try {
      await win.navigator.clipboard.writeText(source.textContent ?? '');
      say('Copied the prompt.');
      button.textContent = 'Copied';
    } catch {
      const range = doc.createRange();
      range.selectNodeContents(source);
      const selection = win.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      say('This browser would not copy it. The prompt is selected: press Command-C or Ctrl+C.');
      button.textContent = 'Press Command-C or Ctrl+C';
    }
    win.clearTimeout(restoring.get(button));
    restoring.set(button, win.setTimeout(() => { button.textContent = button.dataset.label ?? ''; }, COPIED_MS));
  });

  // ── The public numbers: one read of the stats API, then left alone ───────────────────────────────
  // The section starts hidden (a launch-day "0 wallets" reads as "nobody uses this"), and a hidden section
  // never intersects, so an observer on it would wait for ever: the one read happens here instead, and the
  // section appears only when there are 50 wallets to show (`loadNumbers`).
  const section = byId('stats');
  const numbers = byId('numbers');
  const when = byId('numbers-when');
  if (section && numbers && when) {
    // The section's data-state: asked → shown, or link-only (also read by the page's checks).
    section.dataset.state = 'asking';
    loadNumbers(numbers, when).then((shown) => {
      section.hidden = !shown;
      section.dataset.state = shown ? 'shown' : 'link-only';
    });
  }

  /** @param {HTMLElement} grid @param {HTMLElement} line @returns {Promise<boolean>} whether numbers are shown */
  async function loadNumbers(grid, line) {
    try {
      const response = await fetchImpl('api/stats', { cache: 'no-store' });
      if (!response.ok) return false;
      const s = await response.json();
      const counts = [s?.wallets, s?.sessions, s?.activeSessions];
      if (s?.network !== network.name || !counts.every((n) => Number.isSafeInteger(n) && n >= 0)
        || typeof s.onChainSpentPlanck !== 'string' || !/^\d+$/.test(s.onChainSpentPlanck) || !Number.isFinite(s.updatedAt)) return false;
      // The section is for social proof, and a handful of wallets is not proof: below 50 the page shows no
      // section at all (the stats page keeps every number either way). The owner's threshold, 29 Nov 2026.
      if (s.wallets < 50) return false;
      const tile = (/** @type {string} */ name, /** @type {string} */ value) => {
        const box = doc.createElement('div');
        const dt = doc.createElement('dt');
        dt.textContent = name;
        const dd = doc.createElement('dd');
        dd.textContent = value;
        box.append(dt, dd);
        return box;
      };
      grid.replaceChildren(
        tile('Wallets', groupDigits(String(s.wallets))),
        tile('Spending limits', groupDigits(String(s.sessions))),
        tile('Active now', groupDigits(String(s.activeSessions))),
        tile('FLOP reserved for AI', flopFromPlanck(s.onChainSpentPlanck)),
      );
      line.textContent = `${network.label}, read from Flop's chain at ${readAt(s.updatedAt)}.`;
      grid.hidden = false;
      line.hidden = false;
      return true;
    } catch {
      // No numbers: the link to every wallet stays, and no number is shown that was not read.
      return false;
    }
  }

  // ── Reveals: sections rise in as they come into view, once ────────────────────────────────────
  const items = [...doc.querySelectorAll('[data-reveal]')];
  const show = (/** @type {Element} */ el) => el.classList.add('is-shown');
  if (reduced.matches || typeof win.IntersectionObserver !== 'function') {
    items.forEach(show);
  } else {
    // Whatever is on screen now is marked shown before the hidden starting state exists, so it never blinks.
    for (const el of items) {
      const box = el.getBoundingClientRect();
      if (box.height > 0 && box.top < win.innerHeight && box.bottom > 0) show(el);
    }
    doc.documentElement.classList.add('reveal-ready');
    const rising = new win.IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        show(entry.target);
        rising.unobserve(entry.target);
      }
    }, { rootMargin: '0px 0px -10% 0px' });
    for (const el of items) if (!el.classList.contains('is-shown')) rising.observe(el);
  }
  reduced.addEventListener('change', () => { if (reduced.matches) items.forEach(show); });

  // ── The status pill ───────────────────────────────────────────────────────────────────────────
  const pill = byId('status-pill');
  const pillText = byId('pill-text');
  // The pill names the default network from the start, whatever the HTML says before the script runs, so it
  // never names one network while the app opens another (also when the chain never answers).
  if (pillText) pillText.textContent = network.label;
  return {
    showHead(view) {
      if (!pill || !pillText) return;
      const live = view.fresh && view.block !== null;
      pillText.textContent = live ? `${network.label} · block ${groupDigits(String(view.block))}` : network.label;
      pill.classList.toggle('is-live', live);
    },
  };
}
