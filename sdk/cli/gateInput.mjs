const fields = ['action_id', 'target', 'action_types', 'values', 'operation', 'system', 'allow_without_person'];
export const gateText = (s, max) => typeof s === 'string' && s.length <= max && !!s.trim() && !/[\0\uD800-\uDFFF]/u.test(s);
export const gateTypes = types => Array.isArray(types) && types.length > 0 && types.length <= 20 && types.every(t => gateText(t, 128));

export function validGateInput(body) {
  return body != null && Object.keys(body).every(k => fields.includes(k))
    && gateText(body.action_id, 128) && gateText(body.target, 1024) && gateTypes(body.action_types)
    && (body.values === undefined || (Array.isArray(body.values) && body.values.length <= 20 && body.values.every(v => gateText(v, 256))))
    && (body.operation === undefined || gateText(body.operation, 200))
    && (body.system === undefined || gateText(body.system, 200))
    && (body.allow_without_person === undefined || typeof body.allow_without_person === 'boolean');
}
