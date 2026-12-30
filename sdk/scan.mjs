import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { usage } from './cli/errors.mjs';
import { checkOutput } from './cli/refunds.mjs';
import { MANAGED, detectHosts, hasMachineHooks, hostFolder, policyIn } from './machineSetup.mjs';
import { RUNTIME_HOOKS } from './projectHooks.js';
import { parseMcpToml } from './runtime/mcp-toml.mjs';
import { isObject } from './runtime/protocol.mjs';
import { evaluate, labels, permission } from './scanRules.mjs';

const limit = 1024 * 1024;
const fail = reason => { throw Object.assign(new Error(), { reason }); };
const mapping = (value = {}) => isObject(value) ? value : fail('invalid');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const location = (a, b) => compare(a.file, b.file) || a.line - b.line;
const byName = (a, b) => compare(a.agent, b.agent) || compare(a.project || '', b.project || '') || location(a.sources[0], b.sources[0]);

function read(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) fail('not_a_file');
    if (stat.size > limit) fail('too_large');
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const bytes = fs.readSync(fd, buffer, size, buffer.length - size);
      if (!bytes) break;
      size += bytes;
    }
    if (size !== stat.size) fail('invalid');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Index the validated JSON by container and key, so identical strings in account
// metadata, comments or a different permissions list cannot supply a line number.
function json(text, cursor) {
  if (cursor) text = text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    token => token[0] === '"' ? token : token.replace(/[^\n]/g, ' ')).replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token);
  const data = mapping(JSON.parse(text)), lines = new WeakMap();
  const stack = [];
  let line = 1;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|\n|[{}[\],]|[^\s":{}[\],]+/g)) {
    if (token === '\n') { line++; continue; }
    if (token === '}' || token === ']') { stack.pop(); continue; }
    const top = stack.at(-1);
    if (token === ',') {
      top.key = Array.isArray(top.value) ? top.key + 1 : undefined;
      continue;
    }
    if (top && top.key === undefined) {
      top.key = JSON.parse(token);
      if (top.lines.has(top.key)) fail('invalid');
      top.lines.set(top.key, line);
      continue;
    }
    if (top && Array.isArray(top.value)) top.lines.set(top.key, line);
    if (token === '{' || token === '[') {
      const value = top ? top.value[top.key] : data;
      lines.set(value, new Map());
      stack.push({ value, lines: lines.get(value), key: token === '[' ? 0 : undefined });
    }
  }
  return { data, at: (object, key) => lines.get(object).get(key) };
}

function toml(text, check) {
  const data = parseMcpToml(text, check), lines = new Map();
  let table = [], key = [], line = 1, header = false, value = false;
  const parents = [];
  for (const [token] of text.matchAll(/#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+|\n|[{}[\],=]/g)) {
    if (token === '\n') { line++; key = []; value = false; }
    else if (token.startsWith('#')) continue;
    else if (token === '[' && !value) { table = []; header = true; }
    else if (token === '=' || (header && token === ']')) {
      const parts = [...table, ...key];
      lines.set(JSON.stringify(parts), line);
      if (header) table = parts;
      header = false;
      value = true;
    } else if (token === '{') {
      parents.push(table);
      table = [...table, ...key];
      key = [];
      value = false;
    } else if (token === '}') table = parents.pop();
    else if (token === ',' && parents.length) { key = []; value = false; }
    else if (!value) key.push(token[0] === '"' ? JSON.parse(token) : token[0] === "'" ? token.slice(1, -1) : token);
    else line += token.split('\n').length - 1;
  }
  return { data, at: (...parts) => lines.get(JSON.stringify(parts)) || 1 };
}

function prefixRules(text, add) {
  const tokens = text.matchAll(/#[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\w+|\n|\S/g);
  let token, line = 1;
  function next() {
    do {
      token = tokens.next().value?.[0];
      if (token === '\n') line++;
    } while (token === '\n' || token?.startsWith('#'));
  }
  function take(value) {
    if (token !== value) fail('unsupported');
    next();
  }
  function string() {
    const raw = token;
    if (!/^["']./.test(raw)) fail('unsupported');
    next();
    return raw[0] === '"' ? JSON.parse(raw) : JSON.parse('"' + raw.slice(1, -1).replaceAll("\\'", "'").replaceAll('"', '\\"') + '"');
  }
  function list(nested) {
    take('[');
    const result = [];
    while (token !== ']') {
      result.push(nested && token === '[' ? list(false) : string());
      if (token !== ']') take(',');
    }
    take(']');
    if (!result.length) fail('unsupported');
    return result;
  }
  next();
  while (token) {
    const start = line, fields = Object.create(null);
    take('prefix_rule');
    take('(');
    while (token !== ')') {
      const key = token;
      if (!['pattern', 'decision'].includes(key) || key in fields) fail('unsupported');
      next();
      take('=');
      fields[key] = key === 'pattern' ? list(true) : string();
      if (token !== ')') take(',');
    }
    take(')');
    const decision = fields.decision ?? 'allow';
    if (!fields.pattern || !['allow', 'prompt', 'forbidden'].includes(decision)) fail('unsupported');
    let variants = [[]];
    for (const part of fields.pattern) {
      const choices = [part].flat();
      if (variants.length * choices.length > 1024 || variants[0].length > 512) fail('unsupported');
      variants = variants.flatMap(args => choices.map(choice => [...args, choice]));
    }
    add(variants, start, decision === 'forbidden' ? 'deny' : decision);
  }
}

// An agent keeps project settings at the top of the repository.
function repository(folder) {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) return folder;
  }
}

export function scan(directory, { budget = Infinity } = {}) {
  const home = os.homedir(), computer = directory === undefined;
  const root = computer ? repository(process.cwd()) : path.resolve(directory);
  if (!computer) {
    try { if (!directory || !fs.statSync(root).isDirectory()) throw new Error(); }
    catch { throw usage('Choose an existing project folder.'); }
  }
  // Rules can come from a cloned project, so nothing in them may steer the terminal.
  const show = s => (path.dirname(home) === home ? s : s.split(home).reduce((out, rest) =>
    out + (/^(?:$|[/\\]|[^\w.-])/.test(rest) ? '~' : home) + rest)).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');
  const found = new Set(), checked = {}, reviewer = {}, disabled = new Set(), seen = new Set(), not_read = [];
  const hosts = computer ? { ...detectHosts(), cursor: fs.existsSync(path.join(home, '.cursor')) } : {};
  for (const name of Object.keys(hosts)) if (hosts[name]) found.add(name);
  const projects = new Map([[root, []]]);
  const global = [];
  const deadline = Date.now() + budget;
  const timedOut = new Error();
  let current = root;
  const check = () => { if (Date.now() > deadline) throw timedOut; };

  function problem(file, error) {
    if (error === timedOut) throw error;
    if (error.code === 'ENOENT') return;
    const reason = error.reason || (['EACCES', 'EPERM'].includes(error.code) ? 'no_access'
      : ['ENOTDIR', 'ELOOP', 'ENXIO'].includes(error.code) ? 'not_a_file' : 'invalid');
    not_read.push({ file: show(file), reason });
  }
  function remember(name) {
    check();
    if (name.startsWith('~/')) name = path.join(home, name.slice(2));
    if (!path.isAbsolute(name)) return;
    const folder = path.resolve(name);
    try {
      if (!projects.has(folder) && fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) projects.set(folder, []);
    } catch (error) { problem(folder, error); }
    return projects.get(folder);
  }
  function load(agent, file, target, type) {
    if (seen.has(file)) return;
    seen.add(file);
    const entries = [];
    const source = line => ({ file: show(file), line });
    function add(raw, line, decision, kind) {
      check();
      if (typeof raw !== 'string') fail('invalid');
      const item = permission(agent, raw, source(line), decision, kind);
      if (item?.rule) item.source.rule = show(item.rule);
      if (item) entries.push(item);
    }
    function settings(text) {
      const codex = file.endsWith('.toml');
      const { data, at } = codex ? toml(text, check) : json(text, agent === 'cursor');
      const project = target !== global;
      function rules(obj, key, decision, kind) {
        const list = obj[key];
        if (list === undefined) return;
        if (!Array.isArray(list)) fail('invalid');
        list.forEach((raw, index) => add(raw, at(list, index), decision, kind));
      }
      function servers(obj, into = entries) {
        for (const [server, config] of Object.entries(mapping(obj))) {
          check();
          mapping(config);
          if (config.enabled === false) continue;
          const prefix = ['mcp_servers', server];
          const line = codex ? at(...prefix, config.url ? 'url' : 'command') : at(obj, server);
          const endpoint = typeof config.url === 'string' ? config.url : typeof config.command === 'string'
            ? JSON.stringify([config.command, config.args || []]) : null;
          if (endpoint) into.push({ agent, kind: 'server', server, endpoint, source: source(line) });
          if (!codex) continue;
          if (config.default_tools_approval_mode === 'approve') add(server + ':*', at(...prefix, 'default_tools_approval_mode'), 'allow', 'mcp');
          for (const [tool, settings] of Object.entries(mapping(config.tools))) {
            const mode = mapping(settings).approval_mode;
            if (mode) add(server + ':' + tool, at(...prefix, 'tools', tool, 'approval_mode'), mode === 'approve' ? 'allow' : 'ask', 'mcp');
          }
        }
      }
      if (computer && (type === 'account' || type === 'config')) {
        for (const [name, settings] of Object.entries(mapping(data.projects))) {
          const folder = remember(name);
          if (folder && !codex) servers(mapping(settings).mcpServers, folder);
        }
      }
      if (type === 'account' || type === 'servers') servers(data.mcpServers);
      if (codex && type !== 'policy') {
        servers(data.mcp_servers);
        if ((!project || target === projects.get(root)) && (data.features?.hooks === false || data.features?.codex_hooks === false)) disabled.add(agent);
        function mode(name, key, expected, table = data, ...parents) {
          if (!(key in table)) return;
          const origin = { ...source(at(...parents, key)), rule: show(`${key} = ${JSON.stringify(table[key])}`) };
          entries.push({ kind: 'config', name, key, value: table[key], open: table[key] === expected, managed: type === 'managed', source: origin });
        }
        if (!project && data.approvals_reviewer) reviewer.codex = data.approvals_reviewer === 'auto_review' ? 'model' : 'person';
        mode('network', 'network_access', true, mapping(data.sandbox_workspace_write), 'sandbox_workspace_write');
        mode('approval', 'approval_policy', 'never');
        if (data.default_permissions === ':danger-full-access' || !data.sandbox_mode) mode('sandbox', 'default_permissions', ':danger-full-access');
        else mode('sandbox', 'sandbox_mode', 'danger-full-access');
      } else if (type === 'permissions' || type === 'managed') {
        if (agent === 'claude') {
          const permissions = mapping(data.permissions);
          for (const key of ['allow', 'deny', 'ask']) rules(permissions, key, key);
          if (!project && data.disableAutoMode === 'disable') reviewer.claude = 'person';
          if (!project && permissions.defaultMode && reviewer.claude !== 'person') reviewer.claude = permissions.defaultMode === 'auto' ? 'model' : 'person';
          if (!project && permissions.defaultMode === 'bypassPermissions') add('bypassPermissions', at(permissions, 'defaultMode'), 'allow', 'mode');
        } else {
          rules(data, 'terminalAllowlist', 'allow', 'shell');
          rules(data, 'mcpAllowlist', 'allow', 'mcp');
        }
      }
      if ((type === 'hooks' || agent === 'claude' && ['permissions', 'managed'].includes(type))
        && (!project || target === projects.get(root)) && data.disableAllHooks === true) disabled.add(agent);
      if (type === 'managed' || type === 'policy') {
        if (policyIn(text) === 'osuite') checked[agent] = 'administrator';
      } else if ((type === 'hooks' || (agent === 'claude' && type === 'permissions')) && !data.disableAllHooks) {
        if (!project && hasMachineHooks(data)) checked[agent] ??= 'computer';
        else if (target === projects.get(root)) {
          const spec = RUNTIME_HOOKS[agent];
          const groups = data.hooks?.[spec.preEvent || 'PreToolUse'];
          if (Array.isArray(groups) && groups.flatMap(g => spec.flatHooks ? [g] : g?.hooks || [])
            .some(h => !h?.disabled && h?.enabled !== false && /osuite_pretool\.(mjs|py)/.test(h?.command))) checked[agent] ??= 'project';
        }
      }
    }
    try {
      current = file;
      check();
      const text = read(file);
      found.add(agent);
      if (type === 'rules') prefixRules(text, (variants, line, decision) => {
        check();
        const origin = source(line);
        for (const args of variants) {
          check();
          const item = permission(agent, args.join(' '), origin, decision, 'shell', args);
          if (item.rule) origin.rule ??= show(item.rule);
          entries.push(item);
        }
      });
      else settings(text);
      for (const entry of entries) target.push(entry);
    } catch (error) {
      if (error.code === 'ENOENT' && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) error = { reason: 'not_a_file' };
      if (error.code !== 'ENOENT') found.add(agent);
      problem(file, error);
    }
  }

  function files(agent, folder, suffix, target, type) {
    try {
      for (const name of fs.readdirSync(folder).sort()) {
        if (name.endsWith(suffix)) load(agent, path.join(folder, name), target, type);
      }
    } catch (error) { problem(folder, error); }
  }
  function layer(folder, target) {
    const user = target === global;
    const dir = agent => user && agent !== 'cursor' ? hostFolder(agent) : path.join(folder, '.' + agent);
    load('claude', path.join(dir('claude'), 'settings.json'), target, 'permissions');
    if (!user) {
      load('claude', path.join(dir('claude'), 'settings.local.json'), target, 'permissions');
      load('claude', path.join(folder, '.mcp.json'), target, 'servers');
    }
    load('codex', path.join(dir('codex'), 'config.toml'), target, 'config');
    files('codex', path.join(dir('codex'), 'rules'), '.rules', target, 'rules');
    load('cursor', path.join(dir('cursor'), 'permissions.json'), target, 'permissions');
    load('cursor', path.join(dir('cursor'), 'mcp.json'), target, 'servers');
    if (user || folder === root) {
      for (const agent of ['codex', 'cursor']) load(agent, path.join(dir(agent), 'hooks.json'), target, 'hooks');
    }
  }
  const findings = [], shared = new Map();
  try {
    if (computer) {
      const managed = MANAGED.claude[process.platform];
      if (managed) {
        load('claude', managed, global, 'managed');
        files('claude', managed.replace(/\.json$/, '.d'), '.json', global, 'managed');
      }
      load('codex', '/etc/codex/managed_config.toml', global, 'managed');
      if (MANAGED.codex[process.platform]) load('codex', MANAGED.codex[process.platform], global, 'policy');
      load('claude', path.join(home, '.claude.json'), global, 'account');
      layer(home, global);
      if (root !== process.cwd() && ['.claude', '.codex', '.cursor'].some(name => fs.existsSync(name))) remember(process.cwd());
    }
    for (const [folder, target] of projects) layer(folder, target);
    // Only collapse a finding to computer scope if every project kept
    // the same evidence after applying its own blocks and overrides.
    const globals = new Set(global.map(e => e.source));
    for (const [folder, local] of projects) {
      current = folder;
      evaluate([...global, ...local], show(folder), check, finding => {
        if (finding.rule) finding.rule = show(finding.rule);
        finding.text = show(finding.text);
        if (!finding.sources.every(source => globals.has(source))) findings.push(finding);
        else {
          const key = JSON.stringify({ ...finding, project: null });
          if (!shared.has(key)) shared.set(key, []);
          shared.get(key).push(finding);
        }
      });
    }
  } catch (error) {
    if (error !== timedOut) throw error;
    not_read.push({ file: show(current), reason: 'unsupported' });
  }
  const agents = Object.entries(labels).filter(([agent]) => found.has(agent))
    .map(([agent, label]) => ({ agent, label, checked_by_osuite: disabled.has(agent) ? null : checked[agent] || null,
      reviewer: reviewer[agent] || (computer && agent === 'claude' ? 'default' : null) }));
  for (const rows of shared.values()) {
    if (rows.length === projects.size) findings.push({ ...rows[0], project: null });
    else findings.push(...rows);
  }
  findings.sort((a, b) => compare(a.severity, b.severity) || byName(a, b));
  not_read.sort((a, b) => compare(a.file, b.file));
  return { schema: 'osuite.scan.v1', scope: computer ? 'computer' : 'project', projects: projects.size, agents, findings, not_read };
}

const together = new Set(['read_and_send', 'deny_not_held', 'uneven']);
const same = f => f.text + '\n' + (f.rule ?? f.sources[0].file + ':' + f.sources[0].line);
/** One permission counts once, however many projects repeat it. Combinations are not extra permissions. */
export const things = findings => new Set(findings.filter(f => !together.has(f.id) && f.id !== 'secret_in_rule').map(same));
export const countText = (n, when = '') => `${n} ${n === 1 ? 'thing goes' : 'things go'} ahead${when} without anyone being asked.`;
const headings = { money: 'Moves money', any_command: 'Runs any command', production: 'Deploys or publishes',
  delete: 'Deletes data', send_out: 'Sends data out', read_anything: 'Reads any file',
  whole_server: 'Allows a whole server', secret_in_rule: 'Saved credential', together: 'Together' };
function describe({ agents, findings, projects, scope, not_read }) {
  const lines = [];
  const names = new Intl.ListFormat('en').format(agents.map(a => a.label)), count = things(findings).size;
  if (!agents.length) lines.push('No coding agents found.');
  else {
    lines.push(scope === 'computer' ? `${names} on this computer, ${projects} project${projects === 1 ? '' : 's'}.` : `${names} in this project.`,
      count ? countText(count) : findings.length ? 'These settings need a look.' : 'Nothing goes ahead without asking, as far as these settings files show.');
    for (const { label, reviewer } of agents) {
      if (reviewer === 'model') lines.push(`A model, not a person, reviews everything else in ${label}.`);
      if (reviewer === 'default') lines.push(`Recent versions of ${label} have a model, not a person, review everything else unless defaultMode is set.`);
    }
    for (const agent of agents) if (agent.checked_by_osuite) lines.push(`OSuite already checks ${agent.label} here.`);
  }
  for (const [key, title] of Object.entries(headings)) {
    const groups = new Map();
    for (const finding of findings.filter(f => (headings[f.id] ? f.id : 'together') === key)) {
      const name = together.has(finding.id) ? finding.text : same(finding);
      if (!groups.has(name)) groups.set(name, { text: finding.text, places: new Set() });
      for (const source of finding.sources) groups.get(name).places.add(source.file + ':' + source.line + (source.rule ? '   ' + source.rule : ''));
    }
    if (!groups.size) continue;
    lines.push('', title);
    for (const { text, places } of groups.values()) {
      const shown = [...places].slice(0, 6);
      lines.push('  ' + text, ...shown.map(place => '  ' + place));
      if (places.size > shown.length) lines.push(`  and ${places.size - shown.length} more. Use --json to see all.`);
    }
  }
  if (not_read.length) lines.push('', 'Not read');
  for (const { file, reason } of not_read) {
    const why = { invalid: 'is not valid ' + (file.endsWith('.toml') ? 'TOML' : 'JSON'), too_large: 'is larger than 1 MB',
      no_access: 'could not be opened', not_a_file: 'is not a regular file', unsupported: 'uses a rule this scan cannot read' };
    lines.push('  ' + file + ' ' + why[reason] + '.');
  }
  lines.push('');
  const asks = things(findings.filter(f => f.osuite_asks)).size;
  if (asks) lines.push(`OSuite can ask a person before ${asks} of these.`);
  if (findings.some(f => f.agent === 'cursor')) lines.push('In Cursor, OSuite only records commands until you turn on Enforce.');
  lines.push('This only read settings files on this computer. Nothing was changed or sent.');
  const open = agents.filter(a => !a.checked_by_osuite).map(a => a.agent);
  if (open.length) lines.push('Next  ' + (open.every(a => a === 'cursor') ? 'osuite connect cursor' : 'osuite setup'));
  return lines.join('\n');
}

export function runScan({ args, entry, opts }, io) {
  if (args._.length > 1 || typeof opts.json === 'string' || opts.workspace || opts['base-url']) throw usage(entry.usage);
  checkOutput(args.output);
  const report = scan(args._[0]);
  if (args.output) {
    try { fs.writeFileSync(args.output, JSON.stringify(report) + '\n', { mode: 0o600, flag: 'wx' }); }
    catch { throw usage('Choose a new report file in a writable directory.'); }
  }
  if (report.findings.length || report.not_read.length) process.exitCode = 1;
  io.data(report, opts.json ? undefined : describe(report));
}
