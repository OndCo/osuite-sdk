// One setup for every project on this computer. OSuite keeps its own files in
// ~/.osuite/machine. In the coding agent's user settings it owns only the hook
// entries that point there, so removing them gives the file back unchanged.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCredentialFile } from './credentials.js';
import { TERMINAL_ENV_PATH } from './installationIdentity.js';
import { buildNodeRuntimeBootstrap, codexHooksDisabled, findHookInstallations, RUNTIME_HOOKS } from './projectHooks.js';

export const MACHINE_RUNTIMES = ['claude', 'codex'];
const SCRIPT = /osuite_(?:pretool|posttool|stop|session)\.(?:py|mjs)/;
const HOSTS = {
  claude: { label: 'Claude Code', binary: 'claude', folder: '.claude', override: 'CLAUDE_CONFIG_DIR', file: 'settings.json' },
  codex: { label: 'Codex', binary: 'codex', folder: '.codex', override: 'CODEX_HOME', file: 'hooks.json' },
};
export const MANAGED = {
  claude: { darwin: '/Library/Application Support/ClaudeCode/managed-settings.json',
    linux: '/etc/claude-code/managed-settings.json', win32: 'C:\\Program Files\\ClaudeCode\\managed-settings.json' },
  codex: { darwin: '/etc/codex/requirements.toml', linux: '/etc/codex/requirements.toml' },
};

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const digest = text => text === null ? null : crypto.createHash('sha256').update(text).digest('hex');
export const tilde = file => { const home = os.homedir(); return file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file; };

function stop(message) { return Object.assign(new Error(message), { code: 'MACHINE_SETUP', publicOnboardingError: true }); }

export function machineRoot(home = os.homedir()) { return path.join(home, '.osuite', 'machine'); }

export function ensureMachineRoot() {
  const root = machineRoot();
  for (const directory of [path.dirname(root), root]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) {
      throw stop(`${tilde(directory)} must be a folder that only you can change.`);
    }
  }
  return root;
}

function onPath(binary, env) {
  const names = process.platform === 'win32' ? [`${binary}.exe`, `${binary}.cmd`] : [binary];
  return String(env.PATH || '').split(path.delimiter).filter(Boolean).some(directory => names.some(name => {
    try { fs.accessSync(path.join(directory, name), fs.constants.X_OK); return fs.statSync(path.join(directory, name)).isFile(); } catch { return false; }
  }));
}

export function hostFolder(runtime, env = process.env) {
  const host = HOSTS[runtime];
  return env[host.override] ? path.resolve(env[host.override]) : path.join(os.homedir(), host.folder);
}
// The variable that moved this folder away from the home directory, if one did.
export const movedBy = (runtime, env = process.env) =>
  path.resolve(hostFolder(runtime, env)) === path.join(os.homedir(), HOSTS[runtime].folder) ? '' : HOSTS[runtime].override;

export const hostFile = (runtime, env = process.env) => path.join(hostFolder(runtime, env), HOSTS[runtime].file);

/** Coding agents on this computer: the program, or the settings it left behind. */
export function detectHosts(env = process.env) {
  return Object.fromEntries(MACHINE_RUNTIMES.map(runtime => [runtime,
    onPath(HOSTS[runtime].binary, env) || fs.existsSync(hostFolder(runtime, env))]));
}

/** An administrator can already run these checks, or keep every other hook out. */
export function managedPolicy(runtime, files = MANAGED) {
  try { return policyIn(readText(files[runtime]?.[process.platform] || '')); } catch { return null; }
}

export function policyIn(text) {
  if (/osuite/i.test(text)) return 'osuite';
  return /"allowManagedHooksOnly"\s*:\s*true|^\s*allow_managed_hooks_only\s*=\s*true/m.test(text) ? 'locked' : null;
}

// npm and Homebrew replace the versioned path behind `node` on every upgrade.
// Keep the first PATH entry that leads to the running program instead.
function stableNode(env) {
  const running = fs.realpathSync(process.execPath);
  for (const directory of String(env.PATH || '').split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(directory, 'node');
    try { if (!directory.includes('node_modules') && fs.realpathSync(candidate) === running) return candidate; } catch { /* Not here. */ }
  }
  return process.execPath;
}

/** The files and hook entries one coding agent needs, for the whole computer. */
export function machineBundle(runtime, { root = machineRoot(), env = process.env } = {}) {
  const { files, registration } = buildNodeRuntimeBootstrap(runtime, {}, { projectRoot: root,
    machine: { node: process.platform === 'win32' ? null : stableNode(env) } });
  return { files, registration };
}

function pointsHere(hook, root) {
  const command = typeof hook?.command === 'string' ? hook.command : '';
  const prefix = root + path.sep;
  return SCRIPT.test(command) && (command.includes(prefix) || command.includes(prefix.replace(/'/g, "'\\''")));
}

// A Node upgrade moves the program, not the check. The launcher that names it is
// still right while that program runs.
const NODE = /^N='((?:[^'\n]|'\\'')*)'$/m;
function sameFile(current, wanted) {
  if (current === wanted) return true;
  const [, node] = NODE.exec(current || '') || [];
  if (!node || !NODE.test(wanted) || current.replace(NODE, '') !== wanted.replace(NODE, '')) return false;
  try { fs.accessSync(node.replace(/'\\''/g, "'"), fs.constants.X_OK); return true; } catch { return false; }
}

function parseSettings(text) {
  if (!text?.trim()) return {};
  let settings;
  try { settings = JSON.parse(text); } catch { throw stop('is not valid JSON'); }
  if (!isObject(settings)) throw stop('must contain a JSON object');
  if (settings.hooks !== undefined && !isObject(settings.hooks)) throw stop('has a "hooks" value that is not an object');
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    if (!Array.isArray(groups)) throw stop(`has a "hooks.${event}" value that is not a list`);
  }
  return settings;
}

/**
 * Work out one change to the agent's user settings. Everything that is not an
 * OSuite entry for this folder keeps its value and its place.
 */
export function planHostFile(runtime, { root = machineRoot(), env = process.env, registration = null } = {}) {
  const file = hostFile(runtime, env);
  const plan = { runtime, file, before: null, status: 'unchanged', added: 0, others: 0 };
  let settings, text;
  try {
    text = readText(file);
    plan.before = digest(text);
    settings = parseSettings(text);
  } catch (error) {
    return { ...plan, status: 'error', error: `${tilde(file)} ${error.publicOnboardingError ? error.message : 'could not be read'}. OSuite left it as it is.` };
  }
  const wanted = registration?.hooks || {};
  const hooks = {};
  for (const event of new Set([...Object.keys(settings.hooks || {}), ...Object.keys(wanted)])) {
    const pending = (wanted[event] || []).flatMap(group => group.hooks);
    const groups = [];
    for (const group of settings.hooks?.[event] || []) {
      if (!Array.isArray(group?.hooks) || !group.hooks.some(hook => pointsHere(hook, root))) { groups.push(group); continue; }
      // Replace in place, so an upgrade does not reorder the person's own hooks.
      const kept = group.hooks.flatMap(hook => {
        if (!pointsHere(hook, root)) return [hook];
        const next = pending.shift();
        return next ? [next] : [];
      });
      if (kept.length) groups.push({ ...group, hooks: kept });
    }
    for (const hook of pending) groups.push({ hooks: [hook] });
    if (groups.length) hooks[event] = groups;
  }
  const all = Object.values(settings.hooks || {}).flat().flatMap(group => group?.hooks || []);
  plan.others = all.filter(hook => SCRIPT.test(hook?.command || '') && !pointsHere(hook, root)).length;
  plan.disabled = settings.disableAllHooks === true ? `${tilde(file)} turns every hook off (disableAllHooks).` : null;
  if (runtime === 'codex' && codexHooksDisabled(readText(path.join(hostFolder(runtime, env), 'config.toml')))) {
    plan.disabled = `${tilde(path.join(hostFolder(runtime, env), 'config.toml'))} turns every hook off.`;
  }
  if (!registration && !all.some(hook => pointsHere(hook, root))) return plan;
  const rest = { ...settings };
  delete rest.hooks;
  const next = Object.keys(hooks).length ? { ...settings, hooks } : rest;
  if (JSON.stringify(next) === JSON.stringify(settings)) return plan;
  const empty = !Object.keys(next).length;
  return { ...plan, status: text === null ? 'created' : empty ? 'emptied' : 'changed',
    body: empty ? null : `${JSON.stringify(next, null, 2)}\n` };
}

/** Write one planned change, unless the file moved on since it was planned. */
export function applyHostFile(plan) {
  if (plan.status === 'error') throw stop(plan.error);
  if (plan.status === 'unchanged') return plan;
  // Dotfile managers link this file elsewhere. Follow the link, keep it in place.
  const target = fs.existsSync(plan.file) ? fs.realpathSync(plan.file) : plan.file;
  if (digest(readText(target)) !== plan.before) throw stop(`${tilde(plan.file)} changed while OSuite was working. Run the same command again.`);
  if (plan.body === null) { fs.unlinkSync(target); return plan; }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(target), `.osuite-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, plan.body, { flag: 'wx', mode: (fs.statSync(target, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777 });
    fs.renameSync(temporary, target);
  } finally { fs.rmSync(temporary, { force: true }); }
  return plan;
}

/** What is installed for the whole computer, in the shape the project checks use. */
export function machineInstallations({ env = process.env, runtimes = MACHINE_RUNTIMES } = {}) {
  const root = machineRoot();
  return runtimes.flatMap(runtime => {
    const folder = path.join(root, HOSTS[runtime].folder);
    if (!fs.existsSync(path.join(folder, 'hooks'))) return [];
    const { files, registration } = machineBundle(runtime, { root, env });
    const plan = planHostFile(runtime, { root, env, registration });
    const problems = [];
    const stale = Object.entries(files).filter(([name, body]) => { try { return !sameFile(readText(path.join(root, name)), body); } catch { return true; } });
    let entries = [];
    try {
      entries = Object.entries(parseSettings(readText(plan.file)).hooks || {}).flatMap(([event, groups]) => groups.flatMap(group =>
        (group?.hooks || []).filter(hook => pointsHere(hook, root)).map(hook => ({ ...hook, event, settingsPath: plan.file }))));
    } catch { /* The plan already names the problem. */ }
    const present = event => entries.find(hook => hook.event === event);
    if (plan.status === 'error') problems.push(plan.error);
    else if (!present('PreToolUse')) problems.push(`${tilde(plan.file)} has no OSuite entry, so nothing is checked`);
    const disabledReasons = plan.disabled ? [plan.disabled] : [];
    const current = !stale.length && plan.status === 'unchanged';
    const warnings = current || problems.length ? [] : ['The installed files differ from this version of OSuite. Run osuite setup to update them.'];
    if (plan.others) warnings.push(`${tilde(plan.file)} also has OSuite hooks from another setup, so an action can be recorded twice`);
    return [{ runtime, label: HOSTS[runtime].label, scope: 'computer', root, installDir: HOSTS[runtime].folder, settingsFile: plan.file,
      pretool: present('PreToolUse') ? { settingsPath: tilde(plan.file), command: present('PreToolUse').command } : null,
      posttool: present('PostToolUse') ? { settingsPath: tilde(plan.file), command: present('PostToolUse').command } : null,
      hostEnabled: !disabledReasons.length, disabledReasons, problems: [...problems, ...disabledReasons],
      diagnostics: { status: current ? 'current' : 'not_verified', canProbe: Boolean(present('PreToolUse')) && !stale.length,
        registrations: entries, files: [], warnings } }];
  });
}

/** A project that was connected on its own is checked twice once the computer is. */
export function projectOverlap(projectRoot, runtimes = MACHINE_RUNTIMES) {
  if (path.resolve(projectRoot) === os.homedir()) return [];
  return findHookInstallations(projectRoot, runtimes).filter(item => item.pretool).map(item => item.runtime);
}

/** Take the entries out first, then the files they run. Returns what changed. */
export function removeMachineSetup({ env = process.env } = {}) {
  const root = machineRoot();
  const changed = [];
  const plans = MACHINE_RUNTIMES.map(runtime => planHostFile(runtime, { root, env }));
  const failed = plans.find(plan => plan.status === 'error' && fs.existsSync(path.join(root, HOSTS[plan.runtime].folder)));
  if (failed) throw stop(failed.error);
  for (const plan of plans) if (['changed', 'emptied'].includes(plan.status)) { applyHostFile(plan); changed.push(`OSuite entries in ${tilde(plan.file)}`); }
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isDirectory()) throw stop(`${tilde(root)} is not a folder. OSuite left it as it is.`);
    fs.rmSync(root, { recursive: true, force: true });
    changed.push(tilde(root));
    try { fs.rmdirSync(path.dirname(root)); } catch { /* Something else of the person's is in there. */ }
  }
  return changed;
}

/** Whether the coding agent already asks OSuite in every project. */
export function installedForComputer(runtime, env = process.env) {
  if (!MACHINE_RUNTIMES.includes(runtime)) return false;
  try { return hasMachineHooks(parseSettings(readText(hostFile(runtime, env)))); } catch { return false; }
}

export function hasMachineHooks(settings) {
  const root = machineRoot();
  return Object.values(settings.hooks || {}).flat()
    .some(group => (group?.hooks || []).some(hook => pointsHere(hook, root)));
}

const PROJECT_FOLDERS = Object.values(RUNTIME_HOOKS).map(spec => spec.dir);
const PROJECT_SETTINGS = Object.values(RUNTIME_HOOKS).flatMap(spec => spec.settings);
const SERVER = 'osuite_runtime_governance';
// Only a command that runs OSuite's own script from this project's folder.
const runsHere = (hook, folder) => SCRIPT.test(hook?.command || '') && hook.command.includes(`${folder}/hooks/osuite_`);

function withoutProjectHooks(settings, folder) {
  const hooks = {};
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    const kept = groups.flatMap(group => {
      if (!Array.isArray(group?.hooks)) return runsHere(group, folder) ? [] : [group];
      const rest = group.hooks.filter(hook => !runsHere(hook, folder));
      return rest.length === group.hooks.length ? [group] : rest.length ? [{ ...group, hooks: rest }] : [];
    });
    if (kept.length || !groups.length) hooks[event] = kept;
  }
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  // Cursor's file only states its format once the hooks are gone.
  return folder === '.cursor' && !next.hooks && Object.keys(next).join() === 'version' ? {} : next;
}

function withoutServer(settings) {
  const server = settings.mcpServers?.[SERVER];
  if (!server || !JSON.stringify(server.args || []).includes('osuite_runtime_mcp.mjs')) return settings;
  const mcpServers = { ...settings.mcpServers };
  delete mcpServers[SERVER];
  const next = { ...settings, mcpServers };
  if (!Object.keys(mcpServers).length) delete next.mcpServers;
  return next;
}

// config.toml holds the person's own settings and comments, so cut only our table.
function withoutTomlServer(text) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => line.trim() === `[mcp_servers.${SERVER}]`);
  if (start < 0) return text;
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end += 1;
  const table = lines.slice(start + 1, end).filter(line => line.trim() && !line.trim().startsWith('#'));
  if (!table.every(line => /^\s*(command|args)\s*=/.test(line)) || !table.some(line => line.includes('osuite_runtime_mcp.mjs'))) return text;
  while (end > start + 1 && lines[end - 1].trim().startsWith('#')) end -= 1;
  const from = lines[start - 1]?.trim() === '# Added by OSuite' ? start - 1 : start;
  return [...lines.slice(0, from), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
}

function projectPlan(projectRoot) {
  const changes = [];
  const file = relative => path.join(projectRoot, relative);
  const own = relative => { const stat = fs.lstatSync(file(relative), { throwIfNoEntry: false }); return stat && !stat.isSymbolicLink() ? stat : null; };
  const edit = (relative, change) => {
    const text = own(relative)?.isFile() ? readText(file(relative)) : null;
    if (text === null) return;
    let next;
    try { next = change(text); } catch (error) { throw stop(`${relative} ${error.message}. Nothing was changed.`); }
    if (next !== text) changes.push({ relative, before: digest(text), body: next });
  };
  const json = change => text => {
    const settings = parseSettings(text);
    const next = change(settings);
    if (JSON.stringify(next) === JSON.stringify(settings)) return text;
    return Object.keys(next).length ? `${JSON.stringify(next, null, 2)}\n` : null;
  };
  for (const relative of PROJECT_SETTINGS) edit(relative, json(settings => withoutProjectHooks(settings, relative.split('/')[0])));
  for (const relative of ['.mcp.json', '.cursor/mcp.json']) edit(relative, json(withoutServer));
  edit('.codex/config.toml', text => {
    const next = withoutTomlServer(text);
    // The installer wrote nothing else into a file it created.
    return next !== text && /^\s*\[features\]\s*hooks\s*=\s*true\s*$/.test(next) ? null : next;
  });
  const packaged = fs.readdirSync(new URL('./runtime/', import.meta.url)).filter(name => name.endsWith('.mjs'));
  const kept = [];
  for (const folder of PROJECT_FOLDERS) {
    const names = own(`${folder}/hooks`)?.isDirectory() ? fs.readdirSync(file(`${folder}/hooks`)).filter(name => SCRIPT.test(name)).map(name => `hooks/${name}`) : [];
    const ours = [...names, ...packaged.map(name => `runtime/${name}`), 'runtime/project/pretool.mjs', 'server/osuite_runtime_mcp.mjs', 'README.node-runtime.md']
      .map(name => `${folder}/${name}`).filter(relative => own(relative)?.isFile());
    if (!ours.length) continue;
    changes.push(...ours.map(relative => ({ relative, body: null, bundled: folder })));
    const env = `${folder}/.env`;
    if (!own(env)?.isFile()) continue;
    const foreign = (readCredentialFile(projectRoot, env, { checkGit: false }) || '').split('\n')
      .some(line => line.trim() && !/^\s*(#|(export\s+)?(OSUITE|DASHCLAW)_\w*\s*=)/.test(line));
    if (foreign) kept.push(`${env}, which also holds settings of yours. Delete the OSUITE_ lines yourself.`);
    else changes.push({ relative: env, body: null, secret: true });
    changes.push(...['.identity.json', '.connect.json'].map(suffix => env + suffix)
      .filter(relative => own(relative)?.isFile()).map(relative => ({ relative, body: null, secret: true })));
  }
  changes.push(...['', '.identity.json', '.onboarding.json'].map(suffix => TERMINAL_ENV_PATH + suffix)
    .filter(relative => own(relative)?.isFile()).map(relative => ({ relative, body: null, secret: true })));
  if (changes.length && own('.osuite/.env')?.isFile()) kept.push('.osuite/.env, because an app with the SDK can use it');
  return { changes, kept };
}

function describe(changes) {
  const lines = changes.filter(change => !change.bundled && !change.secret).map(change => change.body === null ? change.relative : `OSuite entries in ${change.relative}`);
  for (const folder of new Set(changes.map(change => change.bundled).filter(Boolean))) lines.push(`OSuite files in ${folder}`);
  if (changes.some(change => change.secret)) lines.push('OSuite credentials of this project');
  return lines;
}

/** What `osuite uninstall` would take away, in words. */
export function setupTargets({ projectRoot = process.cwd(), env = process.env } = {}) {
  const root = machineRoot();
  const computer = MACHINE_RUNTIMES.filter(runtime => installedForComputer(runtime, env)).map(runtime => `OSuite entries in ${tilde(hostFile(runtime, env))}`);
  if (fs.existsSync(root)) computer.push(tilde(root));
  const home = path.resolve(projectRoot) === os.homedir();
  return { computer, project: home ? [] : describe(projectPlan(projectRoot).changes) };
}

/** Settings first, so nothing is left that calls a file which is gone. */
export function removeProjectSetup(projectRoot) {
  const { changes, kept } = projectPlan(projectRoot);
  for (const { relative, before, body } of changes) {
    const target = path.join(projectRoot, relative);
    if (before && digest(readText(target)) !== before) throw stop(`${relative} changed while OSuite was working. Run the same command again.`);
    if (body === null) { fs.unlinkSync(target); continue; }
    const temporary = `${target}.osuite-${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, body, { flag: 'wx', mode: fs.statSync(target).mode & 0o777 });
      fs.renameSync(temporary, target);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  // Empty folders go too. A folder with anything of the person's in it stays.
  const folders = PROJECT_FOLDERS.flatMap(folder => [`${folder}/runtime/project`, `${folder}/runtime`, `${folder}/hooks`, `${folder}/server`, folder]);
  for (const relative of changes.length ? [...folders, '.osuite/terminal', '.osuite'] : []) {
    try { fs.rmdirSync(path.join(projectRoot, relative)); } catch { /* Missing, or not empty. */ }
  }
  return { removed: describe(changes), kept };
}
