// Bundles the browser code with esbuild: the app (src/main.js -> public/app.js) and the site's home page
// (src/home/main.js -> public/home.js).
//
// Why the stub plugin (the app only): @flop-labs/sdk (0.6.0 to 0.12.1) still imports Node-only
// modules at the top level (node:fs, node:child_process, perf_hooks, ...), used by
// miner-side helpers this app never calls. Each one resolves to an empty module so the
// bundle loads in a browser; any OTHER unresolvable import still fails the build.
// The home page imports no SDK and no Node module, so it gets neither the stubs nor the Buffer shim.
//
// It also stamps a content hash on every stylesheet and script the pages load (`home.css?v=<hash>`): the
// zone serves css/js with a four-hour cache whatever public/_headers asks for, so without a new URL a deploy
// reaches a returning visitor as new HTML pointing at the OLD stylesheet. The hash is written into the
// committed pages (deterministic, so an unchanged build leaves the tree clean); commit the pages with the
// change that moved the hash.
//
// Usage: node build.mjs                    both bundles, then the hashes
//        node build.mjs <entry> <outfile>  one bundle (an entry under src/home/ gets the home page's options)
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { DEFAULT_NETWORK, NETWORKS } from './src/config.js';
import { launchCopyRefusal } from './src/scoring.js';

const NODE_ONLY = /^(node:.*|perf_hooks)$/;

const nodeStubs = {
  name: 'node-stubs',
  setup(b) {
    b.onResolve({ filter: NODE_ONLY }, (args) => ({ path: args.path, namespace: 'node-stub' }));
    // CommonJS stub: named imports become undefined properties instead of build errors.
    b.onLoad({ filter: /.*/, namespace: 'node-stub' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
  },
};

/** @type {import('esbuild').BuildOptions} */
const common = { bundle: true, format: 'esm', platform: 'browser', target: ['es2022'], minify: true, sourcemap: true, legalComments: 'linked', metafile: true, logLevel: 'warning' };
/** @type {import('esbuild').BuildOptions} */
const appOptions = { ...common, define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' }, inject: ['src/shims/buffer.js'], plugins: [nodeStubs] };
/** @type {import('esbuild').BuildOptions} */
const homeOptions = { ...common };

/** @param {string} entry @param {string} outfile */
async function bundle(entry, outfile) {
  const home = entry.replace(/^\.\//, '').startsWith('src/home/');
  const result = await build({ ...(home ? homeOptions : appOptions), entryPoints: [entry], outfile });
  const bytes = Object.values(result.metafile.outputs).reduce((sum, o) => sum + o.bytes, 0);
  const code = readFileSync(outfile);
  const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
  console.log(`built ${outfile}: ${kb(code.length)} minified, ${kb(gzipSync(code, { level: 9 }).length)} gzip, ${kb(brotliCompressSync(code).length)} brotli (${(bytes / 1024 / 1024).toFixed(2)} MB with its source map)`);
}

/** Every page that loads a stylesheet or a script, and the ones this build can change. */
const PAGES = ['public/index.html', 'public/app.html', 'public/stats.html', 'public/404.html'];
/** What the pages load and this build owns the hash of: bundles, stylesheets, the 404's own sheet and the
 *  home page's pre-paint redirect script. */
const HASHED = ['app.js', 'home.js', 'home-boot.js', 'stats.js', 'home.css', 'styles.css'];

/** The first 12 hex of a file's sha256. */
function digest(/** @type {string} */ file) {
  try {
    return createHash('sha256').update(readFileSync(`public/${file}`)).digest('hex').slice(0, 12);
  } catch {
    return null; // a file this checkout does not have: leave its references alone
  }
}

/**
 * Rewrites `href="home.css"` / `src="home.js"` (and an existing `?v=…`) to the file's current hash, in every
 * page. Idempotent: the same content always writes the same URLs, so `git status` stays clean after an
 * unchanged build, and a changed stylesheet shows up as a one-line diff in the page that loads it.
 */
function stampAssetHashes() {
  /** @type {Map<string, string>} */
  const versions = new Map();
  for (const file of HASHED) {
    const version = digest(file);
    if (version !== null) versions.set(file, version); // a file this checkout lacks is left alone
  }
  for (const page of PAGES) {
    let html;
    try { html = readFileSync(page, 'utf8'); } catch { continue; } // 404.html may not exist in some checkouts
    const before = html;
    for (const [file, version] of versions) {
      const base = file.replace(/[.$]/g, '\\$&');
      // href="home.css" | src="home.css" | already versioned with ?v=…
      // `href="home.css"` or the 404's `href="/styles.css"`: the path may start at the site root.
      html = html.replace(new RegExp(`((?:href|src)="/?${base})(?:\\?v=[0-9a-f]+)?(")`, 'g'), `$1?v=${version}$2`);
    }
    if (html !== before) writeFileSync(page, html);
  }
  console.log(`hashed assets: ${[...versions].map(([f, v]) => `${f}?v=${v}`).join(', ')}`);
}

const [entry, outfile] = process.argv.slice(2);
if (entry) await bundle(entry, outfile ?? 'public/app.js');
else {
  // The full build is the one Cloudflare runs on every merge to main, so it is where the site refuses to
  // publish the testnet launch copy unless testnet is the default and lists a payable miner (src/scoring.js
  // launchCopyRefusal): the build fails, and Cloudflare keeps serving the last good deploy.
  // TRYFLOP_LAUNCH_PREVIEW=1 lets a local build through for checks and screenshots; nothing on Cloudflare
  // sets it.
  const refusal = launchCopyRefusal(readFileSync('public/index.html', 'utf8'), NETWORKS[DEFAULT_NETWORK]);
  if (refusal && process.env.TRYFLOP_LAUNCH_PREVIEW !== '1') {
    console.error(`build refused: ${refusal}`);
    process.exit(1);
  }
  if (refusal) console.warn(`launch preview build (TRYFLOP_LAUNCH_PREVIEW=1): ${refusal}`);
  await bundle('src/main.js', 'public/app.js');
  await bundle('src/home/main.js', 'public/home.js');
  stampAssetHashes();
}
