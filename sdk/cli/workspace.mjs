import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { usage } from './errors.mjs';

const home = os.homedir();
const root = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
  : process.platform === 'win32' ? process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : path.isAbsolute(process.env.XDG_CONFIG_HOME || '') ? process.env.XDG_CONFIG_HOME : path.join(home, '.config');
const dir = path.join(root, 'osuite', 'cli');
const file = path.join(dir, 'personal.json');
const lock = path.join(dir, 'personal.lock');
const unsafe = () => Object.assign(new Error('Personal configuration is unreadable or unsafe.'), {
  code: 'PERSONAL_CONFIG', exit: 3, hint: 'Check ownership and permissions of ' + dir, next: ['osuite auth login'],
});
const owned = stat => process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077));

function directory(create) {
  if (!path.isAbsolute(dir)) throw unsafe();
  if (create) fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || !owned(stat))) throw unsafe();
}

export function profile() {
  try {
    directory(false);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { defaults: {} };
    if (!stat.isFile() || stat.nlink !== 1 || !owned(stat)) throw unsafe();
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state.defaults || typeof state.defaults !== 'object' || Array.isArray(state.defaults)
        || (state.active !== undefined && !/^[a-f0-9-]{36}$/.test(state.active))) throw unsafe();
    return state;
  } catch { throw unsafe(); }
}

// Only non-secret metadata lives here. Persist the in-flight marker before
// submitting a rotating refresh, including across process or machine crashes.
export function persist({ active, defaults, refreshing }) {
  const tmp = file + '.' + randomUUID();
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ active, defaults, refreshing }) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    const parent = fs.openSync(dir, 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  }
}

// Use a unique owner file inside the lock. A competing stale-lock cleaner
// cannot unlink the next owner's file, even if the PID has been recycled.
export async function locked(fn) {
  directory(true);
  const owner = path.join(lock, process.pid + '-' + randomUUID());
  const deadline = Date.now() + 45000;
  while (true) {
    try { fs.mkdirSync(lock, { mode: 0o700 }); break; }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    try {
      if (!fs.lstatSync(lock).isDirectory()) throw unsafe();
      const [name] = fs.readdirSync(lock);
      if (/^\d+-[a-f0-9-]{36}$/.test(name)) {
        try { process.kill(Number(name.split('-')[0]), 0); }
        catch (err) {
          if (err.code === 'ESRCH') {
            fs.unlinkSync(path.join(lock, name));
            fs.rmdirSync(lock);
            continue;
          }
        }
      }
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (Date.now() > deadline) throw new Error('Personal session is busy. Check ' + lock);
    await pause(50);
  }
  fs.writeFileSync(owner, '', { flag: 'wx', mode: 0o600 });
  const release = () => { fs.unlinkSync(owner); fs.rmdirSync(lock); };
  process.once('exit', release);
  try { return await fn(profile()); }
  finally { process.removeListener('exit', release); release(); }
}

export const accountKey = ({ origin, userId }) => createHash('sha256').update(JSON.stringify([origin, userId])).digest('hex');
export function workspaceId(value) {
  if (!value || !/^[\w][\w.:-]{0,159}$/.test(value)) throw usage('Select a workspace ID with -w ID or osuite workspace use ID.');
  return value;
}

// Short-lived device requests and private confirmation links only. Session
// access and refresh tokens always go to the operating system store.
export function pending(key, value) {
  const filename = path.join(dir, 'pending-' + createHash('sha256').update(key).digest('hex'));
  directory(value !== undefined);
  if (value === null) {
    fs.rmSync(filename, { force: true });
    return;
  }
  if (value !== undefined) {
    // Requests live for minutes. Clear the ones nobody resumed.
    for (const name of fs.readdirSync(dir)) {
      const old = path.join(dir, name);
      if (/^pending-[a-f0-9]{64}$/.test(name) && Date.now() - fs.lstatSync(old).mtimeMs > 86400000) fs.rmSync(old, { force: true });
    }
    const fd = fs.openSync(filename, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return;
  }
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || !owned(stat) || stat.size > 8192) throw unsafe();
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw unsafe();
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch { throw unsafe(); }
  finally { fs.closeSync(fd); }
}
