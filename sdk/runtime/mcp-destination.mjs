import { constants } from 'node:fs';
import { open, opendir, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { canonicalJson, isObject, sha256 } from './protocol.mjs';
import { packagePin, validOrigin, validServerName } from './mcp-destination-format.mjs';
import { parseMcpToml } from './mcp-toml.mjs';

const schema = 'osuite.mcp_destination.v1';
const limit = 1024 * 1024;
const missing = { evidence_state: 'no_local_definition' };
const ambiguous = { evidence_state: 'ambiguous' };
const own = (map, key) => map && Object.hasOwn(map, key) ? map[key] : undefined;

function requireConfig(ok) {
  if (!ok) throw new Error('Unreadable MCP configuration');
}
function mapping(value = {}) {
  requireConfig(isObject(value));
  return value;
}

// JSON.parse silently takes the last occurrence of a repeated key. Scan the
// validated tokens as well so a duplicate registration cannot become a match.
function parseConfigJson(text, check) {
  const value = JSON.parse(text);
  const stack = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    check();
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1);
      if (keys.has(key)) throw ambiguous;
      keys.add(key);
    }
  }
  return value;
}

// One deadline covers discovery, I/O and parsing. Count bytes again after
// opening and reject non-regular files, including pipes, without waiting.
function reader(check) {
  const files = new Map();
  async function read(file) {
    check();
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW || 0));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    try {
      const stat = await handle.stat();
      requireConfig(stat.isFile() && stat.size <= limit);
      const buffer = Buffer.alloc(stat.size + 1);
      let size = 0;
      while (size < buffer.length) {
        check();
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      check();
      requireConfig(size === stat.size);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
      return mapping(file.endsWith('.toml') ? parseMcpToml(text, check) : parseConfigJson(text, check));
    } finally { await handle.close(); }
  }
  return file => {
    check();
    if (!files.has(file)) files.set(file, read(file));
    return files.get(file);
  };
}

function packageOperand(command, args) {
  const launcher = command?.replace(/\.(?:exe|cmd)$/i, '');
  let index = 0;
  // Only consume switches with known arity. Never search later arguments
  // for something that happens to look like a package or token.
  if (launcher === 'npx') {
    while (['-y', '--yes', '--no-install', '--quiet'].includes(args[index])) index++;
  } else if (launcher === 'uvx') {
    while (['--quiet', '-q', '--offline', '--no-cache'].includes(args[index])) index++;
  } else if (launcher === 'docker' || launcher === 'podman') {
    if (args[index++] !== 'run') return {};
    while (args[index]?.startsWith('-')) {
      const flag = args[index++];
      if (['--rm', '-i', '-t', '-it', '-ti', '--interactive', '--init'].includes(flag)) continue;
      if (!['-e', '--env', '-v', '--volume', '--name', '--network', '--platform'].includes(flag)
          || !args[index] || args[index].startsWith('-')) return {};
      index++;
    }
  } else return {};
  const pin = packagePin(args[index], launcher);
  return pin ? { pin, spec: args[index] } : {};
}

function observed(def, source, host, detail) {
  requireConfig(isObject(def));
  if (def.enabled === false || def.environment_id || def.extensions?.['com.openai']?.urlTemplates
      || def.type === 'sdk') return missing;
  const { command, args = [], url, env_vars: variables = [] } = def;
  requireConfig(Array.isArray(args) && args.every(value => typeof value === 'string') && Array.isArray(variables));
  const filename = command === undefined ? null : path.win32.basename(command);
  const type = def.type ?? (host === 'codex' && url ? 'http' : 'stdio');
  const transport = type === 'streamable-http' ? 'http' : ['stdio', 'http', 'sse'].includes(type) ? type : 'unknown';
  let remote;
  if (transport === 'stdio') requireConfig(filename && url === undefined);
  else {
    requireConfig(command === undefined && typeof url === 'string' && /^(https?|wss?):\/\//i.test(url));
    requireConfig(!/[\\\s]/.test(url));
    remote = new URL(url);
    requireConfig(!remote.hostname.includes('$') && !remote.hostname.includes('{'));
    requireConfig(validOrigin(remote.origin));
    if (transport !== 'unknown') requireConfig(['http:', 'https:'].includes(remote.protocol));
  }
  const { spec, pin } = packageOperand(filename, args);
  const names = variables.map(item => typeof item === 'string' ? item : item?.name);
  requireConfig(names.every(name => typeof name === 'string'));
  const projection = {
    transport, command: filename, args_count: args.length, declared_package: spec ?? null,
    url_origin: remote?.origin ?? null, url_pathname: remote?.pathname ?? null,
    env_keys: [...new Set([...Object.keys(mapping(def.env)), ...names])].sort(),
    header_keys: [...new Set([def.headers, def.http_headers, def.env_http_headers]
      .flatMap(headers => Object.keys(mapping(headers))))].sort(),
  };
  return {
    evidence_state: 'observed', source, transport, pin_strength: pin ?? 'none',
    definition_sha256: sha256(schema + '\n' + canonicalJson(projection)),
    ...(detail && spec ? { declared_package: spec } : {}),
    ...(detail && validOrigin(remote?.origin) ? { url_origin: remote.origin } : {}),
  };
}

async function pluginServers({ host, pluginRoot, read, name }) {
  if (!pluginRoot) return {};
  const manifest = await read(path.join(pluginRoot, '.' + host + '-plugin', 'plugin.json'));
  const result = Object.create(null);
  const refs = [host === 'claude' ? '.mcp.json' : 'mcp.json', ...[manifest?.mcpServers ?? []].flat()];
  for (const ref of refs) {
    let file = ref;
    if (typeof ref === 'string') {
      // Only local JSON declarations inside the plugin root are eligible.
      if (!ref.endsWith('.json') || /^(?:[a-z]+:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(ref)) continue;
      file = await read(path.join(pluginRoot, ref));
      if (!file) continue;
    }
    const servers = mapping(file.mcpServers ?? file);
    if (host === 'codex' && Object.hasOwn(servers, name) && Object.hasOwn(result, name)) throw ambiguous;
    Object.assign(result, servers);
  }
  if (host === 'codex') {
    // An app registration can supply just an ID. Do not substitute a
    // same-named local transport for an unresolved plugin mapping.
    if (manifest?.apps === './.app.json' || manifest?.apps === '.app.json') {
      const apps = (await read(path.join(pluginRoot, '.app.json')))?.apps;
      if (own(apps, name) !== undefined) {
        if (Object.hasOwn(result, name)) throw ambiguous;
        result[name] = null;
      }
    }
    return result;
  }
  if (!manifest?.name) return {};
  return Object.fromEntries(Object.entries(result).map(([key, def]) => ['plugin:' + manifest.name + ':' + key, def]));
}

async function claude(ctx) {
  const { root, home, env, read, name, source, managed, check, explicit } = ctx;
  if (source && !['local', 'project', 'user', 'managed', 'enterprise', 'plugin'].includes(source)) return missing;
  if (!explicit && name.startsWith('claude_ai_')) return missing;
  const layers = [];
  const add = (scope, servers, provided = false) => {
    for (const [key, def] of Object.entries(mapping(servers))) {
      check();
      const alias = scope === 'plugin' ? key.replace(/[^a-zA-Z0-9_-]/g, '_') : key.replace(/[. ]/g, '_');
      if ((explicit ? key : alias) === name && !layers.some(item => item.key === key)) {
        if (provided) {
          requireConfig(['http', 'streamable-http', 'sse'].includes(def?.type) && String(def.url).toLowerCase().startsWith('https://')
            && !['command', 'args', 'env', 'headersHelper'].some(field => Object.hasOwn(def, field)));
        }
        layers.push({ key, def, source: scope === 'local' ? 'project' : scope });
      }
    }
  };
  const exclusive = await read(path.join(managed, 'managed-mcp.json'));
  if (exclusive) {
    requireConfig(isObject(exclusive.mcpServers));
    add('managed', exclusive.mcpServers);
  }
  const settings = await read(path.join(managed, 'managed-settings.json'));
  const provided = Object.assign(Object.create(null), mapping(settings?.managedMcpServers));
  const directory = path.join(managed, 'managed-settings.d');
  const fragments = [];
  try {
    for await (const entry of await opendir(directory)) {
      check();
      if (entry.name.endsWith('.json')) fragments.push(entry.name);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const file of fragments.sort()) {
    Object.assign(provided, mapping((await read(path.join(directory, file)))?.managedMcpServers));
  }
  add('managed', provided, true);
  if (!exclusive && !['managed', 'enterprise'].includes(source)) {
    if (source !== 'plugin') {
      const user = source === 'project' ? undefined : await read(path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'));
      if (!source || source === 'local') add('local', own(user?.projects, root)?.mcpServers);
      if (!source || source === 'project') add('project', (await read(path.join(root, '.mcp.json')))?.mcpServers);
      if (!source || source === 'user') add('user', user?.mcpServers);
    }
    if (!source || source === 'plugin') add('plugin', await pluginServers(ctx));
  }
  if (layers.length > 1) return ambiguous;
  if (!layers.length || (source && !['enterprise', 'managed'].includes(source) && layers[0].source === 'managed')) return missing;
  return layers[0];
}

async function codex(ctx) {
  const { read, home, root, cwd, managed, env, name, check } = ctx;
  const configDir = env.CODEX_HOME || path.join(home, '.codex');
  const user = await read(path.join(configDir, 'config.toml'));
  const layers = [];
  function add(source, file) {
    const def = own(mapping(file?.mcp_servers), name);
    if (def !== undefined) layers.push({ source, def: mapping(def) });
  }
  add('managed', await read(path.join(managed, 'managed_config.toml')));
  const trusted = own(user?.projects, root)?.trust_level !== 'untrusted'
    && own(user?.projects, cwd)?.trust_level !== 'untrusted';
  if (trusted && (cwd === root || cwd.startsWith(root + path.sep))) {
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      check();
      const project = path.join(dir, '.codex');
      if (project !== configDir) add('project', await read(path.join(project, 'config.toml')));
      if (dir === root || dir === path.dirname(dir)) break;
    }
  }
  if (user?.profile) {
    requireConfig(typeof user.profile === 'string' && /^[\w-]+$/.test(user.profile));
    add('user', await read(path.join(configDir, user.profile + '.config.toml')));
  }
  add('user', user);
  if (process.platform !== 'win32') add('managed', await read(path.join(managed, 'config.toml')));
  const plugin = own(await pluginServers(ctx), name);
  if (plugin !== undefined) {
    if (layers.length) return ambiguous;
    return plugin === null ? missing : { source: 'plugin', def: plugin };
  }
  if (!layers.length) return missing;
  // A lower layer with additional fields could be merged or replaced. Never
  // attribute the resulting hybrid to a single file without a unique winner.
  const [winner, ...lower] = layers;
  for (const { def } of lower) {
    for (const [key, value] of Object.entries(def)) {
      if (!Object.hasOwn(winner.def, key)) return ambiguous;
      // Only the presence of additional nested keys matters. Secret values
      // never participate in selecting a layer or in hashing the declaration.
      if (isObject(value) && (!isObject(winner.def[key])
          || Object.keys(value).some(child => !Object.hasOwn(winner.def[key], child)))) return ambiguous;
    }
  }
  return winner;
}

function managedDirectory(host, env, home) {
  if (host === 'codex') return process.platform === 'win32' ? env.CODEX_HOME || path.join(home, '.codex') : '/etc/codex';
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  if (process.platform === 'win32') return path.join(env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode');
  return '/etc/claude-code';
}

async function discoverRoot(cwd, home, check) {
  for (let dir = cwd; dir !== home && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    check();
    try { await lstat(path.join(dir, '.git')); return dir; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return cwd;
}

export async function collectMcpDestination(data, config, { env = process.env, managedDir } = {}) {
  const { host } = config;
  if (!['claude', 'codex'].includes(host) || (data.hook_event_name && data.hook_event_name !== 'PreToolUse')
      || typeof data.tool_name !== 'string' || !data.tool_name.startsWith('mcp__')) return;
  const deadline = performance.now() + 150;
  const report = host === 'claude' ? data.mcp_server : null;
  const explicit = report?.name !== undefined;
  const parts = data.tool_name.slice(5).split('__');
  const segment = parts.length === 2 && parts[0] && parts[1] && !parts[1].startsWith('_') ? parts[0] : null;
  const name = explicit ? report.name : segment;
  const base = { schema_version: schema, server_name: validServerName(name) ? name : null,
    transport: 'unknown', source: 'unknown', pin_strength: 'none', observed_at: new Date().toISOString() };
  if (!base.server_name) return { ...base, ...ambiguous };
  const unread = () => { config.service?.unread(); return { ...base, evidence_state: 'unreadable' }; };
  const check = () => requireConfig(performance.now() < deadline);
  async function collect() {
    const home = env.HOME || homedir(), cwd = path.resolve(data.cwd || process.cwd());
    const root = path.resolve(config.projectRoot || (host === 'claude' && env.CLAUDE_PROJECT_DIR)
      || await discoverRoot(cwd, home, check));
    const pluginRoot = host === 'claude' ? env.CLAUDE_PLUGIN_ROOT : config.pluginRoot || env.PLUGIN_ROOT;
    const ctx = { host, name, explicit, source: report?.source, cwd, root, home, pluginRoot,
      env, managed: managedDir || managedDirectory(host, env, home), check, read: reader(check) };
    const match = report?.built_in ? missing : await (host === 'claude' ? claude(ctx) : codex(ctx));
    check();
    const evidence = match.evidence_state ? match : observed(match.def, match.source, host, env.OSUITE_MCP_DESTINATION_DETAIL === 'host');
    check();
    return { ...base, ...evidence };
  }
  let timer;
  try {
    return await Promise.race([collect(), new Promise(resolve => {
      timer = setTimeout(() => resolve(unread()), Math.max(0, deadline - performance.now()));
    })]);
  } catch (error) { return error === ambiguous ? { ...base, ...ambiguous } : unread(); }
  finally { clearTimeout(timer); }
}
