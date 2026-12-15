// Loaded only for the inert Node hook probe. The installed runtime can discard
// 403 bodies, so relay revocation before the probe issues another request.
import { observeResponses } from './transport.mjs';

if (process.env.OSUITE_HOOK_CHECK === '1') {
  observeResponses({ onRevoked() {
    process.stderr.write('AGENT_IDENTITY_REVOKED\n', () => process.exit(4));
  } });
}
