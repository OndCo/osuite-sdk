import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildActionContext } from '../../sdk/runtime/context.mjs';
import { validateRelease } from '../../sdk/runtime/hook.mjs';
import { evidence } from '../../sdk/runtime/git.mjs';
import { collectPackageScripts } from '../../sdk/runtime/package-scripts.mjs';
import { shellJudgmentSummary } from '../../sdk/runtime/command-form.mjs';
import { packageScriptIdentity, readPackageScripts } from '../../sdk/runtime/common.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
let root;
const put = (scripts, dir = root) => writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts, privateField: 'excluded' }));
const ask = (command, cwd = root, tool = 'Bash', input = {}) => buildActionContext({
  cwd, tool_name: tool, tool_input: { command, ...input },
}, { host: tool === 'Shell' ? 'cursor' : 'claude', runtimeId: 'hooks', agentId: 'agent' });
const scripts = (...args) => JSON.parse(ask(...args).input_summary).package_scripts;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'package-scripts-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

it('reads the named script for each manager and skips arguments, built-ins and other tools', () => {
  put({ x: 'echo x', test: 'vitest', start: 'a', stop: 'b', restart: 'c', add: 'no' });
  for (const manager of ['npm', 'pnpm', 'yarn']) {
    for (const verb of ['run -s x', 'run-script x', 'test', 't', 'start', 'stop', 'restart']) {
      const name = verb.startsWith('run') ? 'x' : verb === 't' ? 'test' : verb;
      expect(scripts(`CI=1 ${manager} --silent ${verb} -- --filter a`)[0].name).toBe(name);
    }
  }
  for (const command of ['pnpm x', 'yarn x', 'npm ci && npm run x', 'bash -lc "npm run x"']) {
    expect(scripts(command)).toEqual([{ name: 'x', text: 'echo x', sha256: hash('echo x') }]);
  }
  for (const command of ['npm install', 'npm run missing', 'pnpm add x', 'yarn missing', 'echo npm run x', 'git commit -m "npm run x"']) {
    expect(scripts(command)).toBeUndefined();
  }
  for (const tool of ['Edit', 'apply_patch', 'mcp__terminal']) expect(scripts('npm run x', root, tool)).toBeUndefined();
});

it('starts from the package root, follows one directory and reports ambiguous targets', () => {
  const child = path.join(root, 'sub dir'), deep = path.join(child, 'src');
  mkdirSync(deep, { recursive: true });
  put({ x: 'root' });
  put({ x: 'npm run y', y: 'child' }, child);
  for (const command of ['cd "sub dir" && npm run x', "npm run x --prefix='sub dir'", 'pnpm -C "sub dir" x',
    'pnpm --dir "sub dir" run x', 'yarn --cwd "sub dir" x']) {
    expect(scripts(command).map(s => s.text)).toEqual(['npm run y', 'child']);
  }
  expect(scripts('npm run x', deep)[1].text).toBe('child');
  expect(scripts('npm run x', root, 'Shell', { working_directory: deep })[1].text).toBe('child');
  for (const command of ['npm run x -w a', 'npm --workspace=a run x', 'pnpm --filter a x', 'pnpm -r run x', 'npm run "$TASK"',
    'cd a && cd b && npm run x', 'npm --prefix a run x --prefix b', 'npm run x && npm --prefix "sub dir" run x']) {
    expect(scripts(command)).toBe('unknown');
  }
});

it('keeps reviewing unreadable manifests and never follows a link to a source file', () => {
  const file = path.join(root, 'package.json');
  for (const body of ['{', JSON.stringify({ scripts: { x: 'hidden' }, pad: 'a'.repeat(1024 * 1024) })]) {
    writeFileSync(file, body);
    expect(scripts('npm run x')).toBe('unknown');
  }
  put({ x: 'node code.js' });
  writeFileSync(path.join(root, 'code.js'), 'private source');
  expect(ask('npm run x').input_summary).not.toMatch(/private source|excluded/);
  if (process.getuid?.() !== 0 && process.platform !== 'win32') {
    chmodSync(file, 0);
    expect(scripts('npm run x')).toBe('unknown');
    chmodSync(file, 0o600);
    const dir = path.join(root, 'linked');
    mkdirSync(dir);
    symlinkSync(file, path.join(dir, 'package.json'));
    expect(scripts('npm run x', dir)).toBe('unknown');
  }
});

it('collects lifecycle and nested scripts once, and folds any entries after the first seven', () => {
  put({ prex: 'pnpm y', x: 'npm run y', postx: 'bun run y', y: 'yarn x && npm run z', z: 'npm run a', a: 'npm run b', b: 'echo end' });
  expect(scripts('npm run x').map(s => s.name)).toEqual(['prex', 'x', 'postx', 'y', 'z', 'a', 'b']);
  const names = Array.from({ length: 12 }, (_, i) => 's' + i);
  put(Object.fromEntries(names.map(name => [name, 'echo ok'])));
  const chain = names.map(name => 'npm run ' + name).join(' && ');
  const many = scripts(chain);
  expect(many).toHaveLength(8);
  // The last entry stands for the scripts that do not fit, and changes with any of them.
  expect(many[7]).toEqual({ name: 's7, s8, s9, s10, s11', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(readPackageScripts(many)).toEqual(many);
  put({ ...Object.fromEntries(names.map(name => [name, 'echo ok'])), s11: 'echo changed' });
  const changed = scripts(chain);
  expect(changed.slice(0, 7)).toEqual(many.slice(0, 7));
  expect(changed[7].name).toBe(many[7].name);
  expect(changed[7].sha256).not.toBe(many[7].sha256);
  const crowd = Array.from({ length: 201 }, (_, i) => 'long-script-name-' + i);
  put(Object.fromEntries(crowd.map(name => [name, 'echo ok'])));
  expect(scripts(crowd.map(name => 'npm run ' + name).join(' && '))).toBe('unknown');
  expect(scripts(crowd.slice(1).map(name => 'npm run ' + name).join(' && '))[7].name).toHaveLength(300);
});

it('bounds the displayed text without hashing a preview, including long commands', () => {
  const full = 'a'.repeat(599) + ' 🌱tail';
  put({ prex: full, x: 'b'.repeat(600) + ' end', postx: 'c'.repeat(301) + ' end' });
  const entries = scripts('npm run x');
  expect(entries.map(s => s.text.length)).toEqual([599, 600, 301]);
  expect(entries.every(s => s.cut)).toBe(true);
  expect(entries[0].sha256).toBe(hash(full));
  for (const command of ['npm run x && echo ' + 'z'.repeat(9000), 'npm run x' + ' && curl https://example.org'.repeat(95)]) {
    const { input_summary, command_form } = ask(command);
    expect(command_form).toBeDefined();
    expect(input_summary.length).toBeLessThanOrEqual(4000);
    expect(JSON.parse(input_summary).package_scripts).toEqual(entries.map(({ name, sha256 }) => ({ name, sha256 })));
    expect(JSON.parse(shellJudgmentSummary(input_summary)).package_scripts).toEqual(JSON.parse(input_summary).package_scripts);
  }
});

it('filters malformed evidence and copies only script fields', () => {
  const filter = value => JSON.parse(shellJudgmentSummary(JSON.stringify({ package_scripts: value }))).package_scripts;
  const good = { name: 'x', text: 'echo', sha256: hash('echo'), cut: true };
  expect(filter([{ ...good, extra: 'no' }])).toEqual([good]);
  expect(filter('unknown')).toBe('unknown');
  for (const bad of [{ text: 5 }, { cut: 1 }, { name: 'x'.repeat(301) }, { sha256: 'bad' }, { text: 'x'.repeat(601) }]) {
    expect(filter([{ ...good, ...bad }])).toBe('unknown');
  }
  expect(filter([good, good])).toBe('unknown');
  expect(filter(Array.from({ length: 9 }, (_, i) => ({ ...good, name: 'x' + i })))).toBe('unknown');
  expect(filter(Array.from({ length: 3 }, (_, i) => ({ ...good, name: 'x' + i, text: 'x'.repeat(501) })))).toBe('unknown');
});

const collect = command => collectPackageScripts(command, root);

it('recognizes simple commands inside shell syntax without treating arguments as calls', () => {
  put({ x: 'echo ok', y: 'echo wrong' });
  for (const command of [
    '(npm run x 2>&1 | tail -4)', '{ npm run x; }', 'npm run x& wait', 'true||npm run x',
    'if ! npm run x; then :; fi', 'if false; then :; elif npm run x; then :; fi',
    'if true; then npm run x; else :; fi', 'if false; then :; else npm run x; fi',
    'for i in 1 2; do npm run x; done', 'while npm run x; do break; done', 'until npm run x; do :; done',
    'case a in a) npm run x;; esac', 'f() { npm run x; }; f', 'diff <(npm run x) b',
    'o=$(npm run x)', 'echo "a $(echo "b $(npm run x)")"', 'o=`npm run x`', 'o=`echo \\`npm run x\\``',
    "sh -c 'npm run x'", 'bash -lc "npm run x"', "zsh -c 'npm run x'",
    'A=1 B="a b" /usr/bin/npm run "x"', "n'p'm run x", "$'npm' run x", '\\npm run x', 'npm run \\\n x',
    "bash -o pipefail -c 'npm run x'", '2>/dev/null npm run x', 'echo hi # npm run y\nnpm run x', 'npm run x -- "a;b"',
    'echo ${A:-$(npm run x)}', 'echo a#b; npm run x', 'echo $((1+2)); npm run x',
  ]) expect(collect(command), command).toEqual([{ name: 'x', text: 'echo ok', sha256: hash('echo ok') }]);
  for (const command of ['echo npm run x', 'echo "npm run x; npm run y"', "echo '$(npm run x)'", 'echo a\\;npm run x',
    'git commit -m "hi; npm run x"', 'grep npm run x', 'command -v npm', 'ls # npm run x']) {
    expect(collect(command), command).toBeUndefined();
  }
});

it('skips launcher options and follows the launched program', () => {
  put({ x: 'echo ok' });
  for (const prefix of ['time', 'time -p', 'timeout 60', 'timeout -k 2 -s TERM 60s', 'nohup', 'nice', 'nice -n 5',
    'env -i A=1', 'env -u USER', 'sudo -u me -g staff', 'command --', 'exec -a name', 'xargs -n 1 -P 2', 'env CI=1 corepack']) {
    expect(collect(prefix + ' npm run x')?.[0]?.name, prefix).toBe('x');
  }
  expect(collect('unknown-launcher -- npm run x')).toBe('unknown');
  expect(collect('unknown-launcher "npm run x"')).toBe('unknown');
});

it('separates here-document data, expansions and shell input from the next command', () => {
  put({ x: 'echo ok', y: 'echo wrong' });
  for (const command of [
    "python3 - <<'E'\nprint('npm run y')\n$(npm run y)\nE\nnpm run x",
    'cat <<-EOF\n\tnpm run y\n\tEOF\nnpm run x', 'cat <<A <<B\nnpm run y\nA\nnpm run y\nB\nnpm run x',
    'cat <<E\nnpm run y\n$(npm run x)\nE', "bash <<'E'\nnpm run x\nE",
    'zsh << "E"\nnpm run x\nE', 'cat <<< "npm run y"; npm run x',
  ]) expect(collect(command)?.map(item => item.name), command).toEqual(['x']);
  expect(collect('sh -s <<EOF\nnpm run x\nEOF')).toBe('unknown');
  expect(collect("cat <<'E'\nnpm run x\n`npm run x`\nE")).toBeUndefined();
});

it('tracks directories per step and restores them at subshell boundaries', () => {
  const sub = path.join(root, 'sub');
  mkdirSync(sub);
  mkdirSync(path.join(root, 'a b'));
  put({ x: 'root', y: 'another' });
  put({ x: 'child' }, sub);
  for (const command of ['cd sub; npm run x; cd ..; git status', 'cd -- sub && npm run x', '(cd sub && npm run x)',
    'bash -lc "cd sub && npm run x"', 'cd a\\ b; cd ../sub; npm run x', 'env -C sub npm run x', 'env -Csub npm run x',
    'cd sub 2>/dev/null; npm run x', `cd $D; cd "${sub}"; npm run x`]) {
    expect(collect(command)?.[0]?.text, command).toBe('child');
  }
  for (const command of ['(cd sub); npm run x', 'o=$(cd sub); npm run x', 'sh -c "cd sub"; npm run x']) {
    expect(collect(command)?.[0]?.text, command).toBe('root');
  }
  expect(collect('npm run x; cd "a b"; npm run y').map(item => item.text)).toEqual(['root', 'another']);
  for (const change of ['cd sub ||', 'cd nowhere;', 'cd -;', 'pushd sub;', 'popd;', 'cd;', 'cd "$DIR"; cd sub;',
    'cd su*;', 'cd $(pwd);', 'npm run x; cd sub;', 'false && cd sub;']) {
    expect(collect(change + ' npm run x'), change).toBe('unknown');
  }
  expect(collect('for i in 1 2; do npm run x; cd sub; done')).toBe('unknown');
  expect(collect('o=$(cd sub; case a in a) npm run x;; esac)')).toBe('unknown');
});

it('distinguishes bun built-ins from explicit runs and shorthand', () => {
  const reserved = 'build test install i add remove rm update link unlink x exec create init publish pm run upgrade outdated patch why audit info'.split(' ');
  put(Object.fromEntries([...reserved, 'dev'].map(name => [name, 'echo ' + name])));
  for (const name of reserved) {
    if (!['install', 'i', 'publish'].includes(name)) expect(collect('bun ' + name), name).toBeUndefined();
    expect(collect('bun run ' + name)?.[0]?.name, name).toBe(name);
  }
  expect(collect('bun dev')?.[0]?.name).toBe('dev');
  expect(collect('bun missing')).toBeUndefined();
});

it('skips values before and after run and reports ambiguous options and names', () => {
  put({ x: 'echo ok' });
  for (const command of ['npm --loglevel silent run x', 'npm run --loglevel=silent x', 'pnpm --reporter append-only run x',
    'yarn --silent x', 'npm --new-flag run x', 'npm --cache path run --registry here x', 'bun --bun run x']) {
    expect(collect(command)?.[0]?.name, command).toBe('x');
  }
  for (const command of ['npm --new-flag value run x', 'pnpm run --new-flag value x', 'npm run $NAME', 'npm run "${NAME}"']) {
    expect(collect(command), command).toBe('unknown');
  }
});

it('hands unreadable files back to the hook but ignores missing paths', () => {
  const saved = evidence.unread;
  let calls = 0;
  evidence.unread = () => { calls++; };
  try {
    put({ x: 'echo ok' });
    const child = path.join(root, 'child');
    mkdirSync(child);
    expect(collectPackageScripts('npm run x', child)[0].name).toBe('x');
    expect(collect('cd missing; npm run x')).toBe('unknown');
    expect(calls).toBe(0);
    if (process.getuid?.() !== 0 && process.platform !== 'win32') {
      chmodSync(path.join(root, 'package.json'), 0);
      expect(collect('npm run x')).toBe('unknown');
      expect(calls).toBeGreaterThan(0);
    }
  } finally { evidence.unread = saved; }
});

it('bounds substitution depth and handles malformed or very long input', () => {
  put({ x: 'echo ok' });
  const nested = n => 'echo $('.repeat(n) + 'npm run x' + ')'.repeat(n);
  expect(collect(nested(8))[0].name).toBe('x');
  for (const command of [nested(9), "npm run 'x", 'npm run x\\', 'cat <<E\nnpm run x', '('.repeat(64000), '$('.repeat(32000)]) {
    expect(collect(command)).toBe('unknown');
  }
  // Compare with an input a quarter as long: a limit in milliseconds depends on how busy the computer is.
  const best = command => Math.min(...Array.from({ length: 7 }, () => {
    const start = performance.now();
    expect(collect(command)[0].name).toBe('x');
    return performance.now() - start;
  }));
  for (const input of [n => 'npm run x; '.repeat(5800 * n), n => 'env '.repeat(15990 * n) + 'npm run x', n => 'npm run x ' + '-'.repeat(63990 * n)]) {
    best(input(1));
    expect(best(input(1)) / best(input(1 / 4))).toBeLessThan(9);
  }
});

const namesOf = command => collect(command)?.map(item => item.name);
const events = names => Object.fromEntries(names.split(' ').map(name => [name, 'echo ' + name]));

it('distinguishes npm aliases, abbreviations, workspace options and positional arguments', () => {
  put(events('prex x postx --ws test'));
  for (const cmd of ['npm run -- x', 'npm rum x', 'npm urn x', 'npm run x -- --ws', 'npm --reporter run x']) {
    expect(namesOf(cmd), cmd).toEqual(['prex', 'x', 'postx']);
  }
  expect(namesOf('npm run -- --ws')).toEqual(['--ws']);
  expect(namesOf('npm run x --ignore-scripts')).toEqual(['x']);
  for (const alias of ['tst', 't']) expect(namesOf('npm ' + alias)).toEqual(['test']);
  for (const tail of ['tes', 'ver patch', 'run-s x', 'run x --ws', 'run x --iwr', '--include-workspace-root run x']) {
    expect(collect('npm ' + tail), tail).toBe('unknown');
  }
  for (const tail of ['star', 'ls', 'view test', 'whoami', 'show pkg', 'audit']) expect(collect('npm ' + tail)).toBeUndefined();
});

it('resolves default restart, install, version and publishing hooks in execution order', () => {
  const restart = 'prerestart prestop stop poststop prestart start poststart postrestart';
  const install = 'preinstall install postinstall prepublish preprepare prepare postprepare';
  const version = 'preversion version postversion';
  const publish = 'prepublishOnly prepack prepare postpack publish postpublish';
  const all = events([restart, install, version, publish].join(' '));
  put(all);
  expect(namesOf('npm restart')).toEqual(restart.split(' '));
  for (const verb of ['install', 'i', 'isntall', 'add', 'ci', 'ic', 'clean-install', 'install-clean']) {
    expect(namesOf('npm ' + verb), verb).toEqual(install.split(' '));
  }
  expect(namesOf('npm version patch')).toEqual(version.split(' '));
  expect(namesOf('npm pack --dry-run')).toEqual(['prepack', 'prepare', 'postpack']);
  expect(namesOf('npm publish --dry-run')).toEqual(publish.split(' '));
  for (const tail of ['version', 'i lodash', 'ci -g', 'ci --ignore-scripts', 'publish --ignore-scripts', 'pack p']) {
    expect(collect('npm ' + tail), tail).toBeUndefined();
  }
  expect(collect('npm install --global')).toBe('unknown');
  put({ ...all, restart: 'npm run child', child: 'echo ok' });
  expect(namesOf('npm restart')).toEqual(['prerestart', 'restart', 'postrestart', 'child']);
});

it('uses manager-specific lifecycle hooks and passes directory arguments after the script through', () => {
  mkdirSync(path.join(root, 'sub'));
  put({ x: 'child' }, path.join(root, 'sub'));
  put(events('x preinstall postinstall prepublish prepare prepack postpack prepublishOnly publish postpublish'));
  for (const cmd of ['pnpm x -C sub', 'yarn run x --cwd sub', 'pnpm run x --dir=sub']) {
    expect(collect(cmd)[0].text, cmd).toBe('echo x');
  }
  expect(collect('pnpm run --dir sub x')).toBe('unknown');
  expect(namesOf('pnpm install')).toEqual(['preinstall', 'postinstall', 'prepare']);
  expect(namesOf('pnpm pack')).toEqual(['prepack', 'prepare', 'postpack']);
  expect(namesOf('pnpm publish')).toEqual(['prepublishOnly', 'prepublish', 'prepack', 'prepare', 'postpack', 'publish', 'postpublish']);
  expect(namesOf('yarn')).toEqual(['preinstall', 'postinstall', 'prepublish', 'prepare']);
  expect(namesOf('yarn npm publish')).toEqual(['prepublish', 'prepack', 'postpack']);
  expect(namesOf('yarn pack')).toEqual(['prepack', 'postpack']);
  expect(namesOf('bun install')).toEqual(['preinstall', 'postinstall', 'prepare']);
  expect(namesOf('bun publish')).toEqual(['prepublishOnly', 'prepack', 'prepare', 'postpack', 'publish', 'postpublish']);
  expect(collect('bun publish archive.tgz')).toBeUndefined();
  put(events('preversion version postversion'));
  for (const cmd of ['bun pm version patch', 'pnpm version patch']) {
    expect(namesOf(cmd)).toEqual(['preversion', 'version', 'postversion']);
    expect(collect(cmd + ' --dry-run')).toBeUndefined();
  }
});

it('reads only commands given to launchers and follows parallel scripts', () => {
  put(events('prex x postx y'));
  for (const cmd of ['node --run x', 'node --run=x']) expect(namesOf(cmd)).toEqual(['x']);
  for (const prefix of ['eval', 'ksh -c', 'ash -c', 'bash +e -c', 'npx -c', 'npm exec --call', 'npm x --call']) {
    expect(namesOf(prefix + ' "npm run x"'), prefix).toEqual(['prex', 'x', 'postx']);
  }
  expect(namesOf('npm exec --call="npm run y"')).toEqual(['y']);
  for (const cmd of ['concurrently "npm run x" "npm:y"', 'run-s x y', 'run-p x y', 'npm-run-all x y', 'npm-run-all2 x y',
    'npx concurrently npm:x yarn:y', 'npx -y -p concurrently concurrently "pnpm:x" "node:y"', 'bunx run-p x y', 'pnpm exec run-s x y', 'npm exec -- run-s x y', 'yarn npm-run-all x y']) {
    expect(namesOf(cmd), cmd).toEqual(['prex', 'x', 'postx', 'y']);
  }
  expect(collect('(cd sub && case a in a) npm run x;; esac) && true')).not.toEqual(collect('npm run x'));
  expect(namesOf('(cd sub && true) && npm run x')).toEqual(['prex', 'x', 'postx']);
  for (const cmd of ['f() { cd sub; }; f | cat; npm run x', '(true) && cd sub\nnpm run x', 'true && cd sub && npm run x; npm run y']) expect(collect(cmd), cmd).toBe('unknown');
  for (const cmd of ['npm install concurrently x', 'yarn add npm-run-all x', 'npm uninstall run-s x']) expect(collect(cmd)).toBeUndefined();
  for (const cmd of ['run-p "x*"', 'npm-run-all "x:?"', 'concurrently "npm:x*"']) expect(collect(cmd)).toBe('unknown');
  for (const cmd of ['gh pr create --body "npm run x"', 'git commit -m "fix npm run x"', 'python3 -c "npm run x"']) expect(collect(cmd)).toBeUndefined();
});

it('sends a different package root through the long command filter only with script evidence', () => {
  mkdirSync(path.join(root, 'sub'));
  put(events('x'));
  expect(JSON.parse(ask('npm run x').input_summary)).not.toHaveProperty('package_root');
  const summary = ask('npm run x && echo ' + 'a'.repeat(3000), path.join(root, 'sub')).input_summary;
  expect(JSON.parse(shellJudgmentSummary(summary)).package_root).toBe(realpathSync.native(root));
  for (const package_root of ['relative', '/bad\0root', {}, false]) {
    expect(JSON.parse(shellJudgmentSummary(JSON.stringify({ package_root, package_scripts: collect('npm run x') })))).not.toHaveProperty('package_root');
  }
});

it('keeps all complete actions even when only an unknown notice will fit', () => {
  put({});
  const prefix = 'npm run build && git push origin ';
  const base = ask(prefix + 'x').input_summary;
  // The ref is in both the primary action and the list of actions.
  const command = prefix + 'x'.repeat(1 + Math.floor((4000 - base.length) / 2));
  const before = JSON.parse(ask(command).input_summary);
  expect(before.classification_status).toBe('complete');
  put({ build: 'echo ' + 'x'.repeat(600) });
  const after = ask(command).input_summary;
  expect(after.length).toBeLessThanOrEqual(4000);
  expect(JSON.parse(after)).toMatchObject({
    package_scripts: 'unknown', classification_status: 'complete', canonical_actions: before.canonical_actions,
  });
});

it('unwraps each launcher with its own options and working directory', () => {
  mkdirSync(path.join(root, 'sub'));
  put({ x: 'root' });
  put({ x: 'child' }, path.join(root, 'sub'));
  for (const prefix of ['corepack npm@10 exec --', 'npx --prefix sub -p npm npm@10 exec --',
    'npm --prefix sub x --', 'pnpx', 'bunx', 'bun x', 'cross-env A=1 npx -y']) {
    expect(collect(prefix + ' npm@10 run x')?.[0]?.text, prefix).toBe('root');
  }
  for (const prefix of ['pnpm -C sub exec', 'pnpm --dir=sub dlx', 'yarn --cwd sub dlx', 'yarn --cwd=sub exec']) {
    expect(collect(prefix + ' run-s@4 x')?.[0]?.text, prefix).toBe('child');
  }
  expect(collect('npm --prefix sub exec --call "npm run x"')[0].text).toBe('root');
  expect(collect('npm x -c "npm run x"')).toBe('unknown');
  for (const prefix of ['npx', 'corepack', 'pnpm exec', 'env']) expect(collect(prefix + ' --odd run-s x')).toBe('unknown');
});

it('checks potential launch arguments against actual scripts and skips data arguments', () => {
  put(events('x'));
  for (const arg of ['"npm run x"', 'run-p x', 'npm run absent npm run x', 'sh -c "npm run x"']) {
    expect(collect('launcher ' + arg), arg).toBe('unknown');
  }
  for (const arg of ['npm run absent', '"npm run absent"', '"npm run x\'"', 'npm view x', 'run-p absent']) {
    expect(collect('launcher ' + arg), arg).toBeUndefined();
  }
  for (const name of ['git', 'gh', 'glab', 'curl', 'jq', 'echo', 'printf', 'grep', 'rg', 'sed', 'awk', 'cat',
    'head', 'tail', 'ls', 'which', 'type', 'test', '[', 'node -e', 'python -c']) {
    expect(collect(name + ' "npm run x" npm run x'), name).toBeUndefined();
  }
});

it('marks indirect execution only when it can hide a script', () => {
  put(events('x'));
  for (const cmd of ['PM=npm; "$PM" x', '$X run x', '$X test', '$X start', 'C="run-p x"; eval "$C"',
    'C="npm run x"; bash -c "$C"', 'echo npm run x | sh', 'sh <<< "npm run x"', 'C=npm; sh -s',
    'bash <(echo npm run x)', '. <(echo run-s x)', 'source <(echo npm run x)', 'trap "npm run x" EXIT',
    'echo x | xargs -n1 npm run', 'echo npm run x | xargs -I{} sh -c "{}"']) expect(collect(cmd), cmd).toBe('unknown');
  for (const cmd of ['PM=npm; echo $PM', 'trap "echo x" EXIT', 'echo hello | sh', '$X ls']) expect(collect(cmd)).toBeUndefined();
});

it('does not mistake a program that runs its arguments for one that only reads them', () => {
  put(events('x'));
  for (const cmd of ['git bisect run npm run x', 'git rebase -x "npm run x" main', 'git rebase --exec="npm run x" main',
    'git submodule foreach "npm run x"', "git -c alias.z='!npm run x' z", 'awk \'BEGIN { system("npm run x") }\'',
    'awk \'{ print "npm run x" | "sh" }\' list', 'osascript -e \'do shell script "npm run x"\'',
    'expect -c "spawn npm run x"', 'at now <<< "npm run x"', 'echo npm run x | at now']) expect(collect(cmd), cmd).toBe('unknown');
  for (const cmd of ['git clean -x', 'git log --grep "npm run x"', "awk '/npm|yarn/ { print $1 }' list", 'pgrep -f "npm run x"',
    'pkill -f "npm run x"', 'osascript -e beep']) expect(collect(cmd), cmd).toBeUndefined();
  for (const cmd of ['git add package.json', 'git commit package.json -m x', 'git submodule status',
    "git log --format='%h|%s' | awk -F'|' '{ print $1 }'"]) expect(namesOf(cmd + ' && npm run x'), cmd).toEqual(['x']);
  for (const cmd of ['git rm package.json', 'git submodule update --init', 'git bisect good']) {
    expect(collect(cmd + ' && npm run x'), cmd).toBe('unknown');
  }
});

it('limits folder tracking to unambiguous shell lists', () => {
  mkdirSync(path.join(root, 'sub'));
  put({ x: 'root' });
  put({ x: 'child' }, path.join(root, 'sub'));
  for (const cmd of ['{ cd sub; }', 'if true; then cd sub; fi', 'case a in a) cd sub;; esac', 'true | cd sub',
    'command cd sub', 'eval "cd sub"', 'function f { :; }; cd sub', 'cd sub; g() { :; }']) {
    expect(collect(cmd + '; npm run x'), cmd).toBe('unknown');
  }
  expect(collect('builtin cd sub && npm run x')[0].text).toBe('child');
  expect(collect('g() { npm run x; }; cd sub; g')).toBe('unknown');
});

it('distinguishes known flags from shortened config options and environment overrides', () => {
  put(events('x'));
  for (const cmd of ['npm install --save-dev lodash', 'npm view --json lodash', 'npm ls --depth 0',
    'npm audit --audit-level high', 'yarn add --dev lodash', 'pnpm add --frozen-lockfile lodash']) expect(collect(cmd), cmd).toBeUndefined();
  for (const flag of ['--prefi=sub', '--works', '--include-workspace', '--ignore-s', '--script-sh', '--cal', '--glob']) {
    expect(collect('npm run x ' + flag), flag).toBe('unknown');
  }
  for (const manager of ['npm', 'pnpm', 'yarn', 'bun']) {
    expect(collect('export ' + manager + '_config_prefix=sub; npm run x')).toBe('unknown');
    expect(collect(manager + '_config_workspace=a npm run x')).toBe('unknown');
  }
});

it('includes dependency hooks and checks uncertain lifecycle targets before reporting', () => {
  put(events('predependencies dependencies postdependencies'));
  for (const verb of ['install', 'ci', 'update', 'uninstall a', 'dedupe', 'prune']) {
    expect(namesOf('npm ' + verb), verb).toEqual(['predependencies', 'dependencies', 'postdependencies']);
  }
  mkdirSync(path.join(root, 'sub'));
  const cases = ['install .', 'install -g', 'ci extra', 'rebuild', 'link', 'stage publish', 'pack .', 'publish .'];
  put({});
  put({}, path.join(root, 'sub'));
  for (const verb of cases) expect(collect('npm ' + verb), verb).toBeUndefined();
  put(events('prepare prepack install'), path.join(root, 'sub'));
  for (const verb of ['install ./sub', 'pack sub/', 'publish ' + root + '/sub', 'stage publish ./sub']) {
    expect(collect('npm ' + verb), verb).toBe('unknown');
  }
  put(events('prepare prepack install'));
  for (const verb of cases) expect(collect('npm ' + verb), verb).toBe('unknown');
});

it('does not rely on scripts after a possible manifest rewrite', () => {
  put(events('x'));
  for (const cmd of ['npm pkg set scripts.fresh=true', 'pnpm pkg delete scripts.x', 'yarn pkg set scripts.x=true',
    'git -C sub checkout main', 'git stash', 'git restore .', 'mv new package.json', 'echo x > package.json',
    'sed -i s/a/b/ package.json', 'node edit.js sub/package.json']) {
    expect(collect(cmd + ' && npm run fresh'), cmd).toBe('unknown');
  }
  for (const cmd of ['cat package.json', 'git diff package.json', 'jq . package.json', 'ls package.json', 'grep x package.json']) {
    expect(namesOf(cmd + '; npm run x'), cmd).toEqual(['x']);
  }
  expect(namesOf('npm run x; git switch main')).toEqual(['x']);
});

it('keeps unresolved bodies local and carries more through validation, folding and short summaries', () => {
  put({ ...events('a b c d e f g h i'), x: 'dotenv -- run-p a b' });
  const list = collect('npm run x && npm run c');
  expect(list).toMatchObject([{ name: 'x', more: true, text: 'dotenv -- run-p a b' }, { name: 'c' }]);
  expect(list[1].more).toBeUndefined();
  expect(readPackageScripts(list)).toEqual(list);
  expect(readPackageScripts([{ ...list[0], more: 1 }])).toBe('unknown');
  expect(collect('run-s a b c d e f g h i x')[7].more).toBe(true);
  expect(scripts('npm run x && echo ' + 'z'.repeat(9000))[0].more).toBe(true);
  expect(collect('npm run x && dotenv -- run-p a b')).toBe('unknown');
});

it('decodes ANSI-C quotes and never sends parts of unbroken words', () => {
  const token = 'a'.repeat(620);
  put({ x: 'echo ' + token, y: token });
  expect(collect("echo $'don\\'t'; $'\\x6epm' run x # it's")[0]).toMatchObject({ name: 'x', text: 'echo', cut: true });
  expect(collect('npm run y')).toEqual([{ name: 'y', sha256: hash(token), cut: true }]);
});

it('checks whether hidden calls appeared before release even with the same body hash', () => {
  const x = 'launcher npm run optional', command = 'npm run x';
  put({ x });
  const context = ask(command);
  const valid = () => validateRelease(context, {}, { tool_name: 'Bash', cwd: root, tool_input: { command } }, { host: 'claude' });
  expect(valid()).toBe(true);
  put({ x, optional: 'echo hello' });
  expect(valid()).toBe(false);
});

it('does not assume the nearest manifest owns an install in a nested package', () => {
  const child = path.join(root, 'member');
  mkdirSync(child);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['member'], scripts: { install: 'echo parent' } }));
  put({ install: 'echo member' }, child);
  expect(collect('cd member && npm install')).toBe('unknown');
  put({}, child);
  expect(collect('cd member && npm ci')).toBe('unknown');
});

it('appends forwarded arguments to the last command and keeps unresolved calls local', () => {
  put({ x: 'echo x >> output', y: 'echo ok', start: 'cd sub && npm run' });
  expect(namesOf('npm run x -- --flag')).toEqual(['x']);
  expect(collect('npm start -- extra')[0].more).toBe(true);
  expect(namesOf('npm run y -- --watch')).toEqual(['y']);
});

it('does not restore a guessed directory after a background list across shells', () => {
  mkdirSync(path.join(root, 'sub'));
  put({ x: 'root' });
  put({ x: 'child' }, path.join(root, 'sub'));
  for (const cmd of ['cd sub && true & npm run x', '{ cd sub; } & npm run x', 'cd sub && echo ok &\nwait; pnpm x']) {
    expect(collect(cmd), cmd).toBe('unknown');
  }
});

it('checks explicit pack and publish targets without attributing the parent hooks to them', () => {
  const sub = path.join(root, 'sub');
  mkdirSync(sub);
  put(events('prepare publish'));
  for (const cmd of ['npm pack ./sub', 'npm publish sub/', 'npm stage publish ./sub']) {
    put({}, sub);
    expect(collect(cmd), cmd).toBeUndefined();
    put(events('prepare'), sub);
    expect(collect(cmd), cmd).toBe('unknown');
  }
});

it('does not dismiss a name missing in the definition folder when it might run elsewhere', () => {
  const child = path.join(root, 'sub');
  mkdirSync(child);
  put({});
  put(events('x'), child);
  for (const cmd of ['f() { npm run x; }; cd sub; f', 'for i in 1 2; do npm run x; cd sub; done']) {
    expect(collect(cmd), cmd).toBe('unknown');
  }
});

it('reads combined shell switches and time flags and flags dynamic invocations', () => {
  put(events('x'));
  for (const cmd of ['bash -ceo pipefail "npm run x"', 'zsh -euo pipefail -c "npm run x"', 'bash -eO extglob -c "npm run x"',
    '/usr/bin/time -lp npm run x', 'time -h node --run x']) expect(namesOf(cmd), cmd).toEqual(['x']);
  for (const cmd of ['pnpm run /abc/', 'pnpm recursive run x', 'pnpm m x', 'pnpm multi x', 'pnpm --workspace-root x',
    'node -C dev --run x', 'node --conditions dev --run=x', 'node --new-option value --run x', 'npm run x --dir sub', 'npm --cwd sub run x',
    'xargs -J @ npm run task:@', 'xargs -I% pnpm %', 'xargs -I {} yarn {}', 'xargs --replace=X npm run X', 'xargs --replace % npm run build:%', 'xargs --replace npm run {}']) {
    expect(collect(cmd), cmd).toBe('unknown');
  }
});

it('recognizes checkouts, manifest patches, input programs and in-place globs', () => {
  put(events('x'));
  expect(collect('node <<EOF && npm run x\nwrite("package.json")\nEOF')).toBe('unknown');
  expect(namesOf('cat <<EOF && npm run x\npackage.json\nEOF')).toEqual(['x']);
  for (const cmd of ['git clone r', 'git worktree add p', 'gh repo clone r', 'gh pr checkout 1', 'gh co 1', 'glab mr checkout 2',
    'patch < diff', 'python <<EOF\nopen("package.json","w")\nEOF\n', 'sed -i s/a/b/ *.json', 'perl -pi -e s/a/b/ ./*', 'ruby -pi -e s/a/b/ **']) {
    expect(collect(cmd + '\nnpm run x'), cmd).toBe('unknown');
  }
  for (const cmd of ['gh pr list', 'gh pr view 1', 'cat *.json', 'sed -n 1p *.json', 'sed -i s/a/b/ src/*.js', 'cat <<EOF\npackage.json\nEOF']) {
    expect(namesOf(cmd + '\nnpm run x'), cmd).toEqual(['x']);
  }
});

it('distinguishes manager verbs and checks the actual workspace before attributing install hooks', () => {
  const child = path.join(root, 'client');
  mkdirSync(child);
  put({}, child);
  const commands = 'up upgrade update dedupe prune rebuild rb link ln install-test it add remove'.split(' ');
  put(events('ci update uninstall store'));
  for (const name of ['ci', 'update', 'uninstall', 'store']) expect(namesOf('yarn ' + name)).toEqual([name]);
  for (const verb of commands) expect(collect('pnpm ' + verb), verb).toBeUndefined();
  put(events('prepare'));
  for (const verb of [...commands, 'install --prod']) {
    expect(collect('pnpm ' + verb), verb).toBe('unknown');
    expect(collect('pnpm ' + verb + ' --ignore-scripts'), verb).toBeUndefined();
  }
  expect(collect('cd client && npm install')).toBeUndefined();
  for (const cmd of ['pnpm install', 'yarn install']) expect(collectPackageScripts(cmd, child)).toBeUndefined();
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: [client]');
  expect(collectPackageScripts('pnpm install', child)).toBe('unknown');
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: events('prepare'), workspaces: ['client'] }));
  expect(collectPackageScripts('yarn install', child)).toBe('unknown');
});

it('tracks literal HOME, guarded cd, CDPATH and the physical parent of a symlink', () => {
  const child = path.join(root, 'outer', 'child');
  mkdirSync(child, { recursive: true });
  put({ x: 'echo inner' }, child);
  put({ x: 'echo outer' }, path.dirname(child));
  put({ x: 'echo root' });
  vi.stubEnv('HOME', path.dirname(child));
  for (const dir of ['~/child', '$HOME/child', '"$HOME/child"', '"${HOME}/child"']) {
    for (const guard of [' || exit 2;', ' || return\n', ' &&']) expect(collect('cd ' + dir + guard + ' npm run x')[0].text).toBe('echo inner');
  }
  for (const cmd of ['cd "~/child"', "cd '$HOME/child'", 'HOME=/tmp; cd ~/child', 'export HOME=/tmp; cd "$HOME/child"',
    'cd outer || echo failed', 'cd outer || exit 1 extra', 'export CDPATH; cd outer', 'CDPATH=dir; cd outer']) {
    expect(collect(cmd + '; npm run x'), cmd).toBe('unknown');
  }
  symlinkSync(child, path.join(root, 'link'), 'dir');
  const result = collect('cd link && npm --prefix .. run x');
  expect(result === 'unknown' || result[0].text === 'echo outer').toBe(true);
  vi.stubEnv('CDPATH', 'dir');
  expect(collect('cd outer && npm run x')).toBe('unknown');
});

it('only checks project npmrc workspace keys for npm', () => {
  put(events('x'));
  const rc = path.join(root, '.npmrc');
  writeFileSync(rc, '# workspace=skip\n;workspaces=true\nother=workspace=x\n');
  expect(namesOf('npm run x')).toEqual(['x']);
  for (const key of ['workspace=', ' workspaces = false', 'workspace[]=sub', 'workspaces']) {
    writeFileSync(rc, 'other=private\n' + key);
    expect(collect('npm run x')).toBe('unknown');
    expect(namesOf('yarn x')).toEqual(['x']);
  }
});

it('handles every forwarded argv without evaluating it as source or changing the digest', () => {
  const relay = 'cross-env CI=1 jest && npm run';
  put({ ...events('a b c'), relay, web: 'pnpm -C sub', plain: 'jest' });
  mkdirSync(path.join(root, 'sub'));
  put(events('build'), path.join(root, 'sub'));
  for (const cmd of ['pnpm relay', 'yarn run relay', 'bun run relay', 'npm run relay --', 'node --run relay --']) {
    const list = collect(cmd + ' a; ' + cmd + ' b');
    expect(list.map(s => s.name), cmd).toEqual(['relay', 'a', 'b']);
    expect(list[0]).toEqual({ name: 'relay', text: relay, sha256: hash(relay) });
  }
  expect(collect('pnpm web build')[0].more).toBe(true);
  expect(namesOf('pnpm plain --port 3')).toEqual(['plain']);
  expect(namesOf('npm run relay --silent a')).toEqual(['relay', 'a']);
  expect(namesOf('npm run plain -- "a\' ; npm run c"')).toEqual(['plain']);
});

it('reads start-server-and-test commands and their aliases in pairs', () => {
  put(events('a b c'));
  for (const runner of ['start-test', 'server-test', 'start-server-and-test']) {
    expect(namesOf('npx ' + runner + ' a 8080 "npm run b" http://localhost:3 c')).toEqual(['a', 'b', 'c']);
    expect(collect(runner + ' a :3000 c')).toBe('unknown');
  }
});

it('withholds the whole credential-bearing body locally and still follows its calls', () => {
  for (const body of [
    'export PGPASSWORD="two words"', 'env \'API_TOKEN=value\' node a', 'npm config set //host/:_authToken=value',
    'docker exec db mysqladmin -pvalue ping', 'npx dotenv -- mariadb -pvalue', 'time mysqldump -pvalue', 'mariadb-dump -pvalue',
    'sudo -u x curl -sSfu user:value', 'curl "--user=user:value"', 'curl -u \\\n user:value', 'curl -uuser:value',
    'concurrently "tool --client-secret value"', 'bash -c "API_KEY=\\"two words\\" node a"', 'tool --auth-token=$X-tail',
    'tool "--api-key=value"', 'ssh host "PRIVATE_KEY=value cmd"', 'ACCESS-KEY=value', 'SECRET_KEY=value',
    'open custom+ssh://u:"value"@host', 'echo ghp_' + 'a'.repeat(36), 'echo "-----BEGIN ENCRYPTED PRIVATE KEY-----"',
    'APP_PWD="value ' + 'long '.repeat(500) + '"', 'echo ' + 'x '.repeat(400) + '&& tool --passwd value',
  ]) {
    const x = body + ' && npm run y';
    put({ x, y: 'npm publish' });
    const list = scripts('npm run x');
    expect(list[0], body).toEqual({ name: 'x', sha256: hash(x), cut: true, secret: true });
    expect(list[1].text).toBe('npm publish');
    expect(readPackageScripts(list)).toEqual(list);
    expect(packageScriptIdentity(list)[0]).toEqual({ name: 'x', sha256: hash(x) });
  }
});

it('preserves substitutions, empty credentials and unrelated options verbatim', () => {
  for (const x of ['TOKEN="$(npm publish)" node a', 'PASSWORD="$(npm publish)" node a', 'TOKEN=`npm publish` node a',
    'sh -c "TOKEN=$X node a"', 'TOKEN=$(echo "(word)") cmd', 'pwd=$PW', 'tool --token=${TOKEN}', 'tool --password "$(echo "$(npm publish)")"', 'curl -u "$U:$P"',
    'psql postgres://$U:$P@db/app', 'mysql -p$PW', 'mysql -p db', 'docker run --user 1000:1000 app',
    'tool --password "" build', 'tool --password --force', 'tool --secret && npm publish', 'PASSWORD= TOKEN="" cmd', 'test "$SECRET" = ""',
    'tool --tokens 500 src/token.ts', 'curl https://a@b.com', 'curl -u user; docker run -u 1:1']) {
    put({ x });
    expect(collect('npm run x')[0], x).toEqual({ name: 'x', text: x, sha256: hash(x) });
  }
});

it('accepts a secret flag only on cut entries without text', () => {
  const entry = { name: 'x', sha256: hash('x'), cut: true, secret: true };
  put({ x: 'TOKEN=value cmd' });
  const cmd = 'npm run x && echo ' + 'a'.repeat(9000);
  expect(scripts(cmd)).toEqual([{ ...entry, sha256: hash('TOKEN=value cmd') }]);
  for (const bad of [{ text: '' }, { cut: false }, { cut: undefined }, { secret: 'true' }, { secret: false, text: 'x' }]) {
    expect(readPackageScripts([{ ...entry, ...bad }])).toBe('unknown');
  }
});

it('does not trust later calls across script, lifecycle or argument boundaries after a manifest change', () => {
  put({ ...events('x y build postswap'), sync: 'git switch next', swap: 'mv next package.json',
    deep: 'npm run sync', first: 'npm run deep && npm run x', last: 'npm run x && npm run deep',
    prebuild: 'npm run deep', relay: 'npm run', after: 'npm run sync && npm run missing' });
  for (const cmd of ['npm run sync && npm run x', 'npm run deep && npm run missing', 'npm run swap',
    'npm run first', 'npm run after', 'npm run build', 'npm run relay -- sync; npm run y',
    'npm run relay -- x; npm run relay -- sync; npm run x']) {
    const list = collect(cmd);
    expect(list === 'unknown' || list.some(item => item.more), cmd).toBe(true);
  }
  expect(namesOf('npm run sync')).toEqual(['sync']);
  expect(namesOf('npm run last')).toEqual(['last', 'x', 'deep', 'sync']);
});

it('distinguishes manifest destinations from sources and archive inspection', () => {
  put(events('x'));
  for (const cmd of ['cp -R tpl/. .', 'mv ../tpl/* ./', 'rsync -a ../tpl/ .', 'install ../package.json .',
    'ln -sf ../package.json .', 'cp -t . ../package.json', 'tar xzf a.tgz', 'tar --extract -f a.tar -C ..',
    'unzip -o x.zip', 'unzip x.zip -d .', 'jq . next.json > package.json']) {
    expect(collect(cmd + ' && npm run x'), cmd).toBe('unknown');
  }
  for (const cmd of ['cp package.json /tmp/', 'wc -l package.json', 'diff package.json old', 'jq . package.json',
    'tar cf a.tar package.json', 'tar xf a.tar -C dist', 'unzip -l a.zip', 'unzip -t a.zip', 'unzip a.zip -d dist']) {
    expect(namesOf(cmd + ' && npm run x'), cmd).toEqual(['x']);
  }
});

it('keeps logical parents across symlinks and declines physical shell mode', () => {
  const outer = path.join(root, 'outer'), child = path.join(outer, 'child');
  mkdirSync(child, { recursive: true });
  symlinkSync(child, path.join(root, 'link'), 'junction');
  put({ x: 'root' });
  put({ x: 'outer' }, outer);
  put({ x: 'child' }, child);
  for (const cmd of ['cd link && cd ..', 'cd link/..']) expect(collect(cmd + ' && npm run x')[0].text).toBe('root');
  for (const cmd of ['cd -P link', 'set -P; cd link/..', 'set -o physical; cd link/..']) expect(collect(cmd + '; npm run x')).toBe('unknown');
});

it('checks npm switch clusters and option values before choosing an operand', () => {
  put(events('x'));
  for (const opt of ['-prefix=sub', '-sC sub', '-sw sub', '-zz', '--json=y', '--silent=y', '--tag --prefix=sub']) {
    expect(collect('npm run x ' + opt), opt).toBe('unknown');
  }
  for (const opt of ['-sf', '--silent=false', '--json=true']) expect(namesOf('npm run x ' + opt)).toEqual(['x']);
});

it('recognizes aliases and reports runner patterns, piped names and exported configuration', () => {
  put(events('x test'));
  for (const cmd of ['run-s "!(x)"', 'run-p "a:@(b|c)"', 'npm-run-all "+(x)"', 'xargs run-s x',
    'xargs yarn --silent', 'xargs npm --silent', 'pnpm "/^x/"', 'declare -x npm_config_prefix=sub; npm run x',
    'typeset -x npm_config_workspace=member; npm run x']) expect(collect(cmd), cmd).toBe('unknown');
  expect(namesOf('yarnpkg x')).toEqual(['x']);
  for (const alias of ['t', 'tst']) expect(namesOf('pnpm ' + alias)).toEqual(['test']);
  expect(collect('NPM run x')?.[0]?.name).toBe(['darwin', 'win32'].includes(process.platform) ? 'x' : undefined);
});

it('lists local prepare hooks and skips global registry installs', () => {
  put(events('prepare'));
  for (const cmd of ['npm install -g a', 'pnpm add -g a']) expect(collect(cmd)).toBeUndefined();
  for (const cmd of ['npm ci', 'npm install', 'pnpm install', 'pnpm add -D a']) expect(namesOf(cmd), cmd).toEqual(['prepare']);
});

it('bounds repeated visits to a large script with forwarded arguments', () => {
  put({ x: 'echo ' + 'a'.repeat(900000) });
  // Compare with a single visit: a limit in milliseconds depends on how busy the computer is.
  const best = visits => Math.min(...Array.from({ length: 5 }, () => {
    const start = performance.now();
    expect(namesOf('npm run x a; '.repeat(visits))).toEqual(['x']);
    return performance.now() - start;
  }));
  best(1);
  expect(best(1000) / best(1)).toBeLessThan(9);
});

it('stays quick on a script that was written to slow credential detection down', () => {
  put({ x: 'eyJ'.repeat(100_000), y: 'npm run z ' + 'eyJ'.repeat(100_000) });
  const began = performance.now();
  expect(collect('npm run x')).toEqual([{ name: 'x', sha256: hash('eyJ'.repeat(100_000)), cut: true }]);
  expect(collect('npm run y')[0]).toMatchObject({ name: 'y', text: 'npm run z', cut: true });
  expect(performance.now() - began).toBeLessThan(2000);
});
