// Security headers for every response: the Node server (server.mjs), the Cloudflare functions
// (src/api-core.js, src/relay-fetch.js) and Cloudflare's static files (public/_headers, kept equal to
// this by test/csp.test.js). Every page also carries a CSP in its own meta tag (index.html, the home
// page; app.html; stats.html; 404.html) and test/csp.test.js pins each one, analytics entry included.
import { connectSources } from './config.js';

/**
 * Cloudflare's Web Analytics beacon host. When Web Analytics is switched on for the Pages project
 * (Workers & Pages > flop-agent-app > Metrics > Enable), Cloudflare injects its own
 * `<script defer src='.../beacon.min.js' data-cf-beacon='{"token": …}'>` (a classic deferred script, as
 * served on 24 Nov 2026 — Cloudflare's FAQ describes it differently) into every page it serves. The CSP is what
 * decides whether that injected script may run: with `script-src 'self'` alone the browser blocks it,
 * nothing is logged anywhere the owner can see, and the counter reads zero — so the host is allowed
 * here, in public/_headers and in each page's meta tag.
 *
 * The path-scoped form is used, as Cloudflare's own docs recommend, so the entry allows that one asset
 * rather than any file on their host. Their docs also warn that a query string (their tag-manager form
 * uses `?token=…`) must then be repeated in the source expression, which would make this brittle; that
 * warning is not what a browser does — measured in Chrome 24 Nov 2026: the path-scoped entry still
 * matches `…/beacon.min.js?token=abc` and still refuses `…/other.js`, and MDN documents the query string
 * as ignored when matching a path. `node e2e/drive.mjs smoke` additionally probes the URL Cloudflare
 * actually injected once the beacon is live, so a run against the deployed site fails on a change of path
 * at their end instead of silently blocking the beacon (locally only the expected URL can be tested).
 */
export const ANALYTICS_SCRIPT_SRC = 'https://static.cloudflareinsights.com/beacon.min.js';

/**
 * Where Cloudflare's beacon SENDS its data. Cloudflare's FAQ says automatic injection posts to the
 * same domain (`/cdn-cgi/rum`), which would need no extra entry; measured on the deployed site
 * 24 Nov 2026, it posts to `https://cloudflareinsights.com/cdn-cgi/rum` instead, and with
 * `connect-src` naming only this app's own hosts the browser refused every hit — the script loaded,
 * the console said "Connecting to … violates … connect-src", and the counter read zero anyway.
 * The bare host, not the path, so a change of endpoint their end cannot silently mute it again.
 */
export const ANALYTICS_CONNECT_SRC = 'https://cloudflareinsights.com';

export const CSP = [
  "default-src 'self'",
  `script-src 'self' 'wasm-unsafe-eval' ${ANALYTICS_SCRIPT_SRC}`,
  `connect-src 'self' ${connectSources().join(' ')} ${ANALYTICS_CONNECT_SRC}`,
  "img-src 'self' data:",
  "style-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000',
});
