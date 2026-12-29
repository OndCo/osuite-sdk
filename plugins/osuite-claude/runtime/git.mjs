import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { canonicalJson, sha256 } from './protocol.mjs';

// Told when a file or Git gave no answer although there may be one. The evidence
// says so, and that is all in a hook. The service of a computer may lack rights
// that the agent has, so it sets this and hands the event back.
export const evidence = { unread() {} };
const absent = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code) || evidence.unread();
const holdsGit = folder => { try { return Boolean(statSync(path.join(folder, '.git'))); } catch (error) { absent(error); return false; } };

export function collectGitPublication(command, cwd = process.cwd(), env = process.env) {
  const match = /^git push ([A-Za-z0-9][A-Za-z0-9_-]*) ([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(command);
  if (!match || match[0] !== command || ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_NAMESPACE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS'].some(key => env[key])) return null;
  const [, remote, branch] = match;
  // All subprocesses are local metadata reads. Bound the whole collection, not
  // just each read, so evidence gathering cannot consume the host hook timeout.
  const deadline = performance.now() + 1500;
  function git(args, optional = false) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error('Git evidence deadline');
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: Math.min(500, remaining), maxBuffer: 65536, windowsHide: true });
    if (result.error) throw new Error('Git evidence unavailable');
    if (optional && result.status === 1) return '';
    if (result.status !== 0) throw new Error('Git evidence unavailable');
    return result.stdout.trim();
  }
  try {
    for (const [key, allowed] of [[`remote.${remote}.mirror`, ['', 'false']], ['push.followTags', ['', 'false']],
      ['push.recurseSubmodules', ['', 'no']], [`remote.${remote}.receivepack`, ['']], ['push.pushOption', ['']]]) {
      if (!allowed.includes(git(['config', '--get-all', key], true))) return null;
    }
    const urls = git(['remote', 'get-url', '--push', '--all', remote]).split(/\r?\n/);
    if (urls.length !== 1) return null;
    const address = ['git@github.com:', 'https://github.com/', 'ssh://git@github.com/'].find(prefix => urls[0].startsWith(prefix));
    const repository = address && /^([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*?)(?:\.git)?$/.exec(urls[0].slice(address.length));
    if (!repository) return null;
    const commit = git(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return null;
    return { schema_version: 'osuite.git_publication.v1', repository: `github.com/${repository[1]}`, remote, branch,
      working_directory: realpathSync(cwd), push_url: urls[0], source_commit: commit, command };
  } catch { evidence.unread(); return null; }
}

const LEAVES_FOLDER = /(?:^|[\s;&|({'"`])(?:cd|chdir|pushd)(?:[\s<>&]|$)|\sgit\s+-C\b|^git\s+-C\b|--git-dir|--work-tree|(?:^|[\s;&|({'"`])(?:env|sudo)(?=\s)[^;|&\n]*?\s(?:-\w*[CD]|--chdir)|-execdir\b|\bGIT_(?:DIR|WORK_TREE|COMMON_DIR|NAMESPACE|CONFIG\w*)=/;

// Which project a call works in: a name to show, and an ID that says nothing
// about where the folder is. `opened`: the folder the agent was started in,
// which counts as one project even without Git. Studio sees from the command
// whether it also reaches somewhere else.
export function currentProject(folder, opened = null) {
  const root = projectRoot(folder, opened)?.root;
  return root ? { id: sha256(root).slice(0, 16), name: path.basename(root).slice(0, 80) || root } : null;
}

export const sameProject = (one, other) => one !== null && other !== null && projectRoot(one)?.root === projectRoot(other)?.root;

// The same folder, written the way the agent writes `folder`: its paths may
// lead through a link. Sent with the request and not kept.
export function projectFolder(folder, opened = null) {
  const found = projectRoot(folder, opened);
  if (!found) return null;
  const { root, start, real } = found, up = path.relative(root, start).split(path.sep).filter(Boolean).length;
  const written = path.resolve(folder, ...Array(up).fill('..'));
  return real(written) === root ? written : root;
}

function projectRoot(folder, opened = null) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return null;
  // A link may lead into another project. The last parts may not exist yet.
  const real = value => {
    try { return realpathSync(value); } catch (error) { absent(error); const above = path.dirname(value); return above === value ? value : path.join(real(above), path.basename(value)); }
  };
  const start = real(folder), session = typeof opened === 'string' && path.isAbsolute(opened) ? real(opened) : null;
  let root = session && !path.relative(session, start).startsWith('..') ? session : start;
  for (let at = start; ; at = path.dirname(at)) {
    if (holdsGit(at)) { root = at; break; }
    if (at === path.dirname(at)) break;
  }
  return { root, start, real };
}

// A commit message is no step, even when it says "Fix A & B" or "do not cd".
// `said`: the command without its messages. `steps`: also without any other
// quoted text, and with `\cd` and `"cd"` written as `cd`. Where only a shell
// can tell what is quoted, nothing is left out.
const QUOTED = /'[^']*'|"(?:\\[^]|[^"\\$`]|\$(?![({\\]))*"/y;
// Nobody can give these a meaning of their own, as an alias or `eval` would.
const TAKES_MESSAGE = /^\s*(?:git\s+(?:commit|merge|tag|stash|notes)|(?:gh|glab|hub)\s+(?:pr|mr|issue|release))\s(?:[^]*\s)?(?:-[aqsSv]*m|--(?:message|title|body|notes))[ \t=]*$/;
// "$(cat <<'EOF' ... EOF)", which ends at the first line that is only the word.
function quotedDocument(text, at) {
  const [opening, , word] = /^"\$\(cat <<[ \t]*(['"])(\w+)\1\n/.exec(text.slice(at, at + 200)) || [];
  if (!opening) return null;
  const from = at + opening.length, end = text.indexOf(`\n${word}\n`, from - 1) + 1;
  // The bash of macOS takes a `)` in it for the end. After that these start a step.
  const bracket = end && text.slice(from, end).indexOf(')');
  if (!end || (bracket >= 0 && /["$`]/.test(text.slice(from + bracket, end)))) return null;
  const close = /\s*\)"/y;
  close.lastIndex = end + word.length + 1;
  return close.test(text) ? text.slice(at, close.lastIndex) : null;
}
function withoutMessages(text) {
  let said = '', steps = '', step = 0;
  for (let at = 0; at < text.length;) {
    const char = text[at], next = text[at + 1];
    if (char === '\\') {
      said += next === '\n' ? ' ' : text.slice(at, at + 2); steps += next === '\n' ? '' : /\w/.test(next) ? next : '_'; at += 2;
    } else if (char === "'" || char === '"') {
      QUOTED.lastIndex = at;
      const quoted = text[at - 1] !== '$' && (QUOTED.exec(text)?.[0] ?? quotedDocument(text, at));
      if (!quoted) return { said: text, steps: text.replace(/\$?['"]|\\/g, '') };
      said += TAKES_MESSAGE.test(said.slice(step)) ? '_' : quoted; steps += /^.[\w./~@:=+-]*.$/.test(quoted) ? quoted.slice(1, -1) : '_'; at += quoted.length;
    } else if ((char === '#' && /^$|[\s;&|()]$/.test(said)) || (char === '<' && next === '<') || char === '`') {
      return { said: text, steps: text.replace(/\$?['"]|\\/g, '') };
    } else {
      said += char; steps += char; at += 1;
      if (/[\n;&|(){}]/.test(char)) step = said.length;
    }
  }
  return { said, steps };
}

// The one folder a command works in. null when there may be several, or when
// only the shell can tell.
const FOLDER = String.raw`('[^']*'|"[^"$\`\\]*"|[^\s'"$\`\\*?[\]{};|&<>()]+)`;
const ENTERS = new RegExp(String.raw`^\s*cd\s+${FOLDER}\s*&&`), NAMES = new RegExp(String.raw`^\s*git\s+-C\s+${FOLDER}\s`);
function workingFolder(command, cwd) {
  const entered = ENTERS.exec(command), found = entered || NAMES.exec(command);
  const { said, steps } = withoutMessages(found ? command.slice(found[0].length) : command);
  if ([said, said.replace(/\$?['"]|\\/g, ''), steps].some(words => LEAVES_FOLDER.test(words)) || (found && !entered && /\b(?:git|gh|glab|hub)\b/.test(said))) return null;
  if (!found) return cwd;
  const folder = found[1].replace(/^~(?=\/|$)/, homedir).replace(/^(['"])(.*)\1$/s, '$2');
  // With CDPATH a plain name can lead somewhere else.
  if (/^[-~]/.test(folder) || (process.env.CDPATH && !/^\.{0,2}\//.test(folder))) return null;
  const real = place => { try { return realpathSync(place); } catch (error) { absent(error); return null; } };
  const here = real(cwd), target = path.resolve(cwd, folder), there = real(target);
  // In a folder reached through a link, `..` depends on who follows it.
  if (!there || (!path.isAbsolute(folder) && (!here || there !== real(path.resolve(here, folder))))) return null;
  // `cd a && b & c`: most shells run `c` where they were before the `cd`.
  // Within one repository that makes no difference. To dash `&>` is a `&`, too.
  return entered && /(?<![&<>|])&(?!&)/.test(steps) && (!here || projectRoot(here).root !== projectRoot(there).root) ? null : target;
}

// Where HEAD points, every branch and tag, and where a push goes. null outside
// a repository, undefined when Git gave no answer.
function readRepository(cwd) {
  const until = performance.now() + 1000;
  const git = (...args) => {
    const { error, status, stdout, stderr } = spawnSync('git', args, { cwd, env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8',
      timeout: Math.max(1, Math.floor(until - performance.now())), maxBuffer: 16_777_216, windowsHide: true });
    // 1: there is nothing of the kind, such as no commit yet.
    return { text: !error && (status === 0 || status === 1) ? stdout.trim() : undefined, outside: status === 128 && /not a git repository/i.test(stderr) };
  };
  const head = git('symbolic-ref', '-q', 'HEAD');
  if (head.text === undefined) return head.outside ? null : undefined;
  const refs = git('show-ref', '--head', '--heads', '--tags').text, settings = git('config', '--get-regexp', '^(remote|branch|push|url)[.]').text;
  return refs === undefined || settings === undefined ? undefined : { head: head.text, refs, settings };
}

const setting = (settings, name) => settings.split('\n').findLast(line => line.startsWith(`${name} `))?.slice(name.length + 1);
const TO_UPSTREAM = ['upstream', 'tracking'];

// The branch that a push without a branch name updates, where Git is set to
// update just one.
function pushedBranch({ head, settings }) {
  const branch = /^refs\/heads\/(\S{1,200})$/.exec(head)?.[1];
  const how = setting(settings, 'push.default');
  if (!branch || how === 'matching' || /^remote\..+\.(?:push |mirror(?! false$))/m.test(settings)) return undefined;
  return TO_UPSTREAM.includes(how) ? setting(settings, `branch.${branch}.merge`)?.replace(/^refs\/heads\//, '') ?? branch : branch;
}

// Whether `git push origin a` may update another branch than `a`.
function renamesBranches({ settings }) {
  return /^remote\..+\.push /m.test(settings) || (TO_UPSTREAM.includes(setting(settings, 'push.default'))
    && Array.from(settings.matchAll(/^branch\.(.+)\.merge (?:refs\/heads\/)?(.+)$/gm)).some(([, branch, updated]) => branch !== updated));
}

// What a command that sends or rewrites commits does depends on the repository.
// A rule about shared branches needs the branch of a push that names none. An
// approval covers one state of the repository: with another branch, commit or
// address the same words are another request. A state that nobody could read
// belongs to this one call.
const USES_REPOSITORY = /\bgit\b[^\n;|&]*\s(?:push|merge|rebase|reset|revert|cherry-pick|clean|update-ref|branch\s+-\S*(?:[dDmMfcC]\b|delete|move|force|copy))|\b(?:gh|glab|hub)\s/;
// `named`: a folder that only the input of the tool names. A host may pass it
// over, so when it leads to another repository nobody can tell.
export function repositoryEvidence(command, cwd = process.cwd(), callId = randomUUID(), named = cwd) {
  if (!USES_REPOSITORY.test(command)) return {};
  const folder = workingFolder(command, cwd), known = folder !== null && (named === cwd || sameProject(folder, workingFolder(command, named)));
  const state = known ? readRepository(folder) : undefined;
  if (state === null) {
    // Git says the same about a repository that it may not read.
    for (let at = folder; ; at = path.dirname(at)) {
      if (holdsGit(at)) evidence.unread();
      if (at === path.dirname(at)) return {};
    }
  }
  if (!state && known) evidence.unread();
  const pushes = state && /\bgit\b[^\n;|&]*\spush\b/.test(command), branch = pushes && pushedBranch(state);
  return { ...(branch ? { git_push_branch: branch } : {}), ...(pushes && renamesBranches(state) ? { git_push_renames: true } : {}), git_state: state ? sha256(canonicalJson(state)) : `unknown:${callId}` };
}

export function validateGitPublication(context, payload) {
  try {
    const expected = JSON.parse(context.input_summary || '{}').git_publication;
    if (!expected) return true;
    const current = collectGitPublication(expected.command, expected.working_directory);
    const returned = payload?.action || payload;
    const actual = JSON.parse(returned?.input_summary || '{}').git_publication;
    return canonicalJson(expected) === canonicalJson(current) && canonicalJson(expected) === canonicalJson(actual);
  } catch { return false; }
}
