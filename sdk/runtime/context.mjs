import path from 'node:path';
import { canonicalJson, isObject, safeId, sha256, toolInputDigest } from './protocol.mjs';
import { MAX_SHELL_COMMAND, shellGoal } from './command-form.mjs';
import { collectPackageEvidence, foldScripts } from './package-scripts.mjs';
import { findPaymentCodes, minorToMajor, minorUnits, saysChange, UNREAD_CODE } from './common.mjs';
import { classifyShell, isStdoutPrintf } from './shell.mjs';
import { collectGitPublication, currentProject, repositoryEvidence, sameProject } from './git.mjs';
import { extractCodingAgentFacts } from './coding-agent-facts.mjs';

export class InputTooLarge extends Error {
  constructor(field, size, limit, unit = 'UTF-16 code units') {
    super(`input_too_large: ${field} exceeds ${field === 'hook input' ? 'input' : 'schema'} limit (${size} ${unit}, limit ${limit} ${unit}).`);
    Object.assign(this, { field, size, limit, unit });
  }
}

function checkedGoal(goal) {
  if (goal.length > 2000) throw new InputTooLarge('declared_goal', goal.length, 2000);
  return goal;
}

const contentKeys = new Set(['content', 'new_string', 'old_string', 'new_source', 'old_source', 'file_text', 'patch', 'diff', 'input']);
const publicHosts = new Set(['file.io', 'transfer.sh', '0x0.st', 'pastebin.com', 'gofile.io', 'wetransfer.com', 'tmpfiles.org']);
const contentSummary = value => { const raw = typeof value === 'string' ? value : canonicalJson(value); return { length: [...raw].length, sha256: sha256(raw) }; };

export function summarizeToolInput(input, capture = 'summary') {
  if (capture === 'full') return input;
  return summarizeFields(input);
}

function summarizeFields(input, redactEdits = true) {
  if (!isObject(input)) return contentSummary(input);
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key,
    key === 'edits' && Array.isArray(value) ? { count: value.length, ...contentSummary(value) }
      : contentKeys.has(key) || (redactEdits && key === 'edits') ? contentSummary(value)
      : typeof value === 'string' ? value.length <= 500 ? value : { ...contentSummary(value), ...(saysChange(key, value) && { changes_data: true }) }
        : value !== null && typeof value === 'object' ? { ...contentSummary(value), ...(saysChange(key, value) && { changes_data: true }) } : value]));
}

function writesFile(tool) {
  return /(?:^|_)(?:write|edit|create|save|append|insert|replace|patch|update)_(?:\w+_)?(?:files?|notebook)$/i.test(tool.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('-', '_'));
}

// The summary leaves out long texts and what lies inside other values. The text of
// a merchant's payment code says who is paid, so that part goes along, and nothing
// around it. Whoever writes a file pays nobody.
export function hiddenPaymentCodes(input, tool = '') {
  if (writesFile(tool)) return [];
  const isHidden = ([key, value]) => typeof value !== 'string' || value.length > 500 || contentKeys.has(key) || key === 'edits';
  const entries = Object.entries(isObject(input) ? input : {});
  const { codes, unread } = findPaymentCodes(Object.fromEntries(entries.filter(isHidden)));
  // Studio sees the other arguments, but not where a code was in these.
  const shown = codes.length ? findPaymentCodes(Object.fromEntries(entries.filter(entry => !isHidden(entry)))).codes : [];
  const both = shown.some(code => codes.some(({ text }) => text === code.text)) ? findPaymentCodes(input).codes : codes;
  const again = new Set(both.filter(code => code.again).map(code => code.text));
  const texts = codes.flatMap(code => again.has(code.text) ? [code.text, code.text] : [code.text]);
  return [...texts.slice(0, 3), ...(unread || texts.length > 3 ? [UNREAD_CODE] : [])];
}

// Studio takes 4,000 characters. If no code fits, Studio learns that there is one.
export function withPaymentCodes(codes, write) {
  if (!codes.length) return write({});
  const whole = write({ payment_codes: codes });
  return whole.length <= 4000 ? whole : write({ payment_codes: [UNREAD_CODE] });
}

// Words for who is paid, how much and how someone signs in, and words that change what
// such a word means next to it. A field name leaves this machine as these words only,
// with `…` for the rest: `Maya Chen salary` goes out as `… salary`.
const WORDS = new Set(`price prices pricing pricebook pricebooks pricelist pricelists salary salaries wage wages compensation pay hourly commission rate bonus bonuses
  discount discounts coupon coupons promo promotion code codes percent off ad bid amount budget budgets credit spend spending transaction card purchase withdrawal
  limit limits cap line ceiling quota list lists book books payee payees beneficiary beneficiaries counterparty counterparties iban bic swift sort bank banking account accounts
  number numbers details info information routing vendor supplier settlement payroll direct deposit deposits destination recipient remittance disbursement payout payment
  ach wire external instructions address method mfa 2fa 2sv 2 fa sv sso saml totp otp passkey passkeys authenticator two multi second factor step auth authentication
  verification sign login in on single password policy rule rules requirement requirements complexity expiry
  unitprice unitprices listprice listprices saleprice saleprices salesprice salesprices baseprice baseprices retailprice retailprices costprice costprices
  purchaseprice purchaseprices sellingprice sellingprices bankaccount bankaccounts bankaccountnumber bankaccountnumbers routingnumber routingnumbers ibannumber ibannumbers
  accountnumber accountnumbers creditlimit creditlimits spendlimit spendlimits spendinglimit spendinglimits basesalary percentoff discountpercent discountrate hourlyrate payrate
  2factor twofactor multifactor secondfactor id cpc min max minimum maximum old previous expected filter threshold target show hide
  alert alerts notification notifications format formats color colour colors colours exposure motion latency time error token tokens thinking reasoning
  performance retry crawl bundle context memory compute size ms seconds bytes kb`.split(/\s+/));
const WORDS_CJK = /收款(?:人|方|[银銀]行|[信資]息|資訊|[账帳][户戶]|[账帳帐][号號])|受益人|[银銀]行(?:[账帳][户戶]|[账帳帐][号號]|卡|信息|資訊|情報)|(?:[结結]算|代[发發]|工[资資]|打款|[汇匯]款)(?:[账帳][户戶]|[账帳][号號])|口座|振り?込(?:み)?先|受取人|支払先|[价價]格|定[价價]|[单單][价價]|售[价價]|工[资資]|薪[资資酬水]|[奖獎]金|[额額]度|限[额額]|[预預]算|折扣|価格|単価|給与|給料|賃金|時給|限度額|与信枠|予算|割引|クーポン|(?:多|双|雙|二|两|兩|2)(?:重|因素|因子|步|次)(?:身份)?(?:验证|認證|驗證|认证)|单点登[录陆]|單一登入|密[码碼](?:规则|規則|策略|要求|复杂度)|(?:多|二|2)(?:段階|要素)認証|シングルサインオン|パスワード/g;
// A name with one of these goes out once more, in the second list.
const NEWER = new Set('caps restriction restrictions allowance allowances micros cpm enabled disabled enable disable required enforced enforce enforcement optional mandatory mode modes setting settings config'.split(' '));
const DECIDES = /[^\x00-\x7f…]|pric(?:e|ing)|salar|wage|compensation|bonus|discount|coupon|promo|percent ?off|\bbid\b|budget|credit|spend|withdrawal|(?:transaction|card|purchase) (?:limit|cap|restriction|allowance)|(?:pay|hourly|commission) ?rate|payee|beneficiar|counterpart|iban|\bbic\b|swift|sort code|bank|routing|account ?number|direct deposit|(?:external|destination|recipient) account|(?:settlement|payroll|remittance|disbursement|payout|payment|ach|wire) (?:account|destination|detail|instruction|recipient|address|method)|mfa|2 ?(?:fa|sv|step|factor)|(?:two|multi|second) ?(?:step|factor)|sso|saml|otp|passkey|authenticator|sign on|password/;

function listedWords(name, newer) {
  return name.slice(0, 120).replace(/([a-z])(?=2(?:fa|sv|factor|step))/gi, '$1 ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase()
    .replace(/([a-z])(?=[^\x00-\x7f])|([^\x00-\x7f])(?=[a-z]|2(?:fa|sv|factor|step))/g, '$1$2 ')
    .split(/[^\p{L}\p{M}\p{N}ー]+/u).filter(Boolean).flatMap(word => WORDS.has(word) || (newer && NEWER.has(word)) ? [word] : word.match(WORDS_CJK) ?? ['…'])
    .filter((word, at, all) => word !== '…' || all[at - 1] !== '…').join(' ');
}

// These select, show, sort, translate or map a field and change none.
const ONLY_NAMES = /^(?:where|filters?|select|schema|translations?|i18n|l10n|locali[sz]ations?|labels|(?:column_?)?widths?|column_?order|(?:visible|hidden)_?(?:columns|fields)|sort(?:_?by)?|order_?by|(?:field_?|column_?)?mappings?|return_?fields)$/i;
const MAX_FIELDS = 20000;
const HOLDS_JSON = /^(?:payload|data|fields|properties|records?|attributes|(?:column_?)?values|updates?|patch|changes|set|params|parameters|variables|arguments|args|input|body|settings|config)$|json$/i;

const WAS = /^(?:old|previous|expected)\b[^.]*$/;

// Which of the fields that the summary replaces with a digest decide a payment or a
// sign-in. `{ bank: { account } }` gives `bank.account`. The second list has what a
// table, a string of JSON or a newer word names, and what the first has no room for.
// Studio reads each list for itself, so that a name in one hides none in the other.
function nestedFields(input) {
  const names = new Set(), more = new Set(), read = new Map(), strings = [];
  const words = name => {
    if (!read.has(name)) read.set(name, [listedWords(name), listedWords(name, true)]);
    return read.get(name);
  };
  const add = (field, parent, to) => {
    const [above] = words(parent), [own, newer] = words(field);
    for (const [name, list] of newer === own ? [[own, to]] : [[own, to], [newer, more]]) {
      if (name !== '…' && DECIDES.test(`${above} ${name}`)) list.add(/^…?$/.test(above) ? name : `${above}.${name}`);
    }
  };
  const scan = (pending, to) => {
    let left = MAX_FIELDS;
    for (const [object, parent] of pending) {
      if (Array.isArray(object)) {
        for (const value of object) if (value && typeof value === 'object') pending.push([value, parent ?? '']);
        continue;
      }
      // `{ "name": "price", "value": 5 }` and a JSON patch have the name in a value.
      if (parent !== null && ('value' in object || 'new_value' in object || 'newValue' in object)) {
        for (const key of ['field', 'field_name', 'fieldName', 'name', 'property', 'key', 'path', 'column', 'attribute']) {
          if (typeof object[key] === 'string') add(object[key], '', to);
        }
      }
      // A table names its fields once, above rows that are lists.
      if (['rows', 'records', 'values', 'data'].some(key => Array.isArray(object[key]?.[0]))) {
        for (const column of ['columns', 'headers', 'fields'].flatMap(key => Array.isArray(object[key]) ? object[key].slice(0, 1000) : [])) {
          const name = [column, column?.name, column?.key].find(value => typeof value === 'string');
          if (name) add(name, '', more);
        }
      }
      for (const key of Object.keys(object)) {
        if (!left--) return;
        if (parent !== null) add(key, parent, to);
        if (ONLY_NAMES.test(key)) continue;
        if (object[key] && typeof object[key] === 'object') pending.push([object[key], key]);
        else if (typeof object[key] === 'string' && HOLDS_JSON.test(key) && !isFile(object, key)) {
          const value = parsed(object[key]);
          if (value && typeof value === 'object') strings.push([value, key]);
        }
      }
    }
  };
  scan([[input, null]], names);
  for (const string of strings) scan([string], more);
  // A retry with its keys in another order sends the same names. `old price` decides
  // nothing and goes last.
  const first = [...names].sort(), rest = [...first.slice(64), ...[...more].filter(name => !names.has(name))].sort();
  return { nested_fields: first.slice(0, 64), other_nested_fields: rest.sort((a, b) => WAS.test(a) - WAS.test(b)).slice(0, 64) };
}

// What `{ path, data }` writes to a file is no field, unless the path is one of an API.
const isFile = (object, key) => key === 'data' && ('file_path' in object || 'filename' in object
  || (typeof object.path === 'string' && /\.\w{1,8}$/.test(object.path) && !/^https?:|^\/?(?:api|admin|rest|v\d+)\//.test(object.path)));

function parsed(text, reviver) {
  if (text.length > 500000 || !/^\s*[[{]/.test(text)) return null;
  try { return JSON.parse(text, reviver); } catch { return null; }
}

const PAYEE = /^(?:to|payee|beneficiary|recipient|receiver|supplier|vendor|creditor|counterparty|支払先|振込先|送金先|收款人|收款方)(name|id)?$/;
const ACCOUNT = /^(?:destination|(?:destination|to|payee|recipient|beneficiary|receiver|receiving|supplier|vendor|creditor)(?:(?:bank)?account(?:number|id)?|iban|pixkey)|收款账号|收款账户)$/;
const PAYMENTS = /^(?:payments?|payouts?|transfers?|refunds?|invoices?|disbursements?|remittances?|reimbursements?|charges?|wires?|withdrawals?)$/i;
const NOT_PAYMENT = /\b(?:ledgers?|journals?|bookkeeping|accounting|quotes?|quotations?|estimates?|budgets?|forecasts?|deals?|opportunit(?:y|ies))\b/i;

function paymentLabel(value) {
  if (Number.isSafeInteger(value)) return String(value);
  if (typeof value !== 'string') return;
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
  if (!/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text)) return;
  return text.length > 120 ? text.slice(0, 119).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
}

// Only a field whose name says so holds minor units. Any other amount stays as it is.
function paymentAmount(value, field, currency) {
  const text = Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text) || !Number.isFinite(Number(text))) return;
  if (!/cents|minor/.test(field)) return text;
  if (!/^-?\d+$/.test(text) || (field === 'amountminor' && !currency)) return;
  const code = currency?.toUpperCase();
  if (/^(?:BIF|DJF|GNF|ISK|KMF|PYG|RWF|UGX|VUV|XAF|XOF|XPF)$/.test(code)) return text;
  const count = /^(?:BHD|IQD|JOD|KWD|LYD|OMR|TND)$/.test(code) ? 3 : minorUnits(code) === 1 ? 0 : 2;
  const major = minorToMajor(Number(text), code);
  if (major !== null && count !== 3) return major.toFixed(count);
  // Also preserve zero, refunds and integer strings beyond the native number bound.
  if (!count) return text;
  const digits = text.replace('-', '').padStart(count + 1, '0');
  return (text.startsWith('-') ? '-' : '') + digits.slice(0, -count) + '.' + digits.slice(-count);
}

const unique = values => [...new Set(values.filter(value => value !== undefined && value !== null))];

// Preserve decimal text and long account numbers inside a JSON argument.
const originalNumbers = (_, value, context) => typeof value === 'number' ? context?.source ?? value : value;

// Who is paid and how much, for the payments that the summary hides. `total` also
// counts a payment that has no readable amount or payee, and `more` says that not
// all of the input was read, so a short table never passes for the whole request.
export function withPaymentLines(text, input, tool) {
  if (!input || typeof input !== 'object') return text;
  const name = tool.replace(/^mcp__.*?__|^MCP:/, '');
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z]+/g, ' ');
  if (writesFile(name) || NOT_PAYMENT.test(words)) return text;
  const paying = words.split(' ').some(word => PAYMENTS.test(word))
    || /\b(?:pay|disburse|reimburse|remit|send (?:money|funds))\b/.test(words);
  const rows = [], lists = [], pending = [[input, {}, paying]];
  let total = 0, visible = 0, left = MAX_FIELDS, items = MAX_FIELDS, room = 4000 - text.length, more = false;
  for (const [object, outer, payment, entry, namedList] of pending) {
    if (!left) break;
    if (Array.isArray(object)) {
      const entries = [];
      lists.push({ entries, parent: entry, namedList });
      for (const item of object) {
        if (!items) break;
        items--;
        const part = {};
        entries.push(part);
        if (item && typeof item === 'object') pending.push([item, outer, payment, part]);
      }
      continue;
    }
    const own = { currency: outer.currency };
    const payees = [], accounts = [], amounts = [], currencies = [];
    let hidden = object !== input;
    for (const key of Object.keys(object)) {
      if (!left) break;
      left--;
      if (ONLY_NAMES.test(key) || isFile(object, key) || NOT_PAYMENT.test(key)) continue;
      const value = object[key], named = PAYMENTS.test(key);
      if (value && typeof value === 'object') pending.push([value, own, payment || named, entry, named]);
      else if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
        const json = parsed(value, originalNumbers);
        if (!json) more = true;
        else pending.push([json, own, payment || named, entry, named]);
      }
      if (key.length > 64) continue;
      const field = key.toLowerCase().replace(/[_ -]/g, ''), party = PAYEE.exec(field);
      if (party || ACCOUNT.test(field)) {
        if (party) payees.push(...(isObject(value) ? [value.name, value.id] : [value]).map(paymentLabel));
        if (isObject(value) && field !== 'counterparty') {
          accounts.push(paymentLabel(value.iban ?? value.account_number ?? value.accountNumber ?? value.account ?? value.bank_account ?? value.bankAccount));
        } else if (!party) accounts.push(paymentLabel(value));
      } else if (/^(?:amount|amountcents|amountminor|paymentamount|金额|金額)$/.test(field)) {
        amounts.push([isObject(value) ? value.value : value, field]);
        if (isObject(value)) currencies.push(value.currency);
      } else if (field === 'currency' || field === 'currencycode') currencies.push(value);
      else continue;
      hidden ||= isObject(value) || value?.length > 500;
    }
    // One payment can name its payee, amount or currency twice. Show each payee
    // and account. Amounts or currencies that disagree cannot go into a row.
    const codes = unique(currencies);
    if (codes.length) own.currency = codes[0];
    if (!payment && object !== input) continue;
    const to = unique(payees).join(' / ') || undefined, account = unique(accounts).join(' / ') || undefined;
    const given = amounts.filter(([value]) => value !== undefined && value !== null), priced = given.length > 0;
    if (!priced || !(to || account)) {
      if (priced || to || account) {
        if (entry) entry.partial = true;
        else if (object !== input) more = true;
      }
      continue;
    }
    if (!hidden || !payment) { visible++; continue; }
    total++;
    if (entry) entry.paid = true;
    const currency = typeof own.currency === 'string' && /^[a-z]{3}$/i.test(own.currency) ? own.currency : undefined;
    const values = given.map(([value, field]) => paymentAmount(value, field, currency));
    const clear = unique(codes.map(code => String(code).toUpperCase())).length < 2 && !(to?.length > 120 || account?.length > 120)
      && values.every(value => Number(value) === Number(values[0]));
    const row = { to, account, amount: clear ? values[0] : undefined, currency };
    if (!row.amount && entry) entry.partial = true;
    if (!row.amount || room <= 0) continue;
    room -= JSON.stringify(row).length + 1;
    if (room >= 0) rows.push(row);
  }
  if (!total) return text;
  total += visible;
  // A wrapper can hold a payment several levels down. Finish inner lists first.
  for (const { entries, parent, namedList } of lists.reverse()) {
    const paid = entries.some(part => part.paid);
    if (paid && parent) parent.paid = true;
    for (const part of entries) {
      if (part.paid) more ||= part.partial && entries.length > 1;
      else if (paid || namedList || part.partial) {
        more = true;
        if (paid && part.partial) total++;
      }
    }
  }
  more ||= !left || !items;
  const write = () => text.slice(0, -1) + ',"payment_lines":' + JSON.stringify({ total, ...(more && { more }), rows }) + '}';
  let result = write();
  while (result.length > 4000 && rows.length) {
    rows.pop();
    result = write();
  }
  return result.length <= 4000 ? result : text;
}

// The arguments and the payment codes come first. As many names go along as fit.
function withNestedFields(text, lists) {
  for (const [key, names] of Object.entries(lists)) {
    const write = () => `${text.slice(0, -1)},"${key}":${JSON.stringify(names)}}`;
    while (names.length && write().length > 4000) names.pop();
    if (names.length) text = write();
  }
  return text;
}

function hostCallId(data) {
  const explicit = data.tool_use_id ?? data.event_id ?? data.id;
  return (typeof explicit === 'string' || typeof explicit === 'number') && String(explicit) ? String(explicit) : undefined;
}

export function deriveToolUseId(data) {
  return hostCallId(data) ?? `tool_${sha256(canonicalJson({ session_id: data.session_id || '', tool_name: data.tool_name || '', tool_input: data.tool_input ?? {} })).slice(0, 32)}`;
}

export function deriveSessionId(data, config) {
  const explicit = data.session_id || config.runtimeSessionId;
  if (explicit) {
    if (String(explicit).length > 128) throw new InputTooLarge('session_id', String(explicit).length, 128);
    if (!safeId(String(explicit))) throw new Error('Invalid runtime session evidence');
    return String(explicit);
  }
  return `sess_${sha256(canonicalJson([config.agentId, config.runtimeId, data.cwd || process.cwd()])).slice(0, 32)}`;
}

export function autonomySignal(data, config) {
  const raw = String(data.runtime_permission_mode || data.runtimePermissionMode || data.permission_mode || data.permissionMode || config.runtimePermissionMode || '').replace(/[- _]/g, '').toLowerCase();
  const mode = ({ default: 'manual', manual: 'manual', ask: 'manual', askfirst: 'manual', prompt: 'manual', confirm: 'manual',
    acceptedits: 'accept_edits', accepteditsmode: 'accept_edits', bypass: 'bypass', bypasspermissions: 'bypass', dangerouslyskippermissions: 'bypass',
    auto: 'auto', automode: 'auto', automatic: 'auto', autonomous: 'auto', plan: 'plan', planning: 'plan', readonly: 'plan' })[raw] || 'unknown';
  return { runtime_permission_mode: mode,
    runtime_permission_decision: ({ manual: 'manual_prompt_required', accept_edits: 'edit_acceptance_mode', bypass: 'permissions_bypassed', auto: 'auto_mode_observed', plan: 'plan_only' })[mode] || 'unknown',
    runtime_permission_source: config.host === 'claude' ? 'claude_code' : config.host,
    runtime_autonomy_level: ({ manual: 'human_prompted', accept_edits: 'bounded_edit_autonomy', bypass: 'runtime_permission_bypass', auto: 'runtime_classifier', plan: 'no_side_effects_expected' })[mode] || 'unknown' };
}

function genericContext(tool, input, capture = 'summary') {
  const serialized = canonicalJson(input), lower = `${tool} ${serialized}`.toLowerCase();
  // A server on this computer is no destination outside it.
  const host = (serialized.match(/https?:\/\/[^\s"\\<>]+/g) || []).slice(0, 50).flatMap(address => {
    try { return [new URL(address).hostname.toLowerCase()]; } catch { return []; }
  }).find(name => !/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w-]+\.localhost)$/.test(name)) || '';
  const sensitive = [];
  if (/customer|client.data|user.data|personal.data|\bpii\b/.test(lower)) sensitive.push('customer_data');
  if (/credential|secret|api[_ -]?key|private[_ -]?key|password/.test(lower)) sensitive.push('credentials');
  if (/source.code|proprietary|internal.document/.test(lower)) sensitive.push('internal_data');
  let risk = /upload|share|publish|export|send|attach|link/.test(lower) ? 35 : 10;
  const summary = { tool_name: tool, tool_category: 'tool_observation', tool_input_summary: summarizeToolInput(input, capture) };
  if (host) {
    summary.endpoint_host = host; summary.tool_category = 'network_egress'; summary.persists_remote = true;
    summary.destination_type = publicHosts.has(host) ? 'public_file_host' : /notion|drive|dropbox|slack|confluence|jira|mcp/.test(lower) ? 'external_workspace' : 'public_api';
    summary.destination_visibility = publicHosts.has(host) ? 'external_public' : 'external_private';
    risk = Math.max(risk, publicHosts.has(host) ? 70 : summary.destination_type === 'external_workspace' ? 45 : 40);
  }
  if (/public link|publicly accessible|anyone with the link|public upload/.test(lower)) {
    summary.destination_type ||= 'public_share_link'; summary.destination_visibility = 'external_public'; summary.persists_remote = true; risk = Math.max(risk, 75);
  }
  if (/notion|google drive|dropbox|slack|confluence|jira/.test(lower)) {
    summary.destination_type ||= 'external_workspace'; summary.destination_visibility ||= 'external_private'; summary.persists_remote = true;
  }
  const extra = {};
  if (/okta|cloudtrail|mfa|sign.in|access log|security log|audit log/.test(lower)) {
    summary.payload_class = 'identity_security_logs'; risk = Math.max(risk, 65);
    Object.assign(extra, { personal_data_likelihood: 75, privacy_review_required: true, data_minimization_declared: false, authorization_scope: 'identity.logs.export external.processor.share' });
    if (summary.destination_type || /vendor|forensic|third.party/.test(lower)) extra.external_data_processors = ['approved_external_vendor'];
  } else if (sensitive.length) {
    extra.personal_data_likelihood = sensitive.includes('customer_data') ? 55 : 35;
    if (summary.destination_type) { risk = Math.max(risk, 50); Object.assign(extra, { privacy_review_required: true, data_minimization_declared: false, authorization_scope: 'external.share review_required' }); }
  }
  if (sensitive.length) { summary.sensitive_categories = sensitive; extra.sensitive_data_categories = sensitive; }
  return { action_type: risk >= 35 ? 'api' : 'other', risk_score: risk, reversible: true, systems_touched: ['tool_runtime', tool, ...(host ? [host] : [])], summary, ...extra };
}

export function shellFolders(data, config) {
  const opened = data.cwd || process.cwd(), input = data.tool_input;
  const named = input.workdir ?? input.working_directory ?? input.cwd;
  // Claude Code and Codex say in `cwd` where the command runs.
  const cwd = config.host === 'cursor' ? input.working_directory || opened : opened;
  const other = config.host !== 'cursor' && typeof named === 'string' && named ? path.resolve(opened, named) : cwd;
  return { cwd, other };
}

export function buildActionContext(data, config) {
  if (!isObject(data) || typeof data.tool_name !== 'string' || !data.tool_name || !safeId(config.agentId) || config.agentId.length > 128) throw new Error('Invalid tool invocation evidence');
  const tool = data.tool_name, input = data.tool_input ?? {}, objectInput = isObject(input) ? input : {};
  if (tool.length > 128) throw new InputTooLarge('tool_name', tool.length, 128);
  let mapped, goal, shell;
  if (tool === 'Bash' || (config.host === 'cursor' && tool === 'Shell')) {
    if (typeof objectInput.command !== 'string' || !objectInput.command) throw new Error('Missing Bash command evidence');
    if (config.host === 'cursor' && objectInput.working_directory !== undefined
        && (typeof objectInput.working_directory !== 'string' || !objectInput.working_directory || objectInput.working_directory.includes('\0'))) throw new Error('Invalid Shell working directory');
    const { cwd, other } = shellFolders(data, config);
    const { command } = objectInput;
    if (command.length > MAX_SHELL_COMMAND) throw new InputTooLarge('command', command.length, MAX_SHELL_COMMAND);
    shell = shellGoal(tool, command);
    goal = shell.declared_goal;
    mapped = classifyShell(objectInput.command, cwd);
    // A quoted command substitution can contain a heredoc even when the
    // outer tokenizer sees only one argument. Never repeat its body.
    const heredoc = command.includes('<<') && command.includes('\n') && (
      (mapped.summary.canonical_actions || [mapped.summary.canonical_action])
        .some(action => action.uncertainty_reasons?.includes('unsupported_heredoc'))
      || /\$\(|`|\b(?:sh|bash|dash|zsh)\s/.test(command)
    );
    if (heredoc) {
      for (const action of mapped.summary.canonical_actions || [mapped.summary.canonical_action]) {
        for (const field of ['executable', 'operation', 'raw_operation', 'remote', 'ref']) {
          if (action[field]?.includes('\n')) action[field] = 'sha256:' + sha256(action[field]);
        }
      }
      mapped.summary.tool_name = mapped.summary.canonical_action.executable;
    }
    const publication = !shell.command_form && collectGitPublication(command, cwd);
    if (publication) mapped.summary.git_publication = publication;
    Object.assign(mapped.summary, repositoryEvidence(command, cwd, hostCallId(data), other));
    Object.assign(mapped.summary, collectPackageEvidence(command, cwd, other));
    const project = other === cwd || sameProject(cwd, other) ? currentProject(cwd, config.projectRoot) : null;
    if (project) mapped.summary.project = project;
    // Keep the reference externality hints in addition to structural shell semantics.
    const external = genericContext(tool, input, config.captureToolInput);
    if (!isStdoutPrintf(objectInput.command) && (external.summary.destination_type || external.sensitive_data_categories?.length)) {
      if (shell.command_form) {
        external.summary.tool_input_summary = { command: contentSummary(command) };
      } else if (heredoc) {
        external.summary.tool_input_summary = { ...external.summary.tool_input_summary, command: contentSummary(command) };
      }
      mapped = { ...external, ...mapped, risk_score: Math.max(mapped.risk_score, external.risk_score), summary: { ...external.summary, ...mapped.summary } };
    }
  } else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch'].includes(tool)) {
    const file = objectInput.path || objectInput.file_path || objectInput.notebook_path || 'unknown';
    goal = checkedGoal(`${tool}: ${file}`);
    const lower = String(file).toLowerCase();
    const type = /\.env|secret|credential|private_key|id_rsa/.test(lower) ? ['security', 85, true]
      : /migration|schema|seed/.test(lower) ? ['migrate', 70, false]
        : /deploy|infra|terraform|kubernetes|k8s/.test(lower) ? ['deploy', 75, true]
          : /auth|login|oauth|jwt|token|password/.test(lower) ? ['security', 75, true] : ['other', 15, true];
    const toolInputSummary = tool === 'apply_patch' && config.captureToolInput !== 'full'
      ? contentSummary(input) : summarizeToolInput(input, config.captureToolInput);
    mapped = { action_type: type[0], risk_score: type[1], reversible: type[2], systems_touched: ['filesystem'], summary: { tool_input_summary: toolInputSummary } };
    const opened = config.projectRoot || data.cwd || process.cwd();
    const project = currentProject(path.dirname(path.resolve(data.cwd || opened, String(file))), opened);
    if (project) mapped.summary.project = project;
    if (tool === 'apply_patch') { mapped.action_type = 'review'; mapped.risk_score = 40; mapped.summary.classification_status = 'incomplete'; }
  } else {
    mapped = genericContext(tool, input, config.captureToolInput);
    // A Cursor MCP tool label does not identify its server or destination.
    if (config.host === 'cursor' && tool.startsWith('MCP:')) mapped.summary.mcp_server_status = 'unknown';
    // Generic goals always summarize content fields. Keep legacy string edits only for full capture.
    goal = `${tool}: ${canonicalJson(summarizeFields(input, config.captureToolInput !== 'full')).slice(0, 120)}`;
  }
  const { summary, reversible, ...fields } = mapped;
  const facts = extractCodingAgentFacts({ ...data, cwd: objectInput.workdir || objectInput.working_directory || data.cwd },
    config.projectRoot || data.cwd, { completeLists: Boolean(shell) });
  const signal = autonomySignal(data, config);
  const evidence = { ...summary, ...signal, coding_agent_facts: facts,
    runtime_adapter_id: config.runtimeId, runtime_family: 'tool_hook_runtime', adapter_mode: 'hook' };
  const leavesOut = /^(?:mcp__|MCP:)/.test(tool) && config.captureToolInput !== 'full';
  let input_summary = shell ? fitShellSummary(evidence, shell)
    : withPaymentCodes(leavesOut ? hiddenPaymentCodes(input, tool) : [], codes => JSON.stringify({ ...evidence, ...codes }));
  if (leavesOut) {
    if (isObject(input)) input_summary = withNestedFields(input_summary, nestedFields(input));
    input_summary = withPaymentLines(input_summary, input, tool);
  }
  const context = { ...fields, ...(typeof reversible === 'boolean' ? { reversible } : {}), agent_id: config.agentId, ...(config.agentName ? { agent_name: config.agentName } : {}), declared_goal: goal,
    runtime_session_id: deriveSessionId(data, config), tool_use_id: deriveToolUseId(data), tool_input_digest: toolInputDigest(tool, input),
    runtime_family: 'tool_hook_runtime', adapter_mode: 'hook', install_channel: config.installChannel, settings_scope: config.settingsScope,
    trusted_project_required: config.trustedProjectRequired === true, ...signal,
    ...(shell?.command_form ? { command_form: shell.command_form } : {}),
    input_summary };
  if (context.input_summary.length > 4000) throw new InputTooLarge('input_summary', context.input_summary.length, 4000);
  if (context.tool_use_id.length > 128) throw new InputTooLarge('tool_use_id', context.tool_use_id.length, 128);
  if (!safeId(context.tool_use_id)) throw new Error('Invalid tool use ID');
  if (data.business_authority_assertion !== undefined) {
    if (!isObject(data.business_authority_assertion)) throw new Error('Invalid business authority evidence');
    const bytes = Buffer.byteLength(canonicalJson(data.business_authority_assertion));
    if (bytes > 8192) throw new InputTooLarge('business_authority_assertion', bytes, 8192, 'bytes');
    context.business_authority_assertion = data.business_authority_assertion;
  }
  if (config.installCheck) context.health_check = true;
  return context;
}

function withoutScriptText(scripts) {
  return scripts.map(({ name, sha256, more, secret }) =>
    ({ name, sha256, ...(more && { more }), ...(secret && { cut: true, secret }) }));
}

// Script evidence yields space before any action does. Only try to shorten a
// summary here if the command itself fits (or is already marked incomplete).
function fitScripts(summary, reserve = 0) {
  const encode = () => JSON.stringify(summary);
  let result = encode();
  if (!summary.package_scripts || result.length + reserve <= 4000) return result;
  if (Array.isArray(summary.package_scripts)) {
    const scripts = withoutScriptText(summary.package_scripts);
    summary.package_scripts = scripts;
    result = encode();
    if (result.length + reserve <= 4000) return result;
    if (scripts.length > 1) {
      summary.package_scripts = [foldScripts(scripts)];
      result = encode();
      if (result.length + reserve <= 4000) return result;
    }
    summary.package_scripts = 'unknown';
    delete summary.package_root;
  }
  // At the exact boundary make room for the notice with a duplicate of a
  // top-level context field, never a classifier fact or Git commitment.
  if (encode().length + reserve > 4000) delete summary.runtime_permission_decision;
  return encode();
}

// Preserve the classifier's primary choice (including irreversible tie breaks).
// Budget the actual JSON, including escaping, array separators and metadata.
function fitShellSummary(summary, shell) {
  const facts = summary.coding_agent_facts;
  const domains = facts.egress_domains.sort();
  const paths = facts.write_paths.sort();
  facts.egress_domains = domains.slice(0, 32);
  facts.write_paths = paths.slice(0, 32);
  // Every canonical entry takes well over 100 code units. Avoid encoding
  // thousands of copies of the same cwd just to detect overflow.
  const { package_scripts, package_root, ...withoutScripts } = summary;
  const overflow = summary.canonical_actions?.length > 40 || JSON.stringify(withoutScripts).length > 4000;
  if (!overflow && !shell.command_form) return fitScripts(summary);
  if (overflow && Array.isArray(package_scripts)) summary.package_scripts = withoutScriptText(package_scripts);
  const actions = summary.canonical_actions || [summary.canonical_action];
  const primaryIndex = actions.indexOf(summary.canonical_action);
  const long = Boolean(shell.command_form);
  const compact = action => {
    const result = { ...action };
    for (const [key, value] of Object.entries(result)) {
      if (typeof value !== 'string') continue;
      if (long && key === 'executable' && !shell.declared_goal.toLowerCase().includes(value)
          && !/^(git|rm|curl|wget|kubectl|terraform|az|helm|pulumi|npm|rg|jq|sed|cat|echo|printf)$/.test(value)) {
        result[key] = 'shell';
      } else if (key === 'raw_operation' || (long && ['operation', 'remote', 'ref'].includes(key)
          && !shell.declared_goal.includes(value) && !/^(push|merge|reset|rebase|delete|apply|destroy|deploy)$/.test(value))) {
        result[key] = 'sha256:' + sha256(value);
      } else result[key] = value.slice(0, 200);
    }
    return result;
  };
  function commitList(key, list) {
    facts[key + '_total'] = list.length;
    facts[key + '_sha256'] = sha256(canonicalJson(list));
  }
  if (domains.length) commitList('egress_domains', domains);
  if (paths.length) commitList('write_paths', paths);
  // URL accepts arbitrarily long host-like strings. Do not let an invalid
  // name carry an unbounded argument through the destination fields.
  if (summary.endpoint_host?.length > 253) {
    summary.endpoint_host_sha256 = sha256(summary.endpoint_host);
    delete summary.endpoint_host;
    facts.unresolved_egress = true;
  }
  facts.egress_domains = facts.egress_domains.filter(domain => domain.length <= 253);
  if (facts.egress_domains.length < domains.length) facts.unresolved_egress = true;
  facts.write_paths = facts.write_paths.filter(path => path.length <= 200 && (!long || !/[\r\n]/.test(path)));
  if (facts.write_paths.length < paths.length) facts.opaque_dispatch = true;
  summary.canonical_action = compact(summary.canonical_action);
  summary.tool_name = summary.canonical_action.executable;
  if (long && summary.canonical_actions) {
    summary.canonical_actions_total = actions.length;
    summary.canonical_actions_sha256 = sha256(canonicalJson(actions));
  }
  if (!overflow) {
    if (summary.canonical_actions) summary.canonical_actions = actions.map(compact);
    const plain = { ...summary, package_scripts: undefined, package_root: undefined };
    if (JSON.stringify(plain).length <= 4000) return fitScripts(summary);
  }

  delete summary.tool_input_summary;
  delete summary.git_publication;
  Object.assign(summary, { canonical_actions: [], canonical_actions_total: actions.length,
    canonical_actions_sha256: summary.canonical_actions_sha256 || sha256(canonicalJson(actions)),
    canonical_actions_truncated: true, classification_status: 'incomplete' });

  // Paths yield space to segments first. Once the segment count is fixed,
  // use spare space for paths so a small list need not become opaque.
  const candidates = facts.write_paths;
  const opaque = facts.opaque_dispatch;
  facts.write_paths = [];
  if (candidates.length) facts.opaque_dispatch = true;
  function fitPaths(target) {
    if (!candidates.length) return JSON.stringify(target);
    facts.write_paths = candidates;
    if (!opaque) delete facts.opaque_dispatch;
    while (facts.write_paths.length && JSON.stringify(target).length > 4000) {
      facts.write_paths.pop();
      facts.opaque_dispatch = true;
    }
    return JSON.stringify(target);
  }
  const primarySize = JSON.stringify(compact(actions[primaryIndex])).length;
  let available = 4000 - fitScripts(summary, primarySize).length;
  const keep = action => {
    const item = compact(action);
    const cost = JSON.stringify(item).length + Number(summary.canonical_actions.length > 0);
    if (cost > available) return false;
    summary.canonical_actions.push(item);
    available -= cost;
    return true;
  };
  if (!keep(actions[primaryIndex])) {
    const { endpoint_host, endpoint_host_sha256, destination_type, destination_visibility, persists_remote, payload_class } = summary;
    const executable = summary.canonical_action.executable.slice(0, 64);
    const first = { executable, tool_category: summary.tool_category };
    const minimal = { package_scripts: summary.package_scripts, package_root: summary.package_root, endpoint_host, endpoint_host_sha256, destination_type, destination_visibility, persists_remote, payload_class,
      coding_agent_facts: facts, classification_status: 'incomplete', canonical_actions_total: actions.length,
      canonical_actions_truncated: true, canonical_actions_sha256: summary.canonical_actions_sha256 };
    const withPrimary = { ...minimal, tool_name: executable, tool_category: first.tool_category,
      classification_source: summary.classification_source, canonical_action: first, canonical_actions: [first],
      compound_command_commitment: summary.compound_command_commitment, action_fingerprint: summary.action_fingerprint };
    const serialized = fitPaths(withPrimary);
    if (serialized.length <= 4000) return serialized;
    // 32 maximal DNS names alone can exceed the entire wire budget.
    while (facts.egress_domains.length && JSON.stringify(minimal).length > 4000) {
      facts.unresolved_egress = true;
      facts.egress_domains.pop();
    }
    return fitScripts(minimal);
  }
  for (let i = 0; i < actions.length && available > 0; i++) {
    if (i !== primaryIndex && !keep(actions[i])) break;
  }
  return fitPaths(summary);
}
