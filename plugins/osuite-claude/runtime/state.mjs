import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalJson, sha256 } from './protocol.mjs';

const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_STATE_CHECKS = 3;
// An update takes milliseconds. Coding agents call tools in parallel, so each
// hook waits for the others. A lock this old belongs to a process that was killed.
// Waiting stops the whole process: only a hook, which has nothing else to do, may.
const LOCK_WAIT_MS = 2000;
const ABANDONED_LOCK_MS = 10000;

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lockIdentity = lock => {
  try { const { ino, mtimeMs } = fs.lstatSync(lock); return `${ino}:${mtimeMs}`; } catch { return null; }
};

function clearAbandonedLock(lock) {
  const abandoned = file => {
    try { return Math.abs(Date.now() - fs.lstatSync(file).mtimeMs) > ABANDONED_LOCK_MS; } catch { return false; }
  };
  if (!abandoned(lock)) return;
  // One process clears it, and looks again while no other can.
  const claim = `${lock}.clear`;
  try { fs.mkdirSync(claim, { mode: 0o700 }); } catch {
    if (abandoned(claim)) try { fs.rmdirSync(claim); } catch { /* Another process was faster. */ }
    return;
  }
  try { if (abandoned(lock)) fs.rmdirSync(lock); } catch { /* It is gone, or it is not a lock. */ }
  finally { fs.rmdirSync(claim); }
}

function takeLock(lock, wait) {
  for (const deadline = Date.now() + LOCK_WAIT_MS; ;) {
    try { fs.mkdirSync(lock, { mode: 0o700 }); return lockIdentity(lock); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!wait || Date.now() > deadline) throw new Error('Runtime state is busy');
      clearAbandonedLock(lock);
      pause(3 + Math.random() * 12);
    }
  }
}

function checkedFile(filename) {
  for (let attempt = 0; attempt < MAX_STATE_CHECKS; attempt++) {
    try {
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe runtime state file');
      // Atomic replacement can detach the inode during inspection; check the new path, never trust the old one.
      if (stat.nlink === 0) continue;
      if (stat.nlink !== 1) throw new Error('Unsafe runtime state file');
      return stat;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  throw new Error('Runtime state changed during inspection');
}

export function createStateStore(config, { wait = false } = {}) {
  const root = path.resolve(config.stateDir || path.join(os.tmpdir(), `osuite-node-${process.getuid?.() ?? 'user'}`));
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Unsafe runtime state directory');
  if (process.getuid && (rootStat.uid !== process.getuid() || (rootStat.mode & 0o022))) {
    throw new Error('Runtime state directory is not owner-controlled');
  }
  const scope = sha256(canonicalJson({
    base_url: config.baseUrl || '', credential: sha256(config.apiKey || ''),
    agent_id: config.agentId || '', runtime_id: config.runtimeId || '', provider: config.provider || '',
  }));
  const filename = name => path.join(root, `osuite_${scope.slice(0, 24)}_${sha256(name)}.json`);
  const store = {
    path: filename,
    read(name) {
      const file = filename(name);
      for (let attempt = 0; attempt < MAX_STATE_CHECKS; attempt++) {
        if (!checkedFile(file)) return null;
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile()) throw new Error('Invalid runtime state file');
          if (stat.nlink === 0) continue;
          if (stat.nlink !== 1 || stat.size > MAX_STATE_BYTES) throw new Error('Invalid runtime state file');
          const text = fs.readFileSync(fd, 'utf8');
          try { return JSON.parse(text); } catch (error) {
            if (name.startsWith('session:') && error instanceof SyntaxError) return null;
            throw error;
          }
        } finally { fs.closeSync(fd); }
      }
      throw new Error('Runtime state changed during read');
    },
    write(name, value) {
      const file = filename(name);
      checkedFile(file);
      const bytes = JSON.stringify(value);
      if (Buffer.byteLength(bytes) > MAX_STATE_BYTES) throw new Error('Runtime state too large');
      const pending = path.join(root, `.osuite_pending_${randomUUID()}`);
      let fd;
      try {
        fd = fs.openSync(pending, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
        fs.writeFileSync(fd, bytes);
        // The probe only detects an already unwritable store. Posture and
        // receipt writes still fsync before replacement. A lost or torn session
        // marker is just a cache miss after a power failure. The server keeps
        // the binding that an operation marker repeats, and a torn one blocks.
        if (name !== 'posture-storage-probe' && !/^(session|operation):/.test(name)) fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        checkedFile(file);
        fs.renameSync(pending, file);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
        try { fs.unlinkSync(pending); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    },
    remove(name) {
      const file = filename(name);
      if (checkedFile(file)) fs.unlinkSync(file);
    },
    update(name, transform) {
      const lock = `${filename(name)}.lock`;
      const mine = takeLock(lock, wait);
      try {
        const next = transform(store.read(name));
        // The computer may have slept in between, and another process taken over.
        if (lockIdentity(lock) !== mine) throw new Error('Runtime state is busy');
        store.write(name, next);
        return next;
      } finally { if (lockIdentity(lock) === mine) fs.rmdirSync(lock); }
    },
  };
  return store;
}
