export type JsonValue = string | number | boolean | null | JsonObject | readonly JsonValue[];
export interface JsonObject {
  [field: string]: JsonValue;
}

export interface CreateActionInput {
  action_type?: string;
  declared_goal?: string;
  agent_id?: string;
  action_id?: string;
  /** Studio receives a string of at most 4,000 characters. Plain JSON objects are serialized with sorted keys. */
  input_summary?: string | (JsonObject & { osuite_native_call?: never; osuite_native_recovery?: never });
  [field: string]: unknown;
}

export interface StudioAction {
  action_id?: string;
  status?: string;
  input_summary?: string;
  [field: string]: unknown;
}

export interface StudioActionResponse extends StudioAction {
  action?: StudioAction;
  decision?: { decision?: string; reason?: string; [field: string]: unknown };
  approval?: { state?: string; [field: string]: unknown };
}

export interface ApprovalStatus {
  action_id: string;
  operation_id: string | null;
  execution: {
    state: 'not_started' | 'running' | 'completed' | 'failed' | 'unknown';
    released: boolean;
    outcome_known: boolean;
  };
  approval: {
    state: 'not_required' | 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
    required: number;
    received: number;
    programmatic_votes: number;
    missing: { count: number; reason: 'QUORUM_NOT_MET' | 'SECOND_APPROVER_REQUIRED' | 'DELEGATION_INVALID' | null };
    expires_at: string | null;
    review_url: string;
  };
  business: { decision: 'allow' | 'deny' | 'require_approval' | null; reason_code: string | null };
  basis: { kind: 'policy' | 'rule' | 'approval' | 'receipt' | 'guard'; ref: string }[];
  uncertainty: ('OUTCOME_UNKNOWN' | 'OPERATION_ID_MISMATCH' | 'APPROVAL_OPEN')[];
  summary: string;
}

export interface OSuiteOptions {
  baseUrl: string;
  apiKey: string;
  agentId: string;
  agentKeyId?: string | null;
  provenanceVersion?: string | null;
  requestTimeoutMs?: number;
}

export interface OSuiteError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly reviewUrl?: string;
  readonly status?: number;
}

export interface ApprovalWaitOptions {
  /** Maximum wait in milliseconds, including active requests. */
  timeout?: number;
  interval?: number;
  print?: boolean;
  signal?: AbortSignal;
}

export interface InputSummaryError extends OSuiteError {}
export class InputSummaryError extends TypeError {
  constructor(reason: string);
  readonly code: 'INVALID_INPUT_SUMMARY';
  readonly field: 'input_summary';
  readonly limit: 4000;
}

export interface StudioActionIdError extends OSuiteError {}
export class StudioActionIdError extends Error {
  constructor(phase: 'create' | 'readback', options?: { cause?: unknown });
  readonly code: 'STUDIO_ACTION_ID_UNCONFIRMED';
  readonly phase: 'create' | 'readback';
}

export interface GuardBlockedError extends OSuiteError {}
export class GuardBlockedError extends Error {
  constructor(decision: { reason?: string; [field: string]: unknown });
  decision: { reason?: string; [field: string]: unknown };
}

export interface ApprovalDeniedError extends OSuiteError {}
export class ApprovalDeniedError extends Error {
  constructor(message: string, decision: string);
  decision: string;
}

type Fields = Record<string, unknown>;
type ReviewOptions = { baseUrl?: string; color?: boolean };

interface ActionContext {
  sendMessage(message: Fields): Promise<unknown>;
  recordAssumption(assumption: Fields): Promise<unknown>;
  updateOutcome(outcome?: Fields): Promise<StudioActionResponse>;
}

// Other server operations retain loosely typed request and response payloads.
type OtherAsyncMethod =
  | 'recordAssumption' | 'registerAssumption' | 'getAssumption' | 'registerOpenLoop'
  | 'getOpenLoops' | 'resolveOpenLoop' | 'getSignals' | 'reportTokenUsage' | 'heartbeat'
  | 'reportConnections' | 'getActionTrace' | 'getGovernanceProof' | 'getGovernanceProofBundle'
  | 'verifyGovernanceProof' | 'exportProof' | 'getExternalVerifierConfig' | 'configureExternalVerifier'
  | 'disableExternalVerifier' | 'getComplianceEvidence' | 'getPcaaHealth' | 'getPcaaAction' | 'events'
  | 'createScorer' | 'createScoringProfile' | 'listScoringProfiles' | 'getScoringProfile'
  | 'updateScoringProfile' | 'deleteScoringProfile' | 'addScoringDimension' | 'updateScoringDimension'
  | 'deleteScoringDimension' | 'scoreWithProfile' | 'batchScoreWithProfile' | 'getProfileScores'
  | 'getProfileScoreStats' | 'createRiskTemplate' | 'listRiskTemplates' | 'updateRiskTemplate'
  | 'deleteRiskTemplate' | 'autoCalibrate' | 'sendMessage' | 'getInbox' | 'createHandoff'
  | 'getHandoffs' | 'getLatestHandoff' | 'scanPromptInjection' | 'scanContent' | 'submitFeedback'
  | 'createThread' | 'getThreads' | 'addThreadEntry' | 'closeThread' | 'saveSnippet' | 'getSnippet'
  | 'setPreference' | 'getPreferenceSummary' | 'getDailyDigest' | 'getSentMessages' | 'getWebhooks'
  | 'syncState';

type AsyncMethods = Record<OtherAsyncMethod, (...args: any[]) => Promise<any>>;

interface CoreClient extends AsyncMethods {
  createAction(action?: CreateActionInput): Promise<StudioActionResponse>;
  confirmActionId(created: StudioActionResponse): Promise<string>;
  getAction(actionId: string, options?: { signal?: AbortSignal }): Promise<StudioActionResponse>;
  getApprovalStatus(actionId: string): Promise<ApprovalStatus>;
  updateOutcome(actionId: string, outcome?: Fields): Promise<StudioActionResponse>;
  guard(context?: Fields): Promise<any>;
  getActions(filters?: Fields): Promise<any>;
  getPendingApprovals(limit?: number, offset?: number): Promise<any>;
  approveAction(actionId: string, decision: string, reasoning?: string | null): Promise<any>;
  waitForApproval(actionId: string, options?: ApprovalWaitOptions): Promise<StudioAction>;
}

export interface OSuiteClient extends CoreClient {
  baseUrl: string;
  apiKey: string;
  agentId: string;
  agentKeyId: string | null;
  provenanceVersion: string | null;
  requestTimeoutMs: number;
  actionContext(actionId: string): ActionContext;
  renderReview(action: Fields, options?: ReviewOptions): string;
}

export interface OSuite extends CoreClient {
  actionContext(actionId: string): Promise<ActionContext>;
  renderReview(action: Fields, options?: ReviewOptions): Promise<string>;
}

export const OSuite: {
  new (options: OSuiteOptions): OSuite;
  create(options: OSuiteOptions): Promise<OSuiteClient>;
};
export { OSuite as default, OSuite as Osuite, OSuite as DashClaw, OSuite as OpenClawAgent };
export function buildReviewSurface(action?: Fields, options?: ReviewOptions): Promise<string>;
