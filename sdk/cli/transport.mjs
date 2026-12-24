import { isRevoked, revoked } from './errors.mjs';

// Some older SDK transports intentionally discard non-success bodies. Observe
// them at the bin boundary, before a diagnostic can turn revocation into a
// generic failure or a retry. Keep the original response for all other codes.
export function observeResponses({ debug, onRevoked, signal }) {
  const fetch = globalThis.fetch;
  let fatal;
  const check = () => { if (fatal) throw fatal; };
  globalThis.fetch = async (url, init) => {
    check();
    if (signal && AbortSignal.any) {
      init = { ...init, signal: AbortSignal.any([signal, init?.signal].filter(Boolean)) };
    } else if (signal) {
      const combined = new AbortController();
      const abort = () => combined.abort();
      const signals = [signal, init?.signal].filter(Boolean);
      for (const source of signals) {
        if (source.aborted) abort();
        else source.addEventListener('abort', abort, { once: true });
      }
      init = { ...init, signal: combined.signal };
    }
    const response = await fetch(url, init);
    if (debug) process.stderr.write(`[osuite] ${init?.method || 'GET'} HTTP ${response.status}\n`);
    // Personal sign-in starts anonymously. A proxy response cannot revoke a project identity.
    if (init?.method === 'POST' && response.url && new URL(response.url).pathname === '/api/cli/auth/start') return response;
    // Guard can return HTTP 200 for both a block and an observe-only warning.
    // Inspect only the response envelope. Stream events are checked as they arrive.
    const type = response.headers.get('content-type') || '';
    const guard = /\/api\/guard\/?(?:\?|$)/.test(response.url);
    if (response.body && (!response.ok || guard || /[/+]json\b/i.test(type))) {
      const reader = response.clone().body.getReader();
      let text = '';
      const decoder = new TextDecoder();
      try {
        // Match the largest supported runtime Guard response, including its receipt.
        const limit = guard ? 1048576 : 65536;
        while (text.length < limit) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        if (isRevoked(JSON.parse(text))) fatal = revoked();
      } catch { /* The original handler owns malformed and interrupted responses. */ }
      finally { reader.cancel().catch(() => {}); }
    }
    if (fatal) onRevoked?.(fatal);
    check();
    return response;
  };
  return check;
}
