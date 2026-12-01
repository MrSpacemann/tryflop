// GET /api/stats?network= on Cloudflare Pages. The logic is src/api-core.js (shared with the Node server).
import { handleApi } from '../../src/cf-app.js';

/** @param {import('../../src/cf-app.js').PagesContext} context */
export const onRequest = (context) => handleApi(context, 'stats');
