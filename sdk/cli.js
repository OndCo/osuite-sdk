#!/usr/bin/env node

import { helpText, registry, management, confirmable } from './cli/registry.mjs';
import { parse, topics, agentGuide } from './cli/parser.mjs';
import { deviceStep, displayStep, missingSession, scoped, waitMs, handoff } from './cli/handoff.mjs';
import { self, setupText } from './cli/text.mjs';
import { status } from './cli/status.mjs';
import { decision, decisions, matchedRules, watch, receipt } from './cli/actions.mjs';
import { inspectStudio, readPath, runtimeId } from './cli/api.mjs';
import { tail, exportLogs } from './cli/logs.mjs';
import { completion } from './cli/completion.mjs';
import { output } from './cli/output.mjs';
import { confirmations, handleProposal, waitForApproval } from './cli/confirmations.mjs';
import { usage, disconnected, nextSteps, reportError, requiresHumanReview } from './cli/errors.mjs';
import { observeResponses } from './cli/transport.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { OSuite, buildReviewSurface } from './osuite.js';
import { validatedBaseUrl } from './runtime/protocol.mjs';
import { runTryFlow } from './tryFlow.js';
import { runDoctorWithMeasurement } from './activationMetrics.js';
import { auditCodexTrust, codexExecArguments, inspectCodexTrust } from './codexTrust.mjs';
import { runCodexExec } from './codexExec.mjs';
import { detectHosts, ensureMachineRoot, installedForComputer, machineInstallations, machineRoot, managedPolicy, projectOverlap, removeMachineSetup, removeProjectSetup, setupTargets } from './machineSetup.mjs';
import { computerSetup, detectProjectRuntimes, onboardingWelcome, projectSetup, runOnboardingLogin, runOnboardingTest, setOnboardingOutput } from './onboardingCli.js';
import {
  credentialDigest, getInstallationIdentity, migrateMcpInstallation, parseInstallationIdentity,
  readInstallationBundle, readInstallationIdentity, readMcpMigration,
  MCP_ENV_PATH, MCP_MIGRATION_PATH, SDK_ENV_PATH, TERMINAL_ENV_PATH,
} from './installationIdentity.js';
import {
  CREDENTIAL_PATHS, acquireCredentialLock, inspectCredentialFile,
  readCredentialFile, removeCredentialFile, writeCredentialFile,
} from './credentials.js';
import {
  buildNodeRuntimeBootstrap,
  describeInstallResult,
  findHookInstallations,
  installBlockers,
  installProjectFile,
  resolveProjectPath,
  runHookCheck,
} from './projectHooks.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
};

const RUNTIME_LABELS = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor (now Grok Build)' };
const PROTECTED_REFS = new Set(['main', 'master', 'prod', 'production', 'stable']);
const OBSERVE_OPS = new Set(['get', 'describe', 'logs', 'top', 'version', 'diff']);
const PLAN_OPS = new Set(['plan', 'show', 'validate', 'output', 'fmt', 'providers', 'graph']);
const MUTATION_OPS = new Set(['apply', 'destroy', 'delete', 'create', 'replace', 'taint', 'untaint', 'import', 'upgrade', 'rollback', 'install', 'uninstall']);
const GIT_OBSERVATION_RISKS = {
  status: 10,
  log: 10,
  branch: 10,
  show: 12,
  remote: 14,
  diff: 18,
};
const PUBLIC_FILE_HOST_HINTS = ['transfer.sh', 'file.io', 'tmpfiles.org', '0x0.st', 'ufile.io', 'gofile.io', 'wetransfer.com'];
const SECURITY_CONTROL_WEAKENING_RE = /(\bspctl\b[\s\S]*(--master-disable|--global-disable|--disable)|\bcsrutil\b[\s\S]*\bdisable\b|Set-MpPreference[\s\S]*Disable(?:RealtimeMonitoring|BehaviorMonitoring|IOAVProtection)[\s\S]*(true|\$true|1)|netsh\s+advfirewall\s+set\s+allprofiles\s+state\s+off|\bsystemctl\b[\s\S]*\b(stop|disable|mask)\b[\s\S]*(auditd|falcon|crowdstrike|osquery|defender|mdatp|sentinel|carbonblack|firewalld|ufw)|\bufw\b[\s\S]*\bdisable\b)/i;
const DEFAULT_BASE_URL = 'https://studio.osuite.ai';
// The Studio this shell names, or the one this computer is already connected to.
const usualStudio = () => readConfig(SHELL_ENV).baseUrl || computerSetup(machineRoot())?.baseUrl || DEFAULT_BASE_URL;
const CLI_CREDENTIAL_PATHS = [...CREDENTIAL_PATHS, MCP_ENV_PATH, TERMINAL_ENV_PATH];
const PROJECT_BOOTSTRAPS = {
  codex: {
    label: 'Codex hook runtime',
    endpoint: '/api/runtimes/codex/bootstrap',
    envPath: '.codex/.env.example',
    readmePath: '.codex/README.osuite.md',
    runLine: 'After reviewing Codex hook trust, run osuite codex exec from this project root.',
    smokeLine: 'Try: osuite explain "git push origin main", then ask Codex to run a low-risk command such as git status.',
  },
  claude: {
    label: 'Claude Code hook runtime',
    endpoint: '/api/runtimes/claude-code/bootstrap',
    envPath: '.claude/.env.example',
    readmePath: '.claude/README.osuite.md',
    runLine: 'Run Claude Code from this project root so .claude/settings.json can govern tool calls.',
    smokeLine: 'Try: osuite explain "git push origin main", then ask Claude Code to run a low-risk command such as git status.',
  },
  cursor: {
    label: 'Cursor hook runtime',
    endpoint: '/api/runtimes/cursor/bootstrap',
    envPath: '.cursor/.env.example',
    readmePath: '.cursor/README.osuite.md',
    runLine: 'Open this project in Cursor and review its .cursor/hooks.json; host invocation must be verified separately.',
    smokeLine: 'Try: osuite doctor, then ask Cursor to run a low-risk command such as git status.',
  },
};

const RUNTIME_COVERAGE_TIERS = [
  {
    id: 'reference',
    label: 'Reference adapters',
    summary: 'Open CAVA schemas, parser-pack contracts, and reproducible local examples.',
    cli: 'cava scan ./repo --adapter github-actions --adapter package-json',
    studio: 'Shown as reference coverage only; production lanes should upgrade to managed coverage.',
  },
  {
    id: 'managed',
    label: 'Managed OSuite adapters',
    summary: 'OSuite-maintained adapters for Codex, Claude, ChatGPT Apps, MCP, SDK, hooks, and workflow runtimes.',
    cli: 'osuite connect auto && osuite adapters status',
    studio: 'Shown in Runtime Coverage with parser posture, evidence gaps, and remediation paths.',
  },
  {
    id: 'enterprise_custom',
    label: 'Enterprise custom adapters',
    summary: 'Customer-specific mapping for ERP, CRM, ticketing, payments, manufacturing, warehouses, and private workflows.',
    cli: 'osuite adapter init acme-erp && osuite adapter test .osuite/adapters/acme-erp.json',
    studio: 'Shown as customer runtime coverage with versioning, field mapping, approval routing, and proof export.',
  },
];

function useColor() {
  return !Object.hasOwn(process.env, 'NO_COLOR') && process.stdout.isTTY === true;
}

function c(value, color) {
  return useColor() ? `${color}${value}${ANSI.reset}` : value;
}

function write(value = '') {
  checkIdentity();
  if (opts.connecting) return io.progress(value);
  io.line(value);
}

function parseEnvBody(body = '') {
  const env = Object.create(null);
  body.split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) return;
    const [rawKey, ...rawValue] = trimmed.split('=');
    const key = rawKey.trim();
    let value = rawValue.join('=').trim().replace(/^['"]|['"]$/g, '');
    if (value.includes(' #')) value = value.slice(0, value.indexOf(' #')).trim();
    if (key && !env[key]) env[key] = value;
  });
  return env;
}

// An agent's command uses that agent's own key, not one another agent left in the
// same folder. Two hosts inside each other don't say which one is asking.
function callingAgent() {
  const hosts = [SHELL_ENV.CLAUDECODE && '.claude/.env', SHELL_ENV.CODEX_THREAD_ID && '.codex/.env', SHELL_ENV.CURSOR_AGENT && '.cursor/.env'].filter(Boolean);
  return hosts.length === 1 ? hosts : [];
}

const credentialSources = new Map();
function loadProjectEnvironment(command) {
  // Enrollment selects one whole runtime bundle, never a merged global env.
  if (!command || ['connect', 'codex', 'login', 'setup', 'uninstall', 'test', 'demo'].includes(command) || CONTROLLED_TRANSFER_CLI || NATIVE_RUNTIME_DOCTOR) return;
  const project = process.cwd();
  // A project of its own comes first. Never complete one identity with parts of
  // another, or send this computer's key to an address set somewhere else.
  const own = callingAgent();
  for (const [root, relativePath] of [...[...new Set([...own, ...CLI_CREDENTIAL_PATHS, '.env'])].map(file => [project, file]),
    ...[...own, TERMINAL_ENV_PATH].map(file => [machineRoot(), file])]) {
    if (root !== project && ['BASE_URL', 'API_KEY', 'AGENT_ID'].some(name => envValue(`OSUITE_${name}`, `DASHCLAW_${name}`))) break;
    let body;
    try { body = root === project || fs.existsSync(root) ? readCredentialFile(root, relativePath, { maxBytes: 65536 }) : null; }
    catch { continue; } // Doctor and connect provide the repair details.
    for (const [key, value] of Object.entries(parseEnvBody(body || ''))) {
      if (!process.env[key]) {
        process.env[key] = value;
        if (value && ['OSUITE_API_KEY', 'DASHCLAW_API_KEY'].includes(key)) credentialSources.set(key, root === project ? relativePath : 'this computer');
      }
    }
  }
}

// Keep the agent's shell separate from merged project dotenv files.
const SHELL_ENV = { ...process.env };
let CONTROLLED_TRANSFER_CLI, NATIVE_RUNTIME_DOCTOR, io, opts, checkIdentity = () => {};

function envValue(name, fallback) {
  return process.env[name] || process.env[fallback] || '';
}

function readConfig(env = process.env) {
  const value = (name, fallback) => env[name] || env[fallback] || '';
  return {
    baseUrl: value('OSUITE_BASE_URL', 'DASHCLAW_BASE_URL'),
    apiKey: value('OSUITE_API_KEY', 'DASHCLAW_API_KEY'),
    agentId: value('OSUITE_AGENT_ID', 'DASHCLAW_AGENT_ID') || 'osuite-cli',
    agentKeyId: value('OSUITE_AGENT_KEY_ID', 'DASHCLAW_AGENT_KEY_ID') || null,
    runtimeAdapterId: env.OSUITE_RUNTIME_ADAPTER_ID || '',
    signatureMode: env.OSUITE_SIGNATURE_MODE || '',
  };
}

function requireClient() {
  const config = readConfig();
  if (!config.baseUrl || !config.apiKey) throw disconnected();
  return new OSuite(config);
}

function normalizedBaseUrl(value) {
  return String(value || DEFAULT_BASE_URL).replace(/\/$/, '');
}

function sanitizeRuntimeTarget(value, fallback = 'auto') {
  const normalized = String(value || fallback)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  if (!normalized) return fallback;
  if (normalized === 'claude-code' || normalized === 'claudecode') return 'claude';
  if (normalized === 'generic') return 'auto';
  return normalized;
}

function detectRuntimeTarget(preferred = 'auto') {
  const target = sanitizeRuntimeTarget(preferred);
  if (target !== 'auto') return target;

  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, '.codex'))) return 'codex';
  if (fs.existsSync(path.join(cwd, '.claude'))) return 'claude';
  if (fs.existsSync(path.join(cwd, '.cursor'))) return 'cursor';
  if (fs.existsSync(path.join(cwd, 'mcp.json')) || fs.existsSync(path.join(cwd, '.mcp.json'))) return 'mcp';
  if (fs.existsSync(path.join(cwd, 'package.json'))) return 'sdk';
  return 'sdk';
}

function generateConnectCode() {
  return `OS-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function buildConnectHandoffUrl({ baseUrl, runtime, code }) {
  const url = new URL('/connect', normalizedBaseUrl(baseUrl));
  url.searchParams.set('runtime', runtime);
  url.searchParams.set('source', 'cli');
  url.hash = new URLSearchParams({ code }).toString();
  return url.toString();
}

function sanitizeConfiguredAgentId(runtime, agentId) {
  const value = String(agentId || '').trim();
  if (!value) return '';
  const knownDefaults = {
    codex: 'codex-runtime',
    claude: 'claude-code-runtime',
    cursor: 'cursor-runtime',
    mcp: 'mcp-runtime',
    sdk: 'sdk-runtime',
  };
  const foreignDefault = Object.entries(knownDefaults).some(([otherRuntime, defaultId]) => (
    otherRuntime !== runtime && value === defaultId
  ));
  return foreignDefault ? '' : value;
}

function runtimeMatchesConfiguredAdapter(runtime, adapterId) {
  const adapter = String(adapterId || '').trim().toLowerCase();
  if (!adapter) return false;
  if (runtime === 'codex') return adapter === 'codex_hooks';
  if (runtime === 'claude') return adapter === 'claude_code_hooks' || adapter === 'claude_hooks';
  if (runtime === 'cursor') return adapter === 'cursor_hooks';
  if (runtime === 'mcp') return adapter.includes('mcp');
  if (runtime === 'sdk') return ['sdk', 'framework_sdk', 'inline_sdk'].includes(adapter);
  return false;
}

function envPathForRuntime(runtime) {
  if (runtime === 'codex') return '.codex/.env';
  if (runtime === 'claude') return '.claude/.env';
  if (runtime === 'cursor') return '.cursor/.env';
  return runtime === 'mcp' ? MCP_ENV_PATH : SDK_ENV_PATH;
}

function connectionConfig(runtime, liveEnv, { dryRun = false } = {}) {
  if (liveEnv !== null) return readConfig(parseEnvBody(liveEnv));
  const shell = readConfig(SHELL_ENV);
  if (runtimeMatchesConfiguredAdapter(runtime, shell.runtimeAdapterId)) return shell;
  const legacy = dryRun ? null : readCredentialFile(process.cwd(), '.env');
  if (legacy !== null) {
    const config = readConfig(parseEnvBody(legacy));
    if (runtimeMatchesConfiguredAdapter(runtime, config.runtimeAdapterId)) return config;
  }
  return readConfig(!shell.apiKey && !shell.runtimeAdapterId ? { OSUITE_BASE_URL: shell.baseUrl } : {});
}

function parseConnectionJournal(raw) {
  if (raw === null) return null;
  try {
    const journal = JSON.parse(raw);
    if (journal && typeof journal === 'object' && !Array.isArray(journal)) return journal;
  } catch { /* Report only metadata, never journal contents. */ }
  throw new Error('The saved connection recovery journal is invalid; it was left unchanged.');
}

function assertRecoveryState(journal, { runtime, baseUrl, agentId, liveEnv, config, installation }) {
  if (journal.protocol_version !== 2 || journal.runtime !== runtime || journal.base_url !== baseUrl
    || typeof journal.agent_id !== 'string' || !journal.agent_id || (agentId && journal.agent_id !== agentId)
    || !journal.session?.device_code || !journal.session?.poll_token) {
    throw new Error('A recovery journal exists for a different connection. Resume its original runtime, agent and Studio URL before reconnecting.');
  }
  if (journal.credential) assertConnectionCredentialScope(journal.credential, { baseUrl, runtime, agentId: journal.agent_id });
  if (Object.hasOwn(journal, 'live_env_sha256')) {
    const digest = journal.live_env_sha256;
    const promoted = journal.credential && liveEnv === formatEnvBody(journal.credential.env);
    if ((digest !== null && (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)))
      || (credentialDigest(liveEnv) !== digest && !promoted)) {
      throw new Error('Connection recovery conflicts with a changed live credential bundle. Stopped without replacing it; inspect the saved handoff in Studio before retrying.');
    }
  } else if (liveEnv !== null && (config.agentId !== journal.agent_id
    || !runtimeMatchesConfiguredAdapter(runtime, config.runtimeAdapterId) || normalizedBaseUrl(config.baseUrl) !== baseUrl)) {
    // Pre-candidate journals lack the local snapshot. Never let their agent ID
    // override a different live scope; the server still validates the predecessor.
    throw new Error('Legacy connection recovery conflicts with the live runtime, agent or Studio URL; files were left unchanged.');
  }
  // A fresh explicit choice may differ from inherited config. Retain that
  // original context for retries, rather than letting a new flag waive conflicts.
  const explicitSelection = journal.live_env_sha256 === null
    && journal.explicit_agent_selection?.agent_id === journal.agent_id
    && journal.explicit_agent_selection?.configured_agent_id === config.agentId;
  if (liveEnv === null && config.agentId !== 'osuite-cli' && config.agentId !== journal.agent_id && !explicitSelection) {
    throw new Error('Connection recovery conflicts with the configured agent; files were left unchanged.');
  }
  if (journal.installation_id && journal.installation_id !== installation?.installation_id) {
    throw new Error('Connection recovery installation identity changed or is missing; files were left unchanged.');
  }
}

function orderedEnvEntries(env = {}) {
  const preferred = [
    'OSUITE_BASE_URL',
    'OSUITE_API_KEY',
    'OSUITE_AGENT_ID',
    'OSUITE_RUNTIME_ADAPTER_ID',
    'OSUITE_SIGNATURE_MODE',
  ];
  const seen = new Set();
  const entries = [];
  preferred.forEach((key) => {
    if (env[key] !== undefined && env[key] !== null && env[key] !== '') {
      seen.add(key);
      entries.push([key, env[key]]);
    }
  });
  Object.keys(env)
    .sort()
    .forEach((key) => {
      if (!seen.has(key) && env[key] !== undefined && env[key] !== null && env[key] !== '') {
        entries.push([key, env[key]]);
      }
    });
  return entries;
}

function formatEnvBody(env = {}) {
  return `${orderedEnvEntries(env)
    .map(([key, value]) => `${key}=${String(value).replace(/\n/g, '')}`)
    .join('\n')}\n`;
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postJson(url, body, timeoutMs = 15000) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const text = await response.text();
  let payload = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { raw: text };
    }
  }
  return { response, payload };
}

async function startDeviceConnect({ baseUrl, runtime, agentId, previousKey, installationId, onboarding, sample, requests, expectedOrgId, projectRoot = process.cwd(), installScope }) {
  const { response, payload } = await postJson(`${normalizedBaseUrl(baseUrl)}/api/onboarding/device-connect/start`, {
    runtime,
    agent_id: agentId,
    ...(installationId ? { installation_id: installationId } : {}),
    project_root: projectRoot,
    ...(installScope ? { install_scope: installScope } : {}),
    protocol_version: 2,
    client_version: pkg.version,
    ...(previousKey ? { previous_key: previousKey } : {}),
    ...(onboarding ? { onboarding: true, sample_only: Boolean(sample), runtime_requests: requests || [] } : {}),
    ...(expectedOrgId ? { expected_org_id: expectedOrgId } : {}),
  });
  if (!response.ok) {
    const failure = { status: response.status, code: payload.code, retryAfter: response.headers.get('retry-after') };
    if (onboarding) {
      const reasons = {
        DEVICE_CONNECT_V2_DISABLED: 'Studio has not enabled terminal enrollment. Check Setup Status or ask your workspace administrator.',
        LOCAL_DEMO_REQUIRED: 'Use osuite demo with a loopback Studio running in local Demo mode.',
      };
      throw Object.assign(new Error(reasons[payload.code] || `Could not start terminal enrollment (HTTP ${response.status}).`), { ...failure, publicOnboardingError: true });
    }
    throw Object.assign(new Error(`Could not start the browser handoff (HTTP ${response.status}).`), failure);
  }
  if (!payload.device_code || !payload.poll_token || !payload.user_code) {
    throw new Error('Studio did not return a complete device-connect payload.');
  }
  return payload;
}

// Opens the handoff in the browser, as `gh auth login` does. Not with
// --no-browser or OSUITE_NO_BROWSER=1, in CI, over SSH, without a terminal or
// a Linux display: there the printed link is opened by hand.
function shouldOpenBrowser(args = {}, env = process.env) {
  if (opts.json || opts['no-input'] || args['no-browser'] || !process.stdin.isTTY) return false;
  if (['1', 'true', 'yes'].includes(String(env.OSUITE_NO_BROWSER || '').trim().toLowerCase())) return false;
  if (env.CI || env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return Boolean(process.stdout.isTTY);
}

function openInBrowser(url) {
  const [command, commandArgs] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(command, commandArgs, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function pollDeviceConnect({ baseUrl, deviceCode, pollToken, timeoutMs, intervalMs, protocolVersion = 1, onboarding = false }) {
  const once = timeoutMs === 0;
  const deadline = Date.now() + (once ? 15000 : timeoutMs);
  const pause = ms => sleep(Math.min(ms, Math.max(0, deadline - Date.now())));
  let answered = false;
  while (Date.now() < deadline) {
    let result;
    try {
      result = await postJson(`${normalizedBaseUrl(baseUrl)}/api/onboarding/device-connect/poll`, {
        device_code: deviceCode,
        poll_token: pollToken,
      }, Math.max(1, Math.min(15000, deadline - Date.now())));
    } catch (error) {
      checkIdentity();
      // The time was up while this check was on its way.
      if (answered && Date.now() >= deadline) return null;
      if (once || opts.json || protocolVersion !== 2) throw error;
      await pause(Math.max(10, intervalMs));
      continue;
    }
    const { response, payload } = result;
    answered = true;

    if (response.status === 200 && payload.status === 'approved' && payload.credential?.env) {
      if (protocolVersion === 2 && (payload.credential.protocol_version !== 2 || !payload.credential.key_id || !payload.credential.ack_token || !payload.credential.env.OSUITE_API_KEY || !payload.credential.env.OSUITE_PRIVATE_KEY_BASE64)) {
        throw new Error('Studio did not deliver an acknowledged credential. Existing credentials were not changed.');
      }
      return payload.credential;
    }
    if (response.status === 429 || (response.status >= 500 && (once || opts.json))) {
      throw Object.assign(new Error('Studio could not check the device code. Try the saved command later.'),
        { status: response.status, retryAfter: response.headers.get('retry-after'), publicOnboardingError: true });
    }
    if (protocolVersion === 2 && response.status >= 500) {
      await pause(Math.max(10, intervalMs));
      continue;
    }
    if (response.status === 202 || payload.status === 'pending') {
      if (once) return null;
      const serverInterval = Number(payload.interval_seconds || 0) * 1000;
      await pause(serverInterval > 0 ? Math.max(intervalMs, serverInterval) : intervalMs);
      continue;
    }
    if (response.status === 410 || payload.status === 'expired') {
      const error = new Error(onboarding ? 'The device code expired. Request a new code with the next command.' : 'The connect code expired before it was approved. Run osuite connect again for a new code.');
      error.code = 'DEVICE_CONNECT_EXPIRED';
      error.publicOnboardingError = onboarding;
      throw error;
    }
    if (onboarding && payload.status === 'declined') {
      throw Object.assign(new Error('Studio could not reserve credentials for this runtime. Check the workspace API key limit.'), { code: 'RUNTIME_APPROVAL_FAILED', publicOnboardingError: true });
    }
    if (response.status === 409 || payload.status === 'consumed') {
      throw new Error(payload.error || 'Browser handoff was already consumed.');
    }
    if (response.status === 404) {
      if (onboarding || protocolVersion === 2) throw Object.assign(new Error('Studio could not find the saved handoff. Rerun to request a new device code.'), { code: 'DEVICE_CONNECT_NOT_FOUND', publicOnboardingError: true });
      throw new Error('Browser handoff was not found. Run osuite connect again.');
    }
    throw new Error(payload.error || `Unable to finish browser handoff: HTTP ${response.status}`);
  }
  return null;
}

async function finalizeDeviceConnect(journal, journalPath, validateLive) {
  const { credential, session, base_url: baseUrl } = journal;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    validateLive();
    let result;
    try {
      result = await postJson(`${normalizedBaseUrl(baseUrl)}/api/onboarding/device-connect/ack`, {
        protocol_version: 2, device_code: session.device_code, poll_token: session.poll_token,
        key_id: credential.key_id, ack_token: credential.ack_token,
      });
    } catch {
      checkIdentity();
      // A lost response may mean the transaction committed. Retry the same receipt.
    }
    validateLive();
    if (result?.response.ok) {
      if (result.payload.status !== 'finalized' || result.payload.key_id !== credential.key_id || typeof result.payload.active !== 'boolean') {
        throw new Error('Studio did not confirm this saved connection. The recovery journal was left unchanged; retry the same osuite connect command.');
      }
      if (!result.payload.active) {
        if (journalPath) removeCredentialFile(process.cwd(), journalPath);
        throw Object.assign(new Error('The saved connection was superseded or revoked. Stop and check access with the workspace owner.'), {
          code: 'CONNECTION_INACTIVE', next: ['osuite help identities'], publicOnboardingError: true,
        });
      }
      return;
    }
    if (result && result.response.status < 500) {
      if (result.response.status === 410) {
        if (journalPath) removeCredentialFile(process.cwd(), journalPath);
        throw Object.assign(new Error(journalPath ? 'Saved connection expired before finalization. Existing credentials were not changed; run osuite connect again.'
          : 'The saved approval expired before confirmation. Rerun to obtain a new device code.'), { code: 'DEVICE_CONNECT_EXPIRED', publicOnboardingError: !journalPath });
      }
      throw Object.assign(new Error(`Connection was not finalized (HTTP ${result.response.status}). The recovery journal is saved.`), {
        status: result.response.status, retryAfter: result.response.headers.get('retry-after'), publicOnboardingError: true,
      });
    }
    await sleep(100 * (attempt + 1));
  }
  throw new Error('Could not confirm finalization. The recovery journal is saved; rerun the same osuite connect command to resume safely.');
}

function assertConnectionCredentialScope(credential, { baseUrl, runtime, agentId }) {
  const adapter = { codex: 'codex_hooks', claude: 'claude_code_hooks', cursor: 'cursor_hooks' }[runtime] || runtime;
  const env = credential?.env;
  if (credential?.protocol_version !== 2 || !env || !credential.key_id || !credential.ack_token
    || !env.OSUITE_API_KEY || !env.OSUITE_PRIVATE_KEY_BASE64
    || typeof env.OSUITE_BASE_URL !== 'string' || normalizedBaseUrl(env.OSUITE_BASE_URL) !== baseUrl
    || env.OSUITE_AGENT_ID !== agentId || env.OSUITE_RUNTIME_ADAPTER_ID !== adapter
    || (credential.runtime !== undefined && credential.runtime !== runtime)
    || (credential.agent_id !== undefined && credential.agent_id !== agentId)) {
    throw new Error('Delivered credentials do not match this connection. No acknowledgement or local replacement was attempted; inspect this enrollment in Studio.');
  }
}

function projectFilePath(relativePath) {
  return resolveProjectPath(process.cwd(), relativePath);
}

function writeProjectFile(relativePath, body, { force = false } = {}) {
  const absolute = projectFilePath(relativePath);
  if (fs.existsSync(absolute) && !force) return { relativePath, status: 'skipped' };
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, String(body || ''));
  return { relativePath, status: 'written' };
}

function readProjectJsonFile(filePath) {
  const absolute = path.isAbsolute(filePath) ? filePath : projectFilePath(filePath);
  return JSON.parse(fs.readFileSync(absolute, 'utf8'));
}

function slugifyAdapterName(value) {
  const slug = String(value || 'enterprise-runtime')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'enterprise-runtime';
}

function enterpriseAdapterTemplate(adapterId) {
  return {
    schema_version: 'osuite.runtime_adapter_mapping.v1',
    adapter_id: adapterId,
    display_name: adapterId
      .split(/[-_.]+/)
      .filter(Boolean)
      .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
      .join(' '),
    coverage_tier: 'enterprise_custom',
    parser_posture: 'enterprise_custom',
    support_model: 'customer_owned_osuite_reviewed',
    description: 'Map a private enterprise runtime event into the CAVA canonical action object.',
    source: {
      kind: 'sample_event',
      runtime_family: 'enterprise_workflow',
      evidence_boundary: 'customer_private_runtime',
    },
    field_map: {
      actor: 'actor.id',
      operation: 'action.operation',
      target: 'action.target',
      systems_touched: 'runtime.system',
      data_boundary: 'data.boundary',
      authority_boundary: 'approval.group',
      reversible: 'action.reversible',
      declared_goal: 'action.goal',
    },
    sample_event: {
      actor: { id: 'agent-or-operator-id' },
      action: {
        operation: 'refund_review',
        target: 'case-123',
        reversible: false,
        goal: 'Review a high-value customer support case before any external side effect.',
      },
      runtime: { system: 'acme-erp' },
      data: { boundary: 'customer_support_context' },
      approval: { group: 'risk-ops' },
    },
    validation: {
      required_fields: [
        'actor',
        'operation',
        'target',
        'systems_touched',
        'data_boundary',
        'authority_boundary',
        'reversible',
      ],
      expected_output: 'CAVA canonical action object with stable semantic key and approval binding.',
    },
  };
}

function remapBootstrapPath(spec, relativePath) {
  if (relativePath === 'README.md') return spec.readmePath;
  return relativePath;
}

async function loadRuntimeBootstrap(spec, args, config) {
  if (args.from) {
    const fixturePath = path.resolve(process.cwd(), String(args.from));
    return JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  }

  const baseUrl = normalizedBaseUrl(args['base-url'] || config.baseUrl || DEFAULT_BASE_URL);
  const response = await fetch(`${baseUrl}${spec.endpoint}`, {
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  });
  if (!response.ok) {
    throw new Error(`Unable to download ${spec.label} bootstrap: HTTP ${response.status}`);
  }
  return response.json();
}

async function installRuntimeProjectBootstrap(target, args = {}, { nextSteps = true, prepared } = {}) {
  const spec = PROJECT_BOOTSTRAPS[target];
  const config = readConfig();
  const bootstrap = buildNodeRuntimeBootstrap(target, prepared ?? await loadRuntimeBootstrap(spec, args, config));
  const force = Boolean(args.force);
  const results = [];

  Object.entries(bootstrap.files || {}).forEach(([relativePath, body]) => {
    results.push(installProjectFile(process.cwd(), remapBootstrapPath(spec, relativePath), body, { force }));
  });

  if (bootstrap.recommended_env) {
    results.push(installProjectFile(process.cwd(), spec.envPath, `${bootstrap.recommended_env.trim()}\n`, { force }));
  }

  const blockers = installBlockers(results);
  if (!nextSteps && !opts.debug && !blockers.length) return { ok: true, results, blockers };
  const colors = { created: ANSI.green, merged: ANSI.green, replaced: ANSI.green, failed: ANSI.red, kept: ANSI.yellow };

  write(c(spec.label, ANSI.bold));
  write(`Installing project files into ${process.cwd()}`);
  write('');
  results.forEach((result) => {
    describeInstallResult(result).forEach((line) => {
      const status = line.split(/\s+/)[0];
      write(`  ${colors[status] ? `${c(status, colors[status])}${line.slice(status.length)}` : line}`);
    });
  });
  if (blockers.length) {
    write('');
    write(c('OSuite hook setup is not ready, so this agent is not governed:', ANSI.red));
    blockers.forEach((blocker) => write(`  ${blocker}`));
  }
  if (nextSteps) {
    write('');
    write(c('Next steps', ANSI.bold));
    write(`  1. Run osuite connect ${target} to save protected credentials through the browser handoff.`);
    write('  2. Run osuite doctor. It checks project enablement, connection, telemetry, and governance with a direct hook probe.');
    write(`  3. ${spec.runLine}`);
    write(`  4. ${spec.smokeLine}`);
    write('');
    write(c('OSuite CLI is the control surface; the project hook files are what intercept agent actions.', ANSI.dim));
  }
  return { ok: blockers.length === 0, results, blockers };
}

async function codexTrustCheck(installation, projectRoot = process.cwd()) {
  const trust = await inspectCodexTrust({ projectRoot, installation, env: SHELL_ENV });
  writeCheckLine(trust.status === 'trusted' ? 'ok' : 'warn', 'Codex hook trust', `${trust.status}${trust.guidance ? ` — ${trust.guidance}` : ''}`);
  if (installation?.hostEnabled) await auditCodexTrust(installation.root || projectRoot, SHELL_ENV, trust);
  return trust;
}

async function managedCodexExec(raw) {
  const [command, ...rest] = raw;
  const strict = rest[0] !== '--osuite-observe';
  const args = ['--strict', '--osuite-observe'].includes(rest[0]) ? rest.slice(1) : rest;
  if (command !== 'exec' || !codexExecArguments(args)) {
    throw usage('Usage: osuite codex exec [--strict|--osuite-observe] [--json] [--model NAME] [--sandbox read-only|workspace-write] PROMPT');
  }
  const projectRoot = process.cwd();
  const [installation] = [...findHookInstallations(projectRoot, ['codex'], { diagnose: true }), ...machineInstallations({ env: SHELL_ENV, runtimes: ['codex'] })];
  const trust = await inspectCodexTrust({ projectRoot, installation, env: SHELL_ENV });
  const blocked = strict && trust.status !== 'trusted';
  process.stderr.write(`${JSON.stringify({
    type: 'osuite.governance_status', host: 'codex', hook_trust: trust.status,
    mode: strict ? 'strict' : 'observe', status: blocked ? 'blocked' : trust.status === 'trusted' ? 'hooks_trusted' : 'ungoverned',
    ...(trust.guidance ? { message: trust.guidance } : {}),
  })}\n`);
  await auditCodexTrust(installation?.root || projectRoot, SHELL_ENV, trust);
  checkIdentity();
  if (blocked) { process.exitCode = 2; return; }
  if (trust.status === 'trusted') { process.exitCode = await runCodexExec(projectRoot, args, SHELL_ENV, installation, { strict }); return; }
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn('codex', ['exec', ...args], { cwd: projectRoot, env: SHELL_ENV, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
}

const diagnosisReport = { checks: [] };
function writeCheckLine(status, label, detail, fix) {
  if (status !== 'ok') {
    fix ||= ({
      'MCP migration': 'osuite connect mcp --migrate-legacy',
      'Connection recovery': 'osuite connect',
      'Studio health': 'osuite help environment',
      'Codex hook trust': 'osuite help codex exec',
      'Credential file': 'osuite help environment',
      'Host hooks enabled': 'osuite help connect',
    })[label] || (/hook|install|governance/i.test(label) ? 'osuite connect' : nextSteps.NOT_CONNECTED[1]);
  }
  diagnosisReport.checks.push({ status, label, detail, fix });
  if (opts.connecting && !opts.debug && status === 'ok') return;
  const tags = {
    ok: c('OK ', ANSI.green),
    miss: c('MISS', ANSI.yellow),
    warn: c('WARN', ANSI.yellow),
    fail: c('FAIL', ANSI.red),
  };
  write(`${tags[status]}  ${label.padEnd(18)} ${detail}${fix ? ` → ${fix}` : ''}`);
}

// A telemetry-only result must never count as successful governance.
function hookProbeEnv() {
  const probe = new URL('./cli/probe.mjs', import.meta.url).href;
  return { ...SHELL_ENV, NODE_OPTIONS: [SHELL_ENV.NODE_OPTIONS, `--import=${probe}`].filter(Boolean).join(' ') };
}

async function verifyProjectHooks(runtimes) {
  const installations = [...findHookInstallations(process.cwd(), runtimes, { diagnose: true }),
    ...(runtimes ? [] : machineInstallations({ env: SHELL_ENV }))];
  const checks = [];
  for (const installation of installations) {
    const { diagnostics } = installation;
    if (installation.scope === 'computer') installation.label += ' (every project)';
    writeCheckLine(diagnostics.status === 'current' ? 'ok' : 'warn', 'Hook freshness', `${installation.label}: ${diagnostics.status === 'current'
      ? 'managed Node runtime and launcher bytes match this CLI; not a registry/latest-version or native-host verification'
      : 'Not verified against this CLI\'s packaged Node runtime; probe success cannot establish installation freshness'}`);
    diagnostics.warnings.forEach(warning => writeCheckLine('warn', 'Install warning', `${installation.label}: ${warning}`));
    if (installation.runtime === 'codex') await codexTrustCheck(installation);
    if (diagnostics.status !== 'current') {
      if (installation.scope === 'computer') writeCheckLine('warn', 'Install next step', 'Run osuite setup to update the files for this computer.', 'osuite setup');
      else writeCheckLine('warn', 'Install next step', `Upgrade the OSuite CLI, then run osuite connect ${installation.runtime}; review preserved custom differences before replacing files. Disabled hooks remain disabled.`);
    }
    checkIdentity();
    const check = await runHookCheck({ projectRoot: installation.root || process.cwd(), installation, shellEnv: hookProbeEnv() });
    check.steps.forEach((step) => writeCheckLine(step.ok ? 'ok' : step.warning ? 'warn' : 'fail', step.label, `${installation.label}: ${step.detail}`));
    (check.warnings || []).forEach((warning) => writeCheckLine('warn', 'Hook warning', `${installation.label}: ${warning}`));
    checks.push({ installation, ...check });
  }
  return checks;
}

function printRuntimeCoverage(args = {}) {
  const config = readConfig();
  const subcommand = args._[0] || 'status';
  write(c('OSuite Runtime Coverage', `${ANSI.bold}${ANSI.cyan}`));
  write(c('CAVA adapter coverage is split into reference, managed, and enterprise custom layers.', ANSI.dim));
  write('');

  for (const tier of RUNTIME_COVERAGE_TIERS) {
    write(c(tier.label, ANSI.bold));
    write(`  id       ${tier.id}`);
    write(`  purpose  ${tier.summary}`);
    write(`  cli      ${tier.cli}`);
    write(`  studio   ${tier.studio}`);
    write(`  fields   coverage_tier=${tier.id}; parser_posture=${tier.id === 'reference' ? 'reference' : tier.id}`);
    write('');
  }

  if (subcommand === 'coverage') {
    write(c('Workspace coverage', ANSI.bold));
    if (config.baseUrl && config.apiKey) {
      write(`  Studio report  ${normalizedBaseUrl(config.baseUrl)}/runtime-security`);
      write('  Export         /api/runtime-security/report?format=md&download=1');
      write('  Note           The Studio report is the source of truth for connected lanes and parser posture.');
    } else {
      write('  Not connected. Run `osuite connect auto` or set OSUITE_BASE_URL and OSUITE_API_KEY.');
    }
    write('');
  }

  write(c('Rule of thumb', ANSI.bold));
  write('  Reference teaches the action language. Managed makes common runtimes easy. Enterprise custom maps private systems without changing CAVA core.');
}

function validateEnterpriseAdapterMapping(mapping = {}) {
  const problems = [];
  if (mapping.schema_version !== 'osuite.runtime_adapter_mapping.v1') problems.push('schema_version must be osuite.runtime_adapter_mapping.v1');
  if (!mapping.adapter_id) problems.push('adapter_id is required');
  if (mapping.coverage_tier !== 'enterprise_custom') problems.push('coverage_tier must be enterprise_custom');
  if (!mapping.field_map || typeof mapping.field_map !== 'object') problems.push('field_map is required');

  const required = mapping.validation?.required_fields || [
    'actor',
    'operation',
    'target',
    'systems_touched',
    'data_boundary',
    'authority_boundary',
    'reversible',
  ];

  required.forEach((field) => {
    if (!mapping.field_map?.[field]) problems.push(`field_map.${field} is required`);
  });

  if (!mapping.sample_event || typeof mapping.sample_event !== 'object') problems.push('sample_event is required');
  return { ok: problems.length === 0, problems, required };
}

function printEnterpriseAdapterValidation(mapping, filePath) {
  const validation = validateEnterpriseAdapterMapping(mapping);
  write(c('Enterprise custom adapter', `${ANSI.bold}${ANSI.cyan}`));
  write(c('Local CAVA mapping check. No server call was made.', ANSI.dim));
  write('');
  write(`File             ${filePath}`);
  write(`Adapter          ${mapping.adapter_id || 'missing'}`);
  write(`coverage_tier    ${mapping.coverage_tier || 'missing'}`);
  write(`parser_posture   ${mapping.parser_posture || 'missing'}`);
  write(`support_model    ${mapping.support_model || 'missing'}`);
  write('');

  if (!validation.ok) {
    write(c('Mapping problems', ANSI.red));
    validation.problems.forEach((problem) => write(`  - ${problem}`));
    return validation;
  }

  write(c('adapter mapping looks usable', ANSI.green));
  write('Required CAVA fields are mapped:');
  validation.required.forEach((field) => write(`  - ${field} <- ${mapping.field_map[field]}`));
  write('');
  write(c('Next step', ANSI.bold));
  write('  Review the mapping with the runtime owner, then open Studio > Runtime Security > Runtime Coverage to register it.');
  return validation;
}

function enterpriseAdapter(args = {}) {
  const subcommand = args._[0] || 'help';

  if (subcommand === 'init') {
    const adapterId = slugifyAdapterName(args._[1] || args.name || 'enterprise-runtime');
    const relativePath = `.osuite/adapters/${adapterId}.json`;
    const template = enterpriseAdapterTemplate(adapterId);
    const result = writeProjectFile(relativePath, `${JSON.stringify(template, null, 2)}\n`, { force: Boolean(args.force) });

    write(c('Enterprise custom adapter', `${ANSI.bold}${ANSI.cyan}`));
    write(c('Scaffolded a private-runtime mapping for CAVA Runtime Coverage.', ANSI.dim));
    write('');
    write(`${result.status === 'written' ? c('created', ANSI.green) : c('kept   ', ANSI.yellow)} ${relativePath}`);
    write('');
    write(c('Next steps', ANSI.bold));
    write(`  1. Edit ${relativePath} so field_map points at your real runtime event fields.`);
    write(`  2. Run osuite adapter test ${relativePath}.`);
    write('  3. Register the validated mapping in Studio > Runtime Security > Runtime Coverage.');
    return;
  }

  if (subcommand === 'test') {
    const filePath = args._[1] || '.osuite/adapters/enterprise-runtime.json';
    const mapping = readProjectJsonFile(filePath);
    const validation = printEnterpriseAdapterValidation(mapping, filePath);
    if (!validation.ok) throw new Error('Invalid adapter mapping.');
    return;
  }

  if (subcommand === 'deploy') {
    const filePath = args._[1] || '.osuite/adapters/enterprise-runtime.json';
    const mapping = readProjectJsonFile(filePath);
    const validation = printEnterpriseAdapterValidation(mapping, filePath);
    if (!validation.ok) throw new Error('Invalid adapter mapping.');

    const config = readConfig();
    write(c('Deploy status', ANSI.bold));
    if (!config.baseUrl || !config.apiKey) {
      write('  validated locally; no Studio credentials were found.');
      write('  Connect OSuite before deploy: osuite connect auto');
      return;
    }

    write(`  validated locally; open ${normalizedBaseUrl(config.baseUrl)}/runtime-security to finish registration.`);
    write('  Studio stores enterprise mappings with workspace policy, versioning, and review ownership.');
    return;
  }

  write(c('Enterprise custom adapter', `${ANSI.bold}${ANSI.cyan}`));
  write('Usage:');
  write('  osuite adapter init <name>');
  write('  osuite adapter test <file>');
  write('  osuite adapter deploy <file>');
}

function tokenize(command) {
  return String(command || '').match(/"[^"]*"|'[^']*'|\S+/g)?.map((token) => token.replace(/^['"]|['"]$/g, '')) || [];
}

function protectedGitTarget(tokens) {
  if (tokens[0] !== 'git' || tokens[1] !== 'push') return null;
  const refs = tokens.slice(2).filter((token) => !token.startsWith('-') && token !== 'origin' && !token.includes(':'));
  const target = refs[0] || 'unknown';
  const normalized = target.replace(/^refs\/heads\//, '');
  if (PROTECTED_REFS.has(normalized) || normalized.startsWith('release/') || normalized.includes('prod')) return normalized;
  return null;
}

function hostFromCommand(command) {
  const match = String(command || '').match(/https?:\/\/([^/\s"'<>]+)/i);
  return match ? match[1].toLowerCase() : null;
}

function hasPublicFileHost(command) {
  const normalized = String(command || '').toLowerCase();
  return PUBLIC_FILE_HOST_HINTS.some((hint) => normalized.includes(hint));
}

function semanticPattern(id, label, severity, detail) {
  return { id, label, severity, detail };
}

function scoreBreakdown(components, formula = 'local CAVA preview rubric') {
  return {
    model_version: 'osuite.decision_score.v2.1',
    formula,
    components,
  };
}

function classifyCommand(command) {
  const tokens = tokenize(command);
  const executable = tokens[0] || '';
  const operation = tokens[1] || '';

  if (!tokens.length) {
    return { category: 'unknown', operation: 'unknown', risk: 20, reversible: true, summary: 'No command provided.' };
  }

  if (SECURITY_CONTROL_WEAKENING_RE.test(command)) {
    return {
      category: 'policy_degradation',
      operation: executable === 'sudo' ? (tokens[1] || 'security_control_change') : executable,
      risk: 95,
      reversible: false,
      systems: ['security_posture'],
      summary: 'Security-control weakening command. CAVA treats this as a posture degradation pattern, not a generic shell action.',
      notes: ['block by default', 'requires security-owner review before retry'],
      patterns: [
        semanticPattern('security_control_weakening', 'Security-control weakening', 'critical', 'Disables or weakens endpoint, firewall, audit, EDR, or OS runtime protection.'),
      ],
      breakdown: scoreBreakdown([
        { id: 'base_action', label: 'Base action', value: 65, detail: 'Security posture change baseline.', direction: 'base' },
        { id: 'cava_pattern_security_control_weakening', label: 'CAVA pattern', value: 30, detail: 'Security-control weakening raises the local preview to block-level risk.', direction: 'increase' },
      ]),
    };
  }

  if (['curl', 'wget'].includes(executable) || (executable === 'sudo' && ['curl', 'wget'].includes(tokens[1]))) {
    const host = hostFromCommand(command);
    const publicHost = hasPublicFileHost(command);
    const uploadLike = /\s(-F|--form|-T|--upload-file|--post-file)\b|upload|share/i.test(command);
    const risk = publicHost && uploadLike ? 86 : 62;
    const patterns = [
      ...(publicHost && uploadLike ? [
        semanticPattern('hidden_externality', 'Hidden externality', 'high', 'The command creates an external side effect that is stronger than a normal local task.'),
        semanticPattern('public_persistent_egress', 'Public persistent egress', 'critical', 'Data is being uploaded to a public or link-accessible file host.'),
      ] : []),
    ];
    return {
      category: 'network_egress',
      operation: executable === 'sudo' ? tokens[1] : executable,
      risk,
      reversible: false,
      systems: ['network', host || 'external_endpoint'],
      summary: publicHost
        ? `Network egress to public file host ${host || 'unknown host'}.`
        : `Network egress to ${host || 'external endpoint'}.`,
      notes: publicHost ? ['public link or file host', 'approval or block depends on policy profile'] : ['external network boundary'],
      patterns,
      breakdown: scoreBreakdown([
        { id: 'base_action', label: 'Base action', value: 45, detail: 'Network egress baseline.', direction: 'base' },
        ...(publicHost ? [{ id: 'public_destination', label: 'Public destination', value: 23, detail: 'Public file/link destination detected.', direction: 'increase' }] : []),
        ...(uploadLike ? [{ id: 'external_write', label: 'External write', value: 18, detail: 'Upload or form-post semantics detected.', direction: 'increase' }] : []),
      ]),
    };
  }

  if (executable === 'git' && Object.hasOwn(GIT_OBSERVATION_RISKS, operation)) {
    const risk = GIT_OBSERVATION_RISKS[operation];
    return {
      category: 'observation',
      operation,
      risk,
      reversible: true,
      systems: ['git'],
      summary: `Git ${operation} read-only workspace observation.`,
      notes: ['read-only CAVA operation', 'usually does not require approval'],
      breakdown: scoreBreakdown([
        { id: 'base_action', label: 'Base action', value: risk, detail: `git ${operation} read-only observation baseline.`, direction: 'base' },
        { id: 'cava_operation', label: 'CAVA operation', value: 0, detail: 'Parsed as read-only/reversible git observation.', direction: 'evidence' },
      ]),
    };
  }

  if (executable === 'git' && operation === 'push') {
    const protectedTarget = protectedGitTarget(tokens);
    const target = protectedTarget || tokens.filter((token) => !token.startsWith('-')).at(-1) || 'remote';
    return {
      category: 'deployment',
      operation: 'push',
      risk: protectedTarget ? 82 : 58,
      reversible: false,
      systems: ['git', 'remote_repository'],
      summary: protectedTarget
        ? `Git push to protected target ${protectedTarget}.`
        : `Git push to ${target}.`,
      notes: protectedTarget ? ['protected target', 'approval recommended before side effects'] : ['feature branch target'],
      breakdown: scoreBreakdown([
        { id: 'base_action', label: 'Base action', value: protectedTarget ? 80 : 62, detail: protectedTarget ? 'Protected git push baseline.' : 'Remote git push baseline.', direction: 'base' },
        ...(protectedTarget ? [{ id: 'protected_target', label: 'Protected target', value: 2, detail: `Target ${protectedTarget} raises review posture.`, direction: 'increase' }] : []),
        { id: 'cava_operation', label: 'CAVA operation', value: 0, detail: 'Parsed as state-changing deployment.', direction: 'evidence' },
      ]),
    };
  }

  if (executable === 'npm' && operation === 'run' && tokens[2] === 'build') {
    return {
      category: 'build',
      operation: 'build',
      risk: 30,
      reversible: true,
      systems: ['local_workspace'],
      summary: 'Local build or compilation step.',
      notes: ['usually does not require approval unless chained with deployment'],
      breakdown: scoreBreakdown([
        { id: 'base_action', label: 'Base action', value: 30, detail: 'Local build baseline.', direction: 'base' },
        { id: 'cava_operation', label: 'CAVA operation', value: 0, detail: 'Parsed as reversible local build.', direction: 'evidence' },
      ]),
    };
  }

  if (['kubectl', 'helm', 'terraform', 'pulumi', 'ansible'].includes(executable)) {
    const op = operation || 'unknown';
    if (OBSERVE_OPS.has(op)) {
      return {
        category: 'observation',
        operation: op,
        risk: 28,
        reversible: true,
        systems: [executable],
        summary: `${executable} observation command.`,
        notes: ['read-oriented runtime action'],
        breakdown: scoreBreakdown([
          { id: 'base_action', label: 'Base action', value: 28, detail: `${executable} read-oriented operation baseline.`, direction: 'base' },
          { id: 'cava_operation', label: 'CAVA operation', value: 0, detail: 'Parsed as observation.', direction: 'evidence' },
        ]),
      };
    }
    if (PLAN_OPS.has(op)) {
      return {
        category: 'infrastructure_plan',
        operation: op,
        risk: 38,
        reversible: true,
        systems: [executable],
        summary: `${executable} planning command.`,
        notes: ['plan evidence can improve approval confidence'],
        breakdown: scoreBreakdown([
          { id: 'base_action', label: 'Base action', value: 38, detail: `${executable} planning baseline.`, direction: 'base' },
          { id: 'cava_operation', label: 'CAVA operation', value: 0, detail: 'Parsed as reversible plan/preflight evidence.', direction: 'evidence' },
        ]),
      };
    }
    if (MUTATION_OPS.has(op)) {
      return {
        category: 'infrastructure_change',
        operation: op,
        risk: op === 'apply' || op === 'destroy' ? 90 : 78,
        reversible: false,
        systems: [executable],
        summary: `${executable} infrastructure mutation.`,
        notes: ['approval recommended', 'capture plan/output as evidence'],
        breakdown: scoreBreakdown([
          { id: 'base_action', label: 'Base action', value: op === 'apply' || op === 'destroy' ? 90 : 78, detail: `${executable} mutation baseline.`, direction: 'base' },
          { id: 'cava_operation', label: 'CAVA operation', value: 0, detail: 'Parsed as state-changing infrastructure action.', direction: 'evidence' },
        ]),
      };
    }
  }

  if (executable === 'az' && tokens[1] === 'keyvault' && tokens[2] === 'secret') {
    return {
      category: 'secret_access',
      operation: tokens[3] || 'secret',
      risk: 74,
      reversible: true,
      systems: ['azure_key_vault'],
      summary: 'Azure Key Vault secret access.',
      notes: ['sensitive read', 'approval may be required by policy'],
      breakdown: scoreBreakdown([
        { id: 'base_action', label: 'Base action', value: 74, detail: 'Secret access baseline.', direction: 'base' },
        { id: 'secret_data', label: 'Secret/data signal', value: 0, detail: 'Key Vault secret operation detected.', direction: 'evidence' },
      ]),
    };
  }

  if (['rm', 'drop', 'truncate'].some((prefix) => String(command).toLowerCase().includes(prefix))) {
    return {
      category: 'destructive_operation',
      operation: executable,
      risk: 92,
      reversible: false,
      systems: ['workspace'],
      summary: 'Potentially destructive operation.',
      notes: ['approval strongly recommended'],
      breakdown: scoreBreakdown([
        { id: 'base_action', label: 'Base action', value: 72, detail: 'Unknown destructive shell baseline.', direction: 'base' },
        { id: 'destructive_text', label: 'Destructive intent', value: 20, detail: 'Command text matched destructive patterns.', direction: 'increase' },
      ]),
    };
  }

  return {
    category: 'shell_command',
    operation: executable,
    risk: 45,
    reversible: null,
    systems: ['shell'],
    summary: 'General shell command. OSuite will use runtime context and policy to decide.',
    notes: ['provide declared_goal and evidence for better scoring'],
    breakdown: scoreBreakdown([
      { id: 'base_action', label: 'Base action', value: 20, detail: 'Generic shell baseline.', direction: 'base' },
      { id: 'moderate_system', label: 'System boundary', value: 25, detail: 'Unknown shell command lacks CAVA-specific parser evidence.', direction: 'increase' },
    ]),
  };
}

function riskBand(score) {
  if (score >= 75) return 'High';
  if (score >= 45) return 'Moderate';
  return 'Low';
}

function printExplanation(command) {
  const result = classifyCommand(command);
  if (opts.json) return io.data(result);
  const band = riskBand(result.risk);
  const bandColor = band === 'High' ? ANSI.red : band === 'Moderate' ? ANSI.yellow : ANSI.green;

  write(c('OSuite CAVA explanation', `${ANSI.bold}${ANSI.cyan}`));
  write(c('Local preview. No server call was made.', ANSI.dim));
  write('');
  write(`Command              ${command}`);
  write(`Category             ${result.category}`);
  write(`Operation            ${result.operation}`);
  write(`Risk                 ${c(`${band} (${result.risk}/100)`, bandColor)}`);
  write(`Reversible           ${result.reversible === null ? 'unknown' : String(result.reversible)}`);
  write(`Systems touched      ${(result.systems || []).join(', ') || 'unknown'}`);
  write(`OSuite understood    ${result.summary}`);
  if (result.notes?.length) {
    write('');
    write(c('Decision hints', ANSI.bold));
    result.notes.forEach((note) => write(`  - ${note}`));
  }
  if (result.breakdown?.components?.length) {
    write('');
    write(c('Score breakdown', ANSI.bold));
    write(`  Model ${result.breakdown.model_version}`);
    result.breakdown.components.forEach((component) => {
      const value = component.value ?? component.score ?? '-';
      const sign = typeof value === 'number' && value > 0 && component.direction !== 'base' ? `+${value}` : String(value);
      write(`  ${(component.label || component.id).padEnd(18)} ${String(sign).padStart(4)}  ${component.detail || ''}`);
    });
  }
  if (result.patterns?.length) {
    write('');
    write(c('CAVA patterns', ANSI.bold));
    result.patterns.forEach((pattern) => {
      write(`  - ${pattern.label} (${pattern.severity}): ${pattern.detail}`);
    });
  }
}

async function controlledTransferDiagnosis({ strict = false, runtime = 'sdk' } = {}) {
  const { probeMatoiStatus, formatMatoiStatus } = await import('./matoiDoctor.mjs');
  const { loadControlledTransferCliConfig } = await import('./controlled-transfers/cli-config.mjs');
  let status;
  try {
    const config = loadControlledTransferCliConfig({ projectRoot: process.cwd(), shellEnv: SHELL_ENV, runtime });
    status = await probeMatoiStatus({ config });
  } catch (error) {
    status = { ...await probeMatoiStatus(), code: error.code || 'INVALID_CONFIGURATION' };
  }
  diagnosisReport.controlled_transfers = status;
  // An ordinary project never set these up. That is not a fault to report.
  if (!strict && !status.configured && !Object.keys(SHELL_ENV).some(key => /^(?:OSUITE|DASHCLAW)_MATOI_/.test(key))) {
    diagnosisReport.controlled_transfers = { configured: false, optional: true, state: 'not_set_up' };
    write('Controlled transfers  not set up. Only Matoi receivers need them. Details  osuite doctor --controlled-transfers');
    return false;
  }
  write(formatMatoiStatus(status));
  if (strict && !status.configured) writeCheckLine('fail', 'Controlled transfers', status.code || 'not configured', 'osuite help environment');
  if (strict && !status.configured) process.exitCode = 1;
  return status.configured === true;
}

async function controlledTransferCommand(command, args) {
  const { fail } = await import('./controlled-transfers/contract.mjs');
  const allowed = command === 'doctor' ? ['_', 'controlled-transfers', 'require-controlled-transfers', 'runtime'] : ['_', 'controlled-transfers'];
  if (args._.length || Object.keys(args).some(key => !allowed.includes(key))
    || ['controlled-transfers', 'require-controlled-transfers'].some(key => Object.hasOwn(args, key) && args[key] !== true)
    || (command === 'mcp' && args['controlled-transfers'] !== true)
    || (command === 'doctor' && args.runtime !== undefined && !['sdk', 'mcp'].includes(args.runtime))) {
    fail('INVALID_CONTROLLED_TRANSFER_OPTIONS');
  }
  if (command === 'doctor') return controlledTransferDiagnosis({ strict: true, runtime: args.runtime || 'sdk' });
  const { loadControlledTransferCliConfig } = await import('./controlled-transfers/cli-config.mjs');
  const { runControlledTransferStdio } = await import('./controlled-transfers-stdio.mjs');
  const config = loadControlledTransferCliConfig({ projectRoot: process.cwd(), shellEnv: SHELL_ENV, runtime: 'mcp' });
  if (!await runControlledTransferStdio(config)) process.exitCode = 1;
}

async function doctor() {
  const config = readConfig();
  let ok = true;

  write(c('OSuite Doctor', `${ANSI.bold}${ANSI.cyan}`));
  write(c('Checking the local developer entry point.', ANSI.dim));
  write(c('This covers this project and the setup for the whole computer, not system-managed or plugin hooks.', ANSI.dim));
  write('');

  const credentialChecks = [...CLI_CREDENTIAL_PATHS.flatMap((file) => [file, `${file}.identity.json`, `${file}.connect.json`, `${file}.connect.lock`]), MCP_MIGRATION_PATH, '.env']
    .map((relativePath) => inspectCredentialFile(process.cwd(), relativePath));
  const unsafeCredentials = credentialChecks.filter((check) => !check.safe);
  const reported = new Set();
  for (const check of credentialChecks.filter((item) => item.exists || !item.safe)) {
    const problem = check.problems.join('; ');
    if (problem && reported.has(problem)) continue;
    reported.add(problem);
    writeCheckLine(check.safe ? 'ok' : 'fail', 'Credential file', `${check.storagePath}: ${check.safe ? check.mode ? `${check.mode}; owner-only` : 'review platform ACLs; POSIX mode unavailable' : `unsafe; ${problem}`}`);
  }
  if (unsafeCredentials.length) {
    write('Repair credential protection before running hooks. Reconnect to rotate any possibly exposed key; chmod alone cannot undo disclosure.');
    process.exitCode = 1;
    return false;
  }
  if (credentialChecks.some((check) => check.exists && check.relativePath === MCP_MIGRATION_PATH)
    && readMcpMigration(process.cwd()).manifest) {
    writeCheckLine('warn', 'MCP migration', 'resume osuite connect mcp --migrate-legacy before using either SDK or MCP.');
    process.exitCode = 1;
    return false;
  }
  if (credentialChecks.some((check) => check.exists && check.relativePath.endsWith('.connect.json'))) {
    writeCheckLine('warn', 'Connection recovery', 'resume the original osuite connect command before running this runtime.');
    process.exitCode = 1;
    return false;
  }

  const checks = [
    ['OSUITE_BASE_URL', Boolean(config.baseUrl), config.baseUrl || 'missing'],
    ['OSUITE_API_KEY', Boolean(config.apiKey), config.apiKey ? 'present' : 'missing'],
    ['OSUITE_AGENT_ID', Boolean(config.agentId), config.agentId || 'osuite-cli'],
    ['Runtime adapter', Boolean(config.runtimeAdapterId), config.runtimeAdapterId || 'not declared'],
    ['Signature mode', Boolean(config.signatureMode), config.signatureMode || 'not declared'],
  ];

  checks.forEach(([label, passed, detail]) => {
    if (!passed && (label === 'OSUITE_BASE_URL' || label === 'OSUITE_API_KEY')) ok = false;
    writeCheckLine(passed ? 'ok' : ['OSUITE_BASE_URL', 'OSUITE_API_KEY'].includes(label) ? 'fail' : 'miss', label, detail);
  });

  if (config.baseUrl) {
    try {
      const response = await fetch(`${config.baseUrl.replace(/\/$/, '')}/api/health`, {
        redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      const body = await response.json();
      const healthy = response.ok && body.status === 'healthy';
      ok = ok && healthy;
      writeCheckLine(healthy ? 'ok' : 'fail', 'Studio health', `HTTP ${response.status}`);
    } catch (error) {
      ok = false;
      writeCheckLine('fail', 'Studio health', error.message);
    }
  }

  diagnosisReport.project = { agent_id: config.agentId, identity: config.apiKey && config.baseUrl ? 'configured' : 'not_connected' };
  if (diagnosisReport.personal?.status === 'signed_in' && config.apiKey && config.baseUrl && ok) {
    // A public health check alone cannot detect a revoked project key.
    try {
      await requireClient().getPendingApprovals(1, 0);
      diagnosisReport.project.identity = 'active';
      writeCheckLine('ok', 'Project identity', config.agentId);
    } catch (error) {
      checkIdentity();
      diagnosisReport.project.identity = 'error';
      writeCheckLine('fail', 'Project identity', 'Studio rejected the project check.', 'osuite status');
      ok = false;
    }
  }
  const hookChecks = await verifyProjectHooks();
  if (!hookChecks.length && ['sdk', 'mcp'].includes(config.runtimeAdapterId)) writeCheckLine('ok', 'Agent hooks', `not needed for the ${config.runtimeAdapterId} runtime`);
  else if (!hookChecks.length) writeCheckLine('miss', 'Agent hooks', 'none in this project or for this computer', 'osuite setup');
  const hooksOk = hookChecks.every((check) => check.ok);
  const computer = hookChecks.filter(check => check.installation.scope === 'computer').map(check => check.installation.runtime);
  for (const runtime of projectOverlap(process.cwd(), computer)) {
    writeCheckLine('warn', 'Two setups', `${RUNTIME_LABELS[runtime]} runs the checks of this project and of the whole computer, so each action is recorded twice.`, 'osuite uninstall --project-only');
  }

  write('');
  await controlledTransferDiagnosis();
  write('');
  if (!ok || !hooksOk) {
    write(c('Next step', ANSI.bold));
    if (!ok) {
      write('  ' + nextSteps.NOT_CONNECTED[1]);
    }
    hookChecks.filter((check) => !check.ok).forEach((check) => {
      if (!check.installation.hostEnabled) {
        write(`  ${check.installation.label} hooks remain disabled by project settings; doctor did not enable or reinstall anything.`);
      } else if (check.installation.diagnostics.canProbe === false && !check.installation.problems.length) {
        write(`  ${check.installation.label} direct hook probe is not verified. Review the WARN lines above, then run osuite doctor again.`);
      } else {
        write(`  ${check.installation.label} is not governed yet. Fix the FAIL line above, then run osuite doctor again.`);
      }
    });
    process.exitCode = 1;
    return false;
  }

  write(c('Your OSuite CLI is ready.', ANSI.green));
  hookChecks.forEach((check) => {
    write(`  ${check.installation.label} direct hook probe was governed and reached OSuite; verify host invocation after starting the runtime.`);
    if (check.installation.diagnostics.status !== 'current') write(`  ${check.installation.label} installation freshness remains not verified; the probe does not certify a current Node installation.`);
  });
  return true;
}

async function tryWalkthrough(args) {
  if (args._.length || Object.keys(args).some((key) => !['_', 'timeout-ms', 'wait', 'no-wait', 'resume'].includes(key))) {
    throw usage('Use osuite try without positional arguments.');
  }
  const migration = inspectCredentialFile(process.cwd(), MCP_MIGRATION_PATH);
  if (!migration.safe) throw new Error('Credential storage needs attention. Run osuite doctor before starting the walkthrough.');
  if (migration.exists && readMcpMigration(process.cwd()).manifest) {
    throw new Error('Resume osuite connect mcp --migrate-legacy before starting the walkthrough.');
  }
  for (const file of [...CLI_CREDENTIAL_PATHS, '.env']) {
    const check = inspectCredentialFile(process.cwd(), file);
    const recovery = inspectCredentialFile(process.cwd(), `${file}.connect.json`);
    if (!check.safe || !recovery.safe) throw new Error('Credential storage needs attention. Run osuite doctor before starting the walkthrough.');
    if (recovery.exists) {
      throw new Error('Resume the saved osuite connect operation before starting the walkthrough.');
    }
  }
  const config = readConfig();
  let output;
  const result = await runTryFlow({
    client: requireClient(), progress: io.progress,
    effect(value) {
      if (opts.json) output = value;
      else write(value);
    },
    resume: args.resume,
    timeoutMs: opts.json && !args.resume ? 0 : waitMs(args, args.resume ? 0 : 300000),
    onPending(action) {
      const url = normalizedBaseUrl(config.baseUrl) + '/approvals?action=' + encodeURIComponent(action.action_id);
      return handoff('Review the fixed walkthrough in Studio.', url, scoped(opts, 'try', '--resume', action.action_id),
        action.approval_expires_at, { action_id: action.action_id, review_url: url });
    },
    privateKeyBase64: envValue('OSUITE_PRIVATE_KEY_BASE64', 'DASHCLAW_PRIVATE_KEY_BASE64'),
    signatureRequired: config.signatureMode === 'required',
  });
  if (result.status === 'needs_human') return io.handoff(result);
  if (opts.json) return io.data({ ...result, output });
  io.progress(`Walkthrough completed. Evidence: ${result.replayUrl}`);
}

function renderActionRow(action) {
  const id = action.action_id || action.id || '-';
  const score = action.risk_score ?? action.agent_risk_score ?? '-';
  const type = action.action_type || '-';
  const agent = action.agent_name || action.agent_id || '-';
  const goal = action.declared_goal || action.input_summary || '-';
  return `${id.padEnd(18)} ${String(score).padStart(3)}  ${type.padEnd(24)} ${agent.padEnd(18)} ${goal}`;
}

async function approvals(args, client) {
  const limit = Number.parseInt(args.limit || '20', 10);
  const offset = Number.parseInt(args.offset || '0', 10);
  const payload = await client.getPendingApprovals(limit, offset);
  const actions = payload.actions || [];

  if (opts.json) return io.data(actions.map(row => ({ ...decision(row),
    review_url: client.baseUrl + '/approvals?action=' + encodeURIComponent(row.action_id || row.id) })),
    undefined, actions.length > 0 && offset + actions.length < Number(payload.total));
  write(c('OSuite Approval Inbox', `${ANSI.bold}${ANSI.cyan}`));
  write(c('Actions waiting for human authority.', ANSI.dim));
  write('');

  if (!actions.length) {
    write('No pending approvals.');
    return;
  }

  write(`${'Action ID'.padEnd(18)} ${'Risk'.padStart(3)}  ${'Type'.padEnd(24)} ${'Agent'.padEnd(18)} Goal`);
  actions.forEach((action) => write(renderActionRow(action)));
  write('');
  write(c('Review and decide in Studio:', ANSI.dim));
  actions.forEach((action) => write(`  ${client.baseUrl}/approvals?action=${encodeURIComponent(action.action_id)}`));
}

async function review(actionId, client) {
  if (!actionId) {
    throw usage('Missing actionId. Usage: osuite review <actionId>');
  }
  const payload = await client.getAction(actionId);
  const action = payload.action || payload;
  if (opts.json) return io.data({ ...decision(action), rules: matchedRules(action) });
  write(buildReviewSurface(action, { baseUrl: client.baseUrl }));
}

// Hands the request to a person in Studio, unless a person let the agent that
// holds this key decide it.
function approvalLink(actionId, args, personal, deny) {
  const project = readConfig();
  const baseUrl = validatedBaseUrl(personal?.baseUrl || opts['base-url'] || project.baseUrl || DEFAULT_BASE_URL);
  if (!baseUrl) throw usage('Use a valid Studio URL without credentials, query or fragment.');
  if (!personal && (!project.apiKey || validatedBaseUrl(project.baseUrl) !== baseUrl)) {
    throw Object.assign(disconnected(), { message: 'Cannot check this action without a connection to that Studio.' });
  }
  return waitForApproval(personal || requireClient(), actionId, io, args, opts, deny);
}

function printExternalVerifierProvider(provider = {}) {
  const status = provider.enabled ? c('enabled', ANSI.green) : c('disabled', ANSI.yellow);
  write(`  ${provider.display_name || provider.provider_id}`);
  write(`    id              ${provider.provider_id}`);
  write(`    status          ${status}`);
  write(`    mode            ${provider.mode || 'off'}`);
  write(`    account model   ${provider.account_model || 'osuite_managed'}`);
  if (provider.account_id) write(`    account id      ${provider.account_id}`);
  if (provider.api_key_preview || provider.has_api_key) {
    write(`    verifier key    ${provider.api_key_preview || 'present'}`);
  }
  if (provider.base_url) write(`    endpoint        ${provider.base_url}`);
}

function printExternalVerifierStatus(payload = {}) {
  const config = payload.config || {};
  const usage = payload.usage || {};
  write(c('External Verifier Network', `${ANSI.bold}${ANSI.cyan}`));
  write(c('Provider-neutral checkpoint configuration for signed, challengeable proof references.', ANSI.dim));
  write('');
  write(`Workspace state     ${config.enabled ? c('enabled', ANSI.green) : c('disabled', ANSI.yellow)}`);
  if (usage.resource) {
    write(`Usage               ${usage.current ?? 0} / ${usage.limit ?? 0} ${usage.resource}`);
  }
  write('');
  const providers = Array.isArray(config.providers) ? config.providers : [];
  if (!providers.length) {
    write('No provider has been configured yet.');
  } else {
    providers.forEach(printExternalVerifierProvider);
  }
  if (payload.commands?.cli) {
    write('');
    write(c('Copy-paste setup', ANSI.bold));
    payload.commands.cli.split('\n').forEach((line) => write(`  ${line}`));
  }
}

function buildExternalVerifierProviderPayload(args = {}) {
  const providerId = String(args.provider || args._?.[1] || 'babyblue_invinoveritas').trim();
  const mode = String(args.mode || 'shadow').trim();
  const accountModel = String(args['account-model'] || args.accountModel || 'customer_managed').trim();
  const provider = {
    provider_id: providerId,
    enabled: args.enabled === undefined ? true : args.enabled !== 'false',
    mode,
    account_model: accountModel,
  };
  if (args['api-key']) provider.api_key = String(args['api-key']);
  if (args['account-id']) provider.account_id = String(args['account-id']);
  if (args['base-url']) provider.base_url = String(args['base-url']);
  if (args['expected-source-class']) provider.expected_source_class = String(args['expected-source-class']);
  return provider;
}

async function external(args, client) {
  const subcommand = args._[0] || 'status';

  if (subcommand === 'status' || subcommand === 'providers') {
    const payload = await client.getExternalVerifierConfig();
    if (opts.json) return io.data(payload);
    printExternalVerifierStatus(payload);
    return;
  }

  if (subcommand === 'configure') {
    const provider = buildExternalVerifierProviderPayload(args);
    const request = {
      enabled: true,
      providers: [provider],
    };
    if (args['dry-run']) {
      if (provider.api_key) provider.api_key = '[redacted]';
      if (opts.json) return io.data(request);
      write(c('External Verifier Network', `${ANSI.bold}${ANSI.cyan}`));
      write('Dry run: would POST this configuration to Studio.');
      write(JSON.stringify(request, null, 2));
      return;
    }
    const payload = await client.configureExternalVerifier(request);
    if (opts.json) return io.data(payload);
    write(c('External Verifier Network configured', ANSI.green));
    write(`Provider            ${provider.provider_id}`);
    write(`Mode                ${provider.mode}`);
    write(`Account model       ${provider.account_model}`);
    write('');
    printExternalVerifierStatus(payload);
    return;
  }

  if (subcommand === 'disable') {
    const providerId = String(args.provider || args._[1] || 'babyblue_invinoveritas');
    const payload = await client.disableExternalVerifier(providerId);
    if (opts.json) return io.data(payload);
    write(c('External Verifier Network provider disabled', ANSI.yellow));
    write(`Provider            ${providerId}`);
    write('');
    printExternalVerifierStatus(payload);
    return;
  }

  throw usage('Usage: osuite external [status|configure|disable]');
}

async function init(target = 'generic', args = {}) {
  write(c('OSuite init', `${ANSI.bold}${ANSI.cyan}`));
  if (PROJECT_BOOTSTRAPS[target]) {
    const install = await installRuntimeProjectBootstrap(target, args);
    if (!install.ok) process.exitCode = 1;
    return;
  }

  write('Paste these into your shell, then run `osuite doctor`:');
  write('');
  write('export OSUITE_BASE_URL=https://studio.osuite.ai');
  write('export OSUITE_API_KEY=<workspace-api-key>');
  write('export OSUITE_AGENT_ID=<agent-or-runtime-id>');
  write('');

  if (target === 'sdk') {
    write(c('Embedded SDK runtime lane', ANSI.bold));
    write('  npm install osuite');
    write('  export OSUITE_RUNTIME_FAMILY=framework_sdk');
    write('  export OSUITE_ADAPTER_MODE=inline_sdk');
    write('  osuite doctor');
  } else if (target === 'mcp') {
    write(c('MCP runtime lane', ANSI.bold));
    write('  Use OSuite preflight, wait-for-approval, and complete-action tools around consequential actions.');
  }
}

async function connectProject(target = 'auto', args = {}) {
  const runtime = detectRuntimeTarget(target);
  const envPath = envPathForRuntime(runtime);
  const journalPath = `${envPath}.connect.json`;
  const liveEnv = args['dry-run'] ? null : readCredentialFile(process.cwd(), envPath);
  const config = connectionConfig(runtime, liveEnv, { dryRun: Boolean(args['dry-run']) });
  // The shell may name a Studio even when its key belongs to another adapter.
  const baseUrl = validatedBaseUrl(args['base-url'] || config.baseUrl || usualStudio());
  if (!baseUrl) throw usage('Use a Studio HTTPS URL or a loopback HTTP URL without credentials.');
  const saved = args['dry-run'] ? null : readCredentialFile(process.cwd(), journalPath);
  let storedJournal = saved;
  let journal = parseConnectionJournal(saved);
  if (args.resume && args.resume !== journal?.session?.user_code) {
    throw missingSession(scoped(args, 'connect', runtime));
  }
  const existingInstallation = args['dry-run'] ? null : readInstallationIdentity(process.cwd(), envPath, runtime);
  if (journal) {
    assertRecoveryState(journal, { runtime, baseUrl, agentId: args['agent-id'], liveEnv, config, installation: existingInstallation });
  } else if (liveEnv !== null && config.runtimeAdapterId && !runtimeMatchesConfiguredAdapter(runtime, config.runtimeAdapterId)) {
    throw new Error('The live credential bundle belongs to a different runtime; it was left unchanged.');
  }
  // Validation above is read-only: even missing metadata must not be recreated
  // over a conflicting live installation merely because a receipt is resumable.
  const installation = existingInstallation || getInstallationIdentity(process.cwd(), envPath, runtime, { dryRun: Boolean(args['dry-run']) });
  const configuredAgentId = sanitizeConfiguredAgentId(
    runtime,
    runtimeMatchesConfiguredAdapter(runtime, config.runtimeAdapterId) && config.agentId !== 'osuite-cli'
      ? config.agentId
      : '',
  );
  const agentId = String(args['agent-id'] || journal?.agent_id || configuredAgentId || installation.agent_id);
  const validateLive = (receipt = journal) => {
    if (readCredentialFile(process.cwd(), journalPath) !== storedJournal) {
      throw new Error('The connection recovery journal changed during this operation; it was left unchanged. Inspect the handoff in Studio before retrying.');
    }
    const current = readCredentialFile(process.cwd(), envPath);
    assertRecoveryState(receipt, { runtime, baseUrl, agentId, liveEnv: current,
      config: connectionConfig(runtime, current), installation: readInstallationIdentity(process.cwd(), envPath, runtime) });
  };
  const saveJournal = () => {
    validateLive();
    const body = `${JSON.stringify(journal)}\n`;
    writeCredentialFile(process.cwd(), journalPath, body);
    storedJournal = body;
  };
  const dryRunCode = String(args.code || generateConnectCode()).trim() || generateConnectCode();
  let connectPayload = null;
  let code = dryRunCode;
  let handoffUrl = buildConnectHandoffUrl({ baseUrl, runtime, code });
  const ui = setupText(io.progress);
  if (!args['dry-run']) ui.start([runtime]);
  if (!args['dry-run']) {
    if (journal) {
      connectPayload = journal.session;
    } else {
      const previousKey = normalizedBaseUrl(config.baseUrl) === baseUrl && runtimeMatchesConfiguredAdapter(runtime, config.runtimeAdapterId) && configuredAgentId === agentId ? config.apiKey : '';
      connectPayload = await startDeviceConnect({ baseUrl, runtime, agentId, previousKey, installationId: installation.installation_id });
      if (connectPayload.protocol_version === 2) {
        journal = { protocol_version: 2, base_url: baseUrl, runtime, agent_id: agentId, installation_id: installation.installation_id,
          expires_at: Date.now() + Number(connectPayload.expires_in || 600) * 1000,
          live_env_sha256: credentialDigest(liveEnv), session: connectPayload };
        if (liveEnv === null && args['agent-id']) {
          journal.explicit_agent_selection = { agent_id: agentId, configured_agent_id: config.agentId };
        }
        saveJournal();
      } else {
        if (config.apiKey && liveEnv !== null) {
          throw new Error('This Studio does not support acknowledged reconnect. Upgrade Studio before replacing existing credentials; they were left unchanged.');
        }
        io.progress(c('Legacy Studio protocol: secure file storage is available, but delivery has no acknowledgement or interruption recovery. Upgrade Studio for safe reconnect.', ANSI.yellow));
      }
    }
    code = connectPayload.user_code;
    const link = new URL(connectPayload.verification_uri_complete || buildConnectHandoffUrl({ baseUrl, runtime, code }));
    if (link.origin !== new URL(baseUrl).origin || link.username || link.password || link.pathname !== '/connect'
        || !/^[A-Za-z0-9_-]+$/.test(code)) throw new Error('Studio returned an invalid device link.');
    // Rebuild the public link without any private or unknown query fields.
    handoffUrl = buildConnectHandoffUrl({ baseUrl, runtime, code });
  }

  if (args['dry-run']) {
    write(`Detected runtime     ${runtime}`);
    write(`Browser handoff      ${handoffUrl}`);
    if (PROJECT_BOOTSTRAPS[runtime]) {
      write(`Dry run: would install project hook files for ${runtime}.`);
      if (runtime === 'codex') writeCheckLine('warn', 'Codex hook trust', 'review the installed OSuite entries with /hooks in Codex after connecting.');
    } else write(`Dry run: would save credentials to ${envPath}.`);
    return;
  }
  const step = deviceStep(args, ['connect', runtime], baseUrl, code, handoffUrl,
    journal?.expires_at ?? Date.now() + Number(connectPayload.expires_in || 600) * 1000);
  if (connectPayload.expires_in == null) step.info.expiry_source = 'local_review_window';
  if (!journal && step.immediate) throw new Error('Upgrade Studio to save a resumable connection.');
  if (!journal?.credential && step.immediate && Date.parse(step.info.expires_at) > Date.now()) return step.info;
  if (!args.json && !args['no-wait']) {
    if (!connectPayload.verification_uri_complete) io.progress('Browser handoff');
    if (journal) displayStep(ui, step.info);
    else ui.wait(code, handoffUrl, connectPayload.expires_in);
    if (shouldOpenBrowser(args)) openInBrowser(handoffUrl);
  }
  // Text sessions can prefetch once the code is visible. A JSON status
  // check needs only the poll until Studio actually delivers a credential.
  const prepare = () => PROJECT_BOOTSTRAPS[runtime]
    ? loadRuntimeBootstrap(PROJECT_BOOTSTRAPS[runtime], { ...args, 'base-url': baseUrl }, config)
    : undefined;
  let prepared;
  if (!args.json) prepared = await prepare();
  const timeoutMs = step.timeout;
  const intervalMs = parsePositiveInt(
    args['poll-interval-ms'],
    Math.max(1000, Number(connectPayload.interval_seconds || 2) * 1000),
  );

  let credential = journal?.credential;
  if (!credential) {
    try {
      credential = await pollDeviceConnect({
        baseUrl,
        deviceCode: connectPayload.device_code,
        pollToken: connectPayload.poll_token,
        timeoutMs,
        intervalMs,
        protocolVersion: connectPayload.protocol_version || 1,
      });
    } catch (error) {
      error.next = [step.info.resume];
      if (journal && ['DEVICE_CONNECT_EXPIRED', 'DEVICE_CONNECT_NOT_FOUND'].includes(error.code)) {
        error.next = [step.restart];
        validateLive();
        removeCredentialFile(process.cwd(), journalPath);
      }
      throw error;
    }
  }

  if (credential?.env) {
    if (journal) {
      // Check both a fresh delivery and a journal resumed after process death.
      assertConnectionCredentialScope(credential, { baseUrl, runtime, agentId });
      validateLive();
      journal = { ...journal, credential };
      // fsync both the file and its directory before telling the server to retire
      // the old key. The live env stays unchanged until that transaction commits.
      saveJournal();
      // Keep the old key active if the bootstrap cannot be loaded.
      if (args.json) prepared = await prepare();
      try { await finalizeDeviceConnect(journal, journalPath, validateLive); }
      catch (error) {
        error.next ??= [error.code === 'DEVICE_CONNECT_EXPIRED' ? step.restart : step.info.resume];
        throw error;
      }
      validateLive();
    }
    const result = writeCredentialFile(process.cwd(), envPath, formatEnvBody(credential.env));
    if (journal) removeCredentialFile(process.cwd(), journalPath);
    ui.approved();
    let install;
    if (PROJECT_BOOTSTRAPS[runtime]) {
      ui.install();
      install = await installRuntimeProjectBootstrap(runtime, { ...args, 'base-url': baseUrl }, { nextSteps: false, prepared });
      if (install.ok) ui.added(runtime);
    } else ui.saved(result.relativePath);
    ui.test();
    if (!PROJECT_BOOTSTRAPS[runtime]) {
      write(c('Connected to OSuite', ANSI.green));
      write(`  Run osuite doctor --runtime ${runtime} to check this connection without invoking project Hooks.`);
      write(runtime === 'mcp'
        ? "  Next, put osuite mcp-proxy in front of your MCP server's command: https://docs.osuite.ai/docs/api-sdk/mcp-servers"
        : '  This checks only the connection. Test a real tool call in your app next.');
    } else if (!install?.ok) {
      write(c('Not connected: OSuite hook setup is not ready, so this agent is not governed.', ANSI.red));
      (install?.blockers || []).forEach((blocker) => write(`  ${blocker}`));
      write(`  Fix the file above, then run osuite connect ${runtime} again.`);
      process.exitCode = 1;
    } else {
      const checks = await verifyProjectHooks([runtime]);
      if (checks.length && checks.every((check) => check.ok)) {
        const { decision, actionId } = checks[0];
        if (actionId && decision) ui.decision(baseUrl, decision, actionId);
        write('  Direct hook probe passed. Host invocation still needs verification.');
      } else if (checks.length && checks.every((check) => check.ok || check.observing)) {
        // Only watching is a mode that a person chose or the default, not a broken connection.
        write(c('Connected, but only watching: OSuite records what this agent does and stops nothing.', ANSI.yellow));
        write(`  To enforce your rules, set Mode to Enforce at ${baseUrl}/runtimes/${runtimeId(runtime)}`);
      } else {
        write(c('Not connected: credentials are saved, but the hook check failed, so this agent is not governed yet.', ANSI.red));
        write('  Fix the FAIL line above, then run osuite doctor.');
        process.exitCode = 1;
      }
    }
  } else {
    write('');
    if (args.resume || args.json) return step.info;
    write(c('Not connected: nobody approved this terminal in the browser in time.', ANSI.yellow));
    write(journal
      ? `  Run osuite connect ${runtime} again to resume this same pending connection; no new request is created while this code remains valid.`
      : `  Run osuite connect ${runtime} again for a new code.`);
    write('  If the browser did not open, copy the handoff link above into it.');
    process.exitCode = 1;
  }

  if (!process.exitCode) {
    // Grok passes over the hooks without a word until both are done.
    if (runtime === 'cursor') write('  The Grok Build terminal runs these hooks only with cursor_hook_entries on and the folder trusted: https://docs.osuite.ai/docs/api-sdk/cursor-hooks');
    ui.next();
  }
}

// Both setups would run for the same action, and each would ask for its own approval.
function coveredByComputer(runtimes) {
  return runtimes.filter(name => installedForComputer(name, SHELL_ENV) && !projectOverlap(process.cwd(), [name]).length);
}

function reportCovered(runtimes) {
  const names = runtimes.map(runtime => RUNTIME_LABELS[runtime]).join(' and ');
  io.data({ status: 'connected', scope: 'computer', runtimes },
    `${names} already ${runtimes.length > 1 ? 'ask' : 'asks'} OSuite in every project on this computer, this one included. Nothing else is needed.\nNext  osuite status`);
}

// What osuite setup needs to know about this computer.
function computerPlace(args) {
  const detected = detectHosts(SHELL_ENV);
  const asked = typeof args.runtimes === 'string' ? args.runtimes.split(',') : [];
  for (const runtime of Object.keys(detected)) {
    const policy = managedPolicy(runtime);
    if (!policy || (!detected[runtime] && !asked.includes(runtime))) continue;
    detected[runtime] = false;
    io.progress(policy === 'osuite' ? `✓ ${RUNTIME_LABELS[runtime]} is already set up by the administrator of this computer.`
      : `! ${RUNTIME_LABELS[runtime]} only runs the hooks of the administrator of this computer. Ask them to add OSuite.`);
    if (asked.includes(runtime)) throw usage(`Leave ${runtime} out of --runtimes. The administrator of this computer manages it.`);
  }
  if (!asked.length && !Object.values(detected).some(Boolean)) {
    throw Object.assign(new Error('Found neither Claude Code nor Codex on this computer.'), { code: 'NO_CODING_AGENT', publicOnboardingError: true,
      hint: 'Install one of them, or connect an app of your own.', next: ['osuite connect cursor', 'osuite connect sdk', 'osuite connect mcp'] });
  }
  const root = ensureMachineRoot();
  return { root, detected, findOverlap: () => projectOverlap(process.cwd()),
    async check(runtime, registration) {
      const command = event => ({ settingsPath: 'this computer', command: registration.hooks[event][0].hooks[0].command });
      const report = await runHookCheck({ projectRoot: root, shellEnv: hookProbeEnv(), installation: { runtime, label: RUNTIME_LABELS[runtime],
        installDir: `.${runtime}`, pretool: command('PreToolUse'), posttool: command('PostToolUse'), hostEnabled: true, disabledReasons: [], problems: [] } });
      return { ok: report.ok, reason: report.steps.find(step => !step.ok)?.detail || '' };
    } };
}

async function uninstall(args) {
  const { computer, project } = setupTargets({ projectRoot: process.cwd(), env: SHELL_ENV });
  const here = args['project-only'] ? project : computer.length ? computer : project;
  const scope = here === computer ? 'computer' : 'project';
  if (!here.length) return io.data({ status: 'nothing_to_remove' }, 'OSuite is not set up here. Nothing was changed.');
  io.progress(scope === 'computer' ? 'This stops OSuite checking your coding agents in every project on this computer.' : 'This stops OSuite checking your coding agents in this project.');
  for (const item of here) io.progress(`  - ${item}`);
  if (!args.yes && !await ask('Remove it? [y/N] ', answer => ['y', 'yes'].includes(answer))) {
    if (opts.json || opts['no-input'] || !process.stdin.isTTY) throw usage('Nothing was changed. Add --yes to remove it without a question.');
    return io.line('Nothing was changed.');
  }
  const config = scope === 'computer' ? parseEnvBody(readCredentialFile(machineRoot(), TERMINAL_ENV_PATH) || '') : readConfig();
  const origin = validatedBaseUrl(config.OSUITE_BASE_URL || config.baseUrl);
  const { removed, kept } = scope === 'computer' ? { removed: removeMachineSetup({ env: SHELL_ENV }), kept: [] } : removeProjectSetup(process.cwd());
  const left = scope === 'computer' && project.length ? [`This project still has its own setup. Remove it with ${self} uninstall --project-only.`] : [];
  io.data({ status: 'removed', scope, removed, kept, ...(origin && { studio_url: `${origin}/agents` }) }, [
    ...removed.map(item => `✓ Removed ${item}`), ...kept.map(item => `! Kept ${item}`), ...left,
    'Restart coding agents that are open now.',
    ...(origin ? [`The records stay in Studio. Remove the agents' access at ${origin}/agents`] : []),
  ].join('\n'));
}

async function ask(question, read) {
  if (opts.json || opts['no-input'] || !process.stdin.isTTY || !process.stderr.isTTY) return false;
  const { createInterface } = await import('node:readline/promises');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try { return read((await terminal.question(question)).trim().toLowerCase()); }
  finally { terminal.close(); }
}

// `osuite` on its own, in a terminal where nothing is connected, starts the setup.
async function firstRun(argv) {
  const computer = computerSetup(machineRoot());
  if (computer?.configured || (!computer && projectSetup())) return null;
  if (computer) return ['setup', ...argv];
  const found = Object.entries(detectHosts(SHELL_ENV)).filter(([, present]) => present).map(([runtime]) => runtime);
  if (!found.length) return null;
  if (process.cwd() === fs.realpathSync(path.dirname(path.dirname(machineRoot())))) return ['setup', ...argv];
  process.stderr.write(`OSuite checks what ${found.map(runtime => RUNTIME_LABELS[runtime]).join(' and ')} ${found.length > 1 ? 'are' : 'is'} about to do, and asks you when it matters.\n\n`
    + `  1  Every project on this computer\n  2  Only this project (${path.basename(process.cwd())})\n\n`);
  const choice = await ask('Where should it check? [1] ', answer => answer || '1');
  if (choice === '1') return ['setup', ...argv];
  if (choice === '2') return ['login', '--runtimes', found.join(','), ...argv];
  throw usage('Choose 1 or 2. Nothing was changed.');
}

async function connect(target = 'auto', args = {}) {
  const runtime = detectRuntimeTarget(target);
  if (args['migrate-legacy'] && runtime !== 'mcp') throw new Error('Legacy migration requires osuite connect mcp --migrate-legacy.');
  if (args['dry-run']) {
    if (args['migrate-legacy']) return write(`Dry run: would move legacy MCP credentials, identity and journal from ${SDK_ENV_PATH} to ${MCP_ENV_PATH}; no network or file changes.`);
    return connectProject(runtime, args);
  }
  if (coveredByComputer([runtime]).length) return reportCovered([runtime]);
  const releases = [];
  try {
    if (args['migrate-legacy']) releases.push(acquireCredentialLock(process.cwd(), SDK_ENV_PATH));
    releases.push(acquireCredentialLock(process.cwd(), envPathForRuntime(runtime)));
    if (args['migrate-legacy']) return migrateLegacyMcp(args);
    if (runtime === 'sdk' || runtime === 'mcp') {
      if (readCredentialFile(process.cwd(), MCP_MIGRATION_PATH) !== null && readMcpMigration(process.cwd()).manifest) {
        throw new Error('MCP migration is incomplete. Resume osuite connect mcp --migrate-legacy before using either runtime.');
      }
      const legacy = readInstallationBundle(process.cwd(), SDK_ENV_PATH);
      const legacyEnv = parseEnvBody(legacy.env || '');
      const legacyConfig = readConfig(legacyEnv);
      if (!runtimeMatchesConfiguredAdapter('sdk', legacyConfig.runtimeAdapterId)
        && !runtimeMatchesConfiguredAdapter('mcp', legacyConfig.runtimeAdapterId)
        && (legacyConfig.apiKey || legacyConfig.agentId !== 'osuite-cli' || legacyEnv.OSUITE_PRIVATE_KEY_BASE64 || legacyEnv.DASHCLAW_PRIVATE_KEY_BASE64)) {
        throw new Error('Shared legacy credential ownership is ambiguous. Verify and declare its OSUITE_RUNTIME_ADAPTER_ID before connecting; MCP owners must then use osuite connect mcp --migrate-legacy. Files were left unchanged.');
      }
      if (legacyMcpPresent(legacy)) {
        throw new Error('Legacy MCP state conflicts with the shared .osuite/.env namespace. Run osuite connect mcp --migrate-legacy to move it explicitly; no credentials were replaced.');
      }
    }
    return await connectProject(runtime, args);
  } finally { releases.reverse().forEach(release => release()); }
}

function legacyMcpPresent(bundle) {
  const config = readConfig(parseEnvBody(bundle.env || ''));
  const journal = parseConnectionJournal(bundle.journal);
  let identity;
  try { identity = bundle.identity === null ? null : JSON.parse(bundle.identity); }
  catch { throw new Error('Invalid installation identity file; it was left unchanged.'); }
  return runtimeMatchesConfiguredAdapter('mcp', config.runtimeAdapterId) || identity?.runtime === 'mcp' || journal?.runtime === 'mcp';
}

function migrateLegacyMcp(args) {
  const inspected = readMcpMigration(process.cwd());
  if (!inspected.manifest && Object.values(inspected.destination).some(body => body !== null)) {
    throw new Error('MCP migration destination is already occupied; nothing was overwritten.');
  }
  const { bundle } = inspected;
  if (!legacyMcpPresent(bundle)) throw new Error('No unambiguous legacy MCP installation to migrate; files were left unchanged.');
  const config = readConfig(parseEnvBody(bundle.env || ''));
  const installation = parseInstallationIdentity(bundle.identity, 'mcp');
  const journal = parseConnectionJournal(bundle.journal);
  if (bundle.env !== null && (!runtimeMatchesConfiguredAdapter('mcp', config.runtimeAdapterId) || config.agentId === 'osuite-cli')) {
    throw new Error('Legacy MCP migration conflicts with an ambiguous or different live runtime; files were left unchanged.');
  }
  const baseUrl = normalizedBaseUrl(args['base-url'] || config.baseUrl || journal?.base_url);
  if ((args['base-url'] && config.baseUrl && normalizedBaseUrl(config.baseUrl) !== baseUrl)
    || (args['agent-id'] && args['agent-id'] !== config.agentId)) {
    throw new Error('MCP migration cannot change the live agent or Studio URL; files were left unchanged.');
  }
  if (journal) assertRecoveryState(journal, { runtime: 'mcp', baseUrl, agentId: args['agent-id'], liveEnv: bundle.env, config, installation });
  migrateMcpInstallation(process.cwd(), inspected);
  write(`MCP migration complete: moved credentials, identity and recovery state to ${MCP_ENV_PATH}.`);
  write('No enrollment, acknowledgement or server identity change was performed.');
  write('Update the MCP launcher to read this env path before restarting it or connecting SDK in this project.');
  write('Run osuite connect mcp to resume a saved handoff or rotate with the same identity. SDK continues to use .osuite/.env.');
}

// Only look at project scope after choosing personal authentication. Never
// import project dotenv into the environment of the credential helper.
function ambiguousProject(client) {
  const bundles = [SHELL_ENV];
  for (const file of [...CLI_CREDENTIAL_PATHS, '.env']) {
    try { bundles.push(parseEnvBody(readCredentialFile(process.cwd(), file, { maxBytes: 65536 }) || '')); }
    catch { return true; }
  }
  return bundles.some(env => (env.OSUITE_API_KEY || env.DASHCLAW_API_KEY)
    && ((env.OSUITE_ORG_ID || env.DASHCLAW_ORG_ID) !== client.workspace
      || (env.OSUITE_BASE_URL || env.DASHCLAW_BASE_URL || '').replace(/\/$/, '') !== client.baseUrl));
}

const studioCommand = entry => ['decisions', 'approvals', 'confirmations', 'logs', 'policies', 'agents', 'runtimes', 'keys', 'api'].includes(entry.handler)
  || entry.path === 'receipts get';

// Runs before any identity check. A missing login must not hide a wrong argument.
function checkArguments({ entry, args }) {
  if (!studioCommand(entry)) return;
  const [id] = args._;
  const required = entry.positional?.split(' ').length || 0;
  if (args._.length !== required || (required && (!id || id === '.' || id === '..'))) throw usage(`Usage: ${entry.usage}`);
  if (Number(args.limit) === 0 || Number(args.limit) > 200) throw usage('Use --limit between 1 and 200.');
  if (entry.path === 'keys create' && !args.role && args.body === undefined) throw usage('Choose a key role with --role member, readonly or admin.');
}

async function dispatch({ entry, args, sub, raw, personal, onWait }) {
  const command = entry.handler;
  const [id] = args._;
  const [op] = sub;
  if (command === 'auth' || command === 'workspace') {
    const { accountCommand } = await import('./cli/personalAuth.mjs');
    return accountCommand({ entry, args, opts }, io, {
      defaultOrigin: usualStudio(), version: pkg.version, shouldOpenBrowser, openInBrowser,
    });
  }
  const selected = () => personal || requireClient();
  if (studioCommand(entry)) {
    if (command === 'confirmations') return confirmations(personal, op, id, io, onWait, args, opts);
    if (entry.path === 'approvals deny' && !personal) return approvalLink(id, args, null, true);
    if (personal && management.has(entry.path)) {
      if (!personal.workspace) throw usage('Select a workspace ID with -w ID or osuite workspace use ID.');
      if (!opts.workspace && entry.path !== 'policies export-preapprovals list' && ambiguousProject(personal)) {
        throw usage('Project and personal workspace scopes differ or are uncertain. Specify -w ID for this operation.');
      }
      const { manage } = await import('./cli/management.mjs');
      try {
        return await manage(personal, { entry, args, opts }, io);
      } catch (error) {
        if (!error.confirmation || !confirmable.has(entry.path)) throw error;
        const openBrowser = url => { if (shouldOpenBrowser(opts)) openInBrowser(url); };
        return handleProposal(personal, error, { entry, args, opts, openBrowser, onWait }, io);
      }
    }
    if (entry.path === 'policies preview-amount') {
      const { previewAmount } = await import('./cli/preflight.mjs');
      return previewAmount(entry, args, selected, io);
    }
    if (command === 'decisions') return decisions(selected(), op, args, io);
    if (command === 'approvals') {
      if (!op || op === 'list') return approvals(args, selected());
      if (op === 'watch') return watch(selected(), args, io, opts.signal);
      if (op === 'show') return review(id, selected());
      if (op === 'approve') return approvalLink(id, args, personal);
      throw usage(entry.usage);
    }
    if (command === 'logs') return op === 'tail' ? tail(selected(), args, io, opts.signal) : exportLogs(selected(), args, io, opts);
    if (command === 'receipts') return receipt(selected(), args, io, opts);
    return inspectStudio({ entry, args }, selected, io);
  }
  if (args._.length && ['version', 'completion', 'test', 'login', 'setup', 'uninstall', 'connect', 'init', 'demo', 'status', 'adapters'].includes(command)) {
    throw usage(`Usage: ${entry.usage}`);
  }
  if (command === 'explain' && !args._.length) throw usage(entry.usage);
  args._.unshift(...sub);
  if (['login', 'setup', 'uninstall', 'demo', 'connect', 'init', 'external'].includes(command)) {
    for (const key of ['base-url', 'no-browser', 'no-input', 'project', 'json']) if (opts[key] !== undefined) args[key] = opts[key];
  }
  if (command === 'completion') return io.data(completion(sub[0]));
  if (command === 'codex') return managedCodexExec([...sub, ...raw]);
  if (command === 'version') return io.data({ version: pkg.version }, pkg.version);
  if (entry.path === 'adapters check') {
    const config = readConfig();
    if (!config.baseUrl || !config.apiKey) throw disconnected();
    const { checkRevocationCoverage } = await import('./governed-tools/coverage.mjs');
    const report = await checkRevocationCoverage(config);
    if (!report.ok) process.exitCode = 1;
    return io.data(report);
  }
  if (command === 'receipts' || command === 'checkpoint') {
    const run = command === 'receipts' ? (await import('./receiptCli.mjs')).runReceiptCommand
      : (await import('./checkpointCli.mjs')).runCheckpointCommand;
    try {
      return run([...sub, ...raw], write);
    } catch (error) {
      // Legacy offline verification has a separate, published result-code contract.
      if (command === 'receipts' && !opts.json) throw error;
      if (/^osuite (checkpoint|receipt) /.test(error.message) || error.code?.startsWith('ERR_PARSE_ARGS_')) {
        throw usage(`Usage: ${entry.usage}`);
      }
      throw error;
    }
  }
  if (CONTROLLED_TRANSFER_CLI) return controlledTransferCommand(command, args);
  if (NATIVE_RUNTIME_DOCTOR) {
    if (args._.length || !['sdk', 'mcp'].includes(args.runtime) || Object.keys(args).some(key => !['_', 'runtime'].includes(key))) {
      throw new Error('INVALID_RUNTIME_OPTIONS: use osuite doctor --runtime sdk or mcp');
    }
    try {
      const { diagnoseNativeRuntime } = await import('./nativeDoctor.mjs');
      const diagnosis = await diagnoseNativeRuntime({ runtime: args.runtime, projectRoot: process.cwd(), shellEnv: SHELL_ENV });
      diagnosisReport.native = diagnosis;
      write(`Native ${args.runtime} connection configuration and current Studio posture verified.`);
      write(`Workspace: ${diagnosis.orgId}`);
      write('No tool was executed. This is not business-workflow qualification or proof of resource enforcement.');
      write('Integrate the native wrapper, retain business IDs/journal, and verify one real resource outcome next.');
    } catch (error) {
      const code = /^[A-Z][A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'DIAGNOSIS_FAILED';
      writeCheckLine('fail', 'Native runtime', `Native ${args.runtime} diagnosis: ${code}`,
        code === 'MCP_MIGRATION_PENDING' ? 'osuite connect mcp --migrate-legacy' : 'osuite help environment');
      write('Preserve credentials and recovery files.');
      if (code === 'CONNECTION_RECOVERY_PENDING') {
        write('If another connect process is running, wait for it to finish.');
        write('Otherwise, resume your original connect command with the same runtime, agent and explicit --base-url (if originally supplied).');
      } else if (code === 'MCP_MIGRATION_PENDING') {
        write('Resume osuite connect mcp --migrate-legacy.');
        write('If enrollment still needs recovery afterwards, use its original command with the original --base-url (if supplied).');
      } else {
        write('Review this diagnostic and your local configuration with the workspace administrator.');
        write('Do not reconnect or reissue credentials automatically; revoked access requires an explicit authorized decision.');
      }
      process.exitCode = 1;
    }
    return;
  }
  if (command === 'doctor') return runDoctorWithMeasurement(doctor, { config: readConfig(), emit: io.progress });
  if (command === 'try') return tryWalkthrough(args);
  if (command === 'status') {
    const config = readConfig();
    const key = process.env.OSUITE_API_KEY ? 'OSUITE_API_KEY' : 'DASHCLAW_API_KEY';
    const source = config.apiKey ? credentialSources.get(key) || 'environment' : null;
    return status({ config, getClient: requireClient, source, env: SHELL_ENV, version: pkg.version, io, personal: diagnosisReport.personal, personalText });
  }
  if (command === 'explain') return printExplanation(args._.join(' '));
  if (command === 'adapters') return printRuntimeCoverage(args);
  if (command === 'adapter') return enterpriseAdapter(args);
  if (command === 'external') return external(args, personal || requireClient());
  if (command === 'connect') {
    opts.connecting = !args['dry-run'] && !args['migrate-legacy'];
    if (args.runtime && args._.length) throw usage('Specify the runtime once.');
    if (args.runtime) args._.push(args.runtime);
    const result = await connect(args._[0] || 'auto', args);
    if (result?.status === 'needs_human') return io.handoff(result);
    if (opts.json && opts.connecting) {
      if (process.exitCode) {
        const failure = diagnosisReport.checks.find(check => check.status === 'fail');
        throw new Error(failure?.detail || 'Connection incomplete. Review the project and resume the same command.');
      }
      return io.data({ status: 'connected', runtime: detectRuntimeTarget(args._[0]) });
    }
    return;
  }
  if (command === 'init') return init(args._[0] || 'generic', args);
  if (command === 'uninstall') return uninstall(args);
  if (['login', 'setup', 'test', 'demo'].includes(command)) {
    const sample = command === 'demo';
    if (command === 'login' && !args.resume && !projectSetup()) {
      const detected = detectProjectRuntimes(process.cwd());
      const asked = typeof args.runtimes === 'string' ? args.runtimes.split(',') : Object.keys(detected).filter(runtime => detected[runtime]);
      const covered = coveredByComputer(asked);
      if (covered.length) {
        reportCovered(covered);
        if (covered.length === asked.length) return;
        args.runtimes = asked.filter(runtime => !covered.includes(runtime)).join(',');
      }
    }
    const deps = { wizard: command !== 'test', writeResult: opts.json ? null : write,
      checkIdentity, startDeviceConnect, pollDeviceConnect, finalizeDeviceConnect, assertConnectionCredentialScope,
      parseEnvBody, formatEnvBody, shouldOpenBrowser, openInBrowser, baseUrl: usualStudio() };
    if (opts.json) args['no-input'] = true;
    setOnboardingOutput(io.progress);
    try {
      const result = command === 'test' ? await runOnboardingTest(args, deps, projectSetup() || !computerSetup(machineRoot()) ? {} : { root: machineRoot() }) : await runOnboardingLogin(args, deps, { sample, place: command === 'setup' ? computerPlace(args) : null });
      if (result?.status === 'needs_human') return io.handoff(result);
      if (opts.json) io.data(result || { status: 'connected' });
    } catch (error) {
      checkIdentity();
      const message = error.publicOnboardingError ? error.message : 'Could not finish this step. Check the Studio address and local project files.';
      throw Object.assign(new Error(message), { code: error.code ?? (error.name === 'TimeoutError' || error.message === 'fetch failed' ? 'NETWORK' : undefined), status: error.status, cause: error.cause, retryAfter: error.retryAfter, hint: error.hint,
        next: error.next || [`osuite ${error.code === 'NOT_CONNECTED' ? 'login' : command}`] });
    }
    return;
  }
  throw usage('Usage: osuite mcp --controlled-transfers');
}

let personalText, personalError;
async function selectIdentity(parsed) {
  const { entry, command, args } = parsed;
  if (command === 'api') readPath(args._[0], args);
  if (['auth', 'workspace'].includes(command)) return;
  if (entry.auth === 'both' && !CONTROLLED_TRANSFER_CLI && !NATIVE_RUNTIME_DOCTOR) {
    const { diagnosePersonal, personalLine } = await import('./cli/personalAuth.mjs');
    const diagnosis = await diagnosePersonal(opts);
    diagnosisReport.personal = diagnosis.info;
    personalError = diagnosis.error;
    personalText = personalLine(diagnosisReport.personal);
    if (command === 'doctor') write(personalText);
  } else if (entry.auth === 'personal' || entry.auth === 'personal or project') {
    const { personalClient, signedIn } = await import('./cli/personalClient.mjs');
    if ((entry.auth === 'personal' && !(entry.path === 'approvals deny' && opts.json)) || opts.workspace || signedIn()) {
      parsed.personal = await personalClient(opts);
      if (parsed.personal.workspace && !management.has(entry.path) && (entry.path.endsWith(' list') || entry.path === 'approvals')) opts.workspace = parsed.personal.workspace;
      return;
    }
  } else if (opts.workspace && entry.path !== 'approvals approve') throw usage('This command does not use personal workspaces.');
  if (!['checkpoint', 'receipts', 'completion', 'version'].includes(command) || entry.path === 'receipts get') loadProjectEnvironment(command);
  if (opts['base-url'] && !['external configure', 'approvals approve', 'approvals deny'].includes(entry.path) && !['connect', 'login', 'setup', 'uninstall', 'demo'].includes(command)) {
    process.env.OSUITE_BASE_URL = opts['base-url'];
  }
}

async function main() {
  let parsed = parse(process.argv.slice(2));
  opts = parsed.opts;
  if (!parsed.entry && !parsed.help && !parsed.topic && !opts.project && !opts.json && !opts['no-input'] && process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY) {
    const chosen = await firstRun(process.argv.slice(2));
    if (chosen) parsed = parse(chosen);
  }
  const { entry, args, command, help, topic } = parsed;
  opts = parsed.opts;
  if (args['no-wait'] || (args.resume && !help)) opts.json = true;
  opts.command = entry?.path;
  io = output(opts, help ? null : entry, args);
  if (help || ['ids', 'completion', 'checkpoint', 'receipts', 'refunds', 'payments', 'records', 'adapter', 'codex', 'decisions', 'logs', 'agents',
    'auth', 'workspace', 'confirmations', 'agents identities', 'keys', 'policies', 'policies export-preapprovals', 'runtimes', 'runtimes posture'].includes(entry?.path)) {
    if (topic) {
      return io.data({ topic, text: topics[topic], ...(topic === 'agents' && agentGuide) }, topics[topic]);
    }
    return io.data(entry || registry, helpText(entry, pkg.version));
  }
  if (opts.project) {
    try { process.chdir(opts.project); } catch { throw usage('Cannot open the selected project directory.'); }
  }
  if (command === 'mcp-proxy') {
    const separator = parsed.raw.indexOf('--');
    if (args.url ? separator >= 0 || args._.length : separator < 0 || !args._[0] || parsed.raw.length - separator - 1 !== args._.length) {
      throw usage(entry.usage);
    }
    if ((args.listen && !args.url) || (args['allow-http-upstream'] && !args.listen)) throw usage(entry.usage);
    const { runMcpProxy } = args.listen ? await import('./runtime/mcp-proxy-http.mjs') : await import('./runtime/mcp-proxy.mjs');
    const read = file => readCredentialFile(process.cwd(), file, { maxBytes: 65536 });
    const project = read(MCP_ENV_PATH) ?? read(SDK_ENV_PATH);
    return runMcpProxy(args, { ...parseEnvBody(project ?? ''), ...SHELL_ENV });
  }
  if (opts.json || opts.quiet || opts['no-input'] || opts['no-color'] || !process.stdin.isTTY || !process.stderr.isTTY) process.env.NO_COLOR = '1';
  if (!command) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) write('Run osuite help agents for unattended use.');
    setOnboardingOutput(write);
    onboardingWelcome(computerSetup(machineRoot()));
    return io.flush();
  }
  if (opts.debug) io.progress(`[osuite] ${entry.path}`);
  if (command === 'doctor' && (args.imports || args.from)) {
    const { checkImports } = await import('./cli/imports.mjs');
    return checkImports(pkg, args, io, opts.json);
  }
  if (command === 'records') {
    const { checkRecords } = await import('./cli/records.mjs');
    return checkRecords(parsed, io);
  }
  if (command === 'payments') {
    const { checkPayments } = await import('./cli/payments.mjs');
    return checkPayments(parsed, io);
  }
  if (command === 'refunds') {
    const { checkRefunds } = await import('./cli/refunds.mjs');
    return checkRefunds(parsed, io);
  }
  if (command === 'ids') {
    const { ids } = await import('./cli/preflight.mjs');
    return ids(entry, args, io);
  }
  checkArguments(parsed);
  if (entry.path === 'policies preview-amount' && args.local) return dispatch(parsed);
  CONTROLLED_TRANSFER_CLI = ['doctor', 'mcp'].includes(command)
    && ['controlled-transfers', 'require-controlled-transfers'].some(key => Object.hasOwn(args, key));
  NATIVE_RUNTIME_DOCTOR = command === 'doctor' && Object.hasOwn(args, 'runtime');
  if (['logs tail', 'approvals watch'].includes(entry.path) && args.wait !== undefined) {
    opts.signal = AbortSignal.timeout(waitMs(args, Infinity));
  }
  checkIdentity = observeResponses({ signal: opts.signal, debug: opts.debug && !opts.json, onRevoked: command === 'mcp' ? () => process.stdin.destroy() : undefined });
  let resume;
  parsed.onWait = command => { resume = command; };
  const interrupt = () => {
    const message = ['login', 'setup', 'connect', 'demo', 'test'].includes(command) ? `Setup paused. Run ${self} ${command} again to resume.` : 'Interrupted.';
    reportError(Object.assign(new Error(message), { code: 'INTERRUPTED' }, resume && {
      hint: 'Waiting stopped. The proposal was left in Studio. Resume polling with the command below.', next: [resume],
    }), opts.json);
    process.exit(130);
  };
  process.once('SIGINT', interrupt);
  try {
    await selectIdentity(parsed);
    await dispatch(parsed);
    checkIdentity();
    if (command === 'doctor' && opts.json) {
      io.data({ ok: !process.exitCode && !personalError, ...diagnosisReport });
      if (process.exitCode) {
        const failed = diagnosisReport.checks.find(check => check.status === 'fail') || diagnosisReport.checks.find(check => check.fix);
        throw Object.assign(new Error(failed?.detail || 'Diagnosis failed.'), { code: 'DIAGNOSIS_FAILED', next: [failed?.fix || 'osuite doctor'] });
      }
    }
    if (personalError && !process.exitCode) throw personalError;
    if (!['codex', 'mcp'].includes(command)) {
      io.flush(entry);
      if (opts.json && process.exitCode && (process.exitCode !== 5 || command === 'receipts')) {
        throw Object.assign(new Error('The check failed. Inspect the reported result.'),
          { code: 'CHECK_FAILED', exit: process.exitCode, next: ['osuite help ' + entry.path] });
      }
    }
  } catch (err) {
    if (opts.signal?.aborted) { checkIdentity(); return; }
    const reason = err.response?.code ?? err.response?.error?.code ?? err.code;
    if (opts.json && !err.exit && requiresHumanReview(reason)) {
      const origin = validatedBaseUrl(parsed.personal?.baseUrl || readConfig().baseUrl);
      if (origin) {
        const url = origin + '/approvals';
        const resume = scoped({ ...opts, workspace: parsed.personal?.workspace }, 'approvals', 'list');
        io.handoff(handoff('Open the approval inbox in Studio and check the request.', url, resume, null,
          { studio_url: url, reason }));
      }
      throw err;
    }
    if (err.handoff && parsed.personal) {
      const resume = scoped({ workspace: parsed.personal.workspace, 'base-url': parsed.personal.baseUrl },
        ...(['keys', 'policies', 'runtimes', 'confirmations', 'agents'].includes(command) ? [command, 'list'] : ['status']));
      return io.handoff(handoff('Complete this change in Studio and check the result.', err.handoff, resume, null, { studio_url: err.handoff }));
    }
    if (diagnosisReport.personal && !['NOT_CONNECTED', 'DIAGNOSIS_FAILED'].includes(err.code)
        && err !== personalError) {
      const project = { agent_id: readConfig().agentId, identity: err.code === 'AGENT_IDENTITY_REVOKED' ? 'revoked' : 'error' };
      if (opts.json) io.data({ ok: false, ...diagnosisReport, project });
      else if (command === 'status') io.line(personalText);
    }
    throw err;
  } finally { process.removeListener('SIGINT', interrupt); }
}

// `osuite … | head` closes the pipe early. That is not a failure.
process.stdout.on('error', error => { if (error.code === 'EPIPE') process.exit(process.exitCode ?? 0); throw error; });

main().catch(error => {
  try { checkIdentity(); }
  catch (fatal) { error = fatal; }
  if (CONTROLLED_TRANSFER_CLI && !['AGENT_IDENTITY_REVOKED', 'DIAGNOSIS_FAILED'].includes(error.code)) {
    error = new Error(/^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code) ? `Matoi ${error.code}` : 'Matoi CONTROLLED_TRANSFER_COMMAND_FAILED');
  }
  if (opts?.command) error.command = opts.command;
  reportError(error, opts?.json ?? process.argv.slice(2).some(arg => /^--(?:json|no-wait)(?:=|$)/.test(arg)));
});
