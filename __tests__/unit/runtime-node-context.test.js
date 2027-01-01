import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { guardToolInput } from '../../sdk/runtime/hook.mjs';

const roots = [];
afterEach(() => { while (roots.length) rmSync(roots.pop(), { recursive: true, force: true }); });
const config = { agentId: 'agent-test', runtimeId: 'claude_code_hooks', host: 'claude', mode: 'enforce', installChannel: 'project_settings', settingsScope: 'project' };
async function modules() {
  expect(existsSync(path.resolve('sdk/runtime/context.mjs')), 'Node tool mapping exists').toBe(true);
  return import('../../sdk/runtime/context.mjs');
}

describe('long SQL, of which only a digest is sent', () => {
  const pad = '   /* ' + 'reason '.repeat(90) + '*/';
  it.each(['DELETE /* old */ FROM users', '-- x\nUPDATE users u SET a=1', 'TRUNCATE users', 'DROP WAREHOUSE prod', 'GRANT "admin" TO bob', 'CALL purge_users(30)', 'EXEC purge 30', 'DO $$ BEGIN END $$',
    'TRUNCATE "users"', 'GRANT SELECT (salary) ON staff TO bob', 'INSERT users VALUES (1)', 'UPDATE users u JOIN x ON u.i = x.i SET u.a = 1', "LOAD DATA INFILE 'x' INTO TABLE t", 'KILL 55', "COPY users TO PROGRAM 'sh'", 'ALTER SYSTEM SET x = 1', 'SELECT * INTO bak FROM users', 'DELETE users WHERE id=1', 'MATCH (n) DETACH DELETE n', 'BEGIN\nDROP LOGIN x\nEND', "SELECT '--'; DROP LOGIN x"])('says that it changes data: %s', async sql => {
    const { summarizeToolInput } = await modules();
    for (const key of ['query', 'sqlText', 'raw_sql', 'queryString', 'statement']) expect(summarizeToolInput({ [key]: sql + pad })[key]).toEqual({ length: (sql + pad).length, sha256: expect.stringMatching(/^[\da-f]{64}$/), changes_data: true });
    expect(summarizeToolInput({ query: [sql] }).query.changes_data).toBe(true);
  });
  it.each(['SELECT * FROM users WHERE a = 1', 'WITH a AS (SELECT 1) SELECT * FROM a', 'SHOW TABLES', 'EXPLAIN SELECT 1', 'customers who asked about a refund and then called us', 'MATCH (n) RETURN n',
    'SELECT created_at, updated_at FROM t WHERE call_id = 5 ORDER BY load'])('says nothing more about one that reads: %s', async sql => {
    const { summarizeToolInput } = await modules();
    expect(Object.keys(summarizeToolInput({ query: sql + pad }).query)).toEqual(['length', 'sha256']);
    expect(Object.keys(summarizeToolInput({ note: 'DELETE FROM users' + pad }).note)).toEqual(['length', 'sha256']);
  });
  it.each(['create react app tutorial', 'update node on ubuntu', 'import tax Canada', 'do cats eat fish', 'Create a table of the main vendors, then sort it', 'Update me on the merger', 'Put together a list of schools', 'Call out the risks in this plan',
    'grant proposals for small businesses', 'drop shipping suppliers', 'merge pdf files online', 'Select the best vendors and put them into groups', 'truncate text css', 'execute order 66 meaning'])('takes a question for a search as one: %s', async text => {
    const { summarizeToolInput } = await modules();
    expect(summarizeToolInput({ queries: [text, 'b'] }).queries.changes_data).toBeUndefined();
    expect(summarizeToolInput({ query: text + '. ' + 'Give a source for each one. '.repeat(20) }).query.changes_data).toBeUndefined();
  });
  it('takes no longer for text that was written to slow it down', async () => {
    const { summarizeToolInput } = await modules(), n = 1_000_000, start = performance.now();
    for (const text of ['grant' + ' '.repeat(n) + 'x', '/*'.repeat(n / 2), 'select '.repeat(n / 7), 'select into '.repeat(n / 12), 'match (' + 'a '.repeat(n / 2), ';'.repeat(n), 'begin '.repeat(n / 6), '('.repeat(n)]) summarizeToolInput({ query: text });
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe('Node runtime context contracts', () => {
  it('loads only the install dotenv and honors environment precedence without mutating process state', async () => {
    expect(existsSync(path.resolve('sdk/runtime/config.mjs')), 'Node config exists').toBe(true);
    const { loadRuntimeConfig } = await import('../../sdk/runtime/config.mjs');
    const root = mkdtempSync(path.join(tmpdir(), 'osuite-node-config-'));
    roots.push(root);
    writeFileSync(path.join(root, '.env'), 'OSUITE_BASE_URL=https://tenant.example\nOSUITE_AGENT_ID=agent-file\nOSUITE_HOOK_MODE=strict\nOSUITE_API_KEY=fixture-key\n', { mode: 0o600 });
    const env = { OSUITE_AGENT_ID: 'agent-shell' };
    expect(loadRuntimeConfig({ installDir: root, env, host: 'claude' })).toMatchObject({
      baseUrl: 'https://tenant.example', agentId: 'agent-shell', apiKey: 'fixture-key', mode: 'strict', guardFailureMode: 'block',
    });
    expect(env).toEqual({ OSUITE_AGENT_ID: 'agent-shell' });
  });

  it('sends a readable name only when one is set, within the length Studio accepts', async () => {
    const { buildActionContext } = await modules();
    const { loadRuntimeConfig } = await import('../../sdk/runtime/config.mjs');
    const data = { session_id: 'session', tool_use_id: 'call', tool_name: 'Read', tool_input: { path: 'src/a' } };
    const named = value => buildActionContext(data, loadRuntimeConfig({ host: 'claude', env: { OSUITE_AGENT_ID: 'a', ...(value ? { OSUITE_AGENT_NAME: value } : {}) } }));
    expect(named('Claude Code').agent_name).toBe('Claude Code');
    expect(named(' x\n' + 'y'.repeat(300)).agent_name).toHaveLength(80);
    expect(named()).not.toHaveProperty('agent_name');
    expect(named('Claude Code').tool_input_digest).toBe(named().tool_input_digest);
  });

  it('preserves plugin secure defaults and legacy managed dotenv precedence without changing process env', async () => {
    const { loadRuntimeConfig } = await import('../../sdk/runtime/config.mjs');
    const root = mkdtempSync(path.join(tmpdir(), 'osuite-plugin-config-'));
    roots.push(root);
    writeFileSync(path.join(root, '.env'), 'OSUITE_API_KEY=old-env\nOSUITE_AGENT_ID=old-agent\n', { mode: 0o600 });
    writeFileSync(path.join(root, '.env.osuite'), 'OSUITE_API_KEY=managed-env\nOSUITE_AGENT_ID=managed-agent\n', { mode: 0o600 });
    expect(loadRuntimeConfig({ installDir: root, runtimeId: 'codex_plugin', host: 'codex', env: {} })).toMatchObject({
      apiKey: 'managed-env', agentId: 'managed-agent', signatureMode: 'required', guardFailureMode: 'block',
      installChannel: 'plugin', settingsScope: 'managed', trustedProjectRequired: true,
    });
    expect(loadRuntimeConfig({ installDir: root, runtimeId: 'codex_plugin', host: 'codex', env: { OSUITE_API_KEY: 'shell-env', OSUITE_HOOK_MODE: 'observe' } }))
      .toMatchObject({ apiKey: 'shell-env', mode: 'observe' });
    expect(loadRuntimeConfig({ installDir: root, runtimeId: 'codex_hooks', host: 'codex', env: {} })).toMatchObject({ apiKey: 'old-env' });
  });

  it('binds complete tool inputs independently of display text, including Unicode, arrays and key order', async () => {
    const { buildActionContext, deriveToolUseId } = await modules();
    const data = { session_id: 'session', tool_name: 'Read', tool_input: { path: 'src/a', offset: 1, limit: 20 } };
    const first = buildActionContext(data, config);
    expect(first).toMatchObject({ agent_id: 'agent-test', runtime_session_id: 'session', runtime_family: 'tool_hook_runtime' });
    expect(first.adapter_mode).toBe('hook');
    expect(first.tool_input_digest).toMatch(/^[a-f0-9]{64}$/);
    const reordered = { ...data, tool_input: { limit: 20, offset: 1, path: 'src/a' } };
    expect(buildActionContext(reordered, config).tool_input_digest).toBe(first.tool_input_digest);
    expect(deriveToolUseId(reordered)).toBe(deriveToolUseId(data));
    expect(deriveToolUseId({ ...data, tool_input: { ...data.tool_input, offset: 2 } })).not.toBe(deriveToolUseId(data));
    expect(buildActionContext({ ...data, tool_input: ['\u4e2d\u6587', 1] }, config).tool_input_digest).not.toBe(first.tool_input_digest);
    expect(deriveToolUseId({ ...data, id: 42 })).toBe('42');
  });

  it('rejects IDs and summaries exceeding the existing server schema', async () => {
    const { buildActionContext } = await modules();
    expect(() => buildActionContext({ tool_name: 'Read', tool_use_id: 'x'.repeat(129) }, config)).toThrow(/schema/i);
    expect(() => buildActionContext({ tool_name: 'Read', session_id: 'x'.repeat(129) }, config)).toThrow(/schema|evidence/i);
    expect(() => buildActionContext({ tool_name: 'Read', tool_input: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`key${i}`, 'x'.repeat(400)])) }, config)).toThrow(/schema/i);
  });

  it('retains short Bash goals and binds a long command to its display', async () => {
    const { buildActionContext } = await modules();
    const command = `printf harmless ${'x'.repeat(200)} && git push origin main`;
    const result = buildActionContext({ session_id: 'session', tool_name: 'Bash', tool_input: { command } }, config);
    expect(result.declared_goal).toBe(`Bash: ${command}`);
    expect(result.reversible).toBe(false);
    expect(result).not.toHaveProperty('command_form');
    const long = 'x'.repeat(2000);
    const digest = createHash('sha256').update(long).digest('hex');
    const context = buildActionContext({ tool_name: 'Bash', tool_input: { command: long } }, config);
    expect(context.command_form).toEqual({ kind: 'shell_long_v1', command_length: 2000, command_sha256: digest });
    expect(context.declared_goal).toBe(`Bash: ${'x'.repeat(1200)} … [300 characters omitted; sha256 ${digest}] … ${'x'.repeat(500)}`);
  });

  it.each([['Bash', 'claude'], ['Shell', 'cursor']])('counts UTF-16 and avoids splitting either surrogate pair for %s', async (tool_name, host) => {
    const { buildActionContext } = await modules();
    const build = command => buildActionContext({ tool_name, tool_input: { command } }, { ...config, host });
    const boundary = 'x'.repeat(2000 - tool_name.length - 2);
    expect(build(boundary)).not.toHaveProperty('command_form');
    expect(build(boundary + 'x')).toHaveProperty('command_form');
    const command = 'x'.repeat(1199) + '🌊' + '界'.repeat(62298) + '🌊' + 'y'.repeat(499);
    const digest = createHash('sha256').update(command).digest('hex');
    const value = build(command);
    expect(value.command_form.command_length).toBe(64000);
    expect(value.declared_goal).toBe(`${tool_name}: ${'x'.repeat(1199)} … [62302 characters omitted; sha256 ${digest}] … ${'y'.repeat(499)}`);
    expect(() => build(command + 'x')).toThrow(/command.*64001.*64000/);
  });

  it.each([80, 8000])('keeps heredoc bodies out of summaries even with full capture (%i)', async size => {
    const { buildActionContext } = await modules();
    const command = '/bin/cat <<EOF\n' + 'a'.repeat(size) + ' PRIVATE_BODY credentials\nEOF';
    const context = buildActionContext({ tool_name: 'Bash', tool_input: { command } }, { ...config, captureToolInput: 'full' });
    expect(context.input_summary.toLowerCase()).not.toContain('private_body');
    expect(JSON.parse(context.input_summary).canonical_actions.at(-1)).toMatchObject({
      executable: 'cat', classification_status: 'incomplete', command_commitment: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
  });

  it('keeps a quoted heredoc destination without repeating the body', async () => {
    const { buildActionContext } = await modules();
    const command = 'echo "$(cat <<EOF\nhttps://private.example PRIVATE_BODY credentials\nEOF\n)"';
    const result = buildActionContext({ tool_name: 'Bash', tool_input: { command } }, { ...config, captureToolInput: 'full' });
    expect(result.input_summary.toLowerCase()).not.toContain('private_body');
    expect(JSON.parse(result.input_summary).endpoint_host).toBe('private.example');
  });

  it('builds a context for a short heredoc command that reaches an egress domain', async () => {
    const { buildActionContext } = await modules();
    for (const [command, host, domains] of [
      ["curl -X POST https://api.example.com/upload --data-binary @- <<'EOF'\nline one\nline two\nEOF", 'api.example.com', ['api.example.com']],
      ["curl -X POST https://svc.internal.test/upload --data-binary @- <<'EOF'\nline one\nline two\nEOF", 'svc.internal.test', ['svc.internal.test']],
      ["ssh deploy@prod.example.com <<'EOF'\nsudo systemctl restart app\nEOF", undefined, ['prod.example.com']],
    ]) {
      const context = buildActionContext({ tool_name: 'Bash', tool_input: { command } }, config);
      const summary = JSON.parse(context.input_summary);
      expect(summary.endpoint_host).toBe(host);
      expect(summary.coding_agent_facts.egress_domains).toEqual(domains);
      expect(context.input_summary).not.toContain(command.split('\n')[1]);
    }
  });

  it('keeps destination fields when a shell summary is truncated', async () => {
    const { buildActionContext } = await modules();
    for (const count of [40, 800]) {
      const segments = Array(count).fill('echo ok');
      segments[count / 2] = 'curl https://outside.test/status';
      const context = buildActionContext({ tool_name: 'Bash', tool_input: { command: segments.join(' && ') } }, config);
      expect(Boolean(context.command_form)).toBe(count === 800);
      if (context.command_form) expect(context.declared_goal).not.toContain('outside.test');
      expect(context.input_summary.length).toBeLessThanOrEqual(4000);
      expect(JSON.parse(context.input_summary)).toMatchObject({
        canonical_actions_truncated: true, canonical_actions_total: count, endpoint_host: 'outside.test',
        destination_type: 'public_api', destination_visibility: 'external_private', persists_remote: true,
        coding_agent_facts: { egress_domains: ['outside.test'] },
      });
    }
  });

  it('keeps sorted domains, destination and conservative flags in a minimal shell summary', async () => {
    const { buildActionContext } = await modules();
    const domains = Array.from({ length: 33 }, (_, i) => 'h' + i + '.' + 'b'.repeat(40) + '.' + 'c'.repeat(36) + '.test').reverse();
    const paths = Array.from({ length: 36 }, (_, i) => 'file-' + i + 'f'.repeat(130));
    const command = 'echo ' + 'x'.repeat(1400) + '; curl ' + domains.map(host => 'https://' + host).join(' ')
      + '; touch ' + paths.join(' ') + '; cat ~/.aws/credentials; echo cloudtrail ' + 'z'.repeat(1000);
    const context = buildActionContext({ tool_name: 'Bash', tool_input: { command }, cwd: '/project' }, config);
    expect(context.input_summary.length).toBeLessThanOrEqual(4000);
    expect(JSON.parse(context.input_summary)).toMatchObject({
      endpoint_host: domains[0], destination_type: 'public_api', destination_visibility: 'external_private',
      persists_remote: true, payload_class: 'identity_security_logs', canonical_actions_truncated: true,
      coding_agent_facts: {
        credential_read: true, unresolved_egress: true, opaque_dispatch: true,
        egress_domains: [...domains].sort().slice(0, 32), egress_domains_total: 33,
        write_paths_total: 36, write_paths_sha256: createHash('sha256').update(JSON.stringify(paths.sort())).digest('hex'),
      },
    });
  });

  it('keeps what the hook saw of the repository for a long command', async () => {
    const { shellJudgmentSummary } = await import('../../sdk/runtime/command-form.mjs');
    const read = summary => JSON.parse(shellJudgmentSummary(JSON.stringify(summary)));
    const seen = { git_push_branch: 'fix/#12', git_push_renames: true, git_state: 'a'.repeat(64) };
    expect(read({ ...seen, other: 'x' })).toEqual(seen);
    expect(read({ git_state: 'unknown:toolu_1' })).toEqual({ git_state: 'unknown:toolu_1' });
    expect(read({ git_push_branch: 'a b', git_push_renames: 'yes', git_state: 'anything' })).toEqual({});
  });

  it('limits reported long shell facts and marks malformed lists conservatively', async () => {
    const { shellJudgmentSummary } = await import('../../sdk/runtime/command-form.mjs');
    const read = facts => JSON.parse(shellJudgmentSummary(JSON.stringify({ coding_agent_facts: facts }))).coding_agent_facts;
    expect(read({ egress_domains: ['ok.test', 42, 'x\nz', 'x'.repeat(254)], write_paths: ['file', null, 'a\rb', 'y'.repeat(201)] }))
      .toMatchObject({ egress_domains: ['ok.test'], write_paths: ['file'], unresolved_egress: true, opaque_dispatch: true });
    expect(read({ egress_domains: {}, write_paths: 'bad' })).toMatchObject({
      egress_domains: [], write_paths: [], unresolved_egress: true, opaque_dispatch: true,
    });
    const list = Array.from({ length: 33 }, (_, i) => String(i));
    expect(read({ egress_domains: list, write_paths: list })).toMatchObject({
      egress_domains: list.slice(0, 32), write_paths: list.slice(0, 32), unresolved_egress: true, opaque_dispatch: true,
    });
  });

  it.each([30, 500])('keeps the riskiest of %i segments followed by the earliest remaining segments', async count => {
    const { buildActionContext } = await modules();
    const command = 'echo first; echo second; ' + 'echo x; '.repeat(count - 3) + 'git push origin main';
    const context = buildActionContext({ tool_name: 'Bash', tool_input: { command }, cwd: '/project' }, config);
    expect(context.input_summary.length).toBeLessThanOrEqual(4000);
    const summary = JSON.parse(context.input_summary);
    expect(summary).toMatchObject({ canonical_actions_truncated: true, canonical_actions_total: count,
      classification_status: 'incomplete', canonical_actions_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(summary.canonical_actions.slice(0, 3).map(item => item.operation)).toEqual(['push', 'first', 'second']);
  });

  it.each([
    ['git push origin main', 'deploy', 80, false],
    ['git -c push.default=simple push origin main', 'deploy', 80, false],
    ['/usr/bin/git push origin main', 'deploy', 80, false],
    ['env GIT_SSH_COMMAND=ssh git push origin main', 'deploy', 80, false],
    ['command git push origin main', 'deploy', 80, false],
    ['bash -c "git push origin main"', 'deploy', 80, false],
    ['git push origin feature/demo', 'deploy', 62, false],
    ['git push --force origin main', 'deploy', 92, false],
    ['git status --short', 'monitor', 10, true],
    ['rg "git push" plugins runtime-adapters', 'other', 20, true],
    ['npm run build', 'build', 30, true],
    ['kubectl get pods', 'monitor', 28, true],
    ['kubectl apply -f prod.yaml', 'deploy', 85, false],
    ['terraform plan', 'review', 38, true],
    ['terraform apply -auto-approve', 'deploy', 90, false],
    ['az keyvault secret show --name prod-api-key', 'security', 74, true],
  ])('preserves reference classification for %s', async (command, actionType, risk, reversible) => {
    const { buildActionContext } = await modules();
    expect(buildActionContext({ tool_name: 'Bash', tool_input: { command } }, config)).toMatchObject({
      action_type: actionType, risk_score: risk, reversible,
    });
  });

  it.each(['echo $(git push origin main)', 'rg --pre script pattern .', "sed -n '1e' file", 'unknown-command', 'git status > file'])
  ('does not call unparsed shell syntax a complete observation: %s', async command => {
    const { buildActionContext } = await modules();
    const result = buildActionContext({ tool_name: 'Bash', tool_input: { command } }, config);
    expect(JSON.parse(result.input_summary).classification_status).toBe('incomplete');
  });

  it('retains sensitive-file and external-share context without shipping edit contents by default', async () => {
    const { buildActionContext, summarizeToolInput } = await modules();
    const edit = { file_path: '/project/.env', content: 'PRIVATE CONTENT' };
    expect(buildActionContext({ tool_name: 'Write', tool_input: edit }, config)).toMatchObject({ action_type: 'security', risk_score: 85 });
    expect(summarizeToolInput(edit)).toEqual({ file_path: '/project/.env', content: { length: 15, sha256: expect.any(String) } });
    expect(JSON.stringify(summarizeToolInput(edit))).not.toContain('PRIVATE CONTENT');
    const shared = buildActionContext({ tool_name: 'mcp__slack__send', tool_input: { url: 'https://file.io/example', description: 'customer export' } }, config);
    expect(JSON.parse(shared.input_summary)).toMatchObject({ destination_type: 'public_file_host', destination_visibility: 'external_public', sensitive_categories: ['customer_data'] });
    expect(shared).toMatchObject({ privacy_review_required: true, data_minimization_declared: false });
  });

  it('does not call a server on this computer an outside destination', async () => {
    const { buildActionContext } = await modules();
    const host = prompt => JSON.parse(buildActionContext({ tool_name: 'WebFetch', tool_input: { prompt } }, config).input_summary).endpoint_host;
    expect(host('Open http://localhost:3000/api/token and http://127.0.0.1:8080')).toBeUndefined();
    expect(host('Open http://localhost:3000, then https://api.example.com/x')).toBe('api.example.com');
  });

  it('sends the page a tool reads without the values in its address', () => {
    const sent = (tool_name, tool_input) => guardToolInput({ tool_name, tool_input });
    expect(sent('WebFetch', { url: 'https://me:pw@docs.example/a?token=abc&q=1#x', prompt: 'Read it' })).toEqual({ url: 'https://docs.example/a?token=&q=' });
    expect(sent('mcp__wiki__read', { url: 'https://docs.example/a' })).toEqual({ url: 'https://docs.example/a' });
    // The guard hears that there is an address it was not told.
    for (const url of [`https://docs.example/${'a'.repeat(500)}`, 'https://docs.example/?q=sk_live_0123456789']) expect(sent('WebFetch', { url })).toEqual({ url: '' });
  });

  it('sends lists of words, and no contents', () => {
    const sent = tool_input => guardToolInput({ tool_name: 'mcp__fs__x', tool_input });
    expect(sent({ paths: ['a.ts', '.env'], commands: ['npm publish'], content: 'x' })).toEqual({ paths: ['a.ts', '.env'], commands: ['npm publish'] });
    expect(sent({ files: [{ path: 'a.ts', content: 'x' }, { content: 'y' }], commands: ['a'.repeat(3000)] })).toEqual({ files: ['a.ts', ''], commands: ['a'.repeat(3000)] });
    expect(sent({ files: { 'a.ts': 'x' } })).toEqual({ files: ['a.ts'] });
    expect(sent({ paths: Array(600).fill('a') }).paths.slice(499)).toEqual(['a', '']);
  });

  it('honors the explicit legacy full-input capture option without making it the default', async () => {
    const { buildActionContext } = await modules();
    const data = { tool_name: 'Write', tool_input: { file_path: 'fixture.txt', content: 'explicitly captured fixture text' } };
    const full = buildActionContext(data, { ...config, captureToolInput: 'full' });
    const summary = buildActionContext(data, config);
    expect(JSON.parse(full.input_summary).tool_input_summary).toEqual(data.tool_input);
    expect(summary.input_summary).not.toContain(data.tool_input.content);
    expect(full.tool_input_digest).toBe(summary.tool_input_digest);
  });

  it.each([['default', 'manual'], ['acceptEdits', 'accept_edits'], ['bypassPermissions', 'bypass'], ['auto', 'auto']])
  ('records native permission mode %s as observation, never authority', async (native, normalized) => {
    const { buildActionContext } = await modules();
    const context = buildActionContext({ tool_name: 'Read', tool_input: {}, permission_mode: native }, config);
    expect(context.runtime_permission_mode).toBe(normalized);
    expect(context).not.toHaveProperty('approved');
  });
});
