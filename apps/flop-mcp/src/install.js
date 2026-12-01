// The copy of tryflop the scheduler and Claude Code start (SPEC.md "tryflop setup", COPY). `npx` runs the package from
// npm's cache, which npm may clean at any time, so setup copies this package and exactly its dependency closure to
// ~/.tryflop/app/<version>-<fingerprint>/node_modules/ — outside every folder the sandbox may write (code that could rewrite what runs
// next, outside the sandbox, would escape it). Run from a checkout (no node_modules folder around it), the checkout is
// used as it is. Node built-ins only: this runs outside the sandbox.
import { createHash } from 'node:crypto';
import { constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { dependencyDir } from './sandbox.js';

/** @param {string} dir */
const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

/**
 * Where Node finds package `name` for code in `fromDir` (its own node_modules, then each ancestor's that is not itself
 * a node_modules folder), never above `rootNm`'s parent.
 * @param {string} name @param {string} fromDir @param {string} rootNm @returns {string | null}
 */
function locate(name, fromDir, rootNm) {
  const stop = dirname(rootNm);
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (basename(dir) !== 'node_modules') {
      const candidate = join(dir, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
    }
    if (dir === stop || dirname(dir) === dir) return null;
  }
}

/**
 * Every package directory the package at `appDir` needs at run time (dependencies, optional and peer dependencies that
 * are installed), found the way Node resolves them, with `appDir` itself first.
 * @param {string} appDir @param {string} rootNm  the node_modules folder that holds appDir
 * @returns {string[]}
 */
export function dependencyClosure(appDir, rootNm) {
  const seen = new Set([appDir]);
  const queue = [appDir];
  while (queue.length) {
    const dir = /** @type {string} */ (queue.shift());
    const pkg = manifest(dir);
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})];
    for (const name of names) {
      const found = locate(name, dir, rootNm);
      if (!found) {
        if (Object.hasOwn(pkg.dependencies ?? {}, name)) throw new Error(`${pkg.name} needs ${name}, which is not installed next to it`);
        continue; // an optional or peer dependency that is not installed
      }
      if (!seen.has(found)) {
        seen.add(found);
        queue.push(found);
      }
    }
  }
  return [...seen];
}

/**
 * A fingerprint of the package's own files: its manifest, its pinned dependency tree (npm-shrinkwrap.json) and its code
 * (bin/, src/, and e2e/, whose sandbox smoke test `sandbox-check` loads at run time). Two builds with the same version number but other content (a dependency bumped, a fix) get different
 * fingerprints (merge review: SDK 0.13.1 arrived without a version change, and a copy keyed on the version alone kept
 * running 0.12.1).
 * @param {string} appDir
 */
export function packageFingerprint(appDir) {
  const hash = createHash('sha256');
  /** @param {string} rel */
  const walk = (rel) => {
    const abs = join(appDir, rel);
    if (statSync(abs).isDirectory()) {
      for (const entry of readdirSync(abs).sort()) walk(join(rel, entry));
      return;
    }
    hash.update(`${rel.split(sep).join('/')}\0`);
    hash.update(readFileSync(abs));
    hash.update('\0');
  };
  for (const rel of ['package.json', 'npm-shrinkwrap.json', 'bin', 'src', 'e2e']) if (existsSync(join(appDir, rel))) walk(rel);
  return hash.digest('hex').slice(0, 12);
}

/**
 * Copy the running package to `<appRoot>/<version>-<fingerprint>/` (once per content), or use the checkout it runs
 * from. A new build always gets a NEW folder and an existing one is never rewritten: a daily run may be running from
 * it (the scheduler is re-pointed afterwards, never during a run). Old copies go at uninstall.
 * @param {{ appDir: string, appRoot: string, version: string, name: string }} o
 * @returns {{ binPath: string, copied: boolean, dir: string }}
 */
export function installApp({ appDir, appRoot, version, name }) {
  const rootNm = dependencyDir(appDir);
  if (!rootNm) return { binPath: join(appDir, 'bin', 'tryflop.mjs'), copied: false, dir: appDir };
  const fingerprint = packageFingerprint(appDir);
  const target = join(appRoot, `${version}-${fingerprint}`);
  const rel = relative(rootNm, appDir);
  const binPath = join(target, 'node_modules', rel, 'bin', 'tryflop.mjs');
  if (existsSync(join(target, '.complete'))) return { binPath, copied: false, dir: target };
  // Made private before anything is copied in: cpSync creates folders with the default mode (group-writable under
  // Linux's usual umask 002), and the code copy must be writable by this user alone (push-gate review of 2875307).
  mkdirSync(appRoot, { recursive: true, mode: 0o700 });
  const temp = `${target}.tmp-${process.pid}`;
  rmSync(temp, { recursive: true, force: true });
  // Only the top of each nested tree is copied: a package's own node_modules travels with it.
  const dirs = dependencyClosure(appDir, rootNm).filter((dir, _i, all) => !all.some((other) => other !== dir && dir.startsWith(other + sep)));
  // A clone where the file system can (APFS on a Mac: no extra disk space), a plain copy elsewhere (~255 MB).
  for (const dir of dirs) cpSync(dir, join(temp, 'node_modules', relative(rootNm, dir)), { recursive: true, dereference: false, mode: constants.COPYFILE_FICLONE });
  writeFileSync(join(temp, '.complete'), `${name}@${version} ${fingerprint}\n`);
  rmSync(target, { recursive: true, force: true });
  renameSync(temp, target);
  return { binPath, copied: true, dir: target };
}
