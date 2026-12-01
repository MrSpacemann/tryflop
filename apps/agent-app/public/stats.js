// Public stats page: no build step, no dependencies, text only (never HTML from the server).
const box = document.getElementById('stats');

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

/** Thousands separators for display only. */
const group = (text) => String(text).replace(/^(\d+)/, (w) => w.replace(/\B(?=(\d{3})+(?!\d))/g, ','));

/** Planck as FLOP, rounded down to 4 decimals (never more than the chain holds). */
function flop(planck) {
  const p = BigInt(planck);
  const whole = p / 10n ** 18n;
  const frac = ((p % 10n ** 18n) / 10n ** 14n).toString().padStart(4, '0').replace(/0+$/, '');
  return `${group(whole.toString())}${frac ? `.${frac}` : ''}`;
}

const at = (ms) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const tile = (label, value) => el('div', { class: 'card' }, el('p', { class: 'muted' }, label), el('p', { class: 'stat' }, value));
/** "testnet" → "Testnet": the network's name as the app writes it. */
const label = (name) => `${name.slice(0, 1).toUpperCase()}${name.slice(1)}`;

async function load() {
  try {
    // ?network= in the page address picks the network (the server's default when absent: testnet since 27 Nov
    // 2026). The badge and the link back to
    // the app (at /app) show only the name the server confirmed, never the address's own text: anyone can
    // send a link, so it could otherwise put any words on this page (security audit, 24 Nov 2026). The
    // brand link stays on the site's home page.
    const network = new URLSearchParams(location.search).get('network');
    const response = await fetch(network ? `api/stats?network=${encodeURIComponent(network)}` : 'api/stats', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const s = await response.json();
    // The server's own network name, never the page address's text (a link could carry anything; 2fcc331).
    // The badge always says which network these numbers are from; the link back is the plain app address
    // unless the page asked for a network.
    const badge = document.getElementById('network-badge');
    if (badge) badge.textContent = label(String(s.network));
    if (network) document.getElementById('back')?.setAttribute('href', `app?network=${encodeURIComponent(s.network)}`);
    const account = (a) => el('a', { href: `${s.explorer}/account/${encodeURIComponent(a)}`, target: '_blank', rel: 'noopener noreferrer', title: a },
      `${a.slice(0, 8)}…${a.slice(-6)}`, el('span', { class: 'sr-only' }, ' (opens a new tab)'));
    const shown = s.pairsShown ?? s.pairs.length;
    box.replaceChildren(
      el('div', { class: 'stats-grid' },
        tile('Wallets', group(s.wallets)),
        tile('Spending limits', group(s.sessions)),
        tile('Active now', group(s.activeSessions)),
        tile('FLOP reserved for AI', flop(s.onChainSpentPlanck))),
      el('p', { class: 'muted' }, `${label(s.network)}, read from Flop's chain at ${at(s.updatedAt)}. "Reserved" is what each wallet's capped limit has paid into AI payment channels from that wallet, one channel per batch of tasks. A channel the miner never settled is refunded to the wallet but still counts here.`),
      s.pairs.length
        ? el('div', { class: 'table-wrap' }, el('table', {},
          el('caption', {}, shown < s.sessions ? `The newest ${group(shown)} of ${group(s.sessions)} spending limits` : 'Every spending limit, newest first'),
          el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Wallet'), el('th', { scope: 'col' }, 'Spending key'), el('th', { scope: 'col' }, 'On Flop\'s chain'), el('th', { scope: 'col' }, 'Joined'))),
          el('tbody', {}, s.pairs.map((p) => el('tr', {},
            el('td', {}, account(p.owner)),
            el('td', {}, account(p.delegate)),
            el('td', {}, p.onChain ? `${p.onChain.active ? 'Active' : 'Ended'}, ${flop(p.onChain.spentPlanck)} FLOP reserved` : 'Not found'),
            el('td', {}, new Date(p.registeredAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })))))))
        : el('p', {}, 'No wallets yet. A wallet appears here after it sets a spending limit with this app.'));
  } catch (error) {
    box.replaceChildren(el('p', { class: 'error' }, `Couldn't load the stats (${error.message}). Reload the page to try again.`));
  } finally {
    box.setAttribute('aria-busy', 'false');
  }
}

load();
