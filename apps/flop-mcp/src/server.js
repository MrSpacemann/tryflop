// The MCP server over stdio (or a given transport, in tests). serveStdio may call the factory more than
// once per connection (a discarded discovery probe), so the factory only builds; the payer is shared.
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { buildServer } from './tools.js';

/**
 * @param {Pick<import('./payer.js').Payer, 'ask'|'status'|'result'|'settle'>} payer
 * @param {{ network: string, version: string, own?: boolean }} options
 * @param {import('@modelcontextprotocol/server').Transport} [transport]  default: this process's stdin/stdout
 */
export function serve(payer, options, transport) {
  return serveStdio(() => buildServer(payer, options), transport ? { transport } : {});
}
