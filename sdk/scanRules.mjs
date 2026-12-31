import path from 'node:path';
import { SECURITY_PATTERNS } from './runtime/common.mjs';
import { classifyShell, parseShell, unwrapShellArgv } from './runtime/shell.mjs';

export const labels = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' };
const priority = ['any_command', 'secret_in_rule', 'money', 'production', 'delete', 'send_out', 'read_anything', 'whole_server'];
const strongest = ids => priority.find(id => ids.includes(id));
const asks = new Set(['any_command', 'money', 'production', 'delete', 'send_out']);

function credential(rule) {
  return SECURITY_PATTERNS.some(({ pattern }) => rule.search(pattern) >= 0)
    || /(?:passw(?:or)?d|pwd|token|secret|api[-_]?key|access[-_]?key|authorization|cookie)["']?(?:\s*[:=]\s*|\s+)["']?[^\s"$'*]/i.test(rule)
    || /\bBearer\s+[^$\s]|:\/\/[^\s/]+:[^\s/]+@|(?:^|\s)(?:-u|--user)\s*\S+:\S|osuite_cli_(?:at|rt|dc)_|(?<![a-z0-9])(?:sk[-_]|ghp_|xoxb-)[\w-]{12,}/i.test(rule)
    || /:\/\/[^\s/:@]{12,}@|\b(?:mysql|mysqldump|mariadb)\b.*\s-p[^\s*]|\bsshpass\s+-p\s*[^\s*]/i.test(rule);
}

// Only the operation name counts. A provider name can itself be a verb.
function toolEffect(name) {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/[_./-]+/g, ' ');
  // The first verb decides, so delete_list deletes and payment_list reads.
  const verb = /\b(?:(get|list|view|read|find|lookup|show|search|describe|fetch|check|preview|count|calculate)|pay|reimburse|withdraw|disburse|remit|create|issue|make|process|submit|execute|delete|drop|purge|remove|destroy|erase|truncate|wipe|send|upload|share|forward|broadcast|notify)\b/.exec(words);
  if (verb?.[1] || /查询|查看|获取|一覧|参照|取得|検索|조회|목록|검색/.test(words) || /\btransfer (?:issue|repo|repository|ownership|owner|project|file|files|call|chat|domain|ticket|conversation)s?\b/.test(words)) return;
  if (/\b(pay|payment|refund|reimburse|settle|payout|transfer|wire|withdraw|disburse|remit|charge|debit|recharge|top ?up|reversal|chargeback|void charge|capture payment)\b|付款|支付|转[账帐]|汇款|打款|退款|扣款|充值|撤销扣款|送金|返金|払い戻し|払戻|振り?込|支払|決済|入金|出金|引き落とし|チャージ|請求取消|결제|지불|환불|송금|이체|지급|출금|충전|청구|차감/.test(words)) return 'money';
  if (/\b(?:deploy|publish|merge (?:pull request|pr|branch)|push (?:files?|commits?))\b/.test(words)) return 'production';
  if (/\b(execute sql|delete|drop|purge|remove|destroy|erase|truncate|wipe)\b|删除|移除|削除|삭제/.test(words)) return 'delete';
  if (/\b(send|share|upload|forward|broadcast|notify)\b|^(?:email|post|reply)\b|\bpost (?:message|comment|tweet|status|update)\b|发送|上传|分享|送信|공유|전송/.test(words)) return 'send_out';
}

const production = [
  'git push', 'gh pr merge', 'gh release create', 'npm publish', 'pnpm publish', 'yarn publish', 'bun publish',
  'cargo publish', 'docker push', 'docker compose push', 'kubectl apply', 'kubectl delete', 'kubectl scale',
  'helm upgrade', 'helm install', 'terraform apply', 'terraform destroy', 'argocd app sync', 'vercel --prod',
  'wrangler deploy', 'fly deploy', 'netlify deploy', 'pulumi up', 'gh api',
].map(s => s.split(' '));
// One rule for the whole program covers every account change or statement it can make.
const cloud = /^(?:aws|az|gcloud)$/;
const database = /^(?:psql|mysql|mariadb|sqlite3|mongosh|redis-cli)$/;
const launch = /^(?:sh|bash|zsh|dash|ksh|ash|fish|pwsh|powershell|cmd|python[\d.]*|node(?:js)?|ruby|perl|php|deno|bun|bunx|sudo|doas|npx|uvx|pipx|osascript|ssh|xargs|eval|exec|env)$/;
const sends = /^(?:curl|wget|scp|rsync|ftp|sftp|nc|ncat|netcat|socat)$/;
function remote(exe, args) {
  let operand = false;
  return args.some(arg => {
    if (operand) { operand = false; return false; }
    if (/^(-[XHdoAF]|--request|--header|--data(?:-raw|-binary)?|--output|--form|--user-agent)$/.test(arg)) operand = true;
    if (arg.startsWith('-')) return false;
    let host;
    if (arg.includes('://')) {
      try {
        const url = new URL(arg);
        if (url.protocol === 'file:') return false;
        host = url.hostname;
      } catch { return false; }
    } else if (['scp', 'rsync'].includes(exe)) {
      host = /^(?:[^@/]+@)?(\[[^\]]+\]|[^/:]+):/.exec(arg)?.[1];
    } else if (!arg.startsWith('/') && !arg.startsWith('@')) host = arg === '::1' || arg.startsWith('[::1]') ? '::1' : arg.split(/[/:]/)[0];
    return host && !/^(?:(?:[\w.-]+\.)?localhost\.?|127(?:\.\d+){0,3}|0\.0\.0\.0|\[?::1\]?|\d+)$/i.test(host);
  });
}

function commandEffect(tokens, prefix) {
  const base = word => path.basename(word || '').replace(/\.exe$/i, '');
  const first = base(tokens[0]);
  if (prefix && launch.test(first)) return 'any_command';
  const [program, ...args] = unwrapShellArgv(tokens);
  const exe = base(program);
  const argv = [exe, ...args];
  const matches = pattern => pattern.every((word, i) => word === argv[i] || (prefix && i >= argv.length));
  const sub = /^(?:docker|podman)$/.test(exe) && args[0] === 'compose' ? args[1] : args[0];
  const starts = { docker: /^(?:exec|run)$/, podman: /^(?:exec|run)$/, devbox: /^run$/, kubectl: /^exec$/,
    npm: /^(?:exec|x)$/, pnpm: /^(?:exec|dlx)$/, yarn: /^(?:exec|dlx)$/ }[exe];
  if (prefix && (launch.test(exe) || starts && (sub ? starts.test(sub) : exe !== 'kubectl'))) return 'any_command';
  if (prefix && !args.length && cloud.test(exe)) return 'production';
  if (prefix && database.test(exe)) return 'delete';
  if (exe === 'stripe' && prefix && !args.length) return 'money';
  if (exe === 'stripe' && /^(refunds|charges|payouts|transfers|payment_intents|topups)$/.test(args[0]) &&
    (['create', 'capture', 'confirm', 'reverse'].includes(args[1]) || (prefix && !args[1]))) return 'money';
  // "npm run *" alone says nothing about which scripts the project has.
  if (/^(?:npm|pnpm|yarn|bun)$/.test(exe) && args[0] === 'run' && /^(?:deploy|release|publish)\b/.test(args[1])) return 'production';
  if (production.some(matches) || (exe === 'vercel' && args.includes('--prod'))) return 'production';
  if (exe === 'rm' || matches(['git', 'clean']) || (args.includes('--hard') && matches(['git', 'reset']))) return 'delete';
  if ((sends.test(exe) && (prefix || remote(exe, args))) || (exe === 'gh' && args[0] === 'gist' && (prefix || args.length > 1))) return 'send_out';
  if (['git', 'kubectl', 'helm', 'terraform', 'pulumi', 'fly', 'netlify', 'vercel'].includes(exe)) {
    const { summary, reversible } = classifyShell(argv.join(' '));
    const action = summary.canonical_action;
    if (exe === 'git' ? action.operation === 'push' : action.tool_category === 'deployment' && reversible === false) return 'production';
  }
}

function shell(value, implicit, pattern, decision) {
  // A star stands for any text. An allow rule therefore covers everything up to its
  // first star, while a block with an inner star is only trusted for the exact rule.
  const star = pattern || decision !== 'allow' ? -1 : value.replace(/:?\*$/, '').indexOf('*');
  const prefix = implicit || star >= 0 || value.endsWith('*');
  const command = pattern ? value : (star >= 0 ? value.slice(0, star) : value.replace(/:?\*$/, '')).trim();
  const parts = pattern ? [pattern] : parseShell(command).segments;
  const id = !command && prefix ? 'any_command' : strongest(parts.map((args, i) => commandEffect(args, prefix && i === parts.length - 1)));
  return { kind: 'shell', value: command, prefix, pattern, id, program: parts.at(-1)?.[0], ...(star >= 0 && { inner: value }) };
}

export function permission(agent, raw, source, decision = 'allow', kind, pattern) {
  let item;
  if (agent === 'claude' && decision !== 'allow' && /^[^*()]*\*$/.test(raw)) {
    return { agent, decision, kind: 'glob', value: raw.slice(0, -1), source };
  }
  if (agent === 'claude' && raw.startsWith('Read')) {
    const match = /^Read(?:\((.*)\))?$/.exec(raw);
    if (!match) return;
    const value = match[1] || '';
    const broad = ['', '//**', '~/**'].includes(value);
    const sensitive = /(?:^|\/)(?:\.ssh|\.aws|\.env(?:[.*][^/]*)?|\.gnupg|\.kube|\.npmrc|\.netrc|\.git-credentials|id_rsa|id_ed25519)(?:\/|$)/.test(value);
    item = { kind: 'read', value, broad, id: broad || sensitive ? 'read_anything' : null };
  } else if (agent === 'claude' && /^Bash(?:\([\s\S]*\))?$/.test(raw)) {
    item = shell(raw === 'Bash' ? '*' : raw.slice(5, -1).trim(), false, undefined, decision);
  } else if (kind === 'mode') {
    item = { kind: 'shell', value: '', prefix: true, id: 'any_command' };
  } else if (agent === 'claude' || kind === 'mcp') {
    const match = agent === 'claude' ? /^mcp__([^*()]+?)(?:__(.+))?$/.exec(raw) : /^([^:]+):(.+)$/.exec(raw);
    if (!match || match[2]?.includes('(')) return;
    const [, server, tool = '*'] = match;
    item = { kind: 'mcp', server, tool, id: tool === '*' ? 'whole_server' : toolEffect(tool) };
  } else item = shell(raw.replace(/^([^\s:]+):(?=\S)/, '$1 '), true, pattern, decision);
  const secret = credential(raw);
  // A header, query or assignment may hold private data even without a recognizable token.
  const privateValue = /[=?\r\n\x1b]|(?<!\w)-[a-zA-Z]*H|--(?:proxy-)?header|\b[\w-]+:\s/.test(raw);
  const rule = secret || privateValue ? null : raw;
  const key = JSON.stringify([agent, item.kind, item.pattern || item.value, item.prefix, item.server, item.tool, item.inner]);
  return { ...item, agent, decision, rule, source, key, id: secret && item.id !== 'any_command' ? 'secret_in_rule' : item.id };
}

function covers(block, allow) {
  if (block.agent !== allow.agent) return false;
  if (block.kind === 'glob') {
    const name = allow.server ? 'mcp__' + allow.server + '__' + allow.tool : allow.kind === 'shell' ? 'Bash' : 'Read';
    return name.startsWith(block.value);
  }
  if (block.kind !== allow.kind) return false;
  if (block.key === allow.key) return true;
  if (block.kind === 'mcp') return block.server === allow.server && (block.tool === '*' || block.tool.endsWith('*') && allow.tool.startsWith(block.tool.slice(0, -1)));
  if (block.kind === 'read') return !block.value || block.value.endsWith('/**') && allow.value.startsWith(block.value.slice(0, -2));
  if (block.pattern) return block.pattern.every((word, i) => word === allow.pattern?.[i]);
  return block.prefix && (!block.value || block.value === allow.value || allow.value.startsWith(block.value + ' '));
}

function describe(item) {
  const { agent, id, server, tool, broad, program } = item;
  if (id === 'secret_in_rule') return 'A saved rule may contain a credential.';
  if (program === 'network') return 'Codex can send data out from any command without asking.';
  const action = cloud.test(program) && id === 'production' ? `run every ${program} command`
    : database.test(program) && id === 'delete' ? `change or delete data with ${program}`
    : item.rule && program && id === 'any_command' ? `run any command through ${program}`
    : program === 'git' && id === 'production' ? 'push code'
    : program === 'gh' && id === 'production' ? 'change repositories with gh'
    : sends.test(program) && id === 'send_out' ? `send data out with ${program}` : server && item.rule ? tool === '*' ? `call every tool on ${server === '*' ? 'every server' : server}` : `call ${tool} on ${server}` : {
    whole_server: 'call every tool on a server', money: 'move money', any_command: 'run any command', production: 'deploy or publish', delete: 'delete data',
    send_out: 'send data out', read_anything: broad ? 'read any file' : 'read files with credentials',
  }[id];
  return `${labels[agent]} can ${action} without asking.`;
}

export function evaluate(entries, project, check, emit) {
  const blocks = entries.filter(e => e.decision && e.decision !== 'allow');
  const allowed = new Map(), servers = new Map(), choices = new Map();
  const modes = {};
  const candidates = [];
  for (const item of entries) {
    check();
    if (item.kind === 'server') servers.set(JSON.stringify([item.agent, item.server]), item);
    else if (item.kind === 'config') {
      if (!modes[item.name]?.managed) modes[item.name] = item;
    } else if (item.decision === 'allow' && !blocks.some(block => covers(block, item))) {
      if (!item.pattern) candidates.push(item);
      else {
        // Apply stricter decisions before choosing the strongest remaining alternative.
        const previous = choices.get(item.source);
        if (!previous || strongest([item.id, previous.id]) === item.id) choices.set(item.source, item);
      }
    }
  }
  // Codex asks only to leave its sandbox. Without one there is nothing left to ask about.
  const { approval, sandbox, network } = modes;
  if (sandbox?.open) {
    const mode = permission('codex', sandbox.key, sandbox.source, 'allow', 'mode');
    candidates.push({ ...mode, rule: `${sandbox.key} = "${sandbox.value}"`, sources: [...(approval?.open ? [approval.source] : []), sandbox.source] });
  } else if (network?.open && sandbox?.value !== 'read-only' && sandbox?.value !== ':read-only') {
    candidates.push({ ...permission('codex', 'network_access', network.source, 'allow', 'mode'), id: 'send_out', key: 'network', program: 'network', rule: 'network_access = true' });
  }
  for (const item of [...candidates, ...choices.values()]) {
    if (!allowed.has(item.key)) allowed.set(item.key, { ...item, sources: [] });
    allowed.get(item.key).sources.push(...(item.sources || [item.source]));
  }
  const grants = [...allowed.values()];
  // OSuite only records in Cursor until someone turns on Enforce, and it checks commands, not connections.
  const held = item => item.agent !== 'cursor' && item.program !== 'network';
  function add(id, items, text) {
    const agents = [...new Set(items.map(e => e.agent))];
    const sources = items.flatMap(e => e.sources || [e.source]);
    emit({ id, severity: ['any_command', 'money', 'production', 'read_and_send', 'secret_in_rule'].includes(id) ? 'high' : 'review',
      agent: agents[0], agents, project, rule: items.length === 1 ? items[0].rule : null, sources, text, osuite_asks: asks.has(id) && items.every(held) });
  }
  for (const item of grants) if (item.id) add(item.id, [item], describe(item));
  for (const [agent, label] of Object.entries(labels)) {
    const find = id => grants.find(e => e.agent === agent && e.id === id);
    const read = find('read_anything'), any = find('any_command'), send = find('send_out') || any;
    const deny = blocks.find(e => e.agent === agent && e.decision === 'deny' && e.kind === 'shell');
    if (read && send) {
      const program = sends.test(send.program) ? ' with ' + send.program : '';
      add('read_and_send', [read, send], `${label} can read ${read.broad ? 'any file on this computer' : 'a file with credentials'} and send it out${program}.`);
    }
    if (deny && any) add('deny_not_held', [deny, any], `${label} can start another program that can run a denied command.`);
  }
  const same = (a, b) => a === b || a.toLowerCase() === b.toLowerCase();
  const matches = (s, e) => e.agent === s.agent && e.kind === 'mcp' && (e.server === '*' ||
    (e.agent === 'cursor' ? same(e.server, s.server) : e.server === s.server));
  const sameTool = (a, b) => a.tool === '*' || (a.agent === 'cursor' || b.agent === 'cursor' ? same(a.tool, b.tool) : a.tool === b.tool);
  for (const left of servers.values()) {
    check();
    const active = grants.filter(g => matches(left, g) && g.id !== 'secret_in_rule');
    if (!active.length) continue;
    for (const agent of Object.keys(labels)) {
      const right = servers.get(JSON.stringify([agent, left.server]));
      if (!right || left.agent === right.agent || left.endpoint !== right.endpoint) continue;
      const grant = active.find(g => {
        const block = blocks.find(e => matches(right, e) && sameTool(e, g));
        if (block) return block.decision !== 'deny';
        return !grants.some(h => matches(right, h) && sameTool(h, g));
      });
      if (!grant) continue;
      const other = blocks.find(e => matches(right, e) && (e.tool === '*' || e.tool === grant.tool));
      const server = /^[\p{L}\p{N}_.-]+$/u.test(left.server) && !credential(left.server) ? left.server : 'the same server';
      add('uneven', [grant, left, other || right], `${labels[left.agent]} can use a tool on ${server} without asking. ${labels[right.agent]} asks first.`);
    }
  }
}
