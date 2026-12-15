// Loaded only for the inert Node hook probe. Relay Guard decisions and HTTP
// refusals to the CLI without changing normal host hook exit codes.
import { observeResponses } from './transport.mjs';

if (process.env.OSUITE_HOOK_CHECK === '1') {
  observeResponses({ onRevoked() {
    process.stderr.write('AGENT_IDENTITY_REVOKED\n', () => process.exit(4));
  } });
}
