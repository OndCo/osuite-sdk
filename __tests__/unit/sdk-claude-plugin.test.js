import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildNodeRuntimeBootstrap } from '../../sdk/projectHooks.js';
import { machineBundle } from '../../sdk/machineSetup.mjs';
import { studio } from './sdk-claude-studio.mjs';

const root = resolve('plugins/osuite-claude');
const read = file => readFileSync(join(root, file), 'utf8');
const hooks = () => JSON.parse(read('hooks/hooks.json')).hooks;
const template = folder => buildNodeRuntimeBootstrap('claude', {}, { projectRoot: folder, machine: {} }).registration;
const connect = 'connect.mjs';
const credential = '.osuite/claude-plugin/connection.json';
const developer = { OSUITE_API_KEY: 'other-key', OSUITE_BASE_URL: 'http://127.0.0.1:9', OSUITE_HOOK_MODE: 'observe' };
const legacy = { DASHCLAW_API_KEY: 'old-key', DASHCLAW_BASE_URL: 'http://127.0.0.1:9', DASHCLAW_HOOK_MODE: 'observe' };
const argument = /^\$\{CLAUDE_PLUGIN_ROOT\}\/([\w-]+\.mjs)$/;
const script = event => event === connect ? connect : argument.exec(hooks()[event][0].hooks[0].args[0])[1];
let home, cwd, log, env;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'osuite plugin '));
  cwd = join(home, 'work');
  mkdirSync(cwd);
  log = join(home, 'calls');
  env = { HOME: home, USERPROFILE: home, TMPDIR: home, PATH: process.env.PATH, CLAUDE_PROJECT_DIR: cwd, CLAUDE_PLUGIN_ROOT: root };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function put(path, data, mode = 0o600) {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode });
}
const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const input = (event, extra) => JSON.stringify({ hook_event_name: event, cwd, session_id: 's1', source: 'startup',
  tool_use_id: 'toolu_1', tool_name: 'Bash', tool_input: { command: 'pwd' }, ...extra });

function run(event, extra = {}, data = {}) {
  const args = ['--import', resolve('__tests__/unit/sdk-claude-studio.mjs')];
  const result = spawnSync(process.execPath, [...args, join(root, script(event))], { cwd, timeout: 10000, encoding: 'utf8',
    env: { ...env, STUDIO_LOG: log, DECISION: 'allow', ...extra }, input: input(event, data) });
  if (result.error) throw result.error;
  return { code: result.status, text: result.stdout + result.stderr };
}

function pair(settings) {
  expect(run(connect).code).toBe(0);
  if (settings) put(credential, { ...JSON.parse(readFileSync(join(home, credential))), ...settings });
}

it('explains one-step installation, pairing, sensitive data and disconnection in 450 words', () => {
  const docs = read('README.md');
  expect(docs.split(/\s+/).length).toBeGreaterThan(40);
  expect(docs.trim().split(/\s+/).length).toBeLessThanOrEqual(450);
  expect(docs).toContain('https://ond.cc/privacy');
  expect(docs).toMatch(/uninstall/i);
  expect(docs).toContain('/plugin install osuite --marketplace OndCo/osuite-sdk');
  expect(docs).toContain('/osuite:connect');
  for (const detail of [/payment codes/i, /search terms/i, /home directory/i, /MCP arguments/i, /full input/i,
    /hashes/i, /raw tool output/i, /transcripts/i, /disconnect/i]) expect(docs).toMatch(detail);
});

it('documents no shell credentials for setup or disconnection', () => {
  expect(read('README.md') + read('commands/connect.md')).not.toMatch(/OSUITE_|DASHCLAW_|environment/i);
});

it('ships a self-contained, readable and credential-free plugin', () => {
  const manifest = JSON.parse(read('.claude-plugin/plugin.json'));
  expect(manifest).toMatchObject({ name: 'osuite', version: '1.1.0', license: 'MIT',
    author: { name: 'Ond Holdings Inc.', email: 'support@osuite.ai' }, description: expect.any(String) });
  expect(manifest).not.toHaveProperty('hooks');
  expect(manifest.privacyPolicyUrl).toBe('https://ond.cc/privacy');
  expect(manifest.network.hosts).toContain('studio.osuite.ai');
  expect(read('LICENSE')).toBe(readFileSync('sdk/LICENSE', 'utf8'));
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    expect(entry.isFile()).toBe(true);
    const path = join(entry.parentPath, entry.name);
    const bytes = readFileSync(path);
    expect(bytes.length).toBeLessThan(256 * 1024);
    expect(bytes.toString('latin1')).not.toMatch(/-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----|(?:sk-|ghp_|AKIA|oss_live_|nd_im_)\w{12,}/);
    if (path === join(root, '.claude-plugin/icon.png')) {
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      continue;
    }
    expect(entry.name).toMatch(/^(?:[\w-]+\.(?:mjs|json|md)|LICENSE)$/);
    expect(entry.name).not.toMatch(/^(?:package|package-lock)\.json$/);
    const source = new TextDecoder('utf8', { fatal: true }).decode(bytes);
    expect(source.split('\n').every(line => line.length < 4000)).toBe(true);
    expect(source).not.toContain('\0');
    if (!entry.parentPath.startsWith(join(root, 'runtime'))) expect(source).not.toMatch(/\b(npx|uvx|bunx|pipx|npm i(?:nstall)?|curl|brew)\b/);
  }
});

it('uses plain front matter and a single user-only pairing command', () => {
  const doc = read('commands/connect.md'), skill = read('skills/osuite/SKILL.md');
  for (const file of [doc, skill]) {
    expect(file).toMatch(/^---\ndescription: [A-Za-z][^:\n#]+\n(?:[\w-]+: (?:false|true)\n)*---\n/);
    expect(file).not.toMatch(/allowed-tools|!\x60|\$\(|\.\.\//);
  }
  expect(doc).toContain('disable-model-invocation: true');
  expect(doc.split('\n').filter(line => line.includes('$'))).toEqual(['node "${CLAUDE_PLUGIN_ROOT}/connect.mjs"']);
  expect(skill).toContain('user-invocable: false');
  expect(skill).toMatch(/unconfirmed/i);
});

it('matches all setup events, matchers, timeouts and failure settings', () => {
  const actual = hooks(), expected = template(home).hooks;
  for (const [event, groups] of Object.entries(actual)) {
    // Started without a shell, so a folder with spaces or a missing sh cannot change the call.
    const { args, ...handler } = groups[0].hooks[0];
    expect(handler.command).toBe('node');
    expect(args).toEqual([expect.stringMatching(argument)]);
    const name = event === 'PostToolUseFailure' ? 'PostToolUse' : event;
    expect(read(script(event))).toBe(`import { handle } from './handle.mjs';\nawait handle('${name}');\n`);
    groups[0].hooks[0] = { ...handler, command: expected[event][0].hooks[0].command };
  }
  expect(actual).toEqual(expected);
});

it('copies only the imported SDK sources byte for byte', async () => {
  const { sources } = await import('../../scripts/build-claude-plugin.mjs');
  const copied = readdirSync(join(root, 'runtime'), { recursive: true }).filter(name => name.endsWith('.mjs')).map(name => 'runtime/' + name);
  expect([...copied, 'cli/deviceConnect.mjs'].sort()).toEqual([...sources].sort());
  for (const name of sources) expect(readFileSync(join(root, name)).equals(readFileSync(join('sdk', name))), name).toBe(true);
});

it('does nothing before pairing except a single new-session notice', () => {
  for (const event of Object.keys(hooks())) {
    const result = run(event);
    expect(result.code).toBe(0);
    if (event === 'SessionStart') expect(JSON.parse(result.text).systemMessage).toContain('/osuite:connect');
    else expect(result.text.trim()).toMatch(/^(?:\{\})?$/);
  }
  for (const source of ['compact', 'resume', 'clear']) expect(run('SessionStart', {}, { source }).text).not.toMatch(/connect/);
  expect(readdirSync(home, { recursive: true })).toEqual(['work']);
});

it.each([{ OSUITE_API_KEY: 'partial' }, developer, legacy, { DASHCLAW_PRIVATE_KEY_BASE64: 'partial' }])('ignores SDK settings before pairing (%j)', extra => {
  expect(run('PreToolUse', extra)).toEqual({ code: 0, text: '' });
  expect(run('SessionStart', extra).text).toContain('/osuite:connect');
  expect(readdirSync(home)).toEqual(['work']);
  expect(run(connect, extra).text).toContain('Connected.');
  expect(calls().map(item => item.url.split('/').pop())).toEqual(['start', 'poll', 'ack']);
});

it('isolates the paired runtime from shell credentials, modes and launcher variables', () => {
  pair();
  const extra = { ...developer, ...legacy, OSUITE_AGENT_PID: '2147483647', OSUITE_HOOK_LATE_MS: '60000' };
  expect(run('PreToolUse', extra).code).toBe(0);
  expect(run('PreToolUse', { ...extra, DECISION: 'block' }, { tool_use_id: 'toolu_2' }))
    .toMatchObject({ code: 2, text: expect.stringContaining('policy_block') });
  expect(calls().every(item => new URL(item.url).origin === 'https://studio.osuite.ai')).toBe(true);
  expect(calls().some(item => item.body?._signature)).toBe(true);
});

it.each(['offline', 'guard-offline'])('requires Studio even with an availability fallback (%s)', DECISION => {
  pair({ OSUITE_HOOK_MODE: 'observe', OSUITE_GUARD_FAILURE_MODE: 'allow' });
  expect(run('PreToolUse', { DECISION }).code).toBe(2);
  expect(run('Stop', { DECISION }).code).toBe(0);
  expect(calls().some(call => call.url.includes('/posture?'))).toBe(true);
});

it.each(['', '{', '{}', 'null', 'permissions', 'link'])('refuses a broken credential (%s) without sending data', kind => {
  if (kind === 'link') {
    mkdirSync(dirname(join(home, credential)), { recursive: true });
    symlinkSync('missing', join(home, credential));
  } else put(credential, kind, kind === 'permissions' ? 0o644 : 0o600);
  expect(run('PreToolUse').code).toBe(2);
  expect(run('PreToolUse', developer).code).toBe(2);
  expect(run('Stop').code).toBe(0);
  expect(calls()).toEqual([]);
});

const registration = handler => ({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', ...handler }] }] } });
const release = 'a'.repeat(64);
it.each([
  ['.claude/settings.json', () => machineBundle('claude', { root: join(home, '.osuite/machine'), env }).registration],
  ['work/.claude/settings.json', () => template(cwd)],
  ['work/.claude/settings.local.json', () => registration({ command: 'python3 .claude/hooks/osuite_pretool.py' })],
  ['custom/settings.json', () => template(home)],
  ['work/.claude/settings.json', () => registration({ command: `'/usr/local/bin/node' '/w/.claude/hooks/osuite_pretool.mjs' --flag` })],
  ['.claude/remote-settings.json', () => ({ settings: template(home) })],
  ['managed-settings.json', () => registration({ command: '/usr/bin/env', args: ['-i', 'PATH=/usr/bin:/bin',
    '/opt/osuite/node/24.0.0/bin/node', '--', '/opt/osuite/managed/claude/releases/' + release + '/tools/managed-hook.mjs', 'PreToolUse'] })],
  ['managed-settings.d/one.json', () => registration({ command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-File', 'C:\\Program Files\\OSuite\\Managed\\releases\\' + release + '\\delivery\\windows-launch.ps1', '-Event', 'PreToolUse'] })],
])('blocks duplicate pairing and calls but skips the startup hint for %s', (path, settings) => {
  if (path.startsWith('custom')) env.CLAUDE_CONFIG_DIR = join(home, 'custom');
  pair();
  put(path, settings());
  expect(run('PreToolUse')).toMatchObject({ code: 2, text: expect.stringContaining('other OSuite hooks') });
  rmSync(join(home, credential));
  expect(run('SessionStart')).toEqual({ code: 0, text: '' });
  expect(run(connect)).toMatchObject({ code: 1, text: expect.stringMatching(/remove/i) });
  expect(calls()).toHaveLength(3);
});

it.each([
  { allowManagedHooksOnly: true, enabledPlugins: { 'osuite@ondco': true } },
  registration({ command: 'node /Users/a/work/osuite/scripts/format.mjs' }),
  registration({ command: 'sh /srv/osuite-demo/lint.sh', statusMessage: 'osuite_pretool.mjs' }),
  registration({ command: '/usr/bin/env', args: ['-i', 'PATH=/usr/bin:/bin', '/opt/osuite/node/24/bin/node', '--', '/srv/other/tools/managed-hook.mjs', 'PreToolUse'] }),
  registration({ command: 'node "/tmp/osuite_pretool.mjs.bak"' }),
  { hooks: { PreToolUse: [{ matcher: 'Bash' }, null], Stop: null, SessionStart: [{ hooks: [null, { type: 'prompt', prompt: 'x' }] }] } },
])('allows pairing and checks alongside unrelated settings (%j)', settings => {
  put('managed-settings.json', settings);
  expect(run('SessionStart').text).toContain('/osuite:connect');
  pair();
  expect(run('PreToolUse').code).toBe(0);
  expect(calls().filter(item => item.url.endsWith('/api/actions'))).toHaveLength(1);
});

it('runs a project installation alongside the plugin with only one registration', () => {
  const { files } = buildNodeRuntimeBootstrap('claude', {}, { projectRoot: cwd });
  for (const [name, body] of Object.entries(files)) put('work/' + name, body);
  put('work/.claude/.env', 'OSUITE_API_KEY=synthetic-key\nOSUITE_BASE_URL=http://127.0.0.1:9\n');
  const setup = spawnSync(process.execPath, ['--import', resolve('__tests__/unit/sdk-claude-studio.mjs'), '.claude/hooks/osuite_pretool.mjs'],
    { cwd, env: { ...env, STUDIO_LOG: log, DECISION: 'allow' }, input: input('PreToolUse') });
  expect(setup.status).toBe(0);
  expect(run('PreToolUse').code).toBe(0);
  expect(run('PreToolUse', developer).code).toBe(0);
  expect(run('SessionStart').text).toBe('');
  expect(calls().filter(item => item.url.endsWith('/api/actions'))).toHaveLength(1);
});

it('keeps paired credentials bound to their Studio and reports failed tools', () => {
  expect(run(connect).code).toBe(0);
  expect(run('PreToolUse', developer).code).toBe(0);
  expect(run('PostToolUseFailure', {}, { error: 'private-error' }).text.trim()).toBe('{}');
  expect(calls().every(item => new URL(item.url).origin === 'https://studio.osuite.ai')).toBe(true);
  expect(calls().some(item => item.body?.status === 'failed')).toBe(true);
  expect(JSON.stringify(calls())).not.toContain('private-error');
  if (process.platform !== 'win32') {
    chmodSync(join(home, credential), 0o644);
    expect(run('PreToolUse').code).toBe(2);
  }
});

it('resumes a lost acknowledgement without a second enrollment or an ungoverned gap', () => {
  expect(run(connect, { DECISION: 'lost-ack' }).code).toBe(1);
  expect(run('PreToolUse').code).toBe(2);
  expect(run(connect).code).toBe(0);
  expect(calls().map(item => item.url.split('/').pop())).toEqual(['start', 'poll', 'ack', 'ack']);
  expect(run('PreToolUse').code).toBe(0);
});

it('pairs, signs, registers once, and reports the result without the output', () => {
  const result = run(connect);
  expect(result.code, result.text).toBe(0);
  expect(result.text).toContain('/connect?source=login#code=OS-SAMPLE');
  expect(result.text).not.toMatch(/private-|synthetic-key|PRIVATE KEY/);
  expect(calls().map(item => item.url.split('/').pop())).toEqual(['start', 'poll', 'ack']);
  expect(calls()[0].body).toMatchObject({ runtime: 'claude', install_scope: 'computer', protocol_version: 2 });
  expect(existsSync(join(home, credential))).toBe(true);
  expect(run('PreToolUse').code).toBe(0);
  expect(run('PostToolUse', {}, { tool_response: { stdout: 'private-output' } }).text.trim()).toBe('{}');
  const sent = calls().filter(item => item.url.endsWith('/api/actions'));
  expect(sent).toHaveLength(1);
  expect(sent[0].body._signature).toBeTruthy();
  expect(calls().some(item => item.body?.status === 'completed')).toBe(true);
  expect(JSON.stringify(calls())).not.toContain('private-output');
  put('work/.claude/settings.json', template(home));
  expect(run('PreToolUse').code).toBe(2);
  expect(calls().filter(item => item.url.endsWith('/api/actions'))).toHaveLength(1);
});

it.each(['wrong-agent', 'inactive'])('does not activate %s credentials', DECISION => {
  expect(run(connect, { DECISION }).code).toBe(1);
  expect(calls().some(call => call.url.endsWith('/poll'))).toBe(true);
  expect(existsSync(join(home, credential))).toBe(false);
  if (DECISION === 'wrong-agent') expect(calls().some(call => call.url.endsWith('/ack'))).toBe(false);
});

it('denies a policy block and supplies a review link for a pending action', () => {
  pair({ OSUITE_APPROVAL_WAIT_SECONDS: '0' });
  expect(run('PreToolUse', { DECISION: 'block' })).toMatchObject({ code: 2, text: expect.stringContaining('policy_block') });
  const held = run('PreToolUse', { DECISION: 'require_approval' }, { tool_use_id: 'toolu_2' });
  const action = calls().filter(item => item.url.endsWith('/api/actions')).at(-1).body;
  expect(held).toMatchObject({ code: 2, text: expect.stringContaining('/approvals?action=' + action.action_id) });
});

it('checks allow and block over loopback HTTP', async () => {
  let decision = 'allow';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const [status, reply] = studio('http://127.0.0.1' + req.url, chunks.length && JSON.parse(Buffer.concat(chunks)), decision);
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise((ready, fail) => server.once('error', fail).listen(0, '127.0.0.1', ready));
  try {
    const local = join(home, 'plugin');
    const url = 'http://127.0.0.1:' + server.address().port;
    cpSync(root, local, { recursive: true });
    put('plugin/cli/deviceConnect.mjs', read('cli/deviceConnect.mjs').replace('https://studio.osuite.ai', url));
    pair({ OSUITE_BASE_URL: url });
    for (decision of ['allow', 'block']) {
      const child = spawn(process.execPath, [join(local, script('PreToolUse'))], { cwd, env: { ...env, CLAUDE_PLUGIN_ROOT: local }, timeout: 10000 });
      child.stdin.end(input('PreToolUse', { tool_use_id: decision }));
      expect(await new Promise(resolve => child.on('close', resolve))).toBe(decision === 'allow' ? 0 : 2);
    }
  } finally { server.close(); }
});
