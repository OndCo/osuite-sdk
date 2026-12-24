import { errorInfo } from './errorInfo.mjs';
import { types } from 'node:util';
import { INPUT_SUMMARY_LIMIT, InputSummaryError, StudioActionIdError, reservedSummaryField } from './action-contract.cjs';
import { approvalExplanation, checkActionId } from './approvalStatus.mjs';
import { buildReviewSurface } from './reviewSurface.js';
import { canonicalJson, safeId } from './runtime/protocol.mjs';

function plainRecord(value) {
  return value !== null && typeof value === 'object' && !types.isProxy(value) && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validateSummaryJson(value, ancestors) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  const array = Array.isArray(value);
  if (ancestors.has(value) || (array
    ? types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype
    : !plainRecord(value))) throw new InputSummaryError('must contain only plain JSON values');

  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors).filter(key => !array || key !== 'length');
  if (array && (keys.length !== value.length || keys.some((key, index) => key !== String(index)))) {
    throw new InputSummaryError('must contain only plain JSON values');
  }
  ancestors.add(value);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new InputSummaryError('must contain only plain JSON values');
    }
    validateSummaryJson(descriptor.value, ancestors);
  }
  ancestors.delete(value);
}

function normalizeInputSummary(summary) {
  const isString = typeof summary === 'string';
  if (!isString && !plainRecord(summary)) {
    throw new InputSummaryError('must be a string or a plain JSON object');
  }
  if (isString && summary.length > INPUT_SUMMARY_LIMIT) throw new InputSummaryError('is too long');
  let object = summary;
  if (isString) {
    try { object = JSON.parse(summary); } catch { return summary; }
  }
  const reserved = reservedSummaryField(object);
  if (reserved) throw new InputSummaryError(`contains the reserved top-level field ${reserved}`);
  if (isString) return summary;

  let serialized;
  try {
    validateSummaryJson(summary, new Set());
    serialized = canonicalJson(summary);
  } catch (error) {
    if (error instanceof InputSummaryError) throw error;
    throw new InputSummaryError('could not be serialized as plain JSON');
  }
  if (serialized.length > INPUT_SUMMARY_LIMIT) throw new InputSummaryError('is too long');
  return serialized;
}

function studioActionId(response) {
  if (!plainRecord(response) || response.error) return null;
  const action = Object.hasOwn(response, 'action') ? response.action : response;
  if (!plainRecord(action) || !Object.hasOwn(action, 'action_id') || !safeId(action.action_id)) return null;
  if (Object.hasOwn(response, 'action_id') && response.action_id !== action.action_id) return null;
  return action.action_id;
}

class ApprovalDeniedError extends Error {
  constructor(message, decision) {
    super(message);
    this.code = 'APPROVAL_DENIED';
    this.retryable = false;
    this.name = 'ApprovalDeniedError';
    this.decision = decision;
  }
}

class GuardBlockedError extends Error {
  constructor(decision) {
    super(decision?.reason || 'Action blocked by policy');
    this.code = 'POLICY_BLOCKED';
    this.retryable = false;
    this.name = 'GuardBlockedError';
    this.decision = decision;
  }
}

// The global timer, so that callers can run a wait under fake timers.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

const invalid = message => Object.assign(new TypeError(message), { code: 'INVALID_INPUT', retryable: false });

function requestError(error, origin, method, retryAfter) {
  error.retryAfter = retryAfter;
  return Object.assign(error, errorInfo(error, { origin, read: ['GET', 'HEAD'].includes(method) }));
}

class OSuite {
  constructor({ baseUrl, apiKey, agentId, agentKeyId = null, provenanceVersion = 'osuite-prov-v1', requestTimeoutMs = 30000 } = {}) {
    if (!baseUrl) throw invalid('baseUrl is required');
    if (!apiKey) throw invalid('apiKey is required');
    if (!agentId) throw invalid('agentId is required');
    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0 || requestTimeoutMs > 900000) {
      throw invalid('requestTimeoutMs must be a positive integer no greater than 900000');
    }

    this.baseUrl = String(baseUrl).replace(/\/$/, '');
    this.apiKey = apiKey;
    this.agentId = agentId;
    this.agentKeyId = agentKeyId;
    this.provenanceVersion = provenanceVersion;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  _withProvenance(payload = {}) {
    const body = { ...payload };
    const signature = body.agentSignature || body.agent_signature || body._signature || null;
    delete body.agentSignature;
    delete body.agent_signature;

    if (signature) body._signature = signature;
    if (body.agent_key_id === undefined && this.agentKeyId) body.agent_key_id = this.agentKeyId;
    if (body.provenance_version === undefined && this.provenanceVersion) {
      body.provenance_version = this.provenanceVersion;
    }
    return body;
  }

  async _request(path, method = 'GET', body = null, params = null, signal) {
    let url = `${this.baseUrl}${path}`;
    if (params) {
      const query = new URLSearchParams();
      Object.entries(params).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
      });
      const qs = query.toString();
      if (qs) url += `?${qs}`;
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const deadline = setTimeout(abort, this.requestTimeoutMs);
    let response;
    let text;
    try {
      response = await fetch(url, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: controller.signal,
      });
      // Keep the deadline active until the response body is read, not just its headers.
      text = await response.text();
    } catch (cause) {
      if (cause?.code === 'AGENT_IDENTITY_REVOKED') throw cause;
      if (signal?.aborted) throw Object.assign(new Error('The request was cancelled.'), { name: 'AbortError', code: 'ABORTED', retryable: false });
      if (controller.signal.aborted) {
        const error = new Error('Request timed out; the remote outcome may be unknown. Inspect the existing action before retrying.');
        error.code = 'OSUITE_REQUEST_TIMEOUT';
        throw requestError(error, this.baseUrl, method);
      }
      throw requestError(Object.assign(new Error('Could not reach Studio.', { cause }), { code: 'NETWORK' }), this.baseUrl, method);
    } finally {
      signal?.removeEventListener('abort', abort);
      clearTimeout(deadline);
    }
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    if (!response.ok) {
      const error = response.status === 403 && data?.decision?.decision === 'block'
        ? new GuardBlockedError(data.decision)
        : new Error([data?.reason, data?.error?.message, data?.error].find(value => typeof value === 'string')
          || `Studio returned HTTP ${response.status}.`);
      error.status = response.status;
      error.details = data?.details;
      error.response = data;
      throw requestError(error, this.baseUrl, method, response.headers?.get?.('retry-after'));
    }

    return data;
  }

  async guard(context = {}) {
    return this._request('/api/guard', 'POST', this._withProvenance({
      ...context,
      agent_id: context.agent_id || this.agentId,
    }));
  }

  /**
   * Register an action in Studio. Omit input_summary or provide a string or a plain JSON object.
   * Objects are serialized with sorted keys. Studio receives a string of at most 4,000 characters.
   * The top-level osuite_native_call and osuite_native_recovery keys are reserved.
   * @param {import('./index.cjs').CreateActionInput} [action]
   * @throws {InputSummaryError} If input_summary is invalid, reserved, or too long.
   */
  async createAction(action = {}) {
    const payload = {
      ...action,
      agent_id: action.agent_id || this.agentId,
    };
    if (Object.hasOwn(payload, 'input_summary')) payload.input_summary = normalizeInputSummary(payload.input_summary);
    return this._request('/api/actions', 'POST', this._withProvenance(payload));
  }

  /**
   * Read back the Studio record returned by createAction and return its action_id.
   * This confirms the record identity. Validate fresh admission before any resource write.
   * @param {import('./index.cjs').StudioActionResponse} created
   * @returns {Promise<string>}
   * @throws {StudioActionIdError} If Studio returned no matching action ID.
   */
  async confirmActionId(created) {
    const id = studioActionId(created);
    if (id === null) throw new StudioActionIdError('create');
    let stored;
    try { stored = await this.getAction(id); }
    catch (cause) { throw new StudioActionIdError('readback', { cause }); }
    if (studioActionId(stored) !== id) throw new StudioActionIdError('readback');
    return id;
  }

  async updateOutcome(actionId, outcome = {}) {
    return this._request(`/api/actions/${encodeURIComponent(actionId)}`, 'PATCH', {
      ...outcome,
      timestamp_end: outcome.timestamp_end || new Date().toISOString(),
    });
  }

  async getActions(filters = {}) {
    return this._request('/api/actions', 'GET', null, filters);
  }

  async getAction(actionId, { signal } = {}) {
    return this._request(`/api/actions/${encodeURIComponent(actionId)}`, 'GET', null, null, signal);
  }

  async getApprovalStatus(actionId) {
    try { checkActionId(actionId); } catch (err) { throw invalid(err.message); }
    return this._request(`/api/actions/${encodeURIComponent(actionId)}/approval-status`, 'GET');
  }

  async getPendingApprovals(limit = 20, offset = 0) {
    return this.getActions({ status: 'pending_approval', limit, offset });
  }

  async approveAction(actionId, decision, reasoning = null) {
    return this._request(`/api/approvals/${encodeURIComponent(actionId)}`, 'POST', {
      decision,
      ...(reasoning ? { reasoning } : {}),
    });
  }

  async waitForApproval(actionId, { timeout = 300000, interval = 5000, print = true, signal } = {}) {
    if (![timeout, interval].every(ms => Number.isFinite(ms) && ms >= 0 && ms <= 2147483647) && !(timeout === Infinity && interval >= 0 && interval <= 2147483647)) {
      throw invalid('Use a non-negative timeout and interval in milliseconds.');
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const reviewUrl = this.baseUrl + '/approvals?action=' + encodeURIComponent(actionId);
    const deadline = Date.now() + timeout;
    const timer = timeout === Infinity ? undefined : setTimeout(cancel, timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (signal?.aborted || !timeout) cancel();
      return await this._pollApproval(actionId, interval, print, controller.signal, deadline);
    } catch (cause) {
      if (signal?.aborted) throw Object.assign(new Error('Approval wait cancelled.'), {
        name: 'AbortError', code: 'ABORTED', retryable: false, reviewUrl,
      });
      if (controller.signal.aborted || Date.now() >= deadline || cause.code === 'APPROVAL_TIMEOUT') {
        throw Object.assign(new Error(`Timed out waiting for approval of action ${actionId}`), {
          code: 'APPROVAL_TIMEOUT', retryable: true, retryAfterSeconds: 1, reviewUrl,
        });
      }
      cause.code ??= 'APPROVAL_FAILED';
      cause.retryable ??= false;
      cause.reviewUrl ??= reviewUrl;
      throw cause;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  async _pollApproval(actionId, interval, print, signal, deadline) {
    let wasPending = false;
    let printed = false;

    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const payload = await this.getAction(actionId, { signal });
      signal.throwIfAborted();
      if (Date.now() >= deadline) break;
      const action = payload.action || payload;

      if (print && !printed) {
        printed = true;
        process.stderr.write(`\n${buildReviewSurface(action, { baseUrl: this.baseUrl })}\n\nWaiting for approval... Ctrl+C to abort.\n\n`);
      }

      if (action.status === 'pending_approval') wasPending = true;
      const explanation = approvalExplanation({ actionId, action: payload });
      if (!explanation.execution.outcome_known) {
        throw Object.assign(new Error(explanation.summary), { code: 'OUTCOME_UNKNOWN' });
      }
      if (explanation.business.decision === 'deny' || ['expired', 'cancelled'].includes(explanation.approval.state)) {
        throw new ApprovalDeniedError(explanation.summary, action.status);
      }
      if (['failed', 'blocked', 'denied', 'expired', 'cancelled'].includes(action.status)
          || (action.status === 'running' && explanation.approval.state === 'pending')) {
        throw Object.assign(new Error(explanation.summary), { code: 'ACTION_FAILED' });
      }
      // Denials also carry reviewer metadata; it is not permission on its own.
      if (action.status === 'running' && (action.approved_by || action.approved_at)) return action;
      if (wasPending && action.status !== 'pending_approval') {
        throw new Error(`Action ${actionId} left pending_approval without explicit approval metadata.`);
      }
      if (!wasPending && action.status === 'running') return action;

      const left = deadline - Date.now();
      await sleep(Math.min(interval, left), signal);
      // A timer can wake a millisecond early. No time is left for another request.
      if (interval >= left) break;
    }

    throw Object.assign(new Error(`Timed out waiting for approval of action ${actionId}`), { code: 'APPROVAL_TIMEOUT' });
  }

  async recordAssumption(assumption = {}) {
    return this._request('/api/assumptions', 'POST', assumption);
  }

  async registerAssumption(assumption = {}) {
    return this.recordAssumption({
      agent_id: this.agentId,
      ...assumption,
    });
  }

  async getAssumption(assumptionId) {
    return this._request(`/api/assumptions/${encodeURIComponent(assumptionId)}`);
  }

  async registerOpenLoop(actionId, loopType, description, metadata = null) {
    const payload = typeof actionId === 'object'
      ? { agent_id: this.agentId, ...actionId }
      : { action_id: actionId, loop_type: loopType, description, metadata, agent_id: this.agentId };
    return this._request('/api/actions/loops', 'POST', payload);
  }

  async getOpenLoops(filters = {}) {
    return this._request('/api/actions/loops', 'GET', null, filters);
  }

  async resolveOpenLoop(loopId, status, resolution = null) {
    return this._request(`/api/actions/loops/${encodeURIComponent(loopId)}`, 'PATCH', { status, resolution });
  }

  async getSignals() {
    return this._request('/api/signals');
  }

  async reportTokenUsage(usage = {}) {
    return this._request('/api/actions', 'POST', {
      agent_id: this.agentId,
      action_type: 'token_usage',
      status: 'completed',
      declared_goal: 'Report token usage',
      ...usage,
    });
  }

  async heartbeat(status = 'online', metadata = null) {
    return this._request('/api/agents/heartbeat', 'POST', {
      agent_id: this.agentId,
      status,
      metadata,
    });
  }

  async reportConnections(connections = []) {
    return this._request('/api/agents/connections', 'POST', {
      agent_id: this.agentId,
      connections,
    });
  }

  async getActionTrace(actionId) {
    return this._request(`/api/actions/${encodeURIComponent(actionId)}/trace`);
  }

  async getGovernanceProof({ actionId, format } = {}) {
    return this._request('/api/governance/proof', 'GET', null, {
      ...(actionId ? { action_id: actionId } : {}),
      ...(format ? { format } : {}),
    });
  }

  async getGovernanceProofBundle({ actionId } = {}) {
    return this.getGovernanceProof({ actionId, format: 'bundle' });
  }

  async verifyGovernanceProof(actionId) {
    return this._request('/api/governance/proof/verify', 'POST', { action_id: actionId });
  }

  async exportProof({ actionId, bundleId } = {}) {
    return this._request('/api/proof/export', 'GET', null, {
      ...(actionId ? { action_id: actionId } : {}),
      ...(bundleId ? { bundle_id: bundleId } : {}),
    });
  }

  async getExternalVerifierConfig() {
    return this._request('/api/external-verifiers/config');
  }

  async configureExternalVerifier(config = {}) {
    return this._request('/api/external-verifiers/config', 'POST', config);
  }

  async disableExternalVerifier(providerId = 'babyblue_invinoveritas') {
    return this._request('/api/external-verifiers/config', 'DELETE', null, {
      provider: providerId,
    });
  }

  async getComplianceEvidence(params = {}) {
    return this._request('/api/compliance/evidence', 'GET', null, params);
  }

  async getPcaaHealth(params = {}) {
    return this._request('/api/governance/proof', 'GET', null, {
      view: 'pcaa_health',
      ...params,
    });
  }

  async getPcaaAction(actionId) {
    return this._request(`/api/actions/${encodeURIComponent(actionId)}`, 'GET', null, {
      view: 'pcaa',
    });
  }

  async events({ signal } = {}) {
    let response;
    try {
      response = await fetch(`${this.baseUrl}/api/stream`, {
        headers: { 'x-api-key': this.apiKey }, signal, redirect: 'error',
      });
    } catch (cause) {
      if (signal?.aborted) throw Object.assign(new Error('Stream cancelled.'), { name: 'AbortError', code: 'ABORTED', retryable: false });
      throw requestError(Object.assign(new Error('The event stream disconnected.', { cause }), { code: 'NETWORK' }), this.baseUrl, 'GET');
    }
    if (!response.ok) {
      const error = Object.assign(new Error(`Event stream failed with status ${response.status}`),
        { status: response.status, response: await response.json().catch(() => null) });
      throw requestError(error, this.baseUrl, 'GET', response.headers.get('retry-after'));
    }
    return response;
  }

  async createScorer(name, scorer_type, config = null, description = null) {
    return this._request('/api/evaluations/scorers', 'POST', { name, scorer_type, config, description });
  }

  async createScoringProfile(profile) {
    return this._request('/api/scoring/profiles', 'POST', profile);
  }

  async listScoringProfiles(filters = {}) {
    return this._request('/api/scoring/profiles', 'GET', null, filters);
  }

  async getScoringProfile(profileId) {
    return this._request(`/api/scoring/profiles/${encodeURIComponent(profileId)}`);
  }

  async updateScoringProfile(profileId, updates) {
    return this._request(`/api/scoring/profiles/${encodeURIComponent(profileId)}`, 'PATCH', updates);
  }

  async deleteScoringProfile(profileId) {
    return this._request(`/api/scoring/profiles/${encodeURIComponent(profileId)}`, 'DELETE');
  }

  async addScoringDimension(profileId, dimension) {
    return this._request(`/api/scoring/profiles/${encodeURIComponent(profileId)}/dimensions`, 'POST', dimension);
  }

  async updateScoringDimension(profileId, dimensionId, updates) {
    return this._request(`/api/scoring/profiles/${encodeURIComponent(profileId)}/dimensions/${encodeURIComponent(dimensionId)}`, 'PATCH', updates);
  }

  async deleteScoringDimension(profileId, dimensionId) {
    return this._request(`/api/scoring/profiles/${encodeURIComponent(profileId)}/dimensions/${encodeURIComponent(dimensionId)}`, 'DELETE');
  }

  async scoreWithProfile(profileId, action) {
    return this._request('/api/scoring/score', 'POST', { profile_id: profileId, action });
  }

  async batchScoreWithProfile(profileId, actions) {
    return this._request('/api/scoring/score', 'POST', { profile_id: profileId, actions });
  }

  async getProfileScores(filters = {}) {
    return this._request('/api/scoring/score', 'GET', null, filters);
  }

  async getProfileScoreStats(profileId) {
    return this._request('/api/scoring/score', 'GET', null, { profile_id: profileId, view: 'stats' });
  }

  async createRiskTemplate(template) {
    return this._request('/api/scoring/risk-templates', 'POST', template);
  }

  async listRiskTemplates(filters = {}) {
    return this._request('/api/scoring/risk-templates', 'GET', null, filters);
  }

  async updateRiskTemplate(templateId, updates) {
    return this._request(`/api/scoring/risk-templates/${encodeURIComponent(templateId)}`, 'PATCH', updates);
  }

  async deleteRiskTemplate(templateId) {
    return this._request(`/api/scoring/risk-templates/${encodeURIComponent(templateId)}`, 'DELETE');
  }

  async autoCalibrate(options = {}) {
    return this._request('/api/scoring/calibrate', 'POST', options);
  }

  async sendMessage({ to, type, subject, body, threadId, urgent, actionId }) {
    return this._request('/api/messages', 'POST', {
      from_agent_id: this.agentId,
      to_agent_id: to,
      message_type: type,
      subject,
      body,
      thread_id: threadId,
      urgent,
      action_id: actionId,
    });
  }

  async getInbox({ type, unread, limit } = {}) {
    return this._request('/api/messages', 'GET', null, {
      agent_id: this.agentId,
      direction: 'inbox',
      ...(type ? { type } : {}),
      ...(unread != null ? { unread } : {}),
      ...(limit ? { limit } : {}),
    });
  }

  async createHandoff(handoff) {
    return this._request('/api/_archive/handoffs', 'POST', { agent_id: this.agentId, ...handoff });
  }

  async getHandoffs(filters = {}) {
    return this._request('/api/_archive/handoffs', 'GET', null, {
      agent_id: this.agentId,
      ...filters,
    });
  }

  async getLatestHandoff() {
    return this._request('/api/_archive/handoffs', 'GET', null, { agent_id: this.agentId, latest: 'true' });
  }

  async scanPromptInjection(text, { source } = {}) {
    return this._request('/api/security/prompt-injection', 'POST', { text, source, agent_id: this.agentId });
  }

  async scanContent(text, destination = null) {
    return this._request('/api/security/scan', 'POST', {
      text,
      destination,
      agent_id: this.agentId,
      store: false,
    });
  }

  async submitFeedback({ action_id, rating, comment, category, tags, metadata }) {
    return this._request('/api/feedback', 'POST', {
      action_id,
      agent_id: this.agentId,
      rating,
      comment,
      category,
      tags,
      metadata,
    });
  }

  async createThread(thread) {
    return this._request('/api/messages/threads', 'POST', {
      created_by: this.agentId,
      participants: [this.agentId],
      ...thread,
    });
  }

  async getThreads(filters = {}) {
    return this._request('/api/messages/threads', 'GET', null, {
      agent_id: this.agentId,
      ...filters,
    });
  }

  async addThreadEntry(threadId, content, entryType) {
    return this._request(`/api/context/threads/${encodeURIComponent(threadId)}/entries`, 'POST', {
      content,
      entry_type: entryType,
    });
  }

  async closeThread(threadId, summary) {
    return this._request('/api/messages/threads', 'PATCH', {
      thread_id: threadId,
      status: 'resolved',
      ...(summary ? { summary } : {}),
    });
  }

  async saveSnippet(snippet = {}) {
    return this._request('/api/_archive/snippets', 'POST', {
      agent_id: this.agentId,
      ...snippet,
    });
  }

  async getSnippet(snippetId) {
    return this._request(`/api/_archive/snippets/${encodeURIComponent(snippetId)}`);
  }

  async setPreference(preference = {}) {
    return this._request('/api/_archive/preferences', 'POST', {
      type: 'preference',
      agent_id: this.agentId,
      ...preference,
    });
  }

  async getPreferenceSummary() {
    return this._request('/api/_archive/preferences', 'GET', null, {
      type: 'summary',
      agent_id: this.agentId,
    });
  }

  async getDailyDigest(date = null) {
    return this._request('/api/_archive/digest', 'GET', null, {
      agent_id: this.agentId,
      ...(date ? { date } : {}),
    });
  }

  async getSentMessages({ type, threadId, limit } = {}) {
    return this._request('/api/messages', 'GET', null, {
      agent_id: this.agentId,
      direction: 'sent',
      ...(type ? { type } : {}),
      ...(threadId ? { thread_id: threadId } : {}),
      ...(limit ? { limit } : {}),
    });
  }

  async getWebhooks() {
    return this._request('/api/webhooks');
  }

  async syncState(state) {
    return this._request('/api/sync', 'POST', { agent_id: this.agentId, ...state });
  }

  actionContext(actionId) {
    return {
      sendMessage: (message) => this.sendMessage({ ...message, actionId }),
      recordAssumption: (assumption) => this.recordAssumption({ ...assumption, action_id: actionId }),
      updateOutcome: (outcome) => this.updateOutcome(actionId, outcome),
    };
  }

  renderReview(action, options = {}) {
    return buildReviewSurface(action, { baseUrl: this.baseUrl, ...options });
  }
}

const DashClaw = OSuite;
const Osuite = OSuite;
const OpenClawAgent = OSuite;

export default OSuite;
export { ApprovalDeniedError, DashClaw, GuardBlockedError, InputSummaryError, OSuite, Osuite, OpenClawAgent, StudioActionIdError, buildReviewSurface };
