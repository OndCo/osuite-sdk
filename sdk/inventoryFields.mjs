export const holders = ['agent', 'gate', 'person'];
export const sourceKinds = ['idp', 'device', 'ci', 'saas'];
export const keyKinds = ['service_account', 'oauth_client', 'device_key', 'ci_identity', 'api_token'];
export const statuses = ['active', 'revoked', 'suspended'];

export function validIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\p{Cc}\p{Cs}]/u.test(value);
}

export function validReaches(values) {
  if (!Array.isArray(values) || !values.length || values.length > 50) return false;
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== 'string' || /\p{Cs}/u.test(value) || value.includes('\0')) return false;
    const slash = value.indexOf('/');
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slash < 0 ? value : value.slice(0, slash))) return false;
    if (slash >= 0 && (value.length - slash > 81 || !value.slice(slash + 1).trim())) return false;
    seen.add(value.toLowerCase());
  }
  return seen.size === values.length;
}
