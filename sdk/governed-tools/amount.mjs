import { isObject } from '../runtime/protocol.mjs';

export const NATIVE_AMOUNT_SCHEMA = 'osuite.native_amount.v1';
const reserved = new Set(['__proto__', 'constructor', 'prototype']);

export function validUsdMapping(mapping) {
  return isObject(mapping) && Object.keys(mapping).length === 3
    && mapping.currency === 'USD' && mapping.unit === 'minor'
    && Array.isArray(mapping.path) && mapping.path.length > 0 && mapping.path.length <= 8
    && mapping.path.every(key => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) && !reserved.has(key));
}

export function usdMinorToMajor(value) {
  // At this bound the major-unit number still distinguishes adjacent cents.
  return Number.isSafeInteger(value) && value > 0 && value <= 10 ** 15 ? value / 100 : null;
}

export function agreesWithUsdAmount(value, minor) {
  if (!isObject(value)) return true;
  return [['currency', 'USD'], ['amount_cents', minor], ['amount_usd', usdMinorToMajor(minor)]]
    .every(([key, expected]) => !Object.hasOwn(value, key) || value[key] === expected);
}
