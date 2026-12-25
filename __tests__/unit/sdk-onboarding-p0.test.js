import { createServer } from 'node:http';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../../sdk/cli.js', import.meta.url));
const redact = value => value.replace(/OS-[A-Z0-9]{6}/g, '[DEVICE CODE REDACTED]');
const processTestTimeout = 15000;

async function withTerminal(run) {
  const root = mkdtempSync(join(tmpdir(), 'osuite-terminal-'));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const signing = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
  const sessions = new Map();
  const calls = { starts: [], actions: [], approved: false, ack: [], loseFirstReceipt: false };
  const connectionId = `dev_${randomUUID()}`;
  const releases = [];
  let baseUrl;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const body = text ? JSON.parse(text) : {};
    const send = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (req.url.endsWith('/start')) {
      calls.starts.push({ runtime: body.runtime, hosts: body.runtime_requests.map(item => item.runtime) });
      const add = ({ runtime, agent_id }) => {
        const session = { runtime, agent_id, device_code: randomUUID(), poll_token: randomUUID() };
        sessions.set(session.device_code, session);
        return session;
      };
      send(201, { ...add(body), protocol_version: 2, sample: false, user_code: 'OS-SAMPLE', connection_id: connectionId,
        verification_uri_complete: `${baseUrl}/connect?source=login#code=OS-SAMPLE`, runtime_requests: body.runtime_requests.map(add) });
    } else if (req.url.endsWith('/poll')) {
      if (!calls.approved) return send(202, { status: 'pending' });
      const item = sessions.get(body.device_code);
      const adapter = { claude: 'claude_code_hooks', codex: 'codex_hooks', sdk: 'sdk' }[item.runtime];
      send(200, { status: 'approved', credential: { runtime: item.runtime, protocol_version: 2, org_id: 'org_trial',
        key_id: `key_${adapter}`, ack_token: 'synthetic-ack', env: { OSUITE_BASE_URL: baseUrl, OSUITE_AGENT_ID: item.agent_id,
          OSUITE_RUNTIME_ADAPTER_ID: adapter, OSUITE_API_KEY: 'synthetic-credential', OSUITE_PRIVATE_KEY_BASE64: signing } } });
    } else if (req.url.endsWith('/ack')) {
      calls.ack.push(body.key_id);
      send(200, { status: 'finalized', key_id: body.key_id, active: true });
    } else if (req.method === 'GET' && req.url.includes('first-decision')) {
      send(200, { connected: true, workspace: { id: 'org_trial', name: 'Test workspace' }, connection_id: connectionId });
    } else if (body.operation === 'configured') send(200, { configured: true });
    else if (body.operation === 'test') {
      calls.actions.push(body.action_id);
      if (calls.loseFirstReceipt && calls.actions.length === 1) return req.socket.destroy();
      send(201, { receipt: { action_id: body.action_id, decision: 'block', source: 'CLI test', reason: 'Workspace policy',
        sample: false, workspace: { id: 'org_trial', name: 'Test workspace' } } });
    } else send(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  function launch(...args) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root, NO_COLOR: '', OSUITE_NO_BROWSER: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    releases.push(child);
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', value => { output += redact(String(value)); });
    const exit = new Promise(resolve => child.once('close', code => resolve({ code, output })));
    const waiting = new Promise(resolve => child.stderr.on('data', () => { if (/Resume with osuite login .*--resume /.test(output)) resolve(); }));
    return { child, exit, waiting };
  }
  const login = (...args) => launch('login', '--base-url', baseUrl, '--no-browser', ...args);
  try { await run({ root, launch, login, calls }); }
  finally {
    releases.filter(child => child.exitCode === null).forEach(child => child.kill());
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}

it('shows a plain short welcome, sets up a pure SDK project and recovers a lost test response', { timeout: processTestTimeout }, async () => {
  await withTerminal(async ({ root, launch, login, calls }) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { osuite: '*' } }));
    const welcome = await launch().exit;
    expect(welcome.output).toContain('Next  osuite setup · osuite login');
    expect(welcome.output).not.toMatch(/\x1b\[|osuite approvals/);
    expect((await launch('--help').exit).output).toContain('osuite approvals');
    calls.approved = true;
    calls.loseFirstReceipt = true;
    const initial = await login('--test').exit;
    expect(initial.code).toBe(1);
    expect(initial.output).toContain('[x] SDK');
    expect(initial.output).toContain('createGovernedTools');
    const recovery = await launch('test').exit;
    expect(recovery.code).toBe(0);
    expect(recovery.output).toContain('Test decision recorded · Blocked');
    expect(calls.actions.length).toBe(2);
    expect(calls.actions[0] === calls.actions[1]).toBe(true);
    expect(calls.starts).toEqual([{ runtime: 'sdk', hosts: [] }]);
    expect((await launch().exit).output).toContain('Connected to Test workspace');
    expect(existsSync(join(root, '.codex'))).toBe(false);
  });
});

// Two full login processes check both hosts and their Git credential paths on shared runners.
it('preselects both coding hosts, previews conflict and resumes without another approval', { timeout: 30_000 }, async () => {
  await withTerminal(async ({ root, login, calls }) => {
    mkdirSync(join(root, '.claude'));
    mkdirSync(join(root, '.codex'));
    writeFileSync(join(root, '.claude/settings.json'), '{"customSetting":true}');
    const codexConfig = join(root, '.codex/config.toml');
    const disabled = '[features]\nhooks = false\n';
    writeFileSync(codexConfig, disabled);
    calls.approved = true;
    const first = await login('--yes', '--no-test').exit;
    expect(first.code).toBe(0);
    expect(first.output).toContain('✓ Added OSuite hooks to .claude/ (enforce by default)');
    expect(first.output).toContain('[x] Codex');
    expect(first.output).toContain('Resolve the existing configuration');
    expect(readFileSync(codexConfig, 'utf8')).toBe(disabled);
    expect(JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8')).customSetting).toBe(true);
    writeFileSync(codexConfig, '[features]\nhooks = true\n');
    const resumed = await login('--yes', '--test').exit;
    expect(resumed.code).toBe(0);
    expect(resumed.output).toContain('✓ Added OSuite hooks to .codex/ (enforce by default)');
    expect(resumed.output).not.toContain('Host loaded: yes');
    expect(resumed.output).toContain('/hooks');
    expect(calls.starts).toEqual([{ runtime: 'claude', hosts: ['codex'] }]);
    expect(calls.ack).toEqual(['key_claude_code_hooks', 'key_codex_hooks']);
  });
});

it('resumes the same no-browser device handoff after a timeout and SIGINT', { timeout: processTestTimeout }, async () => {
  await withTerminal(async ({ login, calls }) => {
    const timedOut = await login('--poll-timeout-ms', '350').exit;
    expect(timedOut.code).toBe(1);
    expect(timedOut.output).toContain('Timed out at browser approval');
    expect(timedOut.output).not.toContain('Connected to');
    const waiting = login('--no-test');
    await waiting.waiting;
    waiting.child.kill('SIGINT');
    expect((await waiting.exit).code).toBe(130);
    calls.approved = true;
    const final = await login('--test').exit;
    expect(final.code).toBe(0);
    expect(final.output).toContain('✓ Approved in Studio');
    expect(final.output).toContain('✓ First decision recorded · block');
    expect(final.output).toContain('/decisions/' + calls.actions[0]);
    expect(calls.starts.length).toBe(1);
  });
});
