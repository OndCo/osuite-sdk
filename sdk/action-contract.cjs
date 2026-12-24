'use strict';

const INPUT_SUMMARY_LIMIT = 4000;
const RESERVED_FIELDS = ['osuite_native_call', 'osuite_native_recovery'];

class InputSummaryError extends TypeError {
  constructor(reason) {
    super(`input_summary ${reason}. Studio limits this field to 4,000 characters.`);
    this.retryable = false;
    this.name = 'InputSummaryError';
    this.code = 'INVALID_INPUT_SUMMARY';
    this.field = 'input_summary';
    this.limit = INPUT_SUMMARY_LIMIT;
  }
}

class StudioActionIdError extends Error {
  constructor(phase, options) {
    super(phase === 'create'
      ? 'Studio did not return a valid action_id. Stop before calling the resource and inspect the Studio registration.'
      : 'Studio did not return the same action_id on read-back. Stop before calling the resource and retry only the Studio read.', options);
    this.retryable = false;
    this.name = 'StudioActionIdError';
    this.code = 'STUDIO_ACTION_ID_UNCONFIRMED';
    this.phase = phase;
  }
}

function reservedSummaryField(summary) {
  return summary == null ? undefined : RESERVED_FIELDS.find(field => Object.hasOwn(summary, field));
}

module.exports = { INPUT_SUMMARY_LIMIT, InputSummaryError, StudioActionIdError, reservedSummaryField };
