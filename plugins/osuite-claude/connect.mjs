import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireCredentialLock, removeCredentialFile, writeCredentialFile } from './runtime/credentials.mjs';
import { DEFAULT_BASE_URL as baseUrl, startDeviceConnect, pollDevice, acknowledgeDevice, assertConnectionCredentialScope } from './cli/deviceConnect.mjs';
import { home, file, read, validate, connection, conflict, overlap } from './connection.mjs';

const pending = file + '.pending';
const runtime = 'claude';
const version = JSON.parse(readFileSync(new URL('.claude-plugin/plugin.json', import.meta.url))).version;

async function pair() {
  const agentId = 'claude-code-runtime-' + randomUUID();
  const session = await startDeviceConnect({ baseUrl, runtime, agentId, installationId: randomUUID(),
    projectRoot: join(home, '.osuite/claude-plugin'), installScope: 'computer', onboarding: true }, version);
  const link = baseUrl + '/connect?source=login#code=' + session.user_code;
  if (session.protocol_version !== 2 || !/^OS-[A-Z0-9]{6}$/.test(session.user_code)
      || session.verification_uri_complete !== link) throw new Error('Invalid device link');
  console.log('Open this link in your browser and confirm the workspace and code on this computer.\n' + link);
  const end = Date.now() + (session.expires_in ?? 600) * 1000;
  while (Date.now() < end) {
    const { response, payload } = await pollDevice(baseUrl, session);
    if (response.status === 200 && payload.status === 'approved') {
      const { device_code, poll_token } = session;
      return { agentId, session: { device_code, poll_token }, credential: payload.credential };
    }
    if (response.status !== 202) throw new Error('Pairing failed');
    await sleep(1000 * Math.max(1, session.interval_seconds || 2, payload.interval_seconds || 0));
  }
  throw new Error('Pairing expired');
}

async function connect() {
  if (overlap()) {
    console.error(conflict);
    process.exitCode = 1;
    return;
  }
  const release = acquireCredentialLock(home, file);
  try {
    const saved = read(pending);
    if (saved === null && connection()) {
      console.log('This plugin is already paired. Check access in Studio before changing workspaces.');
      return;
    }
    if (saved !== null && read(file) !== null) throw new Error('Existing credentials');
    const journal = saved === null ? await pair() : JSON.parse(saved);
    const { session, credential, agentId } = journal;
    assertConnectionCredentialScope(credential, { baseUrl, runtime, agentId });
    const env = validate(credential.env);
    // Keep the new key recoverable if the acknowledgement response is lost.
    if (saved === null) writeCredentialFile(home, pending, JSON.stringify(journal), { expectedStat: null });
    const { response, payload } = await acknowledgeDevice(baseUrl, session, credential);
    if (!response.ok || payload.status !== 'finalized' || payload.key_id !== credential.key_id || payload.active !== true) {
      throw new Error('Unconfirmed acknowledgement');
    }
    writeCredentialFile(home, file, JSON.stringify(env), { expectedStat: null });
    removeCredentialFile(home, pending);
    console.log('Connected. Claude Code will send tool details to OSuite Studio for workspace checks and report results. Calls can be held for review or blocked. To disconnect, disable OSuite, revoke this agent in Studio and remove ~/.osuite/claude-plugin.');
  } finally { release(); }
}

try { await connect(); } catch {
  console.error('Connection unconfirmed. Check Studio and local file permissions, then retry /osuite:connect. Keep any pending file private.');
  process.exitCode = 1;
}
