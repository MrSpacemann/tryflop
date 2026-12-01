// GET /status.json on Cloudflare Pages: has Flop's testnet started scoring? The logic is src/scoring-status.js
// (shared with the Node server) and src/scoring-core.js.
import { handleStatus } from '../src/cf-app.js';

/** @param {import('../src/cf-app.js').PagesContext} context */
export const onRequest = (context) => handleStatus(context);
