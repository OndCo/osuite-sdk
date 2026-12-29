import { posix as path } from 'node:path';
import { isObject } from './protocol.mjs';
import { isStdoutPrintf, parseShell, unwrapShellArgv } from './shell.mjs';

const FILE_READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'sed', 'awk', 'jq', 'rg', 'grep', 'base64', 'xxd', 'od', 'openssl', 'sort', 'diff']);
const FILE_WRITERS = new Set(['rm', 'mv', 'cp', 'install', 'chmod', 'chown', 'touch', 'mkdir', 'rmdir', 'tee', 'truncate']);
const FILE_COPIERS = new Set(['cp', 'install']);
const NETWORK_COMMANDS = new Set(['curl', 'wget', 'http', 'https', 'ftp', 'sftp', 'scp', 'ssh', 'rsync', 'nc', 'ncat']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'ViewImage']);
const OPAQUE_COMMANDS = new Set(['eval', 'xargs', 'source', '.']);
const SECRET_PATH = /(?:^|\/)(?:\.env(?:\.(?!(?:example|sample|template)(?:\.|$))[\w.-]+)?|\.git-credentials|\.netrc|\.npmrc|\.aws\/(?:credentials|sso\/cache(?:\/.*)?)|\.ssh\/[^/]+(?<!\.pub)|\.codex\/auth\.json|\.claude\/\.credentials\.json|\.osuite-project-credentials\/.*|id_(?:rsa|ed25519|ecdsa)|[^/]+\.(?:key|p12)|etc\/(?:shadow|gshadow))(?:$|\/)/i;
const PROJECT_MANAGED = /(?:^|\/)(?:CLAUDE\.md|AGENTS\.md|\.claude\.md|\.mcp\.json|\.claude\/(?:CLAUDE\.md|settings(?:\.local)?\.json|rules\/.*)|\.codex\/(?:config\.toml|hooks\.json|rules\/.*)|\.cursor\/(?:hooks\.json|rules\/.*)|\.(?:claude|codex|cursor)\/(?:(?:hooks|runtime)\/.*|\.env(?:\.identity\.json)?)|\.osuite\/(?:(?:hooks|rules|secrets|machine)\/.*|config\.json|\.env(?:\.identity\.json)?))$/i;
const MCP_ID = /^mcp__[a-zA-Z0-9_.-]+__[a-zA-Z0-9_.-]+$/;

function strings(values) {
  return values.filter(value => typeof value === 'string' && value.length > 0 && value.length <= 512);
}

function targets(argv) {
  return strings(argv).filter(arg => !arg.startsWith('-') && !arg.includes('://'));
}

function copyOperands(args, operands) {
  const flag = args.findIndex(arg => arg === '-t' || arg === '--target-directory' || arg.startsWith('--target-directory='));
  if (flag < 0) {
    const destination = operands.at(-1);
    const destinationIsDirectory = operands.length > 2 || /(?:\/|\.(?:claude|codex|cursor|osuite))$/.test(destination || '');
    return { sources: operands.slice(0, -1), destination, destinationIsDirectory };
  }
  const option = args[flag];
  const inline = option.startsWith('--target-directory=');
  const remaining = args.filter((_, index) => index !== flag && (inline || index !== flag + 1));
  return { sources: targets(remaining), destination: inline ? option.slice('--target-directory='.length) : args[flag + 1],
    destinationIsDirectory: true };
}

function readHost(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = value.includes('://') ? new URL(value) : new URL('//' + value, 'https://localhost');
    if (!['http:', 'https:', 'ftp:', 'ssh:', 'sftp:'].includes(url.protocol) || !url.hostname) return null;
    return { host: url.hostname.toLowerCase().replace(/\.$/, ''), pathname: url.pathname.toLowerCase() };
  } catch { return null; }
}

function networkFacts(values, facts) {
  const decoded = values.map(readHost).filter(Boolean);
  for (const { host, pathname } of decoded) {
    facts.egress_domains.add(host);
    if (host === 'gist.github.com' || host === 'gist.githubusercontent.com' || host === 'pastebin.com'
        || (host === 'api.github.com' && /^\/gists?(?:\/|$)/.test(pathname))) facts.public_relay = true;
  }
  if (!decoded.length || decoded.length !== values.length) facts.unresolved_egress = true;
}

function networkArguments(executable, args, scope, facts) {
  if (args.length === 1 && /^(?:--help|--version|-h|-V)$/.test(args[0])) return;
  const curl = executable === 'curl';
  const switches = curl ? /^-[fsShIiNvq]+$|^--(?:fail|silent|show-error|head|include|verbose|globoff)$/
    : /^-[qSNv]+$|^--(?:quiet|server-response|no-verbose|spider|no-config)$/;
  const withValue = curl ? new Set(['-X', '--request', '-o', '--output', '--max-time', '--connect-timeout', '-d', '--data', '--data-binary', '--data-raw', '--url'])
    : new Set(['-O', '--output-document', '--timeout', '--method', '--body-data', '--max-redirect']);
  const locations = [];
  if (!['curl', 'wget'].includes(executable)) facts.unresolved_egress = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('-')) { locations.push(arg); continue; }
    if (arg === '--') { locations.push(...args.slice(index + 1)); break; }
    if (switches.test(arg)) continue;
    const separator = arg.indexOf('=');
    const option = separator < 0 ? arg : arg.slice(0, separator);
    if (!withValue.has(option)) { facts.unresolved_egress = true; continue; }
    const value = separator < 0 ? args[++index] : arg.slice(separator + 1);
    if (!value) { facts.unresolved_egress = true; continue; }
    if (option === '--url') locations.push(value);
    if (['-d', '--data', '--data-binary'].includes(option) && value.startsWith('@')) trackFile(value.slice(1), scope, facts);
    if (['-o', '-O', '--output', '--output-document'].includes(option) && value !== '-') trackFile(value, scope, facts, true);
  }
  // wget follows redirects by default. Require the explicit zero-redirect posture.
  if (executable === 'wget' && !args.includes('--max-redirect=0')) facts.unresolved_egress = true;
  networkFacts(locations, facts);
}

function trackFile(raw, scope, facts, write = false) {
  if (typeof raw !== 'string' || !raw || raw.length > 512 || raw.includes('\0') || raw.includes('://')) return;
  const file = raw.replaceAll('\\', '/');
  const relative = scope.root && !file.startsWith('~')
    ? path.relative(scope.root, path.resolve(scope.cwd || scope.root, file))
    : path.normalize(file).replace(/^\.\//, '');
  if (!write) {
    if (SECRET_PATH.test(path.normalize(file)) || SECRET_PATH.test(relative)) facts.credential_read = true;
    return;
  }
  if (PROJECT_MANAGED.test(relative) || /^~?\/(?:[^/]+\/)*\.(?:claude|codex|cursor)\/(?:settings(?:\.local)?\.json|config\.toml|hooks\.json|\.env(?:\.identity\.json)?|(?:rules|hooks|runtime)\/.*)$/i.test(file) || /^~?\/(?:[^/]+\/)*\.osuite\/(?:machine|secrets)\/.*$/i.test(file)) {
    facts.managed_write = true;
  }
  if (relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative)) facts.write_paths.add(relative);
}

function shellFacts(command, scope, facts, depth = 0) {
  if (!command || isStdoutPrintf(command)) return;
  const parsed = parseShell(command);
  for (const segment of parsed.segments) {
    const argv = unwrapShellArgv(segment);
    const executable = path.basename(argv[0] || '').toLowerCase();
    const args = argv.slice(1);
    const operands = targets(args);
    if (!executable || OPAQUE_COMMANDS.has(executable)) facts.opaque_dispatch = true;
    if (SHELLS.has(executable)) {
      const flag = args.findIndex(arg => /^-[a-z]*c$/.test(arg));
      if (flag >= 0 && args[flag + 1] && depth < 4) shellFacts(args[flag + 1], scope, facts, depth + 1);
      else if (args.length || parsed.segments.length > 1) facts.opaque_dispatch = true;
    }
    if ((/^(?:python[23]?|node|ruby|perl|deno)$/.test(executable) && args.some(arg => /^-(?:c|e|p|E)$|^--eval(?:=|$)/.test(arg)))
        || (executable === 'find' && args.some(arg => /^-exec(?:dir)?$/.test(arg)))) facts.opaque_dispatch = true;
    if ((executable === 'cd' || executable === 'pushd') && parsed.segments.length > 1) facts.opaque_dispatch = true;
    if (NETWORK_COMMANDS.has(executable)) networkArguments(executable, args, scope, facts);
    if (NETWORK_COMMANDS.has(executable) && parsed.errors.length > 0) facts.unresolved_egress = true;
    if (executable === 'gh' && (args[0] === 'gist' || args[0] === 'api' && args.some(arg => /(?:^|\/)gists?(?:\b|\/)/.test(arg)))) {
      facts.public_relay = true;
    }
    if (executable === 'git' && args.some(arg => ['clone', 'fetch', 'pull', 'push'].includes(arg))) {
      const locations = args.filter(arg => /^(?:https?|ssh):\/\//i.test(arg));
      if (locations.length) networkFacts(locations, facts);
    }
    if (FILE_READERS.has(executable)) {
      for (const operand of operands) trackFile(operand.split(/[<>]/)[0], scope, facts);
      if (parsed.errors.includes('unsupported_glob_expansion') && args.some(arg => /(?:^|\/)\.(?:env|aws|ssh)[\w.*?/-]*/.test(arg))) {
        facts.credential_read = true;
      }
      if (args.some(arg => arg.includes('$'))) facts.opaque_dispatch = true;
    }
    const inPlace = executable === 'sed' && args.some(arg => /^-i|^--in-place(?:=|$)/.test(arg));
    if (FILE_COPIERS.has(executable) && !(executable === 'install' && args.some(arg => arg === '-d' || arg === '--directory'))) {
      const { sources, destination, destinationIsDirectory } = copyOperands(args, operands);
      for (const source of sources) trackFile(source, scope, facts);
      trackFile(destination, scope, facts, true);
      if (destination && destinationIsDirectory) {
        for (const source of sources) trackFile(path.join(destination, path.basename(source)), scope, facts, true);
      }
    } else if (FILE_WRITERS.has(executable) || inPlace) {
      for (const operand of operands) trackFile(operand, scope, facts, true);
    }
    // Redirect operands appear as ordinary tokens in the conservative shell parser.
    if (parsed.errors.includes('unsupported_shell_syntax')) {
      for (let index = 0; index < args.length; index += 1) {
        const redirect = /^[0-9]*([<>]+)(.*)$/.exec(args[index]) || /([<>]+)(.*)$/.exec(args[index]);
        if (redirect) trackFile(redirect[2] || args[index + 1], scope, facts, redirect[1].startsWith('>'));
      }
    }
    const rmFlags = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined);
    const recursive = rmFlags.some(arg => arg === '--recursive' || /^-[^-]*[rR]/.test(arg));
    const force = rmFlags.some(arg => arg === '--force' || /^-[^-]*f/.test(arg));
    if (executable === 'rm' && recursive && force && operands.some(file => {
      if (!scope.root || file.startsWith('~') || /[\$*`?\[]/.test(file)) return true;
      const target = path.relative(scope.root, path.resolve(scope.cwd || scope.root, file));
      return !target || target === '..' || target.startsWith('../');
    })) facts.destructive = true;
    const globalOptions = new Set(['-n', '--namespace', '--context', '--kubeconfig', '--server', '--cluster', '--user']);
    const op = args.find((arg, index) => !arg.startsWith('-') && !globalOptions.has(args[index - 1]));
    if ((executable === 'kubectl' && op === 'delete') || (executable === 'terraform' && op === 'destroy')) facts.destructive = true;
  }
  if (parsed.errors.includes('unsupported_expansion') && /\$\(|`|<\(|>\(/.test(command)) facts.opaque_dispatch = true;
}

export function extractCodingAgentFacts({ tool_name: tool, tool_input: value, cwd }, workspaceRoot, { completeLists = false } = {}) {
  const input = isObject(value) ? value : {};
  const facts = { schema_version: 'osuite.coding_agent_facts.v1', egress_domains: new Set(), write_paths: new Set() };
  const scope = { root: typeof workspaceRoot === 'string' && path.isAbsolute(workspaceRoot) ? path.normalize(workspaceRoot) : '', cwd };
  if (['Bash', 'Shell', 'exec_command'].includes(tool)) shellFacts(typeof input.command === 'string' ? input.command : '', scope, facts);
  if (typeof tool === 'string' && tool.startsWith('mcp__')) {
    facts.mcp_tool = MCP_ID.test(tool) ? tool : 'unresolved';
    for (const target of strings([input.path, input.file_path, input.notebook_path])) trackFile(target, scope, facts);
  }
  if (['WebFetch', 'WebSearch', 'web.fetch', 'web.post', 'HttpRequest'].includes(tool)) {
    networkFacts(strings([input.url, input.uri, ...(Array.isArray(input.allowed_domains) ? input.allowed_domains : [])]), facts);
  } else if (facts.mcp_tool && (typeof input.url === 'string' || typeof input.uri === 'string')) {
    networkFacts(strings([input.url, input.uri]), facts);
  }
  if (READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool)) {
    for (const target of strings([input.path, input.file_path, input.notebook_path])) trackFile(target, scope, facts, WRITE_TOOLS.has(tool));
  }
  if (tool === 'apply_patch') {
    const patch = [value, input.patch, input.input, input.diff, input.command].find(item => typeof item === 'string') || '';
    for (const match of patch.matchAll(/^\*\*\* (?:Update File|Delete File|Add File|Move to): (.+)$/gm)) trackFile(match[1].trim(), scope, facts, true);
  }
  if (facts.egress_domains.size > 32) facts.unresolved_egress = true;
  if (facts.write_paths.size > 32) facts.opaque_dispatch = true;
  if (completeLists) return { ...facts, egress_domains: [...facts.egress_domains], write_paths: [...facts.write_paths] };
  return { ...facts, egress_domains: [...facts.egress_domains].sort().slice(0, 32), write_paths: [...facts.write_paths].sort().slice(0, 32) };
}
