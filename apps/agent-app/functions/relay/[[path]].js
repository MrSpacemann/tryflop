// /relay/<miner id>/session/<name> on Cloudflare Pages: the page's signed requests to allowlisted
// miners, passed on unread (miners send no CORS headers). Rules: src/relay-core.js; handler: src/relay-fetch.js.
import { handleRelay } from '../../src/cf-app.js';

/** @param {import('../../src/cf-app.js').PagesContext} context */
export const onRequest = (context) => handleRelay(context);
