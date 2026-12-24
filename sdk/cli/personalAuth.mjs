import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { authPost, credentials, personalClient, signedIn, studioOrigin } from './personalClient.mjs';
import { checkStore, erase, save } from './keychain.mjs';
import { accountKey, locked, pending, persist, workspaceId } from './workspace.mjs';
import { setupText } from './text.mjs';
import { deviceStep, displayStep, missingSession, scoped, handoff } from './handoff.mjs';
import { usage } from './errors.mjs';

const line = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const label = user => line(user.email || user.name || user.id);
const describe = w => w ? [w.id, w.name, w.role].map(line).join('  ') : 'none selected';
const summary = (origin, { user, session, workspaces }, id) => ({
  status: 'signed_in', origin,
  user: { id: user.id, name: user.name, email: user.email },
  session: { id: session.id, expires_at: session.expires_at, device_label: session.device_label },
  workspace: workspaces.find(w => w.id === id) || null,
});
export const personalLine = info => info.status === 'signed_in'
  ? 'Personal     ' + label(info.user) + ' · ' + info.origin + ' · ' + describe(info.workspace)
  : 'Personal     ' + (info.code || 'signed out');

function pollingInterval(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid polling interval.');
  return value;
}

async function login(opts, io, { defaultOrigin, version, shouldOpenBrowser, openInBrowser }) {
  const origin = studioOrigin(opts['base-url'] || defaultOrigin);
  const restart = scoped({ 'base-url': origin }, 'auth', 'login');
  const saved = opts.resume && pending(origin + '/' + opts.resume);
  if (opts.resume && !saved) throw missingSession(restart);
  let start;
  try {
    start = saved || await authPost(origin, 'start', {
      client: 'osuite-cli', client_version: version,
      device_label: os.hostname().replace(/[^ -~]/g, '').trim().slice(0, 64) || 'OSuite CLI',
    });
  } catch (error) {
    if (error.code !== 'CLI_PERSONAL_AUTH_DISABLED' || !opts.json) throw error;
    const url = origin + '/settings';
    return io.handoff(handoff('Ask the Studio administrator to enable personal CLI access before signing in.',
      url, restart, null, { studio_url: url, reason: error.code }));
  }
  const { device_code, user_code, expires_in, verification_uri_complete: link } = start ?? {};
  if (typeof device_code !== 'string' || !/^osuite_cli_dc_[\w-]{43,}$/.test(device_code)
      || typeof user_code !== 'string' || !/^OS-[A-HJ-NP-Z2-9]{6}$/.test(user_code)
      || link !== origin + '/cli/login#code=' + user_code || start.verification_uri !== origin + '/cli/login'
      || !Number.isSafeInteger(expires_in) || expires_in < 1 || expires_in > 600) throw new Error('Invalid Studio sign-in link.');
  let interval = pollingInterval(start.interval);
  const end = saved?.end ?? Date.now() + expires_in * 1000;
  const key = origin + '/' + user_code;
  if (opts.resume && opts.resume !== user_code) throw missingSession(restart);
  const step = deviceStep(opts, ['auth', 'login'], origin, user_code, link, end);
  // Find out that a session cannot be saved before asking a person to approve it.
  if (!saved) {
    await checkStore();
    pending(key, { device_code, user_code, expires_in, interval, end,
      verification_uri: start.verification_uri, verification_uri_complete: link });
  }
  const handOff = () => io.handoff(step.info);
  if (step.immediate) return handOff();
  if (!opts.json && !opts['no-wait']) {
    displayStep(setupText(message => process.stderr.write(message + '\n')), step.info);
    if (shouldOpenBrowser(opts)) openInBrowser(link);
  }
  const deadline = Math.min(end, Date.now() + step.timeout);
  let first = true;
  while (Date.now() < end) {
    if (!first || !opts.resume) {
      await wait(Math.max(0, Math.min(deadline - Date.now(), interval * 1000)));
      if (Date.now() >= end) break;
      if (Date.now() >= deadline) return handOff();
    }
    first = false;
    let result;
    try {
      const timeout = step.timeout ? Math.max(1, Math.min(15000, deadline - Date.now())) : 15000;
      result = await authPost(origin, 'poll', { device_code }, timeout);
    } catch (err) {
      if (['EXPIRED_TOKEN', 'ACCESS_DENIED'].includes(err.code)) pending(key, null);
      err.next = [err.code === 'ACCESS_DENIED' ? 'osuite help identities' : err.code === 'EXPIRED_TOKEN' ? restart : step.info.resume];
      if (err.code === 'ACCESS_DENIED') err.hint = 'Stop. The sign-in request was denied.';
      if (err.code === 'EXPIRED_TOKEN') err.message = 'The sign-in code expired. Start again.';
      throw err;
    }
    if (result.status === 'pending') {
      interval = pollingInterval(result.interval);
      if (!step.timeout) return handOff();
      continue;
    }
    pending(key, null);
    const pair = credentials(origin, result);
    const active = randomUUID();
    const info = await locked(async state => {
      const info = summary(origin, result, state.defaults[accountKey(pair)]);
      try {
        await checkStore();
        await save(active, pair);
        persist({ active, defaults: state.defaults });
      } catch (err) {
        await erase(active).catch(() => {});
        await authPost(origin, 'logout', { refresh_token: pair.refresh }).catch(() => {});
        err.message = 'Studio approved the login, but the personal session could not be saved. ' + err.message;
        err.next = [restart];
        throw err;
      }
      if (state.active) await erase(state.active);
      return info;
    });
    return io.data(info, '✓ Signed in to ' + origin + ' as ' + label(info.user) + '\nNext  osuite workspace list · osuite workspace use ID');
  }
  pending(key, null);
  throw Object.assign(new Error('The sign-in code expired. Start again.'), { code: 'EXPIRED_TOKEN', exit: 3, next: [restart] });
}

export async function diagnosePersonal(opts) {
  try {
    if (!signedIn() && !opts.workspace) return { info: { status: 'signed_out' } };
    const client = await personalClient(opts);
    return { info: summary(client.baseUrl, await client.me(), client.workspace) };
  } catch (error) {
    return { error, info: { status: 'error', code: error.code || 'PERSONAL_UNAVAILABLE', next: error.next || ['osuite auth status'] } };
  }
}

export async function accountCommand({ entry, args, opts }, io, deps) {
  const use = entry.path === 'workspace use';
  if (args._.length !== Number(use) || (use && opts.workspace)) throw usage(entry.usage);
  if (entry.path === 'auth login') return login({ ...opts, ...args }, io, deps);
  const client = await personalClient(opts);
  if (entry.path === 'auth logout') {
    await client.logout();
    return io.data({ status: 'signed_out' }, '✓ Signed out of ' + client.baseUrl);
  }
  const data = await client.me();
  const id = use ? args._[0] : client.workspace;
  const info = summary(client.baseUrl, data, id);
  if (entry.path === 'auth status') return io.data(info, personalLine(info) + '\nExpires      ' + line(info.session.expires_at));
  if (entry.path === 'workspace list') {
    const rows = data.workspaces.map(w => (w.id === id ? '* ' : '  ') + describe(w));
    return io.data(data.workspaces, rows.join('\n') || 'No active memberships.');
  }
  workspaceId(id);
  if (!info.workspace) throw Object.assign(new Error('This account is not a member of that workspace.'), {
    code: 'WORKSPACE_FORBIDDEN', exit: 4, hint: 'Choose a current membership.', next: ['osuite workspace list'],
  });
  if (use) await client.use(id);
  return io.data(info.workspace, (use ? '✓ Using ' : '') + describe(info.workspace) + ' · ' + label(info.user));
}
