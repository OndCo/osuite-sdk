import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const CREDENTIAL_PATHS = ['.codex/.env', '.claude/.env', '.cursor/.env', '.osuite/.env'];
const POSIX = process.platform !== 'win32';
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function metadata(file) {
  try { return fs.lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function sameFile(a, b) {
  return !a && !b || Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs);
}

function owned(stat) {
  return !POSIX || typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function credentialPathError(code, message) {
  return Object.assign(new Error(message), { code });
}

function projectPath(root, relativePath) {
  const absolute = path.resolve(root, relativePath);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw credentialPathError('CREDENTIAL_PATH_UNSAFE', 'Credential path must stay inside the project.');
  }
  return relative;
}

function checkDirectory(directory, { create = false, privateMode = false, allowGroupWrite = false } = {}) {
  let stat = metadata(directory);
  if (!stat && create) {
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
      syncDirectory(path.dirname(directory));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    stat = metadata(directory);
  }
  if (!stat) return null;
  if (!stat.isDirectory()) throw credentialPathError('CREDENTIAL_PATH_UNSAFE', `Expected a real directory (no symlinks): ${directory}`);
  if (!owned(stat) || POSIX && (stat.mode & (allowGroupWrite ? 0o002 : 0o022))) {
    throw credentialPathError('CREDENTIAL_PATH_UNSAFE', `Unsafe credential directory ownership or write permissions: ${directory}. Use a user-owned workspace and remove write access for others from credential storage.`);
  }
  if (POSIX && privateMode && (stat.mode & 0o777) !== 0o700) {
    throw credentialPathError('CREDENTIAL_PATH_UNSAFE', `Private credential directory must have mode 0700: ${directory}`);
  }
  return stat;
}

function sharedProjectRoot(root, stat, relative, create) {
  // A group-writable parent can rename even a 0700 child. Keep the secrets in
  // a different, user-controlled tree and bind that slot to this project inode.
  let current = root;
  for (const part of relative.split(path.sep).slice(0, -1)) {
    current = path.join(current, part);
    if (!checkDirectory(current, { allowGroupWrite: true })) break;
  }
  if (metadata(path.join(root, relative))) {
    throw credentialPathError('CREDENTIAL_PATH_UNSAFE', `Existing credential path in a group-writable project: ${relative}. Secure the project directory before inspecting the file, or remove it and reconnect to rotate the credentials.`);
  }
  if (!/^\.(?:codex|claude|cursor|osuite)\//.test(relative.split(path.sep).join('/'))) {
    if (create) throw credentialPathError('CREDENTIAL_PATH_UNSAFE', 'Use osuite connect to save credentials in private storage for this team project.');
    return null;
  }
  const home = fs.realpathSync(os.homedir());
  checkDirectory(home);
  for (let parent = path.dirname(home); parent !== home; parent = path.dirname(parent)) {
    const ancestor = metadata(parent);
    const trustedSticky = ancestor?.uid === 0 && (ancestor.mode & 0o1000);
    if (!ancestor?.isDirectory() || (!owned(ancestor) && ancestor.uid !== 0) || (ancestor.mode & 0o022) && !trustedSticky) {
      throw credentialPathError('CREDENTIAL_PATH_UNSAFE', `Private credential storage requires a protected home directory: ${home}`);
    }
    if (parent === path.dirname(parent)) break;
  }
  const storage = path.join(home, '.osuite-project-credentials');
  const identity = crypto.createHash('sha256').update(JSON.stringify([root, stat.dev, stat.ino])).digest('hex');
  const privateRoot = path.join(storage, identity);
  if (!checkDirectory(storage, { create, privateMode: true }) || !checkDirectory(privateRoot, { create, privateMode: true })) return null;
  return privateRoot;
}

function safePath(projectRoot, relativePath, { create = false } = {}) {
  const project = fs.realpathSync(projectRoot);
  const relative = projectPath(project, relativePath);
  const logicalPath = relative.split(path.sep).join('/');
  // A hardened container runs in a folder that root owns. Without a file there,
  // nothing is read, and the credentials come from the environment.
  if (!create && !owned(metadata(project)) && !metadata(path.join(project, relative))) {
    return { project, relativePath: logicalPath, stat: null };
  }
  const projectStat = checkDirectory(project, { allowGroupWrite: true });
  const shared = POSIX && (projectStat.mode & 0o020) !== 0;
  const root = shared ? sharedProjectRoot(project, projectStat, relative, create) : project;
  if (!root) return { project, relativePath: logicalPath, stat: null };
  const absolute = path.join(root, relative);
  let directory = root;
  for (const part of relative.split(path.sep).slice(0, -1)) {
    directory = path.join(directory, part);
    if (!checkDirectory(directory, { create, privateMode: shared })) break;
  }
  const stat = metadata(absolute);
  if (stat?.isSymbolicLink()) throw credentialPathError('CREDENTIAL_PATH_UNSAFE', `Refusing a symlinked credential file: ${logicalPath}`);
  if (stat && (!stat.isFile() || stat.nlink !== 1 || !owned(stat))) {
    throw credentialPathError('CREDENTIAL_PATH_UNSAFE', `Unsafe credential file type, links, or ownership: ${logicalPath}`);
  }
  return { root, project, absolute, relativePath: logicalPath, stat };
}

function runGit(cwd, args) {
  // Inherited GIT_DIR/INDEX_FILE must not hide a tracked project credential.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  // Metadata inspection must not execute repository-configured fsmonitor commands.
  return spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
    encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function repositoryRoots(root, absolute) {
  const roots = new Set();
  let current = root;
  for (const part of ['', ...path.relative(root, path.dirname(absolute)).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    if (!metadata(current)) continue;
    const result = runGit(current, ['rev-parse', '--show-toplevel']);
    if (result.error) throw new Error('Git is required to check whether the credential path is tracked.');
    if (result.status === 0) roots.add(result.stdout.trim());
    else if (!result.stderr.includes('not a git repository')) throw new Error('Unable to verify Git credential protection.');
  }
  return [...roots];
}

function isTracked(root, absolute) {
  return repositoryRoots(root, absolute).some((repository) => {
    // A tracked .ENV aliases .env on common macOS/Windows filesystems.
    const result = runGit(repository, ['ls-files', '--error-unmatch', '--', `:(icase,literal)${path.relative(repository, absolute)}`]);
    if (result.status !== 0 && result.status !== 1) throw new Error('Unable to inspect the Git index for credentials.');
    return result.status === 0;
  });
}

function assertUntracked(target) {
  if (isTracked(target.root, target.absolute)) throw new Error('Refusing to write credentials to a tracked path. Remove it from Git and rotate any exposed credentials first.');
}

function syncDirectory(directory) {
  if (!POSIX) return;
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicWrite(target, body, mode, { credential = false } = {}) {
  const temporary = `${target.absolute}.osuite-tmp-${crypto.randomBytes(12).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
    if (POSIX) fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, body, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const latest = safePath(target.project, target.relativePath);
    if (latest.absolute !== target.absolute || !sameFile(target.stat, latest.stat)) throw new Error('Credential destination changed during the write; refusing to replace it.');
    if (credential) assertUntracked(latest);
    fs.renameSync(temporary, target.absolute);
    syncDirectory(path.dirname(target.absolute));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function protectIgnore(target) {
  const directory = path.dirname(target.absolute);
  const ignorePath = path.join(path.dirname(target.relativePath), '.gitignore');
  const ignore = safePath(target.root, ignorePath);
  const body = ignore.stat ? fs.readFileSync(ignore.absolute, 'utf8') : '';
  const name = path.basename(target.absolute);
  // A rule in the credential's own directory works in monorepos and nested repos.
  const rules = [`/${name}`, `/${name}.osuite-tmp-*`];
  const missing = rules.filter((rule) => !body.split(/\r?\n/).includes(rule));
  if (missing.length) {
    atomicWrite(ignore, `${body}${body && !body.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`, ignore.stat ? ignore.stat.mode & 0o777 : 0o644);
  }
  if (repositoryRoots(target.root, target.absolute).length) {
    const result = runGit(directory, ['check-ignore', '--no-index', '--', target.absolute]);
    if (result.status !== 0) throw new Error('Credential path is not ignored by Git; check conflicting ignore rules.');
  }
}

export function inspectCredentialFile(projectRoot, relativePath) {
  const result = { relativePath, exists: false, safe: false, problems: [], mode: null, storagePath: relativePath };
  try {
    const target = safePath(projectRoot, relativePath);
    result.storagePath = target.root && target.root !== target.project ? target.absolute : relativePath;
    result.exists = Boolean(target.stat);
    if (target.stat) {
      result.mode = POSIX ? (target.stat.mode & 0o7777).toString(8).padStart(4, '0') : null;
      if (POSIX && (target.stat.mode & 0o7777) !== 0o600) result.problems.push(`unsafe mode ${result.mode}; expected 0600. Set mode 0600 and rotate if the credential was exposed`);
    }
    if (target.absolute && isTracked(target.root, target.absolute)) result.problems.push('tracked by Git');
    if (target.stat) {
      const roots = repositoryRoots(target.root, target.absolute);
      if (roots.length && runGit(path.dirname(target.absolute), ['check-ignore', '--no-index', '--', target.absolute]).status !== 0) result.problems.push('not ignored by Git');
    }
    result.safe = result.problems.length === 0;
  } catch (error) {
    result.problems.push(error.message);
  }
  return result;
}

export function prepareCredentialFile(projectRoot, relativePath) {
  let target = safePath(projectRoot, relativePath);
  if (target.absolute) assertUntracked(target);
  target = safePath(projectRoot, relativePath, { create: true });
  assertUntracked(target);
  if (target.stat && POSIX && (target.stat.mode & 0o022)) {
    throw credentialPathError('CREDENTIAL_FILE_PERMISSIONS', 'Credential file is writable by others: set mode 0600 and rotate the credential.');
  }
  protectIgnore(target);
  return target;
}

export function writeCredentialFile(projectRoot, relativePath, body, options = {}) {
  const target = prepareCredentialFile(projectRoot, relativePath);
  // Interactive callers must not adopt a newer operator edit at this handoff.
  if (Object.hasOwn(options, 'expectedStat') && !sameFile(options.expectedStat, target.stat)) {
    throw new Error('Credential destination changed since it was read; refusing to replace it.');
  }
  atomicWrite(target, String(body), 0o600, { credential: true });
  return { relativePath: target.root === target.project ? target.relativePath : target.absolute, status: 'written' };
}

function assertPrivateFile(stat) {
  if (stat && POSIX && (stat.mode & 0o7777) !== 0o600) {
    throw credentialPathError('CREDENTIAL_FILE_PERMISSIONS', 'Unsafe credential file mode: set mode 0600 and rotate if the credential was exposed.');
  }
}

export function readCredentialFile(projectRoot, relativePath, { maxBytes = Infinity, checkGit = true } = {}) {
  const target = safePath(projectRoot, relativePath);
  if (!target.stat) return null;
  assertPrivateFile(target.stat);
  if (checkGit) {
    const inspection = inspectCredentialFile(projectRoot, relativePath);
    if (!inspection.safe) throw credentialPathError('CREDENTIAL_FILE_UNSAFE', `Unsafe credential file: ${relativePath} (${inspection.problems.join('; ')}).`);
  }
  const fd = fs.openSync(target.absolute, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!sameFile(target.stat, stat)) throw credentialPathError('CREDENTIAL_FILE_CHANGED', 'Credential changed before reading.');
    if (stat.size > maxBytes) throw credentialPathError('INVALID_CREDENTIAL_FILE', 'Credential exceeds the maximum file size.');
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

export function removeCredentialFile(projectRoot, relativePath) {
  const target = safePath(projectRoot, relativePath);
  if (!target.stat) return;
  assertUntracked(target);
  fs.unlinkSync(target.absolute);
  syncDirectory(path.dirname(target.absolute));
}

export function acquireCredentialLock(projectRoot, relativePath) {
  prepareCredentialFile(projectRoot, relativePath);
  const lockPath = `${relativePath}.connect.lock`;
  let target = prepareCredentialFile(projectRoot, lockPath);
  if (target.stat) {
    let lock;
    try { lock = JSON.parse(readCredentialFile(projectRoot, lockPath)); } catch {
      throw new Error('Unsafe or unreadable credential lock; inspect its metadata before reconnecting.');
    }
    if (!Number.isSafeInteger(lock?.pid) || lock.pid < 1) throw new Error('Invalid credential lock.');
    let running = true;
    try { process.kill(lock.pid, 0); } catch (error) { if (error.code === 'ESRCH') running = false; }
    if (running) throw new Error('Another connect process owns this credential file. Wait for it to finish.');
    const latest = safePath(projectRoot, lockPath);
    if (!sameFile(target.stat, latest.stat)) throw new Error('Credential lock changed during recovery.');
    removeCredentialFile(projectRoot, lockPath);
    target = prepareCredentialFile(projectRoot, lockPath);
  }
  let fd;
  let lockStat;
  try {
    fd = fs.openSync(target.absolute, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    if (POSIX) fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid })}\n`, 'utf8');
    fs.fsyncSync(fd);
    lockStat = fs.fstatSync(fd);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another connect process owns this credential file.');
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  syncDirectory(path.dirname(target.absolute));
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    const latest = safePath(projectRoot, lockPath);
    if (sameFile(lockStat, latest.stat)) removeCredentialFile(projectRoot, lockPath);
  };
  process.once('exit', release);
  return release;
}
