import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectCredentialFile, readCredentialFile, writeCredentialFile } from '../../sdk/credentials.js';
import { loadRuntimeConfig } from '../../sdk/runtime/config.mjs';

const directories = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'osuite-atomic-test-'));
  directories.push(root);
  return root;
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  directories.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

describe('atomic credential helper', () => {
  it.skipIf(process.platform === 'win32')('keeps team-directory credentials owner-only and separates replacement projects', () => {
    const home = fixture();
    const parent = fixture();
    const root = path.join(parent, 'team');
    fs.mkdirSync(root);
    fs.chmodSync(root, 0o775);
    vi.stubEnv('HOME', home);
    const relative = '.codex/.env';
    expect(inspectCredentialFile(root, '.osuite/.env.migrate-mcp.json')).toMatchObject({ safe: true, exists: false });
    const { relativePath: stored } = writeCredentialFile(root, relative, 'OSUITE_API_KEY=fixture\n');
    expect(stored.startsWith(fs.realpathSync(home) + path.sep)).toBe(true);
    expect(fs.existsSync(path.join(root, relative))).toBe(false);
    expect(fs.statSync(stored).mode & 0o777).toBe(0o600);
    expect(loadRuntimeConfig({ host: 'codex', installDir: path.join(root, '.codex'), env: {} }).apiKey).toBe('fixture');
    fs.chmodSync(stored, 0o660);
    expect(() => readCredentialFile(root, relative)).toThrow(/0600/);
    expect(() => writeCredentialFile(root, relative, 'other')).toThrow(/0600/);
    fs.chmodSync(stored, 0o600);
    fs.renameSync(root, path.join(parent, 'old'));
    fs.mkdirSync(root);
    fs.chmodSync(root, 0o775);
    expect(readCredentialFile(root, relative)).toBeNull();
    fs.symlinkSync(path.dirname(stored), path.join(root, '.codex'));
    expect(() => readCredentialFile(root, relative)).toThrow(/symlink/);
  });

  it.skipIf(process.platform === 'win32')('finds no credentials in a folder of another user, and trusts none that lie there', () => {
    const root = fixture();
    const relative = '.osuite/.env';
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
    expect(readCredentialFile(root, relative)).toBeNull();
    expect(inspectCredentialFile(root, relative)).toMatchObject({ exists: false, safe: true });
    expect(() => writeCredentialFile(root, relative, 'OSUITE_API_KEY=fixture\n')).toThrow(/ownership/);
    fs.mkdirSync(path.join(root, '.osuite'));
    expect(readCredentialFile(root, relative)).toBeNull();
    fs.symlinkSync('/nonexistent', path.join(root, relative));
    expect(() => readCredentialFile(root, relative)).toThrow(/ownership/);
    fs.rmSync(path.join(root, relative));
    fs.writeFileSync(path.join(root, relative), 'OSUITE_API_KEY=fixture\n', { mode: 0o600 });
    expect(() => readCredentialFile(root, relative)).toThrow(/ownership/);
  });

  it('does not invoke repository-configured filesystem monitors while inspecting credentials', () => {
    const root = fixture();
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe', env: { PATH: process.env.PATH, HOME: root } });
    git('init', '-q');
    fs.writeFileSync(path.join(root, 'placeholder'), 'synthetic');
    git('add', 'placeholder');
    const monitor = path.join(root, '.git', 'synthetic-monitor');
    fs.writeFileSync(monitor, '#!/bin/sh\nprintf unsafe > git-monitor-ran\nprintf "token\\0"\n', { mode: 0o700 });
    git('config', 'core.fsmonitor', monitor);
    inspectCredentialFile(root, '.osuite/.env');
    expect(fs.existsSync(path.join(root, 'git-monitor-ran'))).toBe(false);
  });

  it('refuses a tracked case alias on case-insensitive filesystems', ({ skip }) => {
    const root = fixture();
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe', env: { PATH: process.env.PATH, HOME: root } });
    git('init', '-q');
    fs.mkdirSync(path.join(root, '.osuite'));
    const file = path.join(root, '.osuite', '.ENV');
    fs.writeFileSync(file, 'tracked-placeholder');
    if (!fs.existsSync(path.join(root, '.osuite', '.env'))) return skip();
    git('add', '.osuite/.ENV');
    expect(() => writeCredentialFile(root, '.osuite/.env', 'synthetic-new-key')).toThrow(/tracked/);
    expect(fs.readFileSync(file, 'utf8')).toBe('tracked-placeholder');
  });

  it('syncs new directory entries in their parent before reporting a durable write', () => {
    const root = fixture();
    const opened = new Map();
    const synced = [];
    const open = fs.openSync;
    const sync = fs.fsyncSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
      const fd = open(file, ...args);
      opened.set(fd, String(file));
      return fd;
    });
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) synced.push(opened.get(fd));
      return sync(fd);
    });
    writeCredentialFile(root, '.osuite/.env', 'synthetic-new-key');
    expect(synced).toContain(fs.realpathSync(root));
    expect(synced).toContain(path.join(fs.realpathSync(root), '.osuite'));
  });

  it('keeps the old credential unchanged if fsync fails before atomic replacement', () => {
    const root = fixture();
    writeCredentialFile(root, '.osuite/.env', 'synthetic-old-key');
    const file = path.join(root, '.osuite/.env');
    const before = fs.statSync(file);
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('synthetic fsync failure'); });
    expect(() => writeCredentialFile(root, '.osuite/.env', 'synthetic-new-key')).toThrow('synthetic fsync failure');
    expect(fs.readFileSync(file, 'utf8')).toBe('synthetic-old-key');
    expect(fs.statSync(file).ino).toBe(before.ino);
    expect(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('osuite-tmp'))).toEqual([]);
  });

  it('replaces an existing 0644 file atomically with 0600 instead of inheriting its permissions', () => {
    const root = fixture();
    writeCredentialFile(root, '.osuite/.env', 'synthetic-old-key');
    const file = path.join(root, '.osuite/.env');
    fs.chmodSync(file, 0o644);
    const before = fs.statSync(file);
    writeCredentialFile(root, '.osuite/.env', 'synthetic-new-key');
    expect(fs.statSync(file).ino).not.toBe(before.ino);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readCredentialFile(root, '.osuite/.env')).toBe('synthetic-new-key');
  });

  it('refuses hard-linked credentials and symlinked ignore files', () => {
    const root = fixture();
    fs.mkdirSync(path.join(root, '.osuite'));
    fs.writeFileSync(path.join(root, 'outside'), 'untouched');
    fs.linkSync(path.join(root, 'outside'), path.join(root, '.osuite/.env'));
    expect(() => writeCredentialFile(root, '.osuite/.env', 'new')).toThrow(/links/);
    fs.unlinkSync(path.join(root, '.osuite/.env'));
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, '.osuite/.gitignore'));
    expect(() => writeCredentialFile(root, '.osuite/.env', 'new')).toThrow(/symlink/);
    expect(fs.readFileSync(path.join(root, 'outside'), 'utf8')).toBe('untouched');
  });
});
