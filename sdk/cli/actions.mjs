import { setTimeout as wait } from 'node:timers/promises';
import { explainOperation } from '../approvalStatus.mjs';
import { redactTokens, usage } from './errors.mjs';
import { when, writeFile } from './api.mjs';

function decision(action) {
  const id = action.action_id ?? action.id;
  const agent = action.agent_id ?? action.agent;
  const summary = action.summary ?? action.declared_goal ?? action.input_summary;
  const verdict = action.verdict ?? (action.status === 'pending_approval' ? action.status
    : action.policy_snapshot?.effective_decision ?? action.approval_decision ?? action.decision ?? action.status);
  return { ...action, id, agent, verdict, summary };
}

export async function decisions(client, op, args, io) {
  const [id] = args._;
  if (op === 'explain') {
    const result = await explainOperation({ client, actionId: id });
    const { approval, execution } = result;
    const votes = approval.required ? ` (${approval.received}/${approval.required})` : '';
    const review = execution.outcome_known ? `Approval ${approval.state}${votes} · ` : '';
    return io.data(result, `${result.summary}\n${review}Execution ${execution.state} · Released ${execution.released} · Source ${result.source}`);
  }
  if (op === 'trace') return io.data(await client.getActionTrace(id));
  if (op === 'show') {
    const payload = await client.getAction(id);
    return io.data(payload.action ? { ...payload, ...decision(payload.action) } : decision(payload));
  }
  const since = when(args.since);
  const result = await client.getActions({
    status: args.status, agent_id: args.agent, limit: args.limit ?? 20, offset: args.offset ?? 0,
  });
  // Studio orders by timestamp_start DESC and has no lower-bound selector.
  const rows = result.actions.filter(a => since === null || Date.parse(a.timestamp_start || a.created_at) >= since).map(decision);
  const table = rows.map(row => [row.id, row.verdict, row.agent, row.summary].join('  '));
  io.data(rows, table.length ? ['ID  VERDICT  AGENT  SUMMARY', ...table].join('\n') : 'No matching decisions.');
}

export async function watch(client, args, io) {
  const interval = Number(args.interval ?? 5);
  if (interval < 1 || interval > 3600) throw usage('Use --interval between 1 and 3600 seconds.');
  let previous = new Map();
  while (true) {
    const current = new Map();
    let offset = 0;
    while (true) {
      const { actions, total } = await client.getPendingApprovals(200, offset);
      for (const action of actions) current.set(action.action_id || action.id, action);
      offset += actions.length;
      if (!actions.length || !(offset < Number(total))) break;
    }
    for (const [id, action] of current) {
      if (JSON.stringify(previous.get(id)) === JSON.stringify(action)) continue;
      const type = previous.has(id) ? 'updated' : 'pending';
      io.data({ type, ...decision(action) }, `${type}  ${id}  ${action.agent_id}  ${action.declared_goal || ''}`);
    }
    for (const id of previous.keys()) {
      if (!current.has(id)) io.data({ type: 'removed', id }, `removed  ${id}`);
    }
    previous = current;
    await wait(interval * 1000);
  }
}

export async function receipt(client, args, io, opts) {
  const [id] = args._;
  const quota = 'This download counts against the workspace receipt quota.';
  const payload = await client._request(`/api/actions/${encodeURIComponent(id)}/receipt`);
  const data = payload.receipt ?? payload;
  const digest = payload.integrity_reference?.digest;
  const bytes = JSON.stringify(data, null, 2) + '\n';
  if (redactTokens(bytes) !== bytes) throw new Error('Refusing a receipt containing a personal credential.');
  if (args.output) {
    writeFile(args.output, bytes);
    return io.data({ file: args.output, digest, quota },
      `Saved ${args.output}\n${quota}${digest ? `\nStudio digest  ${digest}` : ''}\nVerify with osuite receipts verify --file ${args.output} --digest <trusted-sha256>`);
  }
  if (opts.json) return io.data({ receipt: data, digest, quota });
  process.stderr.write(redactTokens(quota + (digest ? `\nStudio digest  ${digest}` : '')) + '\n');
  process.stdout.write(bytes);
}
