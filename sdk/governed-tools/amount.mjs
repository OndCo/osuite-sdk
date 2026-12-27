export const NATIVE_AMOUNT_SCHEMA = 'osuite.native_amount.v1';
const reserved = new Set(['__proto__', 'constructor', 'prototype']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validNativePath(path) {
  return Array.isArray(path) && path.length > 0 && path.length <= 8
    && path.every(key => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) && !reserved.has(key));
}

// Currencies with a hundred minor units, and those that have none.
const CENTS = new Set(['AED', 'AUD', 'BRL', 'CAD', 'CHF', 'CNY', 'COP', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD', 'IDR', 'ILS', 'INR', 'MOP', 'MXN',
  'MYR', 'NOK', 'NZD', 'PEN', 'PHP', 'PLN', 'SAR', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'USD', 'ZAR']);
const WHOLE = new Set(['CLP', 'JPY', 'KRW', 'VND']);
export const CURRENCIES = [...new Set(['USD', ...CENTS, ...WHOLE])];
export const knownCurrency = value => typeof value === 'string' && (CENTS.has(value) || WHOLE.has(value));

export const minorUnits = currency => (WHOLE.has(currency) ? 1 : 100);

export function validAmountMapping(mapping) {
  return isObject(mapping) && Object.keys(mapping).length === 3
    && knownCurrency(mapping.currency) && mapping.unit === 'minor'
    && validNativePath(mapping.path);
}

export const validUsdMapping = mapping => validAmountMapping(mapping) && mapping.currency === 'USD';

export function minorToMajor(value, currency) {
  // At this bound the major-unit number still distinguishes adjacent cents.
  return Number.isSafeInteger(value) && value > 0 && value <= 10 ** 15 ? value / minorUnits(currency) : null;
}

export const usdMinorToMajor = value => minorToMajor(value, 'USD');

// The fields that also name the amount or its currency must say the same.
export function agreesWithAmount(value, minor, currency) {
  if (!isObject(value)) return true;
  return [['currency', currency], ['amount_cents', WHOLE.has(currency) ? undefined : minor],
    ['amount_usd', currency !== 'USD' ? undefined : minor === 0 ? 0 : usdMinorToMajor(minor)]]
    .every(([key, expected]) => !Object.hasOwn(value, key) || value[key] === expected);
}

const mappingHint = "Configure the SDK tool binding with amount: { currency: 'USD', unit: 'minor', path: ['amount_cents'] }, using the path in your native arguments and the currency of the rule.";
const keyHint = "Set businessKey: { path: ['request_id'] } in the SDK binding. Use the same stable business identifier for every related payment and match the final path segment to the policy's aggregate.key.";
const issues = Object.freeze({
  NATIVE_AMOUNT_REQUIRED: ['The applicable amount rule requires a signed amount in its currency.', mappingHint],
  NATIVE_AMOUNT_UNSUPPORTED: ['The native amount mapping is unsupported.', mappingHint],
  NATIVE_AMOUNT_UNSIGNED: ['The native amount evidence has no verified agent signature.', 'Connect the SDK with signatureMode set to required and register its signing public key for this agent in Studio.'],
  NATIVE_AMOUNT_INVALID: ['The native amount evidence is invalid.', 'Use a positive integer in minor units, such as cents, at the configured native argument path. Check the tool binding and signing SDK version.'],
  NATIVE_AMOUNT_CONFLICT: ['Native amount representations disagree.', 'Use one source of the amount. If supplied, currency, amount_cents, and amount_usd must agree with the mapped amount.'],
  NATIVE_AMOUNT_KEY_REQUIRED: ['The cumulative amount rule requires a matching signed business key.', keyHint],
  NATIVE_AMOUNT_KEY_INVALID: ['The native business key mapping or value is invalid.', keyHint],
  NATIVE_AMOUNT_LEDGER_UNAVAILABLE: ['The cumulative amount ledger is unavailable.', 'Use the direct PostgreSQL driver (DASHCLAW_DB_DRIVER=postgres) and run the current Studio schema migration. Retry the same operation after Studio is healthy.'],
});

export function nativeAmountIssue(code) {
  if (typeof code !== 'string' || !Object.hasOwn(issues, code)) return null;
  const [reason, configuration_hint] = issues[code];
  return { code, reason, configuration_hint };
}

// A summary can help a reviewer, but none of its fields can supply native evidence.
export function displaysAmount(summary) {
  return isObject(summary) && ['amount', 'amount_minor', 'amount_cents', 'amount_usd']
    .some(key => Object.hasOwn(summary, key) && summary[key] != null);
}

// For a policy preview with no native arguments, put the supplied example
// only at the actual mapping path. Never invent a business key or an amount.
export function previewArguments(mapping, request) {
  if (request.amount_minor == null) return {};
  const path = validAmountMapping(mapping) ? mapping.path : ['amount_minor'];
  const args = path.reduceRight((value, key) => ({ [key]: value }), request.amount_minor);
  if (request.currency != null) args.currency = request.currency;
  return args;
}
