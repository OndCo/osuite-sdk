// Shared wire grammar. Only a complete package operand can become detail.
export const validServerName = name => typeof name === 'string' && /^[\p{L}\p{N}_.: -]{1,256}$/u.test(name)
  && name.trim() === name;

export function packagePin(spec, launcher) {
  if (typeof spec !== 'string' || spec.length > 384) return null;
  if (launcher !== 'docker' && launcher !== 'podman') {
    const pkg = spec.match(/^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(latest|\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?))?$/);
    if (pkg && !(launcher === 'uvx' && pkg[1].includes('/'))) {
      return pkg[2] && pkg[2] !== 'latest' ? 'exact_version' : 'floating';
    }
  }
  if (launcher === 'npx' || launcher === 'uvx') return null;
  const image = spec.match(/^(?:[a-z0-9][a-z0-9.-]*:\d{1,5}\/)?(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*(?::[\w][\w.-]{0,127})?(@sha256:[a-f0-9]{64})?$/);
  return image ? (image[1] ? 'digest' : 'floating') : null;
}

export function validOrigin(origin) {
  if (typeof origin !== 'string' || origin.length > 320 || !/^(?:https?|wss?):\/\/[a-z0-9.:[\]_-]+$/.test(origin)) return false;
  try { return new URL(origin).origin === origin; } catch { return false; }
}

// Compare authenticated reports only. Keep the complete ordered authority
// and unknown extension fields, including all other candidates' diagnostics.
export function approvalRolloutReport(report) {
  if (report?.schema_version !== 'osuite.rule_rollout_evaluation.v1'
      || report.status !== 'evaluated' || !Array.isArray(report.rules)) return report;
  return { ...report, rules: report.rules.map(rule => {
    if (rule?.policy_type !== 'mcp_destination' || rule.active !== 0 || rule.mode !== 'observe'
        || rule.mandatory !== false || rule.applied_action !== null) return rule;
    // The pinned revision commits to the version in the rules. A comparison
    // cannot report that version when the pinned registration is unavailable.
    const { counterfactual, reason_code, evidence_state, registration, differences, policy_version, ...authority } = rule;
    return authority;
  }) };
}
