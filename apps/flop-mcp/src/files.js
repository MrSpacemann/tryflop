// Private files and folders, like ~/.ssh: folders 0700, files 0600, no symbolic links, atomic writes. Node built-ins
// only, so the tryflop commands that run OUTSIDE the sandbox (setup, the scheduler's daily wrapper, uninstall) can use
// them without loading any third-party code (src/home.js re-exports them for the rest).
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';


/**
 * Windows has no POSIX permission bits: Node reports group and other as copies of the owner's (files 0o666, folders
 * 0o777), so a mode check would refuse every file there (review, 27 Nov). A Windows user profile's folders are
 * private to that user by its own access lists; the mode checks apply on macOS and Linux only.
 */
const POSIX_MODES = process.platform !== 'win32';

export class HomeError extends Error {
  /** @param {'NOT_PRIVATE'|'SYMLINK'|'BAD_SETTINGS'|'MISSING'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'HomeError';
    this.code = code;
  }
}

/** Create `dir` (0700) if needed; refuse a symbolic link or a folder others can read. @param {string} dir */
export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink()) throw new HomeError('SYMLINK', `${dir} is a symbolic link; flop-mcp keeps its data only in a real folder.`);
  if (!stat.isDirectory()) throw new HomeError('NOT_PRIVATE', `${dir} is not a folder.`);
  if (POSIX_MODES && stat.mode & 0o077) throw new HomeError('NOT_PRIVATE', `${dir} can be read by other users. Fix it with: chmod 700 '${dir}'`);
}

/** A regular file only this user can read. @param {string} file */
export function assertPrivateFile(file) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (/** @type {any} */ (error).code === 'ENOENT') throw new HomeError('MISSING', `${file} does not exist.`);
    throw error;
  }
  if (stat.isSymbolicLink()) throw new HomeError('SYMLINK', `${file} is a symbolic link; flop-mcp reads only a real file there.`);
  if (!stat.isFile()) throw new HomeError('NOT_PRIVATE', `${file} is not a file.`);
  if (POSIX_MODES && stat.mode & 0o077) throw new HomeError('NOT_PRIVATE', `${file} can be read by other users. Fix it with: chmod 600 '${file}'`);
}

/** Write a 0600 temporary file next to `file`, flushed to disk; returns its path. */
function writeTemp(file, text) {
  const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(temp);
    throw error;
  }
  closeSync(fd);
  return temp;
}

/** Flush a folder's entries (the rename or link inside it) to disk. @param {string} dir */
function syncDir(dir) {
  if (!POSIX_MODES) return; // Windows cannot open a folder to flush it; NTFS journals the rename itself
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replace `file` atomically: the old or the new content, never a partial file. @param {string} file @param {string} text */
export function writePrivateFile(file, text) {
  const temp = writeTemp(file, text);
  try {
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  syncDir(dirname(file));
}

/**
 * Create `file` only if it does not exist yet, atomically (a hard link fails when the name is taken).
 * @param {string} file @param {string} text @returns {boolean} false when the file already existed
 */
export function createPrivateFileOnce(file, text) {
  const temp = writeTemp(file, text);
  try {
    linkSync(temp, file);
    return true;
  } catch (error) {
    if (/** @type {any} */ (error).code === 'EEXIST') return false;
    throw error;
  } finally {
    unlinkSync(temp);
    syncDir(dirname(file));
  }
}

