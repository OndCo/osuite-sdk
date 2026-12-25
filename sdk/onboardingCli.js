import fs from 'node:fs';
import { deviceStep, displayStep, missingSession, scoped, waitMs } from './cli/handoff.mjs';
import { self, setupText } from './cli/text.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { inspectCredentialFile, acquireCredentialLock, readCredentialFile, removeCredentialFile, writeCredentialFile } from './credentials.js';
import { credentialDigest, getInstallationIdentity, SDK_ENV_PATH, TERMINAL_ENV_PATH } from './installationIdentity.js';
import { buildNodeRuntimeBootstrap, findHookInstallations, installProjectFile, planProjectFile, resolveProjectPath } from './projectHooks.js';
import { createApiClient, validatedBaseUrl } from './runtime/protocol.mjs';
import { applyHostFile, machineBundle, movedBy, planHostFile, tilde } from './machineSetup.mjs';

const hosts = ['claude', 'codex'];
const labels = { claude: 'Claude Code', codex: 'Codex', sdk: 'SDK' };
const demoEnv = '.osuite/demo/.env';
const endpoint = '/api/onboarding/first-decision';
const colors = { active: '\x1b[36m', done: '\x1b[32m', attention: '\x1b[33m', failed: '\x1b[31m' };
const marks = { done: '✓ Done', attention: '! Needs attention', failed: '× Failed' };
const safeText = value => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 600);
const plain = () => !process.stdout.isTTY || Object.hasOwn(process.env, 'NO_COLOR');

function status(kind, message, emit = print) {
  const label = marks[kind];
  emit(`${plain() ? label : `${colors[kind]}${label}\x1b[0m`}  ${safeText(message)}`);
}

function failure(code, message) {
  return Object.assign(new Error(message), { code, publicOnboardingError: true });
}

let print = console.log;
export function setOnboardingOutput(emit) { print = emit; }

function statePath(envPath) { return `${envPath}.onboarding.json`; }

function readState(root, envPath) {
  const raw = readCredentialFile(root, statePath(envPath), { maxBytes: 65536 });
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    if (state?.version === 1 && state.lanes?.sdk && validatedBaseUrl(state.baseUrl) === state.baseUrl) return state;
  } catch { /* Protected state is never printed. */ }
  throw failure('STATE', 'The saved setup could not be read. Inspect the protected onboarding state in this project.');
}

function projectFile(root, relativePath) {
  const filename = resolveProjectPath(root, relativePath);
  const stat = fs.statSync(filename, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= 1048576 ? filename : null;
}

export function detectProjectRuntimes(root) {
  const has = relative => Boolean(projectFile(root, relative));
  let pkg;
  const manifest = projectFile(root, 'package.json');
  try { if (manifest) pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')); } catch { /* Invalid manifest is not SDK evidence. */ }
  return {
    claude: ['CLAUDE.md', '.claude/CLAUDE.md', '.claude/settings.json', '.claude/settings.local.json'].some(has),
    codex: ['.codex/config.toml', '.codex/hooks.json', '.codex/AGENTS.md'].some(has),
    sdk: ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(key => Object.hasOwn(pkg?.[key] || {}, 'osuite')),
  };
}

function requestedHosts(args, detected, sample) {
  if (sample || args['skip-config']) return [];
  if (!args.runtimes) return hosts.filter(runtime => detected[runtime]);
  if (typeof args.runtimes !== 'string') throw failure('OPTIONS', 'Use --runtimes claude,codex or --runtimes sdk.');
  const wanted = args.runtimes.split(',');
  if (wanted.some(runtime => !Object.hasOwn(labels, runtime))) throw failure('OPTIONS', 'Use --runtimes claude,codex or --runtimes sdk.');
  return hosts.filter(runtime => wanted.includes(runtime));
}

const scopeEnv = { claude: '.claude/.env', codex: '.codex/.env' };

// Files under ~/.osuite/machine belong to OSuite and follow its version. The
// agent's own settings file comes last, once everything it will run is there.
function previewMachine(root, runtime, lane, sharedDigest) {
  const { files, registration } = machineBundle(runtime, { root });
  const entries = Object.entries(files).map(([file, contents]) => ({ contents, force: true, ...planProjectFile(root, file, contents, { force: true }) }));
  const host = planHostFile(runtime, { root, registration });
  const digest = credentialDigest(readCredentialFile(root, scopeEnv[runtime], { maxBytes: 65536 }));
  const credentialsConflict = digest !== null && digest !== lane?.envDigest && digest !== sharedDigest && !lane?.credential;
  const problem = host.status === 'error' ? host.error : host.disabled ? `${host.disabled} OSuite left it as it is.` : null;
  return { entries, host, registration, problem, credentialsConflict, blocked: Boolean(problem) || credentialsConflict };
}

function previewRuntime(root, runtime, lane, sharedDigest) {
  try {
    const { files } = buildNodeRuntimeBootstrap(runtime, {}, { projectRoot: root });
    const entries = Object.entries(files).map(([file, contents]) => ({ contents, ...planProjectFile(root, file, contents) }));
    const installation = findHookInstallations(root, [runtime], { diagnose: true })[0];
    const blocked = entries.some(entry => ['error', 'kept'].includes(entry.status) || entry.conflicts?.length)
      || (installation?.hostEnabled === false && installation?.disabledReasons?.length > 0);
    const existingEnv = readCredentialFile(root, scopeEnv[runtime], { maxBytes: 65536 });
    const digest = credentialDigest(existingEnv);
    const credentialsConflict = digest !== null && digest !== lane?.envDigest && digest !== sharedDigest && !lane?.credential;
    return { entries, blocked: blocked || credentialsConflict, credentialsConflict };
  } catch { return { entries: [], blocked: true, unreadable: true }; }
}

function syncSharedCredential(root, runtime, lane, envPath) {
  const body = readCredentialFile(root, envPath);
  const live = readCredentialFile(root, scopeEnv[runtime]);
  if (live !== null && live !== body && credentialDigest(live) !== lane.envDigest) {
    throw failure('CREDENTIAL_CONFLICT', 'The project credential changed after review.');
  }
  if (body !== live) writeCredentialFile(root, scopeEnv[runtime], body);
  lane.envDigest = credentialDigest(body);
}

function writePreview(runtime, preview) {
  if (!preview) return;
  if (preview.problem) print(`     ! ${preview.problem}`);
  if (preview.credentialsConflict) print(`     ! ${scopeEnv[runtime]} has existing credentials. Review this runtime's connection before retrying.`);
  if (preview.unreadable) print(`     ! Could not safely read the ${labels[runtime]} project files.`);
  const entries = preview.entries.filter(entry => ['created', 'merged', 'kept', 'error'].includes(entry.status));
  const configs = entries.filter(entry => entry.kind || ['kept', 'error'].includes(entry.status));
  for (const entry of configs) {
    print(`     ${entry.status === 'created' ? '+' : entry.status === 'merged' ? '~' : '!'} ${entry.relativePath}`);
    for (const hook of entry.added || []) print(`       + ${typeof hook === 'string' ? safeText(hook) : hook.event + ' OSuite Hook'}`);
    for (const hook of entry.migrated || []) print(`       ~ ${hook.event} OSuite Hook`);
    if (entry.conflicts?.length || ['kept', 'error'].includes(entry.status)) print('       ! Resolve the existing configuration before applying this runtime.');
  }
  const scripts = entries.length - configs.length;
  if (scripts) print(`     + ${scripts} packaged files in .${runtime}/`);
}

function sdkSteps() {
  print('  SDK  Integrate createGovernedTools on Node 24 and verify the application path.');
}

async function confirm(prompt, args) {
  if (args.yes) return true;
  if (args['no-input'] || !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try { return ['', 'y', 'yes'].includes((await terminal.question(`${prompt} [Y/n] `)).trim().toLowerCase()); }
  finally { terminal.close(); }
}

async function selectRuntimeChanges(ready, args) {
  if (args.yes) return ready;
  if (args['no-input'] || !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) return null;
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await terminal.question(`Apply Hook changes? Enter for all, choose ${ready.join(',')} or n to pause: `)).trim().toLowerCase();
    if (!answer || answer === 'y' || answer === 'yes') return ready;
    const selected = answer.split(',').map(value => value.trim());
    return selected.every(runtime => ready.includes(runtime)) ? [...new Set(selected)] : null;
  } finally { terminal.close(); }
}

async function waitForApproval(run) {
  if (plain()) return run();
  let tick = 0;
  const frames = ['⠋', '⠙', '⠹', '⠸'];
  const timer = setInterval(() => process.stderr.write(`\r${colors.active}${frames[tick++ % frames.length]}\x1b[0m Waiting for Studio…`), 140);
  try { return await run(); }
  finally { clearInterval(timer); if (tick) process.stderr.write('\r\x1b[2K'); }
}

function apiFromEnv(root, envPath, deps) {
  const env = deps.parseEnvBody(readCredentialFile(root, envPath, { maxBytes: 65536 }) || '');
  if (!validatedBaseUrl(env.OSUITE_BASE_URL) || !env.OSUITE_API_KEY || !env.OSUITE_PRIVATE_KEY_BASE64 || !env.OSUITE_ORG_ID) {
    throw failure('NOT_CONNECTED', 'Connect this project before recording a test.');
  }
  return { baseUrl: env.OSUITE_BASE_URL, orgId: env.OSUITE_ORG_ID, api: createApiClient({
    baseUrl: env.OSUITE_BASE_URL, apiKey: env.OSUITE_API_KEY,
    privateKeyBase64: env.OSUITE_PRIVATE_KEY_BASE64, signatureMode: 'required',
  }, { timeoutMs: 15000 }) };
}

function testResponse(result, { orgId, actionId, sample }) {
  const receipt = result.body?.receipt;
  if (!result.ok || receipt?.action_id !== actionId || receipt.workspace?.id !== orgId || receipt.sample !== sample
    || typeof receipt.reason !== 'string' || typeof receipt.decision !== 'string') {
    throw failure('TEST', `Test receipt could not be confirmed${result.status ? ` (HTTP ${result.status})` : ''}. Retry to recover the same action.`);
  }
  return receipt;
}

export async function runOnboardingTest(args, deps, { sample = false, root = process.cwd() } = {}) {
  const envPath = sample ? demoEnv : TERMINAL_ENV_PATH;
  const { api, orgId, baseUrl } = apiFromEnv(root, envPath, deps);
  const pendingPath = `${envPath}.test.json`;
  const release = acquireCredentialLock(root, pendingPath);
  try {
    const saved = readCredentialFile(root, pendingPath, { maxBytes: 4096 });
    const run = saved ? JSON.parse(saved) : { orgId, baseUrl, actionId: `act_test_${randomUUID()}` };
    if (run.orgId !== orgId || run.baseUrl !== baseUrl || !/^act_test_[a-f0-9-]{36}$/.test(run.actionId)) {
      throw failure('TEST_STATE', 'The pending test belongs to a different connection. Inspect the original workspace before retrying.');
    }
    if (!saved) writeCredentialFile(root, pendingPath, `${JSON.stringify(run)}\n`);
    const ui = setupText(print);
    if (!deps.computer) ui.test();
    const response = await api.request('POST', endpoint, { operation: 'test', action_id: run.actionId });
    const receipt = testResponse(response, { orgId, actionId: run.actionId, sample });
    removeCredentialFile(root, pendingPath);
    const { writeResult = print } = deps;
    if (!writeResult) return receipt;
    if (deps.wizard && !sample) {
      setupText(writeResult).decision(baseUrl, receipt.decision, receipt.action_id);
      if (!deps.computer) ui.next();
      return receipt;
    }
    const decision = { allow: 'Allowed', warn: 'Allowed with warnings', block: 'Blocked', require_approval: 'Review required',
      require_dual_approval: 'Dual review required', simulate_first: 'Simulation required' }[receipt.decision] || 'Recorded';
    status('done', `Test decision recorded · ${decision}`, writeResult);
    writeResult(`  Action ID   ${receipt.action_id}`);
    writeResult(`  Workspace   ${safeText(receipt.workspace.name)} (${safeText(orgId)})`);
    writeResult(`  Source      ${sample ? 'Local demo sample' : 'CLI test'}`);
    writeResult(`  Reason      ${safeText(receipt.reason)}`);
    const query = sample ? '' : `?${new URLSearchParams({ orgId })}`;
    writeResult(`  Studio      ${baseUrl}/decisions/${receipt.action_id}${query}`);
    writeResult(`  Replay      ${baseUrl}/replay/${receipt.action_id}${query}`);
    return receipt;
  } finally { release(); }
}

/** The saved setup of the whole computer, or null. */
export function computerSetup(root) {
  try { return fs.existsSync(root) ? readState(root, TERMINAL_ENV_PATH) : null; } catch { return null; }
}

/** Anything already connected in this project, by any earlier command. */
export function projectSetup(root = process.cwd()) {
  return [TERMINAL_ENV_PATH, SDK_ENV_PATH, ...Object.values(scopeEnv)].some(file => {
    try { return readCredentialFile(root, file) !== null; } catch { return true; }
  });
}

export function onboardingWelcome(computer = null) {
  const root = process.cwd();
  print('OSuite');
  if (computer?.configured && !projectSetup(root)) {
    status('done', `Connected to ${computer.workspace.name} · every project on this computer`);
    print(`Next  ${self} status · ${self} approvals list · ${self} uninstall`);
    print('Help  osuite --help');
    return;
  }
  try {
    const state = readState(root, TERMINAL_ENV_PATH);
    if (state?.lanes.sdk.envDigest && state.lanes.sdk.envDigest === credentialDigest(readCredentialFile(root, TERMINAL_ENV_PATH))) {
      status('done', `Connected to ${state.workspace.name}`);
      print(state.configured ? 'Next  osuite test' : 'Next  osuite login   Resume runtime setup');
    } else if (state) {
      status('attention', 'Setup in progress');
      print('Next  osuite login   Resume this project');
    } else if ([SDK_ENV_PATH, ...Object.values(scopeEnv)].some(file => readCredentialFile(root, file) !== null)) {
      status('attention', 'Existing runtime credentials found');
      print('Next  osuite login   Set up terminal access for this project');
    } else {
      print('Connect Claude Code or Codex on this computer, or only this project.');
      print('Next  osuite setup · osuite login');
    }
  } catch {
    status('attention', 'Check the saved project connection');
    print('Next  osuite login');
  }
  print('Help  osuite --help');
}

async function deliver({ lane, state, envPath, root, args, deps, save, terminal }) {
  if (lane.envDigest) return;
  const scope = { baseUrl: state.baseUrl, runtime: lane.runtime, agentId: lane.agentId };
  const currentBody = () => readCredentialFile(root, envPath, { maxBytes: 65536 });
  const validateLive = () => {
    const body = currentBody();
    if (credentialDigest(body) !== lane.before && !(lane.credential && body === deps.formatEnvBody(lane.credential.env))) {
      throw failure('CREDENTIAL_CONFLICT', `Existing credentials changed in ${envPath}. Review the file before resuming.`);
    }
  };
  if (!lane.credential) {
    validateLive();
    const request = lane.request;
    const poll = () => deps.pollDeviceConnect({
      ...scope, deviceCode: request.device_code, pollToken: request.poll_token,
      intervalMs: 750, timeoutMs: Math.min(600000, waitMs(args, args.resume ? 0 : terminal ? 600000 : 12000)),
      protocolVersion: 2, onboarding: true,
    });
    const credential = terminal ? await waitForApproval(poll) : await poll();
    if (!credential) throw failure('WAIT_TIMEOUT', terminal ? 'Timed out at browser approval. The handoff is saved.' : 'Runtime approval is still pending. Resume in the original approval tab.');
    deps.assertConnectionCredentialScope(credential, scope);
    if (typeof credential.org_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(credential.org_id)
      || (state.workspace?.id && credential.org_id !== state.workspace.id)) throw failure('WORKSPACE', 'Studio approved a different workspace. Check the original authorization.');
    credential.env.OSUITE_ORG_ID = credential.org_id;
    lane.credential = credential;
    save();
  }
  deps.assertConnectionCredentialScope(lane.credential, scope);
  validateLive();
  await deps.finalizeDeviceConnect({ credential: lane.credential, session: lane.request, base_url: state.baseUrl }, null, validateLive);
  validateLive();
  const body = deps.formatEnvBody(lane.credential.env);
  writeCredentialFile(root, envPath, body);
  lane.envDigest = credentialDigest(body);
  delete lane.request;
  delete lane.credential;
  save();
}

function handoffLink(session, baseUrl) {
  const link = new URL(session.verification_uri_complete);
  if (link.origin !== baseUrl || link.username || link.password || link.pathname !== '/connect' || link.search !== '?source=login'
    || link.hash !== `#code=${session.user_code}` || !/^OS-[A-Z0-9]{6}$/.test(session.user_code)) {
    throw failure('HANDOFF', 'Studio returned an invalid authorization link.');
  }
  return link.href;
}

// A hook that cannot run would stop every action on this computer. So each one is
// tested first, and the coding agent's settings change only after it has worked.
async function installOnComputer({ place, state, wanted, root, envPath, args, deps, save, ui }) {
  const { api } = apiFromEnv(root, envPath, deps);
  const ready = [];
  ui.test();
  for (const runtime of wanted) {
    const lane = state.lanes[runtime];
    try {
      const preview = previewMachine(root, runtime, lane, lane?.shared ? state.lanes.sdk.envDigest : undefined);
      if (preview.blocked || !lane) {
        if (!lane) { state.renew = true; save(); }
        status('attention', `${labels[runtime]} is not checked yet.${lane ? '' : ' Run osuite setup again to approve it.'}`);
        writePreview(runtime, preview);
        continue;
      }
      if (lane.shared) syncSharedCredential(root, runtime, lane, envPath);
      else await deliver({ lane, state, envPath: scopeEnv[runtime], root, args, deps, save, terminal: false });
      save();
      for (const entry of preview.entries) installProjectFile(root, entry.relativePath, entry.contents, { expectedDigest: entry.before, force: true });
      const check = args['no-test'] ? { ok: true, skipped: true } : await place.check(runtime, preview.registration);
      ui.checked(runtime, check);
      if (check.ok) ready.push({ runtime, host: preview.host });
    } catch (error) {
      deps.checkIdentity?.();
      if (['DEVICE_CONNECT_EXPIRED', 'DEVICE_CONNECT_NOT_FOUND', 'RUNTIME_APPROVAL_FAILED'].includes(error.code)) {
        state.renew = true;
        save();
      }
      if (args.json) throw error;
      status('attention', `${labels[runtime]} is not checked yet. ${error.publicOnboardingError ? error.message : 'Run osuite setup again.'}`);
    }
  }
  if (ready.length && !args['no-test']) await runOnboardingTest(args, { ...deps, writeResult: print, computer: true }, { root });
  if (ready.length) ui.install();
  for (const { runtime, host } of ready) {
    applyHostFile(host);
    state.lanes[runtime].installed = true;
    save();
    ui.added(runtime, tilde(host.file), movedBy(runtime));
    if (host.others) print('     ! This file also has OSuite hooks from another setup. An action can be recorded twice until you remove one of them.');
  }
  for (const runtime of place.findOverlap()) {
    print(`! This project has its own ${labels[runtime]} setup too, so its actions are recorded twice. Remove that one with ${self} uninstall --project-only`);
  }
  const complete = ready.length === wanted.length;
  if (complete && !state.configured) {
    const progress = await api.request('POST', endpoint, { operation: 'configured' });
    if (!progress.ok || !progress.body.configured) throw failure('CONFIGURED', 'Studio could not confirm the setup. Run osuite setup again.');
    state.configured = true;
    save();
  }
  ui.nextComputer(ready.map(item => item.runtime), complete);
  if (args.json && !complete) {
    throw Object.assign(failure('CONFIGURATION_PENDING', 'This computer is approved, but not every coding agent is checked yet.'), { next: ['osuite doctor --json'] });
  }
  return { status: complete ? 'connected' : 'pending', scope: 'computer', workspace: state.workspace, runtimes: ready.map(item => item.runtime) };
}

/** `place` installs for every project on this computer instead of the current one. */
export async function runOnboardingLogin(args, deps, { sample = false, place = null } = {}) {
  const root = place?.root || process.cwd();
  const envPath = sample ? demoEnv : TERMINAL_ENV_PATH;
  const releases = [];
  try {
    releases.push(acquireCredentialLock(root, envPath));
    let state = readState(root, envPath);
    const baseUrl = validatedBaseUrl(args['base-url'] || state?.baseUrl || (sample ? 'http://127.0.0.1:3000' : deps.baseUrl));
    if (!baseUrl || new URL(baseUrl).origin !== baseUrl || (sample && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseUrl).hostname))) {
      throw failure('STUDIO_URL', sample ? 'Demo needs a loopback Studio URL.' : 'Use a Studio HTTPS origin or a loopback HTTP origin.');
    }
    if (state && state.baseUrl !== baseUrl) throw failure('STUDIO_CHANGED', place
      ? `This computer is connected to ${state.baseUrl}. Run osuite uninstall before connecting it to another Studio.`
      : 'This project has a saved setup for a different Studio. Resume with its original URL.');
    const save = () => writeCredentialFile(root, statePath(envPath), `${JSON.stringify(state)}\n`);
    const detected = sample ? {} : place?.detected || detectProjectRuntimes(root);
    const requested = state && !place ? [] : requestedHosts(args, detected, sample);
    // A coding agent installed after the first run needs an approval of its own.
    if (place && state?.configured && requested.some(runtime => !state.lanes[runtime])) {
      state.wanted = hosts.filter(runtime => state.wanted.includes(runtime) || requested.includes(runtime));
      state.renew = true;
    }
    const wanted = state?.wanted || requested;
    const ui = setupText(print, Boolean(place));
    ui.start(place ? wanted : Object.keys(detected).filter(key => detected[key]), Boolean(state?.lanes.sdk.envDigest && !state.renew));
    for (const runtime of wanted) releases.push(acquireCredentialLock(root, scopeEnv[runtime]));
    const command = [sample ? 'demo' : place ? 'setup' : 'login'];
    if (args.resume && (state?.renew || state?.code !== args.resume)) {
      throw missingSession(scoped(args, ...command));
    }
    if (!state || state.renew) {
      const primaryEnv = readCredentialFile(root, envPath);
      const old = state?.lanes.sdk;
      const before = credentialDigest(primaryEnv);
      if (primaryEnv !== null && before !== (old?.envDigest || old?.before)) {
        throw failure('CREDENTIAL_CONFLICT', `A credential already exists in ${envPath}. Restore the setup state or use a clean project.`);
      }
      // A coding-only project can use one of its Hook identities for CLI receipts.
      // This leaves two key slots sufficient for a dual-host starter workspace.
      const primary = old?.runtime || (!sample && !detected.sdk && !String(args.runtimes || '').split(',').includes('sdk')
        ? wanted.find(runtime => readCredentialFile(root, scopeEnv[runtime]) === null) : null) || 'sdk';
      const identity = getInstallationIdentity(root, envPath, primary);
      const lanes = { sdk: { runtime: primary, agentId: identity.agent_id, before } };
      const requests = [];
      for (const runtime of wanted) {
        if (state?.lanes[runtime]?.envDigest) {
          lanes[runtime] = state.lanes[runtime];
          continue;
        }
        if (state?.skipped?.includes(runtime)) continue;
        if (runtime === primary) {
          lanes[runtime] = { runtime, agentId: identity.agent_id, shared: true };
          continue;
        }
        if (readCredentialFile(root, scopeEnv[runtime]) !== null) continue;
        const host = getInstallationIdentity(root, scopeEnv[runtime], runtime);
        requests.push({ runtime, agent_id: host.agent_id, installation_id: host.installation_id });
        lanes[runtime] = { runtime, agentId: host.agent_id, before: null };
      }
      const session = await deps.startDeviceConnect({ baseUrl, runtime: primary, agentId: identity.agent_id, installationId: identity.installation_id,
        ...(place ? { projectRoot: root, installScope: 'computer' } : {}), onboarding: true, sample, requests, expectedOrgId: state?.workspace?.id,
        previousKey: primaryEnv ? deps.parseEnvBody(primaryEnv).OSUITE_API_KEY : undefined });
      handoffLink(session, baseUrl);
      if (session.protocol_version !== 2 || session.sample !== sample || !Array.isArray(session.runtime_requests)) {
        throw failure('PROTOCOL', 'This Studio does not support the terminal setup protocol.');
      }
      for (const request of session.runtime_requests) {
        if (!hosts.includes(request.runtime) || lanes[request.runtime]?.agentId !== request.agent_id || lanes[request.runtime].request
          || !request.device_code || !request.poll_token) throw failure('PROTOCOL', 'Studio returned an unexpected runtime binding.');
        lanes[request.runtime].request = request;
      }
      if (requests.some(({ runtime }) => !lanes[runtime].request)) throw failure('PROTOCOL', 'Studio omitted a requested runtime binding.');
      const { device_code, poll_token } = session;
      lanes.sdk.request = { device_code, poll_token };
      state = { version: 1, baseUrl, wanted, sample, lanes, link: handoffLink(session, baseUrl), code: session.user_code,
        expiresAt: Date.now() + (session.expires_in ?? 600) * 1000, expiresIn: session.expires_in,
        connectionId: session.connection_id, workspace: state?.workspace, skipped: state?.skipped || [] };
      save();
    }

    if (!state.lanes.sdk.envDigest) {
      const link = handoffLink({ verification_uri_complete: state.link, user_code: state.code }, baseUrl);
      const step = deviceStep(args, command, baseUrl, state.code, link,
        state.expiresAt ?? Date.now() + (state.expiresIn ?? 600) * 1000);
      if (state.expiresIn == null) step.info.expiry_source = 'local_review_window';
      if (!state.lanes.sdk.credential && step.immediate && Date.parse(step.info.expires_at) > Date.now()) return step.info;
      if (!args.json && !args['no-wait']) {
        displayStep(ui, step.info);
        if (deps.shouldOpenBrowser(args)) deps.openInBrowser(link);
      }
      try { await deliver({ lane: state.lanes.sdk, state, envPath, root, args, deps, save, terminal: true }); }
      catch (error) {
        if (error.code === 'WAIT_TIMEOUT' && args.resume) return step.info;
        error.next ??= [step.info.resume];
        if (['DEVICE_CONNECT_EXPIRED', 'DEVICE_CONNECT_NOT_FOUND'].includes(error.code)
          && (!state.lanes.sdk.credential || error.code === 'DEVICE_CONNECT_EXPIRED')) {
          error.next = [step.restart];
          state.renew = true;
          save();
        }
        throw error;
      }
    }

    if (state.lanes.sdk.envDigest !== credentialDigest(readCredentialFile(root, envPath))) {
      throw failure('CREDENTIAL_CONFLICT', `Saved credentials changed in ${envPath}. Review them before resuming.`);
    }
    const { api, orgId } = apiFromEnv(root, envPath, deps);
    const connection = await api.request('GET', `${endpoint}?runtimes=1`);
    deps.checkIdentity?.();
    if (!connection.ok || connection.body.workspace?.id !== orgId || connection.body.connection_id !== state.connectionId) {
      if (sample && [401, 403].includes(connection.status)) {
        removeCredentialFile(root, envPath);
        removeCredentialFile(root, statePath(envPath));
        throw failure('DEMO_RESET', 'The local Demo session was reset. Run osuite demo again for a new sample.');
      }
      throw failure('CONNECTION_NOT_CONFIRMED', 'Studio could not confirm this saved connection.');
    }
    state.workspace = connection.body.workspace;
    delete state.code;
    delete state.link;
    save();
    ui.approved();
    if (sample) status('done', `Connected to ${state.workspace.name} · Sample`);
    if (place) return await installOnComputer({ place, state, wanted, root, envPath, args, deps, save, ui });
    if (wanted.length) ui.install();
    else ui.saved(inspectCredentialFile(root, envPath).storagePath);

    if (!sample) {
      const primaryHost = state.lanes[state.lanes.sdk.runtime];
      if (primaryHost?.shared && primaryHost.installed) {
        syncSharedCredential(root, primaryHost.runtime, primaryHost, envPath);
        save();
      }
      const previews = Object.fromEntries(wanted.filter(runtime => !state.lanes[runtime]?.installed && !state.skipped?.includes(runtime))
        .map(runtime => [runtime, previewRuntime(root, runtime, state.lanes[runtime], state.lanes[runtime]?.shared ? state.lanes.sdk.envDigest : undefined)]));
      for (const runtime of [...hosts, 'sdk']) {
        const selected = runtime === 'sdk' ? detected.sdk || args.runtimes?.includes('sdk') : wanted.includes(runtime);
        if (!selected || (args.yes && !previews[runtime]?.blocked)) continue;
        print(`  [${selected ? 'x' : ' '}] ${labels[runtime]}${selected && runtime !== 'sdk' ? ' · Add project Hook' : ''}`);
        writePreview(runtime, previews[runtime]);
      }
      const ready = wanted.filter(runtime => previews[runtime] && !previews[runtime].blocked
        && (state.lanes[runtime]?.request || state.lanes[runtime]?.envDigest || state.lanes[runtime]?.shared));
      const approvedFor = (runtime, entry) => state.lanes[runtime].approvedPlan?.[entry.relativePath];
      const alreadyReviewed = ready.filter(runtime => previews[runtime].entries.every(entry => {
        const previous = approvedFor(runtime, entry);
        return previous && (previous.before === entry.before || previous.after === entry.before)
          && (entry.status === 'unchanged' || previous.after === credentialDigest(String(entry.body)));
      }));
      const toReview = ready.filter(runtime => !alreadyReviewed.includes(runtime));
      const selected = toReview.length ? await selectRuntimeChanges(toReview, args) : [];
      if (selected === null) status('attention', 'Runtime changes are pending. Resume with osuite login or pass --yes after review.');
      if (selected) {
        state.skipped = [...new Set([...(state.skipped || []), ...toReview.filter(runtime => !selected.includes(runtime))])];
        for (const runtime of selected) {
          state.lanes[runtime].approvedPlan = Object.fromEntries(previews[runtime].entries.map(entry => [entry.relativePath,
            { before: entry.before, after: entry.status === 'unchanged' ? entry.before : credentialDigest(String(entry.body)) }]));
        }
        save();
      }
      if (wanted.some(runtime => previews[runtime] && !previews[runtime].blocked && !state.lanes[runtime])) {
        state.renew = true;
        save();
        status('attention', 'Runtime conflict resolved. Run osuite login again to authorize the remaining runtime.');
      }
      for (const runtime of [...alreadyReviewed, ...(selected || [])]) {
        const lane = state.lanes[runtime];
        try {
          if (lane.shared) {
            syncSharedCredential(root, runtime, lane, envPath);
            save();
          } else await deliver({ lane, state, envPath: scopeEnv[runtime], root, args, deps, save, terminal: false });
          for (const entry of previews[runtime].entries) installProjectFile(root, entry.relativePath, entry.contents, { expectedDigest: entry.before });
          lane.installed = true;
          ui.added(runtime);
          save();
        } catch (error) {
          deps.checkIdentity?.();
          if (['DEVICE_CONNECT_EXPIRED', 'DEVICE_CONNECT_NOT_FOUND', 'RUNTIME_APPROVAL_FAILED'].includes(error.code)) {
            state.renew = true;
            save();
          }
          if (args.json) throw error;
          status('attention', `${labels[runtime]} setup paused. ${error.publicOnboardingError ? error.message : 'Review the project files and resume with osuite login.'}`);
        }
      }
      for (const runtime of hosts.filter(runtime => wanted.includes(runtime))) {
        const lane = state.lanes[runtime];
        const evidence = connection.body.runtimes?.[runtime];
        if (!lane?.installed || !args.yes) print(`  ${labels[runtime]}  Files written: ${lane?.installed ? 'yes' : state.skipped?.includes(runtime) ? 'skipped' : 'pending'}  ·  Host loaded: ${evidence?.host_loaded ? 'yes' : 'unconfirmed'}  ·  Test action: ${evidence?.action_recorded ? 'recorded' : 'pending'}`);
        if (lane?.installed && runtime === 'codex') print('     Open Codex in this project and review the OSuite entries in /hooks to confirm host trust.');
        if (!args.yes && lane?.installed && !evidence?.action_recorded) print(`     After opening ${labels[runtime]} here, ask it to run a read-only project command such as git status.`);
      }
      if (!wanted.length || args.runtimes?.includes('sdk')) sdkSteps();
    }

    if (sample || wanted.every(runtime => state.lanes[runtime]?.installed || state.skipped?.includes(runtime))) {
      if (!connection.body.configured) {
        const progress = await api.request('POST', endpoint, { operation: 'configured' });
        if (!progress.ok || !progress.body.configured) throw failure('CONFIGURED', 'Studio could not confirm runtime setup. Resume this project to retry.');
      }
      state.configured = true;
      save();
    } else status('attention', '2/3  Some project runtime changes still need attention. Resume with osuite login.');

    if (!sample && wanted.length && !state.configured && args.json) {
      throw Object.assign(failure('CONFIGURATION_PENDING', 'Terminal credentials were saved. Review the pending project hook changes before applying them with --yes.'),
        { next: [scoped(args, 'login').replace(/ --json$/, '')] });
    }
    if (sample || args.test || (!args['no-test'] && await confirm('Run test now?', { yes: false, 'no-input': args['no-input'] }))) return await runOnboardingTest(args, deps, { sample });
    else {
      ui.test();
      print('  Run osuite test to record a decision.');
      ui.next();
      return { status: state.configured ? 'connected' : 'pending', workspace: state.workspace };
    }
  } finally { releases.reverse().forEach(release => release()); }
}
