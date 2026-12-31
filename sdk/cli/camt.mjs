import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { sha256 } from '../runtime/protocol.mjs';
import { usage } from './errors.mjs';
import { formatUnits, minorUnits } from './refundInput.mjs';

export const maxBytes = 50 * 1024 * 1024;

// ISO 4217 minor units. Omit instruments without a defined decimal scale.
const scales = new Map();
for (const [digits, codes] of [
  [0, 'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'],
  [2, 'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD CDF CHE CHF CHW ' +
    'CNY COP COU CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HRK HTG HUF ' +
    'IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV ' +
    'MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP ' +
    'STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UYU UZS VED VES WST XCD XCG YER ZAR ZMW ZWG'],
  [3, 'BHD IQD JOD KWD LYD OMR TND'],
  [4, 'CLF UYW'],
]) for (const code of codes.split(' ')) scales.set(code, digits);

export const currencyCode = value => /^[a-zA-Z]{3}$/.test(value) && scales.has(value.toUpperCase()) ? value.toUpperCase() : null;
export const amountOf = (value, currency) => minorUnits(value, scales.get(currency));
export const display = r => formatUnits(r.amount, scales.get(r.currency));
export const accountKey = value => value?.replaceAll(' ', '').toUpperCase() || null;
export const validDay = day => /^[0-9]{4}-\d\d-\d\d$/.test(day) && !day.startsWith('0000') &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;

function requireValid(ok, message = 'Check the XML structure.') {
  if (!ok) throw usage(message);
}

const entities = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
const illegal = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff\ud800-\udfff]/u;
function decode(text) {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:(\w+|#\d+|#x[\da-fA-F]+);)?/g, (_, name) => {
    if (entities.has(name)) return entities.get(name);
    requireValid(name?.startsWith('#'), 'Check the XML character reference.');
    const n = name[1] === 'x' ? Number('0' + name.slice(1)) : Number(name.slice(1));
    requireValid(n <= 0x10ffff && !illegal.test(String.fromCodePoint(n)));
    return String.fromCodePoint(n);
  });
}

// Scan contiguously. Only retain the current entry and its statement header.
// Closing tags must match the original qualified name, even for namespace aliases.
function parseXml(xml, start, finish) {
  const stack = [];
  const name = /([\p{L}_][\p{L}\p{N}_.-]*:)?([\p{L}_][\p{L}\p{N}_.-]*)/uy;
  const attr = /[ \r\n\t]+((?:[\p{L}_][\p{L}\p{N}_.-]*:)?[\p{L}_][\p{L}\p{N}_.-]*)[ \r\n\t]*=[ \r\n\t]*("[^"<]*"|'[^'<]*')/uy;
  const end = /[ \r\n\t]*(\/?)>/y;
  const declaration = /^<\?xml\s+version\s*=\s*(['"])1\.0\1(?:\s+encoding\s*=\s*(['"])[Uu][Tt][Ff]-8\2)?(?:\s+standalone\s*=\s*(['"])(?:yes|no)\3)?\s*\?>/;
  let pos = declaration.exec(xml)?.[0].length ?? 0, namespace;
  requireValid(pos || !xml.startsWith('<?xml'), 'Use UTF-8 XML.');
  function take(pattern) {
    pattern.lastIndex = pos;
    const match = pattern.exec(xml);
    if (match) pos = pattern.lastIndex;
    return match;
  }
  function close() {
    const node = stack.pop(), parent = stack.at(-1);
    if (!node.skip && !finish(node, parent) && parent) parent.children.push(node);
  }
  while (pos < xml.length) {
    const parent = stack.at(-1);
    if (xml[pos] !== '<') {
      let next = xml.indexOf('<', pos);
      if (next < 0) next = xml.length;
      const raw = xml.slice(pos, next);
      requireValid(!illegal.test(raw) && !raw.includes(']]>'));
      if (parent) parent.text += decode(raw);
      else requireValid(!/[^\t\n\r ]/.test(raw));
      pos = next;
      continue;
    }
    if (xml.startsWith('<!--', pos) || xml.startsWith('<![CDATA[', pos)) {
      const comment = xml[pos + 2] === '-';
      const next = xml.indexOf(comment ? '--' : ']]>', pos + (comment ? 4 : 9));
      requireValid(next >= 0 && xml[next + 2] === '>' && (comment || parent));
      const raw = xml.slice(pos + (comment ? 4 : 9), next);
      requireValid(!illegal.test(raw));
      if (!comment) parent.text += raw;
      pos = next + 3;
      continue;
    }
    pos++;
    const closing = xml[pos] === '/';
    if (closing) pos++;
    const tag = take(name);
    requireValid(tag);
    if (closing) {
      requireValid(parent?.tag === tag[0] && take(end)?.[1] === '');
      close();
      continue;
    }
    requireValid(stack.length < 64 && (parent || !namespace));
    const node = { tag: tag[0], name: tag[2], text: '', children: [], ns: parent?.ns, ccy: null };
    node.skip = parent?.skip || node.name === 'SplmtryData';
    if (!node.skip) start(node, parent);
    let attrs;
    for (let a; (a = take(attr));) {
      const key = a[1], value = decode(a[2].slice(1, -1));
      attrs ??= new Set();
      requireValid(!attrs.has(key) && !illegal.test(value));
      attrs.add(key);
      if (key === 'Ccy') node.ccy = value;
      if (key === 'xmlns' || key.startsWith('xmlns:')) {
        if (node.ns === parent?.ns) node.ns = new Map(parent?.ns);
        node.ns.set(key === 'xmlns' ? '' : key.slice(6) + ':', value);
      }
    }
    if (attrs) {
      const expanded = new Set();
      for (const key of attrs) {
        const [prefix, local] = key.split(':');
        if (!local || prefix === 'xmlns' || prefix === 'xml') continue;
        const ns = node.ns?.get(prefix + ':');
        const full = ns + ' ' + local;
        requireValid(ns && !expanded.has(full));
        expanded.add(full);
      }
    }
    const uri = node.ns?.get(tag[1] ?? '');
    if (!parent) {
      requireValid(node.name === 'Document' && /^urn:iso:std:iso:20022:tech:xsd:camt\.053\.001\.(?:0[2-9]|[1-9]\d+)$/.test(uri),
        'Use a camt.053 statement from version 02 or later.');
      namespace = uri;
    }
    requireValid(parent?.skip ? !tag[1] || uri || tag[1] === 'xml:' : uri === namespace);
    const terminator = take(end);
    requireValid(terminator);
    stack.push(node);
    if (terminator[1]) close();
  }
  requireValid(namespace && !stack.length);
}

const all = (node, name) => node?.children.filter(child => child.name === name) ?? [];
function get(node, ...path) {
  for (const name of path) {
    const found = all(node, name);
    requireValid(found.length <= 1);
    node = found[0];
  }
  return node;
}

function value(node, ...path) {
  const leaf = get(node, ...path);
  requireValid(!leaf?.children.length);
  return leaf?.text.trim() || null;
}

const timeOfDay = /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?$/;
function day(node, date, timestamp) {
  const plain = get(node, date), time = get(node, timestamp);
  const raw = value(plain || time);
  requireValid(!!plain !== !!time && validDay(raw?.slice(0, 10)) &&
    (plain ? raw.length === 10 : timeOfDay.test(raw.slice(10))),
    'Check the date.');
  return raw.slice(0, 10);
}

function account(node) {
  const id = get(node, 'Id');
  const iban = value(id, 'IBAN'), other = value(id, 'Othr', 'Id');
  requireValid(!iban || !other);
  return accountKey(iban || other);
}

function money(node, allowZero = false) {
  const currency = currencyCode(node?.ccy);
  requireValid(currency, 'Check the currency.');
  const amount = amountOf(value(node), currency);
  requireValid(amount || (allowZero && amount === 0n), 'Check the amount and its decimal places.');
  return { currency, amount };
}

function isFee(node) {
  const domain = get(node, 'BkTxCd', 'Domn');
  return [value(domain, 'Cd'), value(domain, 'Fmly', 'Cd'), value(domain, 'Fmly', 'SubFmlyCd')]
    .some(code => ['ACMT', 'CHRG', 'FEES'].includes(code));
}

function reference(node) {
  const ref = value(node, 'AcctSvcrRef');
  return ref === 'NOTPROVIDED' ? null : ref;
}

function charges(node) {
  return all(node, 'Chrgs').flatMap(c => {
    const total = get(c, 'TtlChrgsAndTaxAmt');
    const parts = [...all(c, 'Amt'), ...all(c, 'Rcrd').map(r => get(r, 'Amt'))].map(a => money(a, true));
    return total ? [money(total, true)] : parts;
  });
}

function amountDetails(node) {
  const details = get(node, 'AmtDtls');
  if (!details) return [];
  return ['TxAmt', 'InstdAmt'].map(k => get(details, k)).filter(Boolean).map(part => money(get(part, 'Amt')));
}

function returnMarker(node) {
  const reversal = get(node, 'RvslInd'), flag = value(reversal);
  requireValid(!reversal || ['true', 'false', '1', '0'].includes(flag), 'Check the reversal flag.');
  return flag === 'true' || flag === '1' || !!get(node, 'RtrInf');
}

function detail(tx) {
  const refs = get(tx, 'Refs'), rem = get(tx, 'RmtInf');
  const id = value(refs, 'EndToEndId');
  const amounts = amountDetails(tx), direct = get(tx, 'Amt');
  if (direct) amounts.unshift(money(direct));
  const direction = value(tx, 'CdtDbtInd');
  if (get(tx, 'CdtDbtInd')) requireValid(['DBIT', 'CRDT'].includes(direction), 'Check the transaction direction.');
  const notes = [...all(rem, 'Ustrd').map(n => value(n)), ...all(rem, 'Strd').map(n => value(n, 'CdtrRefInf', 'Ref'))];
  return { end_to_end_id: id === 'NOTPROVIDED' ? null : id, bank_reference: reference(refs),
    account: account(get(tx, 'RltdPties', 'CdtrAcct')), notes: notes.filter(Boolean), amounts, charges: charges(tx),
    direction, returned: returnMarker(tx), fee: isFee(tx) };
}

function entry(node, details, page) {
  const total = money(get(node, 'Amt'));
  const direction = value(node, 'CdtDbtInd');
  requireValid(['DBIT', 'CRDT'].includes(direction), 'Check the debit or credit indicator.');
  const sts = get(node, 'Sts');
  requireValid(!sts?.children.length || (!sts.text.trim() && sts.children.length === 1));
  const status = sts?.children.length ? value(sts, 'Cd') : value(sts);
  const date = get(node, 'BookgDt');
  const booked = date ? day(date, 'Dt', 'DtTm') : null;
  if (get(node, 'ValDt')) day(get(node, 'ValDt'), 'Dt', 'DtTm');
  const ref = reference(node);
  const returned = returnMarker(node), fee = isFee(node);
  if (status === 'BOOK') {
    const net = page.totals.get(total.currency) ?? 0n;
    page.totals.set(total.currency, net + (direction === 'DBIT' ? -total.amount : total.amount));
  }
  const single = details.length === 1 ? details[0] : null;
  const extra = charges(node), amounts = amountDetails(node);
  if (single) single.amounts.push(...amounts);
  for (const tx of details) {
    tx.money = tx.amounts.find(a => a.currency === total.currency);
  }
  const declared = all(node, 'NtryDtls').reduce((n, part) => {
    const count = value(part, 'Btch', 'NbOfTxs');
    requireValid(!count || /^\d{1,15}$/.test(count), 'Check the batch count.');
    return n + Number(count);
  }, 0);
  let batch = declared > 1 && declared !== details.length, charge;
  if (details.length > 1) {
    // A netted entry can hold both directions. Its details do not add up to the booked amount.
    batch ||= details.some(t => t.direction && t.direction !== direction);
    batch ||= details.some(t => !t.money) || details.reduce((n, t) => n + t.money.amount, 0n) !== total.amount;
  } else if (single?.money && single.money.amount !== total.amount) {
    const difference = total.amount - single.money.amount;
    const matches = list => list.reduce((n, a) => a.currency === total.currency ? n + a.amount : n, 0n) === difference;
    if (difference > 0n && (matches(single.charges) || matches(extra))) charge = display({ ...total, amount: difference });
    else batch = true;
  }
  if (status === 'INFO') return [];
  const credit = direction === 'CRDT';
  const ids = batch && new Set(details.map(t => t.end_to_end_id).filter(Boolean));
  const parts = batch || !details.length ? [detail(null)] : details;
  return parts.map(tx => ({
    bank: { end_to_end_id: tx.end_to_end_id ?? single?.end_to_end_id ?? null,
      bank_reference: tx.bank_reference ?? ref, ...(tx.money ?? total), account: tx.account, booked, status,
      ...(!batch && charge && { charges: charge, booked_amount: display(total), booked_currency: total.currency }) },
    // Count each currency once even if both instructed and transaction amounts show it.
    fx: tx.amounts.filter((a, i, list) => a.currency !== total.currency && list.findIndex(b => b.currency === a.currency) === i),
    bookedTime: value(date, 'DtTm'), notes: tx.notes, fee: fee || tx.fee, credit, batch: ids, empty: !details.length,
    returned: credit && (returned || tx.returned || (batch && details.some(t => t.returned))),
  }));
}

export const shift = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

function header(stmt, page, pagination, groups) {
  const owner = account(get(stmt, 'Acct')), period = get(stmt, 'FrToDt');
  requireValid(owner, 'Check the statement account.');
  if (period) {
    page.from = day(period, 'FrDt', 'FrDtTm');
    page.to = day(period, 'ToDt', 'ToDtTm');
    page.fromTime = value(period, 'FrDtTm');
    page.toTime = value(period, 'ToDtTm');
    requireValid(page.from <= page.to, 'Check the statement period.');
  }
  for (const bal of all(stmt, 'Bal')) {
    const type = value(bal, 'Tp', 'CdOrPrtry', 'Cd');
    const { currency, amount } = money(get(bal, 'Amt'), true), direction = value(bal, 'CdtDbtInd');
    requireValid(['DBIT', 'CRDT'].includes(direction), 'Check the balance direction.');
    const date = day(get(bal, 'Dt'), 'Dt', 'DtTm');
    // Some banks list one pair of balances for each day.
    const listed = page[type]?.date;
    if (['OPBD', 'PRCD', 'CLBD'].includes(type) && (!listed || (type === 'CLBD' ? date > listed : date < listed))) {
      page[type] = { currency, amount: direction === 'DBIT' ? -amount : amount, date: type === 'PRCD' ? shift(date, 1) : date };
    }
  }
  const markers = [get(stmt, 'StmtPgntn'), get(stmt, 'MsgPgntn'), pagination].filter(Boolean);
  const id = markers.length ? JSON.stringify([owner, value(stmt, 'Id')]) : page;
  for (const pg of markers) {
    const n = value(pg, 'PgNb'), last = value(pg, 'LastPgInd');
    requireValid(/^\d{1,5}$/.test(n) && Number(n) && ['true', 'false', '1', '0'].includes(last), 'Check the page number and last page flag.');
    const final = last === 'true' || last === '1';
    requireValid(pg === markers[0] || (page.number === Number(n) && page.last === final), 'Check the conflicting page markers.');
    page.number = Number(n);
    page.last = final;
  }
  if (!groups.has(id)) groups.set(id, { owner, pages: [] });
  groups.get(id).pages.push(page);
}

function assemble({ owner, pages }, transactions, studio) {
  pages.sort((a, b) => a.number - b.number);
  const first = pages[0], last = pages.at(-1);
  const opening = pages.find(p => p.OPBD)?.OPBD ?? pages.find(p => p.PRCD)?.PRCD;
  const closing = pages.findLast(p => p.CLBD)?.CLBD;
  const from = pages.find(p => p.from)?.from ?? opening?.date, to = pages.findLast(p => p.to)?.to ?? closing?.date;
  const summary = { file: first.file, sha256: first.sha256, account: owner.slice(-4), from, to, records: 0, balance: 'not_shown' };
  if (studio) {
    summary.owner = owner;
    summary.fromTime = pages.find(p => p.from)?.fromTime;
    summary.toTime = pages.findLast(p => p.to)?.toTime;
  }
  const statement = { owner, summary };
  let net = 0n;
  for (const [i, page] of pages.entries()) {
    const where = JSON.stringify(page.file) + ', record ' + page.index + '. ';
    if (studio) summary.incomplete ||= page.number !== i + 1 || page.last !== (page === last);
    else {
      requireValid(page.number === i + 1, where + 'Expected statement page ' + (i + 1) + '. Check for missing or duplicate pages.');
      requireValid(page.last === (page === last), where + (page.last ? 'Pages follow the last page.' : 'The next statement page is missing.'));
    }
    summary.records += page.records;
    for (const tx of page.entries) {
      tx.statement = statement;
      transactions.push(tx);
    }
    if (opening && closing) for (const [currency, amount] of page.totals) {
      requireValid(currency === opening.currency, where + 'Check the booked currency against the balance.');
      net += amount;
    }
  }
  const where = JSON.stringify(first.file) + ', record ' + first.index + '. ';
  requireValid(validDay(from) && validDay(to) && from <= to, where + 'Include a statement period or dated opening and closing balances.');
  if (pages.length > 1) summary.pages = pages.map(({ file, sha256 }) => ({ file, sha256 }));
  if (opening && closing) {
    requireValid(opening.currency === closing.currency, where + 'Check the balance currencies.');
    const delta = opening.amount + net - closing.amount;
    summary.balance = delta ? 'differs' : 'matches';
    if (delta) {
      const magnitude = display({ amount: delta < 0n ? -delta : delta, currency: opening.currency });
      summary.difference = (delta < 0n ? '-' : '+') + magnitude + ' ' + opening.currency;
    }
  }
  return summary;
}

export function readStatements(paths, studio = false) {
  const groups = new Map(), transactions = [], digests = new Set();
  let count = 0;
  for (const path of paths) {
    const file = basename(path);
    let index = 0;
    try {
      requireValid(extname(path).toLowerCase() === '.xml', 'Choose an XML statement with the .xml extension.');
      const stat = statSync(path);
      requireValid(stat.isFile() && stat.size <= maxBytes, 'Choose a regular file of at most 50 MB.');
      const bytes = readFileSync(path);
      requireValid(bytes.length === stat.size, 'Read the complete file.');
      const digest = sha256(bytes);
      let xml;
      try { xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch {
        // Locate the failing record without accepting replacement characters.
        const prefix = bytes.toString('utf8').split('\ufffd', 1)[0];
        index = prefix.match(/<(?:[\w.-]+:)?Ntry(?=[\s/>])/g)?.length ?? 0;
        throw usage('Use UTF-8 XML.');
      }
      let current, details, pagination, found = false;
      parseXml(xml, (node, parent) => {
        if (node.name === 'Ntry') {
          index++;
          requireValid(parent?.name === 'Stmt');
          details = [];
        }
        if (node.name === 'NtryDtls') requireValid(parent?.name === 'Ntry');
        if (node.name === 'TxDtls') requireValid(details && parent?.name === 'NtryDtls');
        if (node.name === 'Stmt') {
          requireValid(parent?.name === 'BkToCstmrStmt');
          current = { file, sha256: digest, index: index + 1, entries: [], totals: new Map(), records: 0, number: 1, last: true };
        }
        if (node.name === 'BkToCstmrStmt') requireValid(parent?.name === 'Document');
      }, (node, parent) => {
        if (node.name === 'CreDtTm') {
          const raw = value(node);
          requireValid(validDay(raw?.slice(0, 10)) && timeOfDay.test(raw.slice(10)), 'Check the creation date.');
        }
        if (node.name === 'TxDtls') {
          details.push(detail(node));
          requireValid(count + details.length <= 200_000, 'Use at most 200,000 statement records.');
          return true;
        }
        if (node.name === 'Ntry') {
          count += details.length || 1;
          requireValid(count <= 200_000, 'Use at most 200,000 statement records.');
          current.records += details.length || 1;
          for (const part of entry(node, details, current)) current.entries.push(part);
          details = null;
          return true;
        }
        if (node.name === 'Stmt') {
          if (!digests.has(digest)) header(node, current, pagination, groups);
          current = null;
          found = true;
          return true;
        }
        if (node.name === 'GrpHdr' && parent.name === 'BkToCstmrStmt') pagination = get(node, 'MsgPgntn');
        if (parent && ['Document', 'BkToCstmrStmt', 'Stmt'].includes(parent.name)) {
          return parent.name !== 'Stmt' || !['FrToDt', 'Acct', 'Id', 'Bal', 'StmtPgntn', 'MsgPgntn'].includes(node.name);
        }
      });
      requireValid(found, 'Include at least one statement.');
      digests.add(digest);
    } catch (error) {
      const reason = error.code === 'USAGE' ? error.message : 'Choose a readable UTF-8 statement of at most 50 MB.';
      throw usage(JSON.stringify(file) + ', record ' + (index || 1) + '. ' + reason);
    }
  }
  return { statements: Array.from(groups.values(), group => assemble(group, transactions, studio)), transactions };
}
