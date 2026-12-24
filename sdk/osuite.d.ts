import type { OSuiteClient, OSuiteOptions } from './index.cjs';

export type { OSuiteError, ApprovalWaitOptions, ApprovalStatus, CreateActionInput, JsonObject, JsonValue, OSuiteClient, OSuiteOptions,
  StudioAction, StudioActionResponse } from './index.cjs';
export { ApprovalDeniedError, GuardBlockedError, InputSummaryError, StudioActionIdError } from './index.cjs';

export type OSuite = OSuiteClient;
export const OSuite: new (options: OSuiteOptions) => OSuite;
export { OSuite as default, OSuite as Osuite, OSuite as DashClaw, OSuite as OpenClawAgent };
export function buildReviewSurface(action?: Record<string, unknown>, options?: { baseUrl?: string; color?: boolean }): string;
