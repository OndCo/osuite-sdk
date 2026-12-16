import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { authPost, credentials, personalClient, signedIn, studioOrigin } from './personalClient.mjs';
import { checkStore, erase, save } from './keychain.mjs';
import { accountKey, locked, persist, workspaceId } from './workspace.mjs';
import { setupText } from './text.mjs';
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
  const start = await authPost(origin, 'start', {
    client: 'osuite-cli', client_version: version,
    device_label: os.hostname().replace(/[^ -~]/g, '').trim().slice(0, 64) || 'OSuite CLI',
  });
  const { device_code, user_code, expires_in, verification_uri_complete: link } = start ?? {};
  if (typeof device_code !== 'string' || !/^osuite_cli_dc_[\w-]{43,}$/.test(device_code)
      || typeof user_code !== 'string' || !/^OS-[A-HJ-NP-Z2-9]{6}$/.test(user_code)
      || link !== origin + '/cli/login#code=' + user_code || start.verification_uri !== origin + '/cli/login'
      || !Number.isSafeInteger(expires_in) || expires_in < 1 || expires_in > 600) throw new Error('Invalid Studio sign-in link.');
  let interval = pollingInterval(start.interval);
  const end = Date.now() + expires_in * 1000;
  await checkStore();
  // This public handoff is essential even in quiet and JSON modes.
  const remaining = Math.ceil((end - Date.now()) / 1000);
  if (remaining > 0) {
    const ui = setupText(message => process.stderr.write(message + '\n'));
    ui.wait(user_code, link, remaining);
    if (shouldOpenBrowser(opts)) openInBrowser(link);
  }
  while (Date.now() < end) {
    await wait(Math.min(end - Date.now(), interval * 1000));
    if (Date.now() >= end) break;
    const result = await authPost(origin, 'poll', { device_code });
    if (result.status === 'pending') { interval = pollingInterval(result.interval); continue; }
    const pair = credentials(origin, result);
    const active = randomUUID();
    const info = await locked(async state => {
      const info = summary(origin, result, state.defaults[accountKey(pair)]);
      try {
        await save(active, pair);
        persist({ active, defaults: state.defaults });
      } catch (err) {
        await erase(active).catch(() => {});
        await authPost(origin, 'logout', { refresh_token: pair.refresh }).catch(() => {});
        throw err;
      }
      if (state.active) await erase(state.active);
      return info;
    });
    return io.data(info, '✓ Signed in to ' + origin + ' as ' + label(info.user) + '\nNext  osuite workspace list · osuite workspace use ID');
  }
  throw Object.assign(new Error('The sign-in code expired.'), { code: 'EXPIRED_TOKEN', exit: 3, next: ['osuite auth login'] });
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
  if (entry.path === 'auth login') return login(opts, io, deps);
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
