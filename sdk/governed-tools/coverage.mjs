import { createApiClient, safeId } from '../runtime/protocol.mjs';
import { exactFields } from './dsse.mjs';

const endpoint = '/api/delegations/coverage';
const id = value => safeId(value) && value.length <= 128;
const validVersion = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const validEntry = entry => exactFields(entry, ['entryId', 'kind', 'tool'])
  && id(entry.entryId) && ['hook', 'agent', 'workflow'].includes(entry.kind) && id(entry.tool);

export function validRegistration(input) {
  if (validEntry(input)) return true; // Inventory only, never treated as controlled.
  if (!exactFields(input, ['entryId', 'kind', 'tool', 'control'])) return false;
  const { control, ...entry } = input;
  return validEntry(entry) && exactFields(control, ['approvalSource', 'agentId', 'resourceId', 'version'])
    && [control.approvalSource, control.agentId, control.resourceId].every(id) && validVersion(control.version);
}

export function validCoverageBinding(value) {
  return exactFields(value, ['entryId', 'approvalSource', 'version'])
    && id(value.entryId) && id(value.approvalSource) && validVersion(value.version);
}

async function request(config, registration) {
  const api = createApiClient({ baseUrl: config.baseUrl, apiKey: config.apiKey }, { maxResponseBytes: 1048576 });
  const path = config.orgId ? endpoint + '?orgId=' + encodeURIComponent(config.orgId) : endpoint;
  const result = await api.request(registration ? 'POST' : 'GET', path, registration);
  if (!result.ok || result.body?.schema !== 'osuite.revocation_coverage.v1'
      || typeof result.body.ok !== 'boolean' || !Array.isArray(result.body.entries) || !Array.isArray(result.body.alarms)
      || !result.body.entries.every(row => row && validEntry({ entryId: row.entryId, kind: row.kind, tool: row.tool })
        && (typeof row.reason === 'string' || (row.reason === null && validVersion(row.version)
          && row.revocationScope === 'grant_and_all_hops' && row.disconnectPolicy === 'block'
          && Number.isFinite(Date.parse(row.lastSync)) && Number.isInteger(row.revokedApprovals))))) {
    throw new Error(`Revocation coverage unavailable (HTTP ${result.status})`);
  }
  return result.body;
}

export async function registerRevocationEntry(config, registration) {
  if (!validRegistration(registration)) throw new TypeError('Invalid revocation entry');
  return request(config, registration);
}

export async function checkRevocationCoverage(config, expected = []) {
  if (!Array.isArray(expected) || !expected.every(validEntry)) throw new TypeError('Invalid tool inventory');
  const report = await request(config);
  for (const { entryId, kind, tool } of expected) {
    if (!report.entries.some(row => row.entryId === entryId && row.kind === kind && row.tool === tool)) {
      report.alarms.push({ entryId, kind, tool, reason: 'missing_entry' });
    }
  }
  return { ...report, ok: report.ok === true && report.entries.length > 0 && report.entries.every(row => !row.reason) && !report.alarms.length };
}
