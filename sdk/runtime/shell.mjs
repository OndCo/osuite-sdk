import path from 'node:path';
import { canonicalJson, sha256 } from './protocol.mjs';

const basename = token => path.basename(String(token || '')).toLowerCase();
const set = text => new Set(text.split(' '));
const shells = set('sh bash zsh dash');
const gitValueFlags = set('-C -c --git-dir --work-tree --namespace --exec-path --config-env');
const protectedRef = ref => /^(?:(?:refs\/heads\/)?(?:main|master|prod|production|stable)|(?:refs\/heads\/)?release(?:\/.*)?)$/.test(ref || '');

export function parseShell(command) {
  const segments = [], errors = [];
  let current = '', quote = null, started = false, segment = [], operator = null;
  const flush = () => { if (started) { segment.push(current); current = ''; started = false; operator = null; } };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (quote === "'") { if (char === quote) quote = null; else current += char; continue; }
    if (char === '\\') {
      if (i + 1 === command.length) { errors.push('dangling_escape'); break; }
      const next = command[i + 1];
      if (quote === '"' && !'$`"\\\n'.includes(next)) { current += char; continue; }
      i += 1;
      if (next !== '\n') { current += next; started = true; }
      continue;
    }
    if ('$`'.includes(char)) errors.push('unsupported_expansion');
    if (quote === '"') { if (char === quote) quote = null; else current += char; continue; }
    if ('"\''.includes(char)) { quote = char; started = true; continue; }
    if (char === '#' && !started) { errors.push('unsupported_comment'); while (i < command.length && command[i] !== '\n') i += 1; continue; }
    if (char === '<' && command[i + 1] === '<') { errors.push('unsupported_heredoc'); break; }
    if ('*?['.includes(char)) errors.push('unsupported_glob_expansion');
    if ('<>(){}'.includes(char)) errors.push('unsupported_shell_syntax');
    if (char === '&' && command[i + 1] !== '&') errors.push('unsupported_background');
    const separator = ';|\n'.includes(char) || (char === '&' && command[i + 1] === '&');
    if (separator || /\s/.test(char)) {
      flush();
      if (separator) {
        const nextOperator = (char === '&' || char === '|') && command[i + 1] === char ? char + command[++i] : char;
        if (segment.length) segments.push(segment);
        else if (nextOperator !== '\n') errors.push('empty_segment');
        segment = []; operator = nextOperator;
      }
    } else { current += char; started = true; }
  }
  flush();
  if (segment.length) segments.push(segment);
  if (quote) errors.push('unclosed_quote');
  if (['&&', '||', '|'].includes(operator)) errors.push('missing_operand');
  return { segments, errors: [...new Set(errors)] };
}

function stdoutPrintfArgv(argv) {
  if (argv[0] !== 'printf') return false;
  const format = argv[1] === '--' ? argv[2] : argv[1];
  // Bash printf -v assigns a variable. %n can assign through a format operand.
  return typeof format === 'string' && (argv[1] === '--' || !format.startsWith('-'))
    && !/%[-+#0 '.0-9*$]*n/.test(format.replace(/%%/g, ''));
}

export function isStdoutPrintf(command) {
  const { segments, errors } = parseShell(command);
  return errors.length === 0 && segments.length === 1 && stdoutPrintfArgv(segments[0]);
}

export function unwrapShellArgv(tokens) {
  let argv = [...tokens];
  for (let depth = 0; depth < 8 && argv.length; depth += 1) {
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0] || '')) argv.shift();
    const exe = basename(argv[0]);
    if (set('command builtin noglob').has(exe)) { argv.shift(); while ((argv[0] || '').startsWith('-')) argv.shift(); continue; }
    if (!set('env sudo doas').has(exe)) break;
    argv.shift();
    const valueFlags = exe === 'env' ? set('-u --unset -C --chdir -S --split-string') : set('-u -g -h -p -C -T');
    while (argv.length && (argv[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]))) {
      const flag = argv.shift();
      // env -S evaluates another argument string; do not guess at its grammar.
      if (flag === '-S' || flag.startsWith('--split-string')) return [];
      if (valueFlags.has(flag)) argv.shift();
      if (flag === '--') break;
    }
  }
  return argv;
}

export const PACKAGE_VALUES = set('-C --dir --cwd --prefix -w --workspace --filter -F --registry --tag --access --otp --userconfig --cache --loglevel --config --manifest-path --package -p --project --directory');
// Keep the policy parser's value flags stable. Manager-specific options below
// only resolve which scripts the hook should read.
const YARN_BUILTINS = set('add config create dlx exec help init install link list pack publish remove upgrade version why info');
const PNPM_CHANGES = set('update up upgrade dedupe prune rebuild rb link ln install-test it add remove rm uninstall un');
const PNPM_BUILTINS = new Set([...PNPM_CHANGES, ...set('config create dlx exec help init install i list pack publish version store why info deploy')]);
const BUN_BUILTINS = set('build test install i add remove rm update link unlink x exec create init publish pm upgrade outdated patch why audit info');
// npm 11 @npmcli/config definitions. The server must keep its original operand boundaries.
const NPM_SWITCHES = new Set(`
  --all -a --allow-same-version --audit --bin-links --browser --bypass-2fa --color --commit-hooks
  --dangerously-allow-all-scripts --description --dev --diff-ignore-all-space --diff-name-only
  --diff-no-prefix --diff-text --dry-run --engine-strict --expect-results --force -f --foreground-scripts
  --format-package-lock --fund --git-tag-version --global -g --global-style --if-present --ignore-scripts
  --include-staged --include-workspace-root --include-attestations --init-private --install-links --json
  --legacy-bundling --legacy-peer-deps --link --long -l --offline --omit-lockfile-registry-resolved --optional
  --package-lock --package-lock-only --parseable -p --allow-scripts-pending --allow-scripts-pin
  --prefer-dedupe --prefer-offline --prefer-online --production --progress --provenance --read-only
  --rebuild-bundle --save -S --save-bundle -B --save-dev -D --save-exact -E --save-optional -O --save-peer
  --save-prod -P --packages-all --shrinkwrap --sign-git-commit --sign-git-tag --strict-peer-deps
  --strict-allow-scripts --strict-ssl --timing --unicode --update-notifier --usage -? -H -h --version -v
  --versions --workspaces --workspaces-update --yes -y`.trim().split(/\s+/));
const NPM_VALUES = new Set(`
  --_auth --access --allow-directory --allow-file --allow-git --allow-remote --allow-scripts --also
  --audit-level --auth-type --before --ca --cache --cache-max --cache-min --cafile --call -c --cert --cidr
  --cpu --depth --diff --diff-dst-prefix --diff-src-prefix --diff-unified --editor --expect-result-count
  --expires --fetch-retries --fetch-retry-factor --fetch-retry-maxtimeout --fetch-retry-mintimeout
  --fetch-timeout --git --globalconfig --heading --https-proxy --include --init-author-email
  --init-author-name --init-author-url --init-license --init-module --init-type --init-version
  --init.author.email --init.author.name --init.author.url --init.license --init.module --init.version
  --install-strategy --key --libc --local-address --location -L --lockfile-version --loglevel --logs-dir
  --logs-max --name --maxsockets --message -m --min-release-age --min-release-age-exclude --node-gyp
  --node-options --noproxy --omit --only --orgs --os --otp --package --pack-destination --packages --prefix -C
  --preid --provenance-file --proxy --registry --replace-registry-host --save-prefix --sbom-format --sbom-type
  --scope --scopes --packages-and-scopes-permission --orgs-permission --password --token-description
  --script-shell --searchexclude --searchlimit --searchopts --searchstaleness --shell --tag
  --tag-version-prefix --umask --user-agent --userconfig --viewer --which --workspace -w`.trim().split(/\s+/));
const PACKAGE_VERBS = set('run run-script test t start stop restart');

// npm 11 lib/utils/cmd-list.js. An unfamiliar word can be an abbreviation.
const NPM_COMMANDS = set('access adduser approve-scripts audit bugs cache ci completion config dedupe deny-scripts deprecate diff dist-tag docs doctor edit exec explain explore find-dupes fund get help help-search init install install-ci-test install-scripts install-test link ll login logout ls org outdated owner pack ping pkg prefix profile prune publish query rebuild repo restart root run sbom search set shrinkwrap stage star stars start stop team test token trust undeprecate uninstall unpublish unstar update version view whoami');
const NPM_ALIASES = set('author home issues info show find unlink remove rm r un rb list ln create u up c s se ddp v why la innit hlep dist-tags upgrade udpate ogr add-user');
const npmVerb = new Map();
for (const group of [
  'update u up upgrade udpate', 'uninstall remove rm r un unlink', 'dedupe ddp', 'link ln', 'rebuild rb',
  'run run-script rum urn', 'test t tst', 'version verison', 'exec x',
  'install add i in ins inst insta instal isnt isnta isntal isntall',
  'ci clean-install install-clean isntall-clean ic', 'install-test it', 'install-ci-test cit clean-install-test sit',
]) {
  const names = group.split(' ');
  for (const name of names) npmVerb.set(name, names[0]);
}

const hooks = name => ['pre' + name, name, 'post' + name];
const install = hooks('install'), prepare = hooks('prepare');
const pack = ['prepack', 'prepare', 'postpack'];
const publish = ['prepublishOnly', ...pack, 'publish', 'postpublish'];
const npmInstall = [...install, 'prepublish', ...prepare];

function lifecycle(manager, verb, arg) {
  if (verb === 'install' || (verb === 'i' && manager === 'bun')) {
    if (manager === 'pnpm') return ['pnpm:devPreinstall', ...install, ...prepare];
    if (manager === 'bun') return [...install, ...prepare];
    return [...install, 'prepublish', 'prepare'];
  }
  if (verb === 'pack') return manager === 'yarn' ? ['prepack', 'postpack'] : pack;
  if (verb === 'publish' && manager === 'bun') return arg ? null : publish;
  if (verb === 'publish') return manager === 'pnpm' ? ['prepublishOnly', 'prepublish', ...pack, 'publish', 'postpublish']
    : ['prepublish', ...publish];
  if (verb === 'version' && (arg || manager === 'yarn')) return hooks('version');
  return null;
}

export const RUNNERS = set('run-s run-p npm-run-all npm-run-all2 concurrently cross-env start-server-and-test server-test start-test');
const EXTRA_SWITCHES = set('--silent -s --verbose -d -dd -ddd --help --prod --no-install --no --quiet -q');
const OTHER_SWITCHES = set('--bun --frozen-lockfile --immutable --prefer-frozen-lockfile --ignore-workspace-root-check --no-lockfile --non-interactive --pure-lockfile --flat --ignore-engines --ignore-platform --offline --fix-lockfile --lockfile-only --no-frozen-lockfile --shell-mode');
const SENSITIVE = ['--prefix', '--workspace', '--workspaces', '--include-workspace-root', '--ignore-scripts', '--script-shell', '--call', '--global'];
const dependencies = hooks('dependencies');
const reifies = set('install ci update uninstall dedupe prune');
const local = arg => /^(?:\.{1,2}(?:\/|$)|\/|file:)|\/$|\$/.test(arg);

function npmLifecycle(verb, args, global, dry) {
  const [arg, sub] = args;
  const stage = verb === 'stage' && arg === 'publish';
  const test = verb === 'install-test' || verb === 'install-ci-test';
  if (test) verb = verb === 'install-test' ? 'install' : 'ci';
  if (stage) verb = 'publish';
  if (verb === 'explore' && sub) return { opaque: true };
  if (verb === 'version' && arg) return { events: hooks('version') };
  if (!reifies.has(verb) && !['audit', 'link', 'rebuild', 'pack', 'publish'].includes(verb)) return null;
  const folders = (stage ? args.slice(1) : args).filter(local);
  const deps = !dry && (reifies.has(verb) || (verb === 'audit' && arg === 'fix')) ? dependencies : [];
  if (verb === 'pack' || verb === 'publish') {
    const events = verb === 'pack' ? pack : publish;
    if (folders.length || stage) return { events, uncertain: true, folders, explicitTarget: folders.length > 0 };
    return arg ? null : { events };
  }
  if (verb === 'install' && global && arg && !folders.length && !test) return null;
  if (verb === 'link' || verb === 'rebuild' || (verb === 'install' && (folders.length || global)) || (verb === 'ci' && arg)) {
    return { events: [...dependencies, ...npmInstall, ...(test ? hooks('test') : [])], uncertain: true, folders };
  }
  if (global) return null;
  if (verb === 'install' || verb === 'ci') {
    return { ancestors: true, events: [...deps, ...(arg ? [] : npmInstall), ...(test ? hooks('test') : [])] };
  }
  return deps.length ? { ancestors: true, events: deps } : null;
}

// Stop at the child executable. Its flags belong to the next layer.
export function packageScriptCall(manager, args, start = 0, xargs = false) {
  const npm = manager === 'npm', npx = manager === 'npx', cli = npm || npx;
  const pnpm = manager === 'pnpm', yarn = manager === 'yarn';
  const builtins = pnpm ? PNPM_BUILTINS : yarn ? YARN_BUILTINS : cli ? NPM_COMMANDS : BUN_BUILTINS;
  const operands = [];
  let dir, verb, command, positional = false, ignore = false, global = false, prod = false, dry = false;
  let launcher = npx || manager === 'pnpx' || manager === 'bunx', unfamiliar = false;
  for (let i = start; i < args.length; i++) {
    const word = args[i];
    if (!positional && word === '--') { positional = true; continue; }
    if (positional || !word.startsWith('-')) {
      if (launcher) {
        if (unfamiliar || command || /\s/.test(word)) return { opaque: true };
        return { next: i, dir: cli ? undefined : dir };
      }
      if (verb) {
        operands.push(word);
        if (!cli && (verb === 'run' || verb === 'run-script')) {
          if (unfamiliar) return 'unknown';
          positional = true;
        }
        continue;
      }
      verb = npm ? npmVerb.get(word) || word : pnpm && word === 'tst' ? 'test' : word;
      launcher = verb === 'exec' && manager !== 'bun' || verb === 'dlx' && !npm || manager === 'bun' && verb === 'x';
      if (!npm && RUNNERS.has(word.split('@', 1)[0])) return unfamiliar ? { opaque: true } : { next: i, dir };
      if (!cli && !launcher && !builtins.has(verb) && !['run', 'run-script', 'npm', 'pkg'].includes(verb)) {
        if (unfamiliar) return 'unknown';
        positional = true;
      }
      continue;
    }
    const eq = word.indexOf('=');
    const flag = eq < 0 ? word : word.slice(0, eq);
    // nopt can expand a single dash into a long option or several shorthands.
    const short = npm && !flag.startsWith('--');
    if (short && !/^-[afglpSBDEOP?Hhvyndqs]+$/.test(flag)) return 'unknown';
    if (npm && (flag === '--dir' || flag === '--cwd')) return 'unknown';
    if ((pnpm && flag === '--workspace-root') || /^-[wrF]/.test(flag) || ['--workspace', '--workspaces', '--ws', '--include-workspace-root', '--iwr', '--filter', '--recursive'].includes(flag)) return 'unknown';
    const directory = ['--prefix', '--dir', '--cwd'].includes(flag) || flag.startsWith('-C');
    if (directory && (verb === 'run' || verb === 'run-script') && (pnpm || yarn)) return 'unknown';
    const takes = directory || (cli ? NPM_VALUES.has(flag) || (npx && flag === '-p')
      : PACKAGE_VALUES.has(flag) || flag === '--reporter');
    const positive = flag.startsWith('--no-') ? '--' + flag.slice(5) : flag;
    const toggle = short || NPM_SWITCHES.has(positive) || EXTRA_SWITCHES.has(flag) || (!cli && OTHER_SWITCHES.has(flag));
    if (cli && takes && eq < 0 && args[i + 1]?.startsWith('-')) return 'unknown';
    if (npm && toggle && eq >= 0 && !['true', 'false'].includes(word.slice(eq + 1))) return 'unknown';
    if (!takes && !toggle) {
      if (cli && flag.startsWith('--') && SENSITIVE.some(key => key.startsWith(positive))) return 'unknown';
      unfamiliar = true;
      const next = args[i + 1];
      if (!launcher && eq < 0 && flag.startsWith('--') && next && !next.startsWith('-') && !PACKAGE_VERBS.has(next) && !builtins.has(next)) return 'unknown';
      continue;
    }
    const value = eq >= 0 ? word.slice(eq + 1) : flag.startsWith('-C') && flag.length > 2 ? flag.slice(2)
      : takes || (cli && ['true', 'false'].includes(args[i + 1])) ? args[++i] : 'true';
    if (directory) {
      if (dir !== undefined || !value || /[$`*?[\]{}]|^~/.test(value)) return 'unknown';
      dir = value;
    }
    if (flag === '--ignore-scripts') ignore = value !== 'false';
    if (flag === '--no-ignore-scripts') ignore = false;
    if (['--global', '-g'].includes(flag) || (short && flag.includes('g'))) global = value !== 'false';
    if (['--location', '-L'].includes(flag)) global = value === 'global';
    if (flag === '--prod' || flag === '--production') prod = value !== 'false';
    if (flag === '--dry-run') dry = value !== 'false';
    if (cli && (flag === '-c' || flag === '--call')) command = value;
  }
  if (xargs && (!verb || launcher || (['run', 'run-script'].includes(verb) && !operands.length))) return 'unknown';
  if (launcher) return command ? unfamiliar ? 'unknown' : { command } : null;
  if (!verb && (manager === 'yarn' || manager === 'pnpm')) verb = 'install';
  if (!verb) return null;
  if (verb === 'workspace' || verb === 'workspaces' || /[$`]/.test(verb)) return 'unknown';
  const [script] = operands;
  if ((verb === 'pkg' && ['set', 'delete'].includes(script)) || ['set-script', 'unset-script'].includes(verb)) return { changed: true };
  if (npm && !NPM_COMMANDS.has(verb) && !NPM_ALIASES.has(verb)) return 'unknown';
  if (pnpm && (verb.startsWith('/') || ['recursive', 'multi', 'm'].includes(verb) || (['run', 'run-script'].includes(verb) && script?.startsWith('/')))) return 'unknown';
  if (yarn && verb === 'npm' && script === 'publish') return ignore ? null : { events: ['prepublish', 'prepack', 'postpack'], dir };
  if (manager === 'bun' && verb === 'pm' && ['pack', 'version'].includes(script)) verb = script;
  if (npm) {
    const call = npmLifecycle(verb, operands, global, dry);
    if (call) return ignore && call.events ? null : { ...call, dir };
  } else {
    const changes = pnpm && PNPM_CHANGES.has(verb);
    const installing = changes || verb === 'install' || (pnpm && verb === 'i') || (yarn && verb === 'upgrade');
    const events = lifecycle(manager, installing ? 'install' : verb, script);
    if (verb === 'version' && ['bun', 'pnpm'].includes(manager) && dry) return null;
    if (events) {
      if (global || ignore) return null;
      if (['it', 'install-test'].includes(verb)) events.push(...hooks('test'));
      const adding = verb === 'add' && script && !operands.some(local);
      return { events, dir, ancestors: installing && (pnpm || yarn),
        uncertain: verb === 'upgrade' || (pnpm && installing && (prod || (!adding && (changes || !!script)))) };
    }
  }
  if (!npm && builtins.has(verb)) return null;
  let name;
  if (verb === 'run' || verb === 'run-script') name = script;
  else if (manager !== 'bun' && PACKAGE_VERBS.has(verb)) name = verb === 't' ? 'test' : verb;
  else if (!npm) name = verb;
  const forwarded = verb === 'run' || verb === 'run-script' ? operands.slice(1) : operands;
  return name ? { name, dir, only: ignore, defaults: npm, forwarded } : null;
}

function result(type, risk, reversible, canonical) {
  return { action_type: type, risk_score: risk, reversible, systems_touched: canonical.systems_touched,
    summary: { tool_name: canonical.executable, tool_category: canonical.tool_category, canonical_action: canonical,
      action_fingerprint: sha256(canonicalJson(canonical)).slice(0, 32), classification_source: 'osuite_shell_semantics',
      classification_status: canonical.classification_status || 'complete' } };
}

function incomplete(argv, cwd, reasons, commitment = argv) {
  return result('review', 40, null, { runtime: 'bash', executable: basename(argv[0]) || 'shell', operation: argv.slice(1).join(' '),
    tool_category: 'other', cwd, systems_touched: ['shell'], classification_status: 'incomplete',
    uncertainty_reasons: reasons, command_commitment: sha256(canonicalJson(commitment)).slice(0, 32) });
}

function boundedObservation(exe, args) {
  const switches = {
    rg: set('--files --hidden --no-ignore --no-ignore-vcs --no-ignore-dot --follow --fixed-strings --ignore-case --case-sensitive --smart-case --line-number --files-with-matches --files-without-match --count --count-matches --only-matching --quiet --word-regexp --line-regexp --no-heading --heading --with-filename --no-filename --text --multiline --pcre2 --stats --sort-files --no-messages'),
    sed: set('-n -E --quiet --silent --regexp-extended'),
    jq: set('-r -c -e -s -n -R -S -M -C --raw-output --compact-output --exit-status --slurp --null-input --raw-input --sort-keys --monochrome-output --color-output'),
  }[exe];
  const values = { rg: set('-g --glob --iglob -e --regexp -t --type -T --type-not --max-count -m --max-depth --encoding --color --context -C --after-context -A --before-context -B'), sed: set('-e --expression'), jq: set('--arg --argjson') }[exe];
  const operands = [], expressions = [];
  let flags = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') { flags = false; continue; }
    if (flags && arg.startsWith('-')) {
      if (switches.has(arg) || (exe === 'rg' && /^-[niFlovqwsSHh]+$/.test(arg))) continue;
      const flag = arg.split('=')[0];
      if (!values.has(flag)) return false;
      const count = exe === 'jq' ? 2 : 1;
      if (arg.includes('=')) { if (exe === 'sed') expressions.push(arg.slice(arg.indexOf('=') + 1)); continue; }
      if (i + count >= args.length) return false;
      if (exe === 'sed') expressions.push(args[i + 1]);
      i += count;
    } else operands.push(arg);
  }
  if (exe === 'sed') {
    if (!expressions.length) expressions.push(operands[0] || '');
    return expressions.every(value => /^(?:(?:[0-9]+(?:,(?:[0-9]+|\$))?|\$))?p$/.test(value));
  }
  return true;
}

function classifyArgv(tokens, cwd, depth) {
  const argv = unwrapShellArgv(tokens), exe = basename(argv[0]), args = argv.slice(1);
  if (!exe) return incomplete(tokens, cwd, ['unsupported_wrapper']);
  if (shells.has(exe)) {
    const index = args.findIndex(arg => /^-[a-z]*c$/.test(arg));
    return index >= 0 && typeof args[index + 1] === 'string' && depth < 4
      ? classifyShell(args[index + 1], cwd, depth + 1) : incomplete(argv, cwd, ['unsupported_shell_invocation']);
  }
  const canonical = { runtime: 'bash', executable: exe, operation: args[0] || '', tool_category: 'other', cwd, systems_touched: [exe] };
  const classified = (type, risk, reversible, category = 'deployment') => result(type, risk, reversible, { ...canonical, tool_category: category });
  if (stdoutPrintfArgv(tokens)) return classified('other', 10, true, 'observation');
  if (exe === 'git') {
    let index = 0;
    while (index < args.length && args[index].startsWith('-')) { const flag = args[index++]; if (gitValueFlags.has(flag)) index += 1; }
    const operation = args[index], rest = args.slice(index + 1);
    canonical.operation = operation || '';
    if (set('push merge rebase reset').has(operation)) {
      const positional = rest.filter(value => !value.startsWith('-'));
      canonical.remote = positional[0] || null; canonical.ref = positional[1] || null;
      const destructive = rest.some(arg => ['--force', '--delete', '-f', '-d', '--mirror', '--all'].includes(arg) || arg.startsWith('--force-with-lease') || arg.startsWith(':'));
      return classified('deploy', destructive ? 92 : protectedRef(canonical.ref) ? 80 : 62, false);
    }
    const risks = { status: 10, log: 10, branch: 10, show: 12, remote: 14, diff: 18 };
    // Listing branches/remotes is an observation, but those subcommands can also mutate.
    if ((operation === 'branch' && rest.some(arg => !arg.startsWith('-')) && !rest.includes('--list')) ||
        (operation === 'branch' && rest.some(arg => /^-(?:[dDmMcC]|-delete|-move|-copy)/.test(arg))) ||
        (operation === 'remote' && rest.some(arg => !arg.startsWith('-')))) return incomplete(argv, cwd, ['git_mutation_not_classified']);
    if (risks[operation] !== undefined) return classified('monitor', risks[operation], true, 'observation');
    return incomplete(argv, cwd, ['unsupported_git_operation']);
  }
  if (set('rg sed jq').has(exe)) return boundedObservation(exe, args) ? classified('other', 20, true, 'observation') : incomplete(argv, cwd, ['unbounded_observation']);
  if (exe === 'rm' && args.slice(0, args.indexOf('--') < 0 ? undefined : args.indexOf('--')).some(arg => /^-[rf]+$/.test(arg) && arg.includes('r') && arg.includes('f'))) return classified('security', 90, false);
  if (exe === 'npm' && args[0] === 'run' && args[1] === 'deploy') return classified('deploy', 75, false);
  if ((exe === 'npm' && args[0] === 'run' && args[1] === 'build') || (set('npm pip pip3').has(exe) && args[0] === 'install') || (exe === 'yarn' && args[0] === 'add')) return classified('build', 30, true, 'build');
  if (set('vercel netlify heroku railway fly').has(exe) && args.includes('deploy')) return classified('deploy', 75, false);
  if (exe === 'kubectl') {
    if (set('api-resources api-versions cluster-info describe diff explain get logs top version').has(args[0])) return classified('monitor', 28, true, 'observation');
    if (set('annotate apply autoscale cordon create delete drain edit label patch replace rollout scale set taint uncordon').has(args[0])) return classified('deploy', 85, false);
    return incomplete(argv, cwd, ['unsupported_kubectl_operation']);
  }
  const infra = {
    terraform: [set('fmt graph output plan providers show validate version workspace'), 38, set('apply destroy force-unlock import init state taint untaint'), 90, 78],
    helm: [set('diff get history lint list show status template test version'), 36, set('install rollback uninstall upgrade'), 84, 72],
    pulumi: [set('about preview stack version whoami'), 38, set('cancel destroy import refresh up'), 88, 76],
  }[exe];
  if (infra) return infra[0].has(args[0]) ? classified('review', infra[1], true, 'planning') : classified('deploy', infra[2].has(args[0]) ? infra[3] : infra[4], false);
  if (set('ansible ansible-playbook').has(exe)) return args.some(arg => set('--check --diff -C').has(arg)) ? classified('review', 40, true, 'planning') : classified('deploy', 82, false);
  if (exe === 'az') {
    canonical.raw_operation = args.join(' ');
    if (args[0] === 'keyvault' && args[1] === 'secret') {
      canonical.operation = args.slice(0, 3).join(' '); canonical.systems_touched = ['azure-keyvault'];
      const read = set('backup download list show').has(args[2]);
      return classified('security', read ? 74 : 88, read, 'secret_access');
    }
    if (args[0] === 'role' && args[1] === 'assignment') return classified('security', 86, false, 'access_control');
    // Unresolved Azure resource scope must never be called a complete bounded operation.
    const unknown = incomplete(argv, cwd, ['unresolved_azure_scope']);
    return args.includes('delete') ? { ...unknown, action_type: 'security', risk_score: 90, reversible: false } : unknown;
  }
  return incomplete(argv, cwd, ['unsupported_executable']);
}

export function classifyShell(command, cwd = '', depth = 0) {
  const parsed = parseShell(command);
  const results = parsed.segments.map(argv => classifyArgv(argv, cwd, depth));
  if (parsed.errors.length || !results.length) {
    // Commit to the entire input without treating its body as an executable.
    const word = command.trimStart().split(/\s/, 1)[0];
    results.push(incomplete([basename(word).slice(0, 200)], cwd,
      parsed.errors.length ? parsed.errors : ['empty_command'], [command]));
  }
  if (results.length === 1) return results[0];
  const primary = [...results].sort((a, b) => b.risk_score - a.risk_score || Number(b.reversible === false) - Number(a.reversible === false))[0];
  return { ...primary, reversible: results.some(value => value.reversible === false) ? false : results.some(value => value.reversible === null) ? null : true,
    systems_touched: [...new Set(results.flatMap(value => value.systems_touched))],
    summary: { ...primary.summary, canonical_actions: results.map(value => value.summary.canonical_action),
      classification_status: results.some(value => value.summary.classification_status === 'incomplete') ? 'incomplete' : 'complete',
      compound_command_commitment: sha256(command).slice(0, 32) } };
}
