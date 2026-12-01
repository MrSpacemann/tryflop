// Injected by build.mjs: miner-side modules in @flop-labs/sdk (0.6.0 to 0.12.1)
// (compute-channel/hybrid*.js, lane-producer.js) call Node's global Buffer when they load,
// which browsers do not have. esbuild rewrites every free `Buffer` to this export.
export { Buffer } from 'buffer';
