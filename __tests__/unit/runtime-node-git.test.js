import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildActionContext } from '../../sdk/runtime/context.mjs';
import { withoutGitEnv } from '../../scripts/_git-env.mjs';

const roots = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});
const config = { host: 'codex', agentId: 'agent-test', runtimeId: 'codex_hooks', mode: 'enforce' };
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'osuite-node-git-')); roots.push(root);
  // The collector and fixture writer must see the same synthetic repository configuration.
  const cleanEnv = withoutGitEnv();
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(cleanEnv, key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'absent'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'absent') } }).trim();
  git('init', '-b', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'isolated test fixture');
  git('remote', 'add', 'origin', 'git@github.com:example/fixture.git');
  return { root, git };
}
async function module() {
  expect(existsSync(path.resolve('sdk/runtime/git.mjs')), 'Node Git publication binding exists').toBe(true);
  return import('../../sdk/runtime/git.mjs');
}

describe('Node Git publication exact-action binding', () => {
  it('declines immutable publication evidence in a process with injected Git configuration', async () => {
    const { collectGitPublication } = await module();
    const { root } = fixture();
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    expect(collectGitPublication('git push origin main', root)).toBeNull();
  });
  it('collects actual local repository and immutable commit evidence without pushing', async () => {
    const { collectGitPublication } = await module();
    const { root, git } = fixture();
    const publication = collectGitPublication('git push origin main', root);
    expect(publication).toMatchObject({ schema_version: 'osuite.git_publication.v1', working_directory: realpathSync(root), repository: 'github.com/example/fixture', source_commit: git('rev-parse', 'HEAD') });
    const context = buildActionContext({ tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: root }, config);
    expect(JSON.parse(context.input_summary).git_publication).toEqual(publication);
  });
  it('reports the branch that a push without a branch name updates', async () => {
    const { root, git } = fixture();
    const push = (command, input = {}, cwd = root) => JSON.parse(buildActionContext({ tool_name: 'Bash', tool_input: { command, ...input }, cwd }, config).input_summary);
    const branch = command => push(command).git_push_branch;
    expect(branch('git push')).toBe('main');
    git('branch', 'another');
    // A tag of the same name does not hide which branch it is.
    git('tag', 'main');
    expect(branch('git push')).toBe('main');
    git('tag', '-d', 'main');
    git('checkout', '-b', 'feature/x');
    expect(branch('npm test && git push')).toBe('feature/x');
    // Agents often enter the project first.
    expect(branch(`cd ${root} && npm test && git push`)).toBe('feature/x');
    expect(branch('cd . && git push')).toBe('feature/x');
    execFileSync('mkdir', [path.join(root, 'sub')]);
    expect(branch('cd sub && git push')).toBe('feature/x');
    vi.stubEnv('CDPATH', '/elsewhere');
    expect(branch('cd sub && git push')).toBeUndefined();
    expect(branch('cd ./sub && git push')).toBe('feature/x');
    vi.stubEnv('CDPATH', undefined);
    // `npm test` goes to the background here, and Git works in the same repository anyway.
    expect(branch('cd sub && npm test & git push')).toBe('feature/x');
    for (const command of ['git --no-pager push', 'git -c user.name=x push']) expect(branch(command)).toBe('feature/x');
    // Another repository inside this one, whose branch is not the one that such a push updates.
    git('init', '-b', 'main', 'inner');
    expect(branch('cd inner && git push')).toBe('main');
    for (const command of ['cd inner && npm test & git push', 'cd inner && npm run dev > log 2>&1 &\ngit push', 'cd . && \\cd inner && git push', 'cd . && "cd" inner && git push', 'cd . && env -C inner git push',
      'cd . && find inner -name .git -execdir git push \\;', 'cd . && GIT_CONFIG_PARAMETERS="\'push.default=matching\'" git push', 'export GIT_CONFIG_COUNT=1; git push']) {
      expect(branch(command), command).toBeUndefined();
    }
    // What a message says is no step. The usual form of an agent's commit is the last one.
    const heredoc = body => `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;
    for (const step of ['git commit -m "Fix A & B"', "git commit -am 'Quote \"cd\" & cd ..'", 'git commit --message="Do not cd .. or pushd"', 'git commit -m "Read .env, tar -C and --chdir"',
      'git commit -m "it\'s A & B"', 'git commit -m Q\\&A', 'echo "a & b"', heredoc("Add login & signup\n\nDon't cd .. here; `cd x` & more"),
      heredoc('Say (once) that A & B\n  EOF\nare done'), 'git commit -m \\\n  "Fix cd & b"', 'gh pr create --title "A & B" --body "do not cd"']) {
      expect(branch(`${step} && git push`), step).toBe('feature/x');
      expect(branch(`cd inner && ${step} && git push`), step).toBe('main');
    }
    // Quoted text may still be a step, and a quote may open where only a shell can tell.
    for (const command of ['bash -c "cd inner && git push"', 'cd inner && echo "a b" & git push', "cd inner && echo it\\'s & git push # it's", "cd inner && true # it's\nsleep 1 & git push # it's",
      "cd inner && cat <<EOF & git push\nit's\nEOF\necho '", 'cd inner && echo "$(echo ")" & git push "', "cd inner && echo $'\\'' & git push '", 'cd . && c\\\nd inner && git push',
      `cd . && ${heredoc('x')} && cd inner && git push`, 'cd . && sudo --chdir=inner git push',
      // To another shell the quoted text is a command with quotes of its own.
      'cd . && bash -c "\\cd inner && git push"', "cd . && eval '\"cd\" inner' && git push", `cd . && eval git commit -m "'x' && cd inner && git push"`, "cd . && bash -c -m 'cd inner && git push'",
      // A document ends at its first closing line; the bash of macOS ends it at a lone bracket.
      `cd . && ${heredoc("x\nEOF\ncd inner && git push\ncat <<'EOF'\ny")}`, `cd inner && ${heredoc('1) Rename "Save & close"')}\ngit push`, 'cd . && git commit -m "$\\\n(cd inner && git push)"',
      'cd . && chdir inner && git push', "cd . && $'cd' inner && git push", '$"cd" inner && git push', 'cd inner && npm test &>/dev/null; git push']) {
      expect(branch(command), command).toBeUndefined();
    }
    // The host says where a command runs. A folder that only the input names may be passed over.
    expect(push('git push', {}, path.join(root, 'inner')).git_push_branch).toBe('main');
    for (const field of ['workdir', 'cwd', 'working_directory']) {
      const elsewhere = push('git push', { [field]: 'inner' });
      expect([elsewhere.git_push_branch, elsewhere.git_state, elsewhere.project], field).toEqual([undefined, expect.stringMatching(/^unknown:/), undefined]);
      expect(push('git push', { [field]: 'sub' }).git_push_branch, field).toBe('feature/x');
      expect(push(`cd ${root} && git push`, { [field]: 'inner' }).git_push_branch, field).toBe('feature/x');
    }
    // From a folder reached through a link, `..` leads to one of two places.
    execFileSync('mkdir', [path.join(root, 'inner', 'deep')]);
    symlinkSync(path.join(root, 'inner', 'deep'), path.join(root, 'link'));
    expect(push('cd .. && git push', {}, path.join(root, 'link')).git_push_branch).toBeUndefined();
    expect(push('cd .. && git push', {}, path.join(root, 'sub')).git_push_branch).toBe('feature/x');
    // Nobody can tell the branch of a folder that isn't there or that only the shell knows.
    for (const command of ['cd ../other && git push', 'git -C ../other push', 'git status', 'echo push']) expect(branch(command)).toBeUndefined();
    // Git may be set to update another branch, or several.
    git('checkout', '-b', 'fix/#12');
    expect(branch('git push')).toBe('fix/#12');
    git('config', 'branch.fix/#12.merge', 'refs/heads/main');
    expect(branch('git push')).toBe('fix/#12');
    expect(push('git push origin fix/#12').git_push_renames).toBeUndefined();
    git('config', 'push.default', 'upstream');
    expect(branch('git push')).toBe('main');
    // Git then sends a branch that the push names to `main` as well.
    expect(push('git push origin fix/#12').git_push_renames).toBe(true);
    git('config', 'branch.fix/#12.merge', 'refs/heads/fix/#12');
    expect(push('git push origin fix/#12').git_push_renames).toBeUndefined();
    git('config', 'push.default', 'matching');
    expect(branch('git push')).toBeUndefined();
    git('config', 'push.default', 'simple');
    git('config', 'remote.origin.push', 'HEAD:refs/heads/main');
    expect(branch('git push')).toBeUndefined();
    expect(push('git push origin fix/#12').git_push_renames).toBe(true);
    git('config', '--unset', 'remote.origin.push');
    git('checkout', '--detach');
    expect(branch('git push')).toBeUndefined();
    git('checkout', '--orphan', 'trunk');
    expect(branch('git push')).toBe('trunk');
  });
  it('ties a command that uses the repository to the state it is in', async () => {
    const { root, git } = fixture();
    const state = (command, options) => JSON.parse(buildActionContext({ tool_name: 'Bash', tool_input: { command }, cwd: root, ...options }, config).input_summary).git_state;
    const push = 'git push --force', before = state(push);
    expect(before).toMatch(/^[a-f0-9]{64}$/);
    // The usual ways to name one folder read the same state.
    for (const command of [`cd ${root} && ${push}`, `cd '${root}' && ${push}`, `git -C "${root}" push`, 'cd . && git push', 'gh pr merge --squash', 'git reset --hard HEAD~1']) {
      expect(state(command), command).toBe(before);
    }
    expect(state('cd .. && git push', { cwd: path.join(root, '.git') })).toBe(before);
    // Where only the shell can tell, the state is that of this call alone.
    for (const command of ['cd "$REPO" && git push', 'cd $(pwd) && git push', 'cd a && git push && cd b && git push', '(cd a; git push)', 'git -C a push && git push', 'GIT_DIR=a/.git git push', 'cd - && git push', 'cd /no/such/folder && git push']) {
      expect(state(command, { tool_use_id: 'one' }), command).toBe('unknown:one');
      expect(state(command)).toMatch(/^unknown:[\w-]{36}$/);
    }
    for (const command of ['git status', 'git log --oneline', 'npm test', 'git diff | cat', 'git branch --show-current']) expect(state(command), command).toBeUndefined();
    expect(state('gh pr view 1', { cwd: tmpdir() })).toBeUndefined();
    for (const change of [['tag', 'v1'], ['branch', 'other'], ['remote', 'set-url', 'origin', 'git@github.com:example/elsewhere.git'],
      ['config', 'branch.main.pushRemote', 'elsewhere'], ['checkout', 'other'], ['checkout', '--detach']]) {
      const last = state(push);
      git(...change);
      expect(state(push), change.join(' ')).not.toBe(last);
    }
  });
  it('refuses expansive flags, wrappers, multiple refs and credential-bearing remote URLs', async () => {
    const { collectGitPublication } = await module();
    const { root, git } = fixture();
    for (const command of ['git push', 'git push --force origin main', 'git push origin :main', 'git push origin main dev', 'git push origin main && echo more', 'env X=y git push origin main', 'git push origin main\n']) expect(collectGitPublication(command, root)).toBeNull();
    git('remote', 'set-url', 'origin', 'https://user:secret@github.com/example/fixture.git');
    expect(collectGitPublication('git push origin main', root)).toBeNull();
  });
  it.each([['remote.origin.mirror', 'true'], ['push.followTags', 'true'], ['push.recurseSubmodules', 'on-demand'], ['remote.origin.receivepack', 'custom-command'], ['push.pushOption', 'ci.skip']])('rejects side-effect-expanding config %s', async (key, value) => {
    const { collectGitPublication } = await module();
    const { root, git } = fixture(); git('config', key, value);
    expect(collectGitPublication('git push origin main', root)).toBeNull();
  });
  it('refuses release after source drift or missing returned server publication evidence', async () => {
    const { validateGitPublication } = await module();
    const { root, git } = fixture();
    const context = buildActionContext({ tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: root }, config);
    const server = { action: { input_summary: context.input_summary } };
    expect(validateGitPublication(context, server)).toBe(true);
    expect(validateGitPublication(context, { action: { input_summary: '{}' } })).toBe(false);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'isolated drift fixture');
    expect(validateGitPublication(context, server)).toBe(false);
  });
});
