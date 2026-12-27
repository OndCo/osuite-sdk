import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { SECURITY_PATTERNS } from './common.mjs';
import { evidence } from './git.mjs';
import { canonicalJson, isObject, sha256 } from './protocol.mjs';
import { packageScriptCall, parseShell, RUNNERS } from './shell.mjs';

const MAX_BYTES = 1024 * 1024;
// Bound filesystem work even for commands with thousands of distinct paths.
const MAX_FOLDERS = 64;
const MAX_SCRIPTS = 200;
const READ_ONLY = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const SHOWN = 8;
const PREVIEW = 2048;
const words = text => new Set(text.split(' '));
const KEYWORDS = words('if then else elif do while until !');
const SHELLS = words('sh bash zsh dash ksh ash');
const MANAGERS = words('npm pnpm yarn bun npx bunx pnpx');
const SERVERS = words('start-server-and-test server-test start-test');
const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
const HINT = new RegExp(/\b(?:npm|pnpm|yarn(?:pkg)?|bun|npx|bunx|pnpx|corepack|cross-env|npm-run-all2?|run-[sp]|concurrently|start-server-and-test|server-test|start-test)\b|--run\b/.source, CASE_INSENSITIVE ? 'i' : '');
const DATA = words('echo printf : test [ [[ git gh glab curl jq wc diff cmp stat file cksum shasum sha256sum md5sum grep rg sed awk cat head tail ls which type pgrep pkill kill ps');
const EVALUATORS = words('osascript expect at batch');
const CONFIG = /^(?:npm|pnpm|yarn|bun)_config_\w+(?:=|$)/i;
const CHANGES = words('clone checkout switch pull merge rebase reset restore stash cherry-pick revert am apply bisect');
const options = (flags = '', values = '') => [words(flags), words(values)];
const WRAPPERS = {
  time: options('-p -l -h -lp -pl -a --append -v --verbose', '-o --output -f --format'),
  env: options('-i --ignore-environment -0 --null -v', '-u --unset -C --chdir'),
  nice: options('', '-n --adjustment'),
  timeout: options('--preserve-status --foreground -v --verbose', '-k --kill-after -s --signal'),
  sudo: options('-E -H -n -S -k -b -i -s --preserve-env', '-u --user -g --group -h --host -p --prompt -C -T -D --chdir -R --chroot -r -t'),
  xargs: options('-0 -r -t -p -x --null --no-run-if-empty', '-a -d -E -I -J --replace -L -n -P -s -S -R --arg-file --delimiter --max-lines --max-args --max-procs --max-chars'),
  exec: options('-c -l', '-a'), command: options('-p'), builtin: options(), nohup: options(), corepack: options(), 'cross-env': options(),
};

function uncertain() { throw new Error('Unresolved package script'); }
function unread(error) {
  if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) evidence.unread();
}

function executable(word) {
  let name = path.basename(word);
  const at = name.indexOf('@');
  if (at > 0) name = name.slice(0, at);
  if (CASE_INSENSITIVE) name = name.toLowerCase();
  return name === 'yarnpkg' ? 'yarn' : name;
}

function program(argv, cwd, state, i = 0) {
  let indirect = false, xargs = false, replace;
  while (i < argv.length) {
    const word = argv[i++];
    if (KEYWORDS.has(word)) continue;
    if (/^[A-Za-z_]\w*=/.test(word)) {
      if (CONFIG.test(word)) state.config = true;
      if (word.startsWith('HOME=')) state.homeChanged = true;
      if (word.startsWith('CDPATH=')) state.cdpath = true;
      continue;
    }
    if (word.includes('$')) return { name: word, i, cwd };
    const name = executable(word);
    if (MANAGERS.has(name)) {
      const call = packageScriptCall(name, argv, i, xargs);
      if (call?.next !== undefined) {
        if (call.dir) cwd = state.cd(cwd, call.dir);
        i = call.next;
        indirect = true;
        continue;
      }
      return { name, i, cwd, call, xargs };
    }
    if (!Object.hasOwn(WRAPPERS, name)) return { name, i, cwd, indirect, xargs };
    if (name !== 'builtin' && name !== 'time') indirect = true;
    if (name === 'xargs') { xargs = true; replace = undefined; }
    const [flags, values] = WRAPPERS[name];
    while (argv[i]?.startsWith('-')) {
      const option = argv[i++];
      if (option === '--') break;
      if (name === 'command' && (option === '-v' || option === '-V')) return {};
      const eq = option.indexOf('=');
      const flag = eq >= 0 ? option.slice(0, eq) : option.length > 2 && values.has(option.slice(0, 2)) ? option.slice(0, 2) : option;
      if (flags.has(flag)) continue;
      if (!values.has(flag)) {
        if (argv.slice(i - 1).some(arg => HINT.test(arg))) uncertain();
        return {};
      }
      const value = eq >= 0 ? option.slice(eq + 1) : option.slice(flag.length) || (flag === '--replace' ? '{}' : argv[i++]);
      if (name === 'xargs' && ['-I', '-J', '--replace'].includes(flag)) replace = value;
      if (flag === '--chdir' || (name === 'env' && flag === '-C') || (name === 'sudo' && flag === '-D')) cwd = state.cd(cwd, value);
    }
    if (name === 'xargs' && replace) {
      if ((state.budget -= argv.length - i) < 0) uncertain();
      const rest = argv.slice(i);
      if (rest.some(arg => HINT.test(arg)) && (rest.some(arg => arg.includes(replace))
          || (replace === '{}' && rest.slice(1).some(arg => arg.includes(rest[0]))))) uncertain();
    }
    if (name === 'timeout') i++;
  }
  return {};
}

function manifestGlob(arg) {
  const pattern = path.basename(arg);
  if (!/[*?{[]/.test(pattern)) return false;
  if (path.matchesGlob) return path.matchesGlob('package.json', pattern);
  // On older Node versions a literal suffix can still rule the file out.
  return 'package.json'.endsWith(pattern.split(/[*?}\]]/).at(-1));
}

function targetsPackage(cwd, dir) {
  if (!cwd || !dir || /[$*?[]/.test(dir)) return true;
  const relative = path.relative(path.resolve(cwd, dir), cwd);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

function changesManifest(name, args, cwd) {
  if (['cp', 'mv', 'rsync', 'install', 'ln'].includes(name)) {
    const files = [];
    let dir;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (name !== 'rsync' && (arg === '-t' || arg === '--target-directory')) dir = args[++i];
      else if (name !== 'rsync' && /^(?:-t.|--target-directory=)/.test(arg)) dir = arg.replace(/^(?:-t|--target-directory=)/, '');
      else if (!arg.startsWith('-')) files.push(arg);
    }
    const dest = dir ?? files.pop();
    if (!dest || path.basename(dest) === 'package.json') return true;
    if (name === 'mv' && files.some(file => path.basename(file) === 'package.json' || manifestGlob(file))) return true;
    return targetsPackage(cwd, dest) && files.some(file => /[*?{[]|\/$|\/\.$/.test(file)
      || (path.basename(file) === 'package.json' && file !== 'package.json' && file !== './package.json'));
  }
  if (name === 'tar' || name === 'unzip') {
    const tar = name === 'tar';
    let extract = !tar, dir = '.';
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === (tar ? '-C' : '-d') || (tar && arg === '--directory')) dir = args[++i];
      else if (tar ? /^(-C.|--directory=)/.test(arg) : /^-d./.test(arg)) dir = arg.replace(/^(?:-C|-d|--directory=)/, '');
      else if (!tar && /^-[a-zA-Z]*[ltpZ]/.test(arg)) return false;
      else if (tar && (['--extract', '--get'].includes(arg) || /^-[a-zA-Z]*x/.test(arg) || (!i && /^[a-zA-Z]*x/.test(arg)))) extract = true;
    }
    return extract && targetsPackage(cwd, dir);
  }
  if (name === 'patch') return true;
  if (name === 'git' || name === 'gh' || name === 'glab') {
    let i = 0;
    while (args[i]?.startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '-R', '--repo'].includes(args[i]) ? 2 : 1;
    const verb = args[i], sub = args[i + 1];
    if (name !== 'git') return verb === 'co' || (['pr', 'mr'].includes(verb) && sub === 'checkout')
      || (verb === 'repo' && sub === 'clone') || args.some(arg => arg.includes('package.json'));
    return CHANGES.has(verb) || (verb === 'worktree' && sub === 'add') || (verb === 'submodule' && args.includes('update'))
      || (['mv', 'rm'].includes(verb) && args.some(arg => arg.includes('package.json')));
  }
  if (['sed', 'perl', 'ruby'].includes(name) && args.some(arg => /^-[a-zA-Z]*i|^--in-place/.test(arg))) {
    return args.some(arg => arg.includes('package.json') || manifestGlob(arg));
  }
  return (!DATA.has(name) || name === 'curl') && args.some(arg => arg.includes('package.json'));
}

// Programs that hand part of their arguments, or their input, to a shell.
function runsText(name, args, fed) {
  if (EVALUATORS.has(name) && fed) return true;
  const hands = name === 'git' ? args.some((arg, i) => arg === 'foreach' || arg === '-x' || arg.startsWith('--exec')
    || /^alias\.[^=]+=!/.test(arg) || (arg === 'run' && args[i - 1] === 'bisect'))
    : name === 'awk' ? args.some(arg => /\bsystem\s*\(|\|\s*"/.test(arg)) : EVALUATORS.has(name);
  return hands && args.some(arg => HINT.test(arg));
}

function ansiEscape(text, i) {
  const code = text[i];
  const simple = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  if (code === 'c') return [String.fromCharCode(text.charCodeAt(i + 1) & 31), i + 2];
  const digits = /^(?:x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3})/.exec(text.slice(i, i + 9))?.[0];
  if (digits) {
    const number = /^\d/.test(code) ? parseInt(digits, 8) % 256 : parseInt(digits.slice(1), 16);
    if (!number) uncertain();
    return [String.fromCodePoint(number), i + digits.length];
  }
  return [simple[code] ?? ("\\'\"?".includes(code) ? code : '\\' + code), i + 1];
}

function inspect(argv, proc, state, depth, fed = false) {
  const { name, i, cwd, call, xargs } = proc;
  if (!name) return;
  const nested = command => scan(command, cwd, state, depth + 1);
  if (call?.command) return nested(call.command);
  if (call?.changed) { state.changed = true; return; }
  if (call?.opaque) {
    if (argv.slice(i).some(arg => HINT.test(arg))) uncertain();
    return;
  }
  if (MANAGERS.has(name)) {
    if (call) state.visit(call, cwd, false, name);
    if (state.manifest && argv.slice(i).some(arg => arg.includes('package.json'))) state.changed = true;
    return;
  }
  if (name.includes('$') || name === 'trap' || (fed && ['.', 'source'].includes(name))) {
    if (state.hint || (name.includes('$') && ['run', 'test', 'start'].includes(argv[i]))) uncertain();
    return;
  }
  if (SHELLS.has(name)) {
    for (let j = i; argv[j] && /^[-+]/.test(argv[j]); j++) {
      if (argv[j] === '--') break;
      const option = argv[j];
      if (option.startsWith('--')) {
        if (['--rcfile', '--init-file'].includes(option)) j++;
        continue;
      }
      if (name !== 'zsh' || !/o./.test(option)) j += option.match(name === 'zsh' ? /o/g : /o/gi)?.length || 0;
      if (option.includes('c')) {
        if (xargs && state.hint) uncertain();
        if (argv[j + 1]) nested(argv[j + 1]);
        return;
      }
      if (option.includes('s')) fed = true;
    }
    if (fed && state.hint) uncertain();
    return;
  }
  if (SERVERS.has(name)) {
    if (argv.length - i < 3 || (argv.length - i) % 2 === 0) uncertain();
    for (let j = i; j < argv.length; j += 2) {
      const task = argv[j];
      if (!task || task.startsWith('-') || (j + 1 < argv.length && !/^(?:https?:\/\/\S+|\d+)$/.test(argv[j + 1]))) uncertain();
      if (/\s/.test(task)) nested(task);
      else state.visit({ name: task }, cwd);
    }
    return;
  }
  if (RUNNERS.has(name)) {
    if (xargs) uncertain();
    for (let j = i; j < argv.length; j++) {
      const arg = argv[j];
      if (arg.startsWith('-')) continue;
      if (name !== 'concurrently') {
        const task = arg.split(/\s/, 1)[0];
        if (/[!@+()|]/.test(task)) uncertain();
        state.visit({ name: task }, cwd);
      } else {
        const script = /^(?:npm|pnpm|yarn|bun|node):(\S+)/.exec(arg)?.[1];
        if (script) state.visit({ name: script }, cwd);
        else nested(arg);
      }
    }
    return;
  }
  const args = argv.slice(i);
  if (state.hint && runsText(name, args, fed)) uncertain();
  if (name === 'set' && args.some((arg, i) => /^-[a-zA-Z]*P/.test(arg) || (arg === '-o' && args[i + 1] === 'physical'))) state.config = true;
  if (name === 'export' || (['declare', 'typeset'].includes(name) && args.some(arg => /^-[a-zA-Z]*x/.test(arg)))) {
    if (args.some(arg => CONFIG.test(arg))) state.config = true;
    if (args.some(arg => arg.startsWith('HOME='))) state.homeChanged = true;
    if (args.some(arg => /^CDPATH(?:=|$)/.test(arg))) state.cdpath = true;
  }
  if (changesManifest(name, args, cwd)) state.changed = true;
  if (DATA.has(name) || (/^python[\d.]*$/.test(name) && args.includes('-c'))) return;
  if (name === 'node') {
    const run = args.findIndex(arg => /^--run(?:=|$)/.test(arg));
    for (let j = 0; j < args.length && args[j] !== '--'; j++) {
      const arg = args[j];
      if (arg === '--run' || arg.startsWith('--run=')) {
        const script = arg === '--run' ? args[++j] : arg.slice(6);
        const split = args.indexOf('--', j + 1);
        return state.visit({ name: script, only: true, forwarded: split < 0 ? [] : args.slice(split + 1) }, cwd);
      }
      if (['-e', '--eval', '-p', '--print'].includes(arg)) return;
      if (!arg.startsWith('-')) break;
      if (['-r', '--require', '--import', '--env-file', '--env-file-if-exists', '--loader', '--experimental-loader'].includes(arg)) j++;
      else if (j < run && !['--no-warnings', '--enable-source-maps', '--trace-warnings'].includes(arg)) uncertain();
    }
  }
  if (state.probe) return;
  // Probing must not add evidence or change the enclosing shell's state.
  for (let j = i; j < argv.length; j++) {
    const arg = argv[j];
    if (depth === 0 && j >= state.literal && /\s|[;&|]/.test(arg)) continue;
    if (!HINT.test(arg) && arg !== 'node') continue;
    const probe = { ...state, probe: true, visit: (call, base) => state.visit(call, base, true) };
    if (/\s/.test(arg)) {
      const candidates = [];
      probe.visit = (call, base) => candidates.push([call, base]);
      try { scan(arg, cwd, probe, depth + 1); }
      catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      for (const [call, base] of candidates) state.visit(call, base, true);
    } else {
      if ((state.budget -= argv.length - j) < 0) uncertain();
      inspect(argv, program(argv, cwd, probe, j), probe, depth);
    }
  }
}

// Backticks remove one level of escaping before the shell reads the command.
function backticks(text, i, cwd, state, depth) {
  let body = '';
  while (i < text.length) {
    const c = text[i++];
    if (c === '`') {
      if (body) scan(body, cwd, state, depth + 1);
      return i;
    }
    if (c === '\\' && '$`\\'.includes(text[i])) body += text[i++];
    else body += c;
  }
  uncertain();
}

function documentBody(text, start, doc) {
  for (let line = start; line < text.length;) {
    let end = text.indexOf('\n', line);
    if (end < 0) end = text.length;
    let at = line;
    if (doc.tabs) while (text[at] === '\t') at++;
    if (end - at === doc.word.length && text.startsWith(doc.word, at)) {
      return { body: text.slice(start, line), next: end + 1 };
    }
    line = end + 1;
  }
  uncertain();
}

// Nested substitutions consume their own closing delimiter, leaving the
// surrounding word, quotes and working directory intact.
function scan(text, cwd, state, depth = 0, start = 0, stop = '', expansionsOnly = false, evaluated = false) {
  if (depth > 8) uncertain();
  const groups = [], docs = [], loops = [], cases = [];
  let argv = [], word = '', quote = '', started = false, quoted = false, redirect = '';
  let homeWord = -1, comment = false;
  let previous = '', listStart = cwd, control = 0, pending = 0, conditional = false, fed = false;

  function flush() {
    if (!started) return;
    if (redirect === '<<' || redirect === '<<-') {
      docs.push({ word, quoted, tabs: redirect === '<<-' });
    } else if (!redirect) argv.push(word);
    else if (redirect === '<<<' || redirect === '<') fed = true;
    else if (redirect.includes('>') && word.includes('package.json')) state.changed = true;
    word = redirect = '';
    started = quoted = false;
  }

  function finish(op, guarded = false) {
    flush();
    if (redirect) uncertain();
    if (!argv.length) {
      if (['&&', '||', '|'].includes(op)) previous = op;
      return;
    }
    const first = argv[0];
    if (first === 'function') state.defines = true;
    for (const token of argv) {
      if (['if', 'while', 'for', 'until', 'case'].includes(token)) control++;
      if (['for', 'while', 'until'].includes(token)) loops.push(state.calls);
      if (token === 'case') {
        if (stop === ')') uncertain();
        cases.push(groups.length);
      }
      if (!KEYWORDS.has(token)) break;
    }
    if (first === 'done') loops.pop();
    if (first === 'esac') cases.pop();
    if (['fi', 'done', 'esac'].includes(first)) control--;
    const proc = program(argv, cwd, state);
    const { name, i, cwd: base } = proc;
    for (; pending < docs.length; pending++) Object.assign(docs[pending], {
      shell: SHELLS.has(name), writes: !DATA.has(name) || ['curl', 'gh', 'glab'].includes(name), cwd: base, calls: state.calls,
    });
    if (['cd', 'chdir', 'pushd', 'popd'].includes(name)) {
      state.moved = true;
      // A later loop iteration can run earlier scripts in the new directory.
      if (state.calls > loops[0]) uncertain();
      if (argv[i] === '-P') state.config = true;
      const at = argv[i] === '--' ? i + 1 : i;
      let dir = argv[at];
      if (homeWord === at && !state.homeChanged && process.env.HOME) {
        dir = dir.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => process.env.HOME);
      }
      const simple = !control && !proc.indirect && !evaluated && (guarded || !['||', '|', '&'].includes(op))
        && !['||', '|'].includes(previous) && (name === 'cd' || name === 'chdir') && argv.length === at + 1;
      cwd = simple && (!state.cdpath || path.isAbsolute(dir)) ? state.cd(base, dir) : null;
      conditional = previous === '&&';
    } else if (name === 'eval') cwd = scan(argv.slice(i).join(' '), base, state, depth + 1, 0, '', false, true);
    else {
      if (name?.includes('{') && state.hint && HINT.test(name)) uncertain();
      inspect(argv, proc, state, depth, fed || previous === '|');
    }
    argv = [];
    homeWord = -1;
    fed = false;
    previous = op;
  }

  let i = start;
  while (i < text.length) {
    const c = text[i++], next = text[i];
    if (quote === 'ansi' || quote === "'") {
      if (c === "'") quote = '';
      else if (quote === 'ansi' && c === '\\') {
        const [value, end] = ansiEscape(text, i);
        word += value;
        i = end;
      } else word += c;
      continue;
    }
    if (c === '\\') {
      if (next === undefined) uncertain();
      if (quote === '"' && !'$`"\\\n'.includes(next)) { word += c; continue; }
      i++;
      if (!expansionsOnly && next !== '\n') { word += next; quoted = started = true; }
      continue;
    }
    if ((c === '$' && next === '(') || c === '`' || (!quote && !expansionsOnly && (c === '<' || c === '>') && next === '(')) {
      if (c === '<' || c === '>') fed = true;
      i = c === '`' ? backticks(text, i, cwd, state, depth) : scan(text, cwd, state, depth + 1, i + 1, ')');
      if (!expansionsOnly) { word += '$'; started = true; }
      continue;
    }
    if (expansionsOnly) continue;
    if (!redirect && !word && ((!started && c === '~') || (c === '$' && (text.startsWith('HOME', i) || text.startsWith('{HOME}', i))))) homeWord = argv.length;
    if (quote) {
      if (c === quote) quote = '';
      else word += c;
      continue;
    }
    if (c === '"' || c === "'" || (c === '$' && next === "'")) {
      quote = c === '$' ? 'ansi' : c;
      if (c === '$') i++;
      quoted = started = true;
      continue;
    }
    if (c === '#' && !started) {
      while (i < text.length && text[i] !== '\n') i++;
      comment = i === text.length;
      continue;
    }
    if (c === ' ' || c === '\t') { flush(); continue; }
    if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      if (/^\d+$/.test(word) && !quoted) { word = ''; started = false; }
      flush();
      redirect = c;
      if (next === c || next === '&' || next === '>') redirect += text[i++];
      if (redirect === '<<' && (text[i] === '-' || text[i] === '<')) redirect += text[i++];
      continue;
    }
    if (';&|\n()'.includes(c) || (!started && (c === '{' || c === '}') && (!next || ' \t\n;&|()'.includes(next)))) {
      const op = (c === '&' || c === '|') && c === next ? c + text[i++] : c;
      // A function body runs later, in a folder that is not known here.
      if (c === '(' && next === ')') state.defines = true;
      finish(op, op === '||' && /^[ \t]*(?:exit|return)(?:[ \t]+\d+)?[ \t]*(?:;|\n)/.test(text.slice(i)));
      if (c === ')' && cases.at(-1) === groups.length) continue;
      if (c === '(' || c === '{') {
        groups.push({ c, cwd, conditional, listStart });
        listStart = cwd;
        if (c === '{') control++;
        conditional = false;
      } else if (c === ')' && groups.at(-1)?.c === '(') ({ cwd, conditional, listStart } = groups.pop());
      else if (c === '}' && groups.at(-1)?.c === '{') { listStart = groups.pop().listStart; control--; }
      else if (c === ')' && stop === ')') return i;
      // The left side of && may have skipped the change of directory.
      if (conditional && op !== '&&' && op !== '|') { cwd = null; conditional = false; }
      // zsh and bash disagree about which side of a background list changes directory.
      if (op === '&' && cwd !== listStart) cwd = null;
      if ([';', '\n', '&'].includes(op)) listStart = cwd;
      if (c === '\n' && docs.length) {
        for (const doc of docs) {
          const { body, next } = documentBody(text, i, doc);
          i = next;
          if (doc.writes && body.includes('package.json')) {
            // Commands after <<EOF on the same line were read before the body.
            if (state.calls > doc.calls) uncertain();
            state.changed = true;
          }
          // Even a non-shell consumer receives the result of substitutions
          // in an unquoted here-document. Its literal text is data.
          if (doc.shell || !doc.quoted) scan(body, doc.cwd, state, depth + 1, 0, '', !doc.shell);
        }
        docs.length = pending = 0;
      }
      continue;
    }
    started = true;
    word += c;
  }
  if (quote || stop || docs.length || groups.length) throw new SyntaxError('Incomplete shell input');
  if (depth === 0 && state.script) {
    flush();
    // A single-quoted argument contributes one literal word to the final
    // command. Reuse the parsed prefix even when calls supply different words.
    const tail = argv, base = cwd, input = fed, before = previous, home = homeWord;
    const saved = { last: null, config: false, changed: false, moved: false, defines: false, ...state };
    state.script.finish = args => {
      Object.assign(state, saved);
      cwd = base;
      fed = input;
      previous = before;
      homeWord = home;
      state.literal = tail.length;
      state.hint ||= args.some(arg => HINT.test(arg));
      state.manifest ||= args.some(arg => arg.includes('package.json'));
      argv = comment ? tail : tail.concat(args);
      finish('');
      if (state.calls && state.defines && state.moved) uncertain();
      return state;
    };
  } else finish('');
  return cwd;
}

function workspaceConfig(at) {
  // Never open the user's config or follow a project link to it.
  const home = homedir();
  if (home && (at === path.resolve(home) || at === realpathSync.native(home))) return false;
  let fd;
  try {
    fd = openSync(path.join(at, '.npmrc'), READ_ONLY);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES || stat.nlink > 1) uncertain();
    // Match keys in a small rolling buffer. Never decode or keep a value.
    const bytes = Buffer.alloc(4096);
    const workspace = /^workspaces?(?:\[\])?$/i;
    let key = '', skip = false, count, size = 0;
    while ((count = readSync(fd, bytes))) {
      if ((size += count) > stat.size) uncertain();
      const bom = size === count && bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;
      for (let i = bom ? 3 : 0; i < count; i++) {
        const byte = bytes[i];
        if (byte === 10 || byte === 13 || byte === 61) {
          if (!skip && workspace.test(key)) return true;
          skip = byte === 61;
          key = '';
        } else if (!skip && byte !== 32 && byte !== 9) {
          const char = String.fromCharCode(byte);
          if (key.length === 12 || !'workspaces[]'.includes(char.toLowerCase())) skip = true;
          else key += char;
        }
      }
    }
    if (size !== stat.size) { evidence.unread(); uncertain(); }
    return !skip && workspace.test(key);
  } finally { closeSync(fd); }
}

function wordEnd(text, end) {
  while (end && end < text.length && !/\s/.test(text[end])) end--;
  return end;
}

const credential = /(?:pass[_-]?w(?:or)?d|pwd|secret|token|(?:api|secret|access|private)[_-]?key)$/i;
const literal = value => value && !/^\0+(?::\0+)*$/.test(value);

function hasSecret(text) {
  // Check the inside of substitutions separately from the dynamic value.
  const inner = [];
  text = text.replace(/\0/g, '_').replace(/\\\r?\n/g, '').replace(/\\\$/g, '_');
  for (let i = 0; i < 8 && /\$\(|`/.test(text); i++) {
    text = text.replace(/\$?\(([^()]*)\)|`([^`]*)`/g, (part, cmd, ticks) => {
      inner.push(cmd ?? ticks);
      return part[0] === '(' ? '_' : '\0';
    });
  }
  text = [text, ...inner].join('\n').replace(/\$(?:\{\w+\}|\w+|[?@*!#$-])/g, '\0');
  // Generic password and connection-string patterns also match pure expansions.
  const fixed = text.replace(/:\/\/\0+:\0+@/g, ':').replace(/(["'])\0+(?::\0+)*\1/g, '""');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) || SECURITY_PATTERNS.some(({ pattern }) => fixed.search(pattern) >= 0)) return true;

  // Keep comments, here-documents and unfinished quotes in the preview.
  const lines = [[text.replace(/#/g, '_').replace(/[<>]/g, ' $& ').replace(/[&()]/g, ';'), 0]];
  for (const [line, depth] of lines) for (const args of parseShell(line).segments) {
    let curl = false, mysql = false;
    for (const [i, word] of args.entries()) {
      if (depth < 8 && /[\s;|]/.test(word)) {
        lines.push([word, depth + 1]);
        if (/^-[a-z]*c/.test(args[i - 1]) || args[0] === 'concurrently') continue;
      }
      const name = executable(word);
      curl ||= name === 'curl';
      mysql ||= /^(?:mysql|mariadb)-?(?:dump|admin|check|import|show|slap|binlog|pump)?$/.test(name);
      const next = /^[-<>]/.test(args[i + 1]) ? '' : args[i + 1];
      const eq = word.indexOf('=');
      if (eq > 0 && credential.test(word.slice(0, eq)) && literal(word.slice(eq + 1))) return true;
      if (eq < 0 && word.startsWith('--') && credential.test(word) && literal(next)) return true;
      if (mysql && word.startsWith('-p') && literal(word.slice(2))) return true;
      const user = curl && /^(?:--user(?:=|$)|-[a-zA-Z]*?u)([\s\S]*)$/.exec(word);
      const auth = user && (user[1] || (!word.endsWith('=') && next));
      if (auth && auth.includes(':') && literal(auth)) return true;
      for (const [, pair] of word.matchAll(/:\/\/([^/@:]*:[^/@]*)@/g)) if (literal(pair)) return true;
    }
  }
  return false;
}

function manifest(folder) {
  for (let at = realpathSync.native(folder); ; at = path.dirname(at)) {
    let fd;
    try {
      fd = openSync(path.join(at, 'package.json'), READ_ONLY);
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (path.dirname(at) !== at) continue;
        return;
      }
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_BYTES) return null;
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes) !== stat.size) { evidence.unread(); return null; }
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, stat.size)));
      return { at, workspaces: data?.workspaces != null, scripts: isObject(data?.scripts) ? data.scripts : {} };
    } finally { closeSync(fd); }
  }
}

// Resolve calls in breadth-first order so a nested chain cannot crowd out
// the script on the command line. Package managers run scripts at the package root.
export function collectPackageEvidence(command, cwd, named = cwd) {
  try {
    const queue = [{ command, cwd }], followed = new Set();
    const directories = new Map(), targets = new Map(), scriptsByName = new Map();
    function cd(base, dir) {
      if (!dir || dir === '-' || /[$`*?[\]{}]|^~/.test(dir) || (!base && !path.isAbsolute(dir))) return null;
      const target = path.resolve(base || '.', dir);
      if (!directories.has(target)) {
        if (directories.size >= MAX_FOLDERS) uncertain();
        try { directories.set(target, statSync(target).isDirectory() ? target : null); }
        catch (error) { unread(error); directories.set(target, false); }
      }
      return directories.get(target);
    }

    function read(target, optional = false) {
      if (!targets.has(target)) {
        if (targets.size >= MAX_FOLDERS) uncertain();
        targets.set(target, manifest(target));
      }
      const file = targets.get(target);
      if (file === null || (!optional && !file)) uncertain();
      return file;
    }

    let source, remaining = 1500, argumentBudget = MAX_BYTES;
    for (const step of queue) {
      const { script, args } = step;
      const state = { cd, calls: 0, visit, script, cdpath: script?.cdpath ?? !!process.env.CDPATH, homeChanged: script?.homeChanged, budget: 65536 };
      try {
        if (script?.failed) continue;
        if (!script?.finish) {
          const text = step.command;
          state.hint = HINT.test(text);
          state.manifest = text.includes('package.json');
          scan(text, step.cwd, state);
          if (!script && state.calls && state.defines && state.moved) uncertain();
        }
        if (script) {
          const result = script.finish(args);
          step.changed = result.changed;
          step.last = result.last;
        }
      } catch (error) {
        if (!script) throw error;
        if (error.syscall) unread(error);
        if (!script.finish) script.failed = true;
        script.entry.more = true;
      }
      function visit(call, folder, probe = false, manager) {
        if (call === 'unknown' || state.config || state.changed || cwd !== named || !folder) uncertain();
        if (!call.events && (!call.name || /[$`*?[\]{}]/.test(call.name))) uncertain();
        const target = call.dir ? path.resolve(realpathSync.native(folder), call.dir) : folder;
        for (const dir of call.folders || []) {
          const arg = dir.replace(/^file:/, '').replace(/^\$(?:PWD\b|\{PWD\})/, '.');
          if (arg.includes('$')) uncertain();
          const { scripts } = read(path.resolve(target, arg));
          if (call.events.some(name => typeof scripts[name] === 'string')) uncertain();
        }
        if (call.explicitTarget) return;
        const file = read(target);
        const { scripts, at } = file;
        if (manager === 'npm' && (file.workspaceConfig ??= workspaceConfig(at))) uncertain();
        if (call.ancestors) {
          for (let dir = at; path.dirname(dir) !== dir;) {
            const parent = read(path.dirname(dir), true);
            if (!parent) break;
            const workspace = manager === 'pnpm'
              ? parent.pnpm ??= !!statSync(path.join(parent.at, 'pnpm-workspace.yaml'), { throwIfNoEntry: false })
              : parent.workspaces;
            // When an install starts in an outer package and descends into another,
            // pnpm and Yarn may still run hooks belonging to the starting package.
            if ((workspace || (manager !== 'npm' && parent.at === cwd))
                && call.events.some(name => typeof parent.scripts[name] === 'string')) uncertain();
            if (workspace) break;
            dir = parent.at;
          }
        }
        const has = name => typeof scripts[name] === 'string';
        // A function or a later iteration can find a name missing here.
        if (!probe && call.name) state.calls++;
        let names = call.events;
        if (!names) {
          if (call.defaults && call.name === 'restart' && !scripts.restart) {
            names = call.only ? ['stop', 'start'] : ['prerestart', 'prestop', 'stop', 'poststop', 'prestart', 'start', 'poststart', 'postrestart'];
          } else if (has(call.name) || (call.defaults && ['env', 'start'].includes(call.name))) {
            names = call.only ? [call.name] : ['pre' + call.name, call.name, 'post' + call.name];
          }
        }
        if (!names?.some(has)) {
          if (!probe && state.last) followed.add(state.last);
          return;
        }
        if (call.events) state.calls++;
        if (probe || call.uncertain || (source && source !== at)) uncertain();
        source = at;
        for (const name of names) {
          const full = scripts[name];
          if (typeof full !== 'string') continue;
          let script = scriptsByName.get(name);
          if (!script) {
            if (name.length > 300 || scriptsByName.size >= MAX_SCRIPTS) uncertain();
            const secret = hasSecret(full.slice(0, PREVIEW));
            const end = secret ? 0 : wordEnd(full, Math.min(600, remaining, full.length));
            const cut = end < full.length;
            remaining -= end;
            const entry = { name, sha256: sha256(full), ...(end || !cut ? { text: full.slice(0, end) } : {}),
              ...(cut && { cut }), ...(secret && { secret }) };
            script = { entry, seen: new Map(), homeChanged: state.homeChanged, cdpath: state.cdpath };
            scriptsByName.set(name, script);
          }
          const args = name === call.name && call.forwarded || [];
          if (script.homeChanged !== state.homeChanged || script.cdpath !== state.cdpath) {
            script.entry.more = true;
            continue;
          }
          const key = args.length ? JSON.stringify(args) : '';
          if (state.last) followed.add(state.last);
          state.last = script.seen.get(key);
          if (state.last) continue;
          // A recursive relay may append a new argument on every turn.
          if ((argumentBudget -= key.length) < 0 || queue.length > 4096) uncertain();
          state.last = { command: full, cwd: at, script, args };
          script.seen.set(key, state.last);
          queue.push(state.last);
        }
      }
    }
    // A caller's next command also follows the last call inside its script.
    // Set iteration visits newly added calls once, even through cycles.
    for (const step of followed) {
      if (step.changed) uncertain();
      if (step.last) followed.add(step.last);
    }
    const all = Array.from(scriptsByName.values(), script => script.entry);
    if (!all.length) return {};
    if (all.length > SHOWN) all.push(foldScripts(all.splice(SHOWN - 1)));
    const moved = source !== cwd && source !== realpathSync.native(cwd);
    return { package_scripts: all, ...(moved && { package_root: source }) };
  } catch (error) {
    if (error.syscall) unread(error);
    return { package_scripts: 'unknown' };
  }
}

export function collectPackageScripts(command, cwd, named = cwd) {
  return collectPackageEvidence(command, cwd, named).package_scripts;
}

// The digest covers every entry, even when their names have to be shortened.
export function foldScripts(entries) {
  const rest = entries.map(({ name, sha256, more }) => ({ name, sha256, ...(more && { more }) }));
  const names = rest.map(({ name }) => name).join(', ');
  return {
    name: names.length > 300 ? names.slice(0, 299) + '…' : names,
    sha256: sha256(canonicalJson(rest)), ...(entries.some(item => item.more) && { more: true }),
  };
}
