import { jsonSnapshot } from './contract.mjs';
import { buildPlan, checkedPlan, evaluateLookup, exactKeys, open, parseUniqueJson, planSnapshot } from './custom-target-engine.mjs';

export function compileTarget(jsonText) {
  return planSnapshot(buildPlan(parseUniqueJson(jsonText, 32768)));
}

const sampleKeys = ['operationId', 'actionId', 'args', 'dispatchMs', 'reportedEndMs',
  'studioDeadlineMs', 'scanStartMs', 'observedMs', 'http'];

export function previewTarget(plan, sample) {
  let spec;
  try { spec = checkedPlan(plan).spec; }
  catch { return open('unconfirmed', 'invalid_plan'); }
  let data;
  try { data = jsonSnapshot(sample, 8 * 1024 * 1024); }
  catch { return open('unconfirmed', 'invalid_sample'); }
  if (!exactKeys(data, sampleKeys)) return open('unconfirmed', 'invalid_sample');
  const { facts, ...result } = evaluateLookup(spec, data);
  return result;
}
