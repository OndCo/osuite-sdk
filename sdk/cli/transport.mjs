import { revoked } from './errors.mjs';

// Some older SDK transports intentionally discard non-success bodies. Observe
// them at the bin boundary, before a diagnostic can turn revocation into a
// generic failure or a retry. Keep the original response for all other codes.
export function observeResponses({ debug, onRevoked }) {
  const fetch = globalThis.fetch;
  let fatal;
  const check = () => { if (fatal) throw fatal; };
  globalThis.fetch = async (url, init) => {
    check();
    const response = await fetch(url, init);
    if (debug) process.stderr.write(`[osuite] ${init?.method || 'GET'} HTTP ${response.status}\n`);
    if (!response.ok && response.body) {
      const reader = response.clone().body.getReader();
      let text = '';
      const decoder = new TextDecoder();
      try {
        while (text.length < 65536) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        const data = JSON.parse(text);
        if ([data.code, data.error, data.error?.code].includes('AGENT_IDENTITY_REVOKED')) fatal = revoked();
      } catch { /* The original handler owns malformed and interrupted responses. */ }
      finally { reader.cancel().catch(() => {}); }
    }
    if (fatal) onRevoked?.(fatal);
    check();
    return response;
  };
  return check;
}
