// Runs under /usr/bin/sandbox-exec in test/sandbox.test.js and reports what the operating system allowed.
//   node --no-addons seatbelt-probe.mjs <data folder> <a path outside every allowed folder>
import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [dataHome, outside, localPort] = process.argv.slice(2);

/** @param {() => unknown} action */
const attempt = (action) => {
  try {
    action();
    return 'allowed';
  } catch (error) {
    return /** @type {any} */ (error).code ?? /** @type {any} */ (error).message;
  }
};
/** Connect to a local socket that is neither the user's nor DNS's. */
const socketResult = () => new Promise((resolve) => {
  const socket = connect('/private/var/run/syslog');
  socket.on('connect', () => { socket.destroy(); resolve('allowed'); });
  socket.on('error', (error) => resolve(/** @type {any} */ (error).code));
});

process.stdout.write(JSON.stringify({
  homeFile: attempt(() => readFileSync(join(homedir(), '.zshrc'))),
  appFile: attempt(() => readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)))),
  writeInHome: attempt(() => writeFileSync(join(dataHome, 'probe.txt'), 'x')),
  writeOutside: attempt(() => writeFileSync(outside, 'x')),
  writeInApp: attempt(() => writeFileSync(fileURLToPath(new URL('./probe-written.txt', import.meta.url)), 'x')),
  startProgram: attempt(() => execFileSync('/usr/bin/true', { stdio: 'ignore' })),
  nodeFolder: attempt(() => readdirSync(dirname(process.execPath))),
  nativeAddon: attempt(() => process.dlopen({ exports: {} }, join(dataHome, 'none.node'))),
  otherSocket: await socketResult(),
  dns: await lookup('rpc.devnet.flop.network').then(() => 'resolved', (error) => error.code),
  localhost: await new Promise((resolve) => {
    const socket = connect(Number(localPort), '127.0.0.1');
    socket.on('connect', () => { socket.destroy(); resolve('allowed'); });
    socket.on('error', (error) => resolve(/** @type {any} */ (error).code));
  }),
  listen: await new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => { server.close(); resolve('allowed'); });
    server.on('error', (error) => resolve(/** @type {any} */ (error).code));
  }),
}));
