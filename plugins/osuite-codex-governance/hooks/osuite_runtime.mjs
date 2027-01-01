// Generated from sdk/runtime by hooks/build-node-runtime.mjs. Do not edit this distribution file.

// sdk/runtime/mcp-destination.mjs
import { constants } from "node:fs";
import { open, opendir, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

// sdk/runtime/protocol.mjs
import { createHash, createPrivateKey, sign } from "node:crypto";
var HOOK_RECORDS_CAPABILITY = "osuite.hook_records.v1";
var HOOK_START_CAPABILITY = "osuite.hook_start.v1";
var HOOK_START_TIMEOUT_MS = 3e3;
var RULE_ROLLOUT_CAPABILITY = "osuite.scoped_rule_rollout.v1";
var isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var digits = (number) => number.replace(/^-|[eE].*$|\./g, "").replace(/^0+|(?<!0)0+$/g, "");
function rounded(token) {
  const number = Number(token);
  return /^-?\d+$/.test(token) ? !Number.isSafeInteger(number) : !Number.isFinite(number) || digits(token) !== digits(String(number));
}
var exactNumbers = (text, mark = "") => /\d[\d.]{15}|\d[eE]/.test(text) ? text.replace(/"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)|-?\d[\d.eE+-]*/g, (token) => token[0] !== '"' && rounded(token) ? `"${mark}${token}"` : token) : text;
var sha256 = (value) => createHash("sha256").update(value).digest("hex");
var safeId = (value) => typeof value === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/.test(value) && !value.includes("..");
function unconfirmedReason(response) {
  if (response.error === "timeout") return "server_timeout";
  if (["response_too_large", "server_timeout"].includes(response.reasonCode)) return response.reasonCode;
  return null;
}
var isTransientFailure = (response) => response?.ok === false && (response.status === 0 && ["timeout", "transport_failure"].includes(response.error) || response.error === "http_error" && [500, 502, 503, 504].includes(response.status));
var transientCodes = /* @__PURE__ */ new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET"
]);
function transientTransport(error) {
  const cause = error?.cause || error;
  if (cause?.errors !== void 0) return Array.isArray(cause.errors) && cause.errors.length > 0 && cause.errors.length <= 32 && (cause.code === void 0 || transientCodes.has(cause.code)) && cause.errors.every((item) => transientCodes.has(item?.code) && item.errors === void 0);
  return transientCodes.has(cause?.code);
}
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function hookActionId(orgId, { agent_id, runtime_session_id, tool_use_id }) {
  return `hact_${sha256(canonicalJson([orgId, agent_id, runtime_session_id, tool_use_id]))}`;
}
function toolInputDigest(toolName, toolInput) {
  return sha256(canonicalJson({ tool_name: toolName || "", tool_input: toolInput ?? {} }));
}
function validatedBaseUrl(value, { allowInsecureHttp = false } = {}) {
  try {
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || allowInsecureHttp))) return null;
    return url.href.replace(/\/$/, "");
  } catch {
    return null;
  }
}
async function readJsonBody(response, limit2) {
  const reader2 = response.body?.getReader();
  if (!reader2) return {};
  const chunks = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader2.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit2) {
      void reader2.cancel().catch(() => {
      });
      return { reasonCode: "response_too_large" };
    }
    chunks.push(Buffer.from(value));
  }
  try {
    return { body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) };
  } catch {
    return {};
  }
}
var ALREADY_RECORDED = "HOOK_OPERATION_ALREADY_RECORDED";
var BLOCKED_BY_RULE = "ACTION_BLOCKED_BY_RULE";
var GUARD_REPLAY_CONFLICT = "NATIVE_GUARD_REPLAY_CONFLICT";
function actionConflict(body) {
  if (!isObject(body) || !["EFFECT_UNRESOLVED", "ALREADY_COMMITTED"].includes(body.code) || !safeId(body.previous_action_id) || !safeId(body.action_id)) return null;
  return { code: body.code, previous_action_id: body.previous_action_id, action_id: body.action_id };
}
async function hookFetch(url, { body, ...options2 }) {
  if (process.env.NODE_USE_ENV_PROXY || /(^|\s)(--use-env-proxy|--import|--require|-r|--loader|--experimental-loader)\b/.test([process.env.NODE_OPTIONS, ...process.execArgv].join(" "))) {
    return fetch(url, { body, ...options2 });
  }
  const { Agent, request } = await (url.startsWith("https:") ? import("node:https") : import("node:http"));
  const agent = (hookFetch.agents ??= {})[new URL(url).protocol] ??= new Agent({ keepAlive: true, timeout: 3e4 });
  options2.headers = { ...options2.headers, "user-agent": "node", "accept-encoding": "identity", ...body === void 0 ? {} : { "content-length": Buffer.byteLength(body) } };
  return new Promise((resolve, reject) => {
    const sent = request(url, { ...options2, agent }, (response) => {
      hookFetch.answered = true;
      const chunks = response.on("error", () => {
      })[Symbol.asyncIterator]();
      const cancel = async () => {
        response.destroy();
      };
      resolve({
        status: response.statusCode,
        headers: { get: (name) => response.headers[name] ?? null },
        body: { cancel, getReader: () => ({ read: () => chunks.next(), cancel }) }
      });
    }).on("error", (error) => reject(Object.assign(error, { reused: sent.reusedSocket }))).on("close", () => reject(Object.assign(new Error("The connection closed without a response"), { reused: sent.reusedSocket })));
    sent.end(body);
  });
}
var signingKey;
function privateKeyFor(material) {
  if (signingKey?.material !== material) {
    signingKey = void 0;
    if (material) {
      if (typeof material !== "string") throw new Error("Invalid signing material");
      signingKey = { material, key: createPrivateKey(Buffer.from(material, "base64")) };
    }
  }
  return signingKey?.key;
}
function createApiClient(config, {
  fetchImpl = config.fetchImpl ?? globalThis.fetch,
  timeoutMs = 2500,
  maxResponseBytes = config.ruleRolloutCapability === RULE_ROLLOUT_CAPABILITY ? 1048576 : 262144
} = {}) {
  return {
    async request(method, endpoint, body, options2 = {}) {
      const baseUrl = validatedBaseUrl(config.baseUrl, config);
      if (!baseUrl) return { ok: false, status: 0, error: "invalid_base_url" };
      if (!config.apiKey) return { ok: false, status: 0, error: "not_configured" };
      if (typeof config.apiKey !== "string" || !/^[\x21-\x7e]+$/.test(config.apiKey) || !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method)) {
        return { ok: false, status: 0, error: "invalid_request" };
      }
      if (typeof endpoint !== "string" || !endpoint.startsWith("/") || endpoint.startsWith("//")) {
        return { ok: false, status: 0, error: "invalid_endpoint" };
      }
      const extension = {};
      let payload;
      if (body !== void 0) {
        if (!isObject(body)) return { ok: false, status: 0, error: "invalid_request" };
        try {
          payload = JSON.parse(JSON.stringify(body));
        } catch {
          return { ok: false, status: 0, error: "invalid_request" };
        }
        if (!isObject(payload)) return { ok: false, status: 0, error: "invalid_request" };
        delete payload._signature;
        try {
          const key = privateKeyFor(config.privateKeyBase64);
          if (key) {
            if (method === "PUT" && options2.mcp_destination_capability) {
              const mcp_destination_capability = options2.mcp_destination_capability;
              extension["x-osuite-mcp-destination-capability"] = mcp_destination_capability;
              extension["x-osuite-mcp-destination-signature"] = sign(
                key.asymmetricKeyType === "ed25519" ? null : "sha256",
                Buffer.from(canonicalJson({ ...payload, mcp_destination_capability })),
                key
              ).toString("base64");
            }
            payload._signature = sign(
              key.asymmetricKeyType === "ed25519" ? null : "sha256",
              Buffer.from(canonicalJson(payload)),
              key
            ).toString("base64");
          } else if (config.signatureMode === "required") {
            return { ok: false, status: 0, error: "signing_unavailable" };
          }
        } catch {
          return { ok: false, status: 0, error: "signing_unavailable" };
        }
      }
      const controller = new AbortController();
      const signal = options2.signal ? AbortSignal.any([controller.signal, options2.signal]) : controller.signal;
      const totalMs = Math.max(1, Math.min(options2.timeoutMs ?? timeoutMs, 3e4));
      const headMs = Math.max(1, Math.min(options2.headersTimeoutMs ?? totalMs, totalMs));
      const started = performance.now();
      let timer = setTimeout(() => controller.abort(), headMs);
      let status = 0;
      try {
        const response = await fetchImpl(baseUrl + endpoint, {
          method,
          redirect: "manual",
          signal,
          headers: {
            ...extension,
            "content-type": "application/json",
            "x-api-key": config.apiKey,
            ...options2.confirmRegistration ? { "x-osuite-hook-registration": "v1" } : {},
            ...config.ruleRolloutCapability === RULE_ROLLOUT_CAPABILITY ? { "x-osuite-runtime-capability": RULE_ROLLOUT_CAPABILITY } : {},
            ...config.ruleRollout?.enabled ? { "x-osuite-rule-rollout-version": String(config.ruleRollout.version) } : {}
          },
          ...payload === void 0 ? {} : { body: JSON.stringify(payload) }
        });
        status = response.status;
        if (headMs < totalMs) {
          const elapsed = performance.now() - started;
          if (controller.signal.aborted || elapsed >= headMs) {
            controller.abort();
            return { ok: false, status, error: "timeout" };
          }
          clearTimeout(timer);
          timer = setTimeout(() => controller.abort(), Math.max(1, totalMs - elapsed));
        }
        const ok = status >= 200 && status < 300;
        if (!ok && !(status === 403 && options2.readForbiddenBody === true)) {
          const retryAfter = response.headers?.get("retry-after");
          const retryAfterSeconds = /^\d{1,4}$/.test(retryAfter || "") && Number(retryAfter) <= 3600 ? Number(retryAfter) : null;
          const failure2 = { ok: false, status, error: "http_error", ...retryAfterSeconds !== null ? { retryAfterSeconds } : {} };
          if (status === 409 && method === "POST" && (endpoint === "/api/guard" || endpoint === "/api/actions" && options2.readActionConflict === true)) {
            const { body: body2 } = await readJsonBody(response, Math.min(4096, maxResponseBytes)).catch(() => ({}));
            if (endpoint === "/api/guard") {
              return !signal.aborted && body2?.code === GUARD_REPLAY_CONFLICT ? { ...failure2, body: { code: body2.code } } : failure2;
            }
            if (!signal.aborted && ["mcp_binding_changed", ALREADY_RECORDED].includes(body2?.code)) return { ...failure2, body: { code: body2.code } };
            const conflict = actionConflict(body2);
            return conflict && !signal.aborted ? { ...failure2, body: conflict, actionBlocked: body2.decision === "block" } : failure2;
          }
          if (status === 403 && method === "POST" && endpoint === "/api/actions" && options2.readActionConflict === true) {
            const { body: body2 } = await readJsonBody(response, maxResponseBytes).catch(() => ({}));
            return !signal.aborted && body2?.decision?.decision === "block" && body2.code === body2.decision.code && safeId(body2.action_id) && body2.action_id === payload.action_id ? { ...failure2, body: { code: BLOCKED_BY_RULE } } : failure2;
          }
          await response.body?.cancel();
          return failure2;
        }
        const { body: parsed2, reasonCode } = await readJsonBody(response, maxResponseBytes);
        if (parsed2 === void 0) return { ok: false, status, error: "invalid_response", ...reasonCode ? { reasonCode } : {} };
        if (headMs < totalMs && (controller.signal.aborted || performance.now() - started >= totalMs)) {
          return { ok: false, status, error: "timeout" };
        }
        if (!isObject(parsed2)) return { ok: false, status, error: "invalid_response" };
        return ok ? { ok, status, body: parsed2 } : { ok, status, body: parsed2, error: "http_error" };
      } catch (error) {
        if (signal.aborted && !controller.signal.aborted) return { ok: false, status, error: "aborted" };
        return { ok: false, status, error: controller.signal.aborted ? "timeout" : status ? "invalid_response" : transientTransport(error) ? "transport_failure" : "request_failed" };
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

// sdk/runtime/mcp-destination-format.mjs
var validServerName = (name) => typeof name === "string" && /^[\p{L}\p{N}_.: -]{1,256}$/u.test(name) && name.trim() === name;
function packagePin(spec, launcher) {
  if (typeof spec !== "string" || spec.length > 384) return null;
  if (launcher !== "docker" && launcher !== "podman") {
    const pkg = spec.match(/^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(latest|\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?))?$/);
    if (pkg && !(launcher === "uvx" && pkg[1].includes("/"))) {
      return pkg[2] && pkg[2] !== "latest" ? "exact_version" : "floating";
    }
  }
  if (launcher === "npx" || launcher === "uvx") return null;
  const image = spec.match(/^(?:[a-z0-9][a-z0-9.-]*:\d{1,5}\/)?(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*(?::[\w][\w.-]{0,127})?(@sha256:[a-f0-9]{64})?$/);
  return image ? image[1] ? "digest" : "floating" : null;
}
function validOrigin(origin) {
  if (typeof origin !== "string" || origin.length > 320 || !/^(?:https?|wss?):\/\/[a-z0-9.:[\]_-]+$/.test(origin)) return false;
  try {
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
}
function approvalRolloutReport(report) {
  if (report?.schema_version !== "osuite.rule_rollout_evaluation.v1" || report.status !== "evaluated" || !Array.isArray(report.rules)) return report;
  return { ...report, rules: report.rules.map((rule) => {
    if (rule?.policy_type !== "mcp_destination" || rule.active !== 0 || rule.mode !== "observe" || rule.mandatory !== false || rule.applied_action !== null) return rule;
    const { counterfactual, reason_code, evidence_state, registration, differences, policy_version, ...authority } = rule;
    return authority;
  }) };
}

// sdk/runtime/mcp-toml.mjs
function parseMcpToml(text, check) {
  const table = () => /* @__PURE__ */ Object.create(null);
  const root = table(), declared = /* @__PURE__ */ new Set(), lists = /* @__PURE__ */ new Set(), inline = /* @__PURE__ */ new Set();
  let pos = 0, current = root;
  function requireSyntax(ok) {
    if (!ok) throw new Error("Invalid TOML");
  }
  function take(token) {
    if (!text.startsWith(token, pos)) return false;
    pos += token.length;
    return true;
  }
  function match(pattern) {
    pattern.lastIndex = pos;
    const value2 = text.match(pattern)?.[0] ?? "";
    pos += value2.length;
    return value2;
  }
  function space(lines2 = false) {
    do {
      match(/[ \t]*/y);
      if (lines2 && text[pos] === "#") match(/#[^\n]*/y);
    } while (lines2 && (take("\r\n") || take("\n")));
  }
  function string2(key = false) {
    const quote = text[pos++];
    const multi = !key && take(quote + quote);
    if (multi) match(/\r?\n/y);
    let value2 = "";
    while (pos < text.length) {
      if (!(pos % 4096)) check();
      if (take(multi ? quote.repeat(3) : quote)) {
        if (multi && take(quote)) value2 += take(quote) ? quote + quote : quote;
        return value2;
      }
      const c = text[pos++];
      if (c === "\\" && quote === '"') {
        if (multi && match(/[ \t]*\r?\n[ \t\r\n]*/y)) continue;
        const escape = text[pos++];
        if (escape === "u" || escape === "U") {
          const hex = match(escape === "u" ? /[\da-fA-F]{4}/y : /[\da-fA-F]{8}/y);
          requireSyntax(hex);
          value2 += String.fromCodePoint(parseInt(hex, 16));
        } else {
          requireSyntax(escape && 'btnfr"\\'.includes(escape));
          value2 += JSON.parse('"\\' + escape + '"');
        }
      } else {
        requireSyntax(c >= " " || c === "	" || multi && (c === "\r" || c === "\n"));
        value2 += c;
      }
    }
    requireSyntax(false);
  }
  function keys() {
    const path11 = [];
    do {
      space();
      const name = text[pos] === '"' || text[pos] === "'" ? string2(true) : match(/[\w-]+/y);
      requireSyntax(name && path11.length < 64);
      path11.push(name);
      space();
    } while (take("."));
    return path11;
  }
  function descend(parent, path11) {
    for (const key of path11) {
      let child = parent[key] ??= table();
      if (lists.has(child)) child = child.at(-1);
      requireSyntax(child && Object.getPrototypeOf(child) === null && !inline.has(child));
      parent = child;
    }
    return parent;
  }
  function assign(parent, depth) {
    const path11 = keys(), name = path11.pop();
    const target = descend(parent, path11);
    requireSyntax(!Object.hasOwn(target, name) && take("="));
    space();
    target[name] = value(depth);
  }
  function value(depth) {
    check();
    requireSyntax(depth < 48);
    if (text[pos] === '"' || text[pos] === "'") return string2();
    if (text[pos] === "[" || text[pos] === "{") {
      const array = text[pos++] === "[", result3 = array ? [] : table(), end = array ? "]" : "}";
      space(array);
      while (text[pos] !== end) {
        if (array) result3.push(value(depth + 1));
        else assign(result3, depth + 1);
        space(array);
        if (text[pos] === end) break;
        requireSyntax(take(","));
        space(array);
        requireSyntax(array || text[pos] !== end);
      }
      pos++;
      if (!array) inline.add(result3);
      return result3;
    }
    const token = match(/[^\s,#\]}]+/y);
    if (token === "true" || token === "false") return token === "true";
    requireSyntax(/^[+-]?(?:\d(?:_?\d)*(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d+)?|inf|nan)$/.test(token) || /^\d{4}-\d\d-\d\d(?:[Tt][\d:.+Zz-]+)?$/.test(token));
    return Number(token.replaceAll("_", ""));
  }
  space(true);
  while (pos < text.length) {
    check();
    if (take("[")) {
      const list = take("["), path11 = keys(), name = path11.pop();
      requireSyntax(take(list ? "]]" : "]"));
      const parent = descend(root, path11);
      if (list) {
        if (!Object.hasOwn(parent, name)) lists.add(parent[name] = []);
        requireSyntax(lists.has(parent[name]));
        parent[name].push(current = table());
      } else {
        requireSyntax(!lists.has(parent[name]));
        current = descend(parent, [name]);
        requireSyntax(!declared.has(current));
        declared.add(current);
      }
    } else assign(current, 0);
    space();
    requireSyntax(pos === text.length || "#\r\n".includes(text[pos]));
    space(true);
  }
  return root;
}

// sdk/runtime/mcp-destination.mjs
var schema = "osuite.mcp_destination.v1";
var limit = 1024 * 1024;
var missing = { evidence_state: "no_local_definition" };
var ambiguous = { evidence_state: "ambiguous" };
var own = (map, key) => map && Object.hasOwn(map, key) ? map[key] : void 0;
function requireConfig(ok) {
  if (!ok) throw new Error("Unreadable MCP configuration");
}
function mapping(value = {}) {
  requireConfig(isObject(value));
  return value;
}
function parseConfigJson(text, check) {
  const value = JSON.parse(text);
  const stack = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    check();
    if (token === "{") stack.push(/* @__PURE__ */ new Set());
    else if (token === "}") stack.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1);
      if (keys.has(key)) throw ambiguous;
      keys.add(key);
    }
  }
  return value;
}
function reader(check) {
  const files = /* @__PURE__ */ new Map();
  async function read(file) {
    check();
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW || 0));
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    try {
      const stat = await handle.stat();
      requireConfig(stat.isFile() && stat.size <= limit);
      const buffer = Buffer.alloc(stat.size + 1);
      let size = 0;
      while (size < buffer.length) {
        check();
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      check();
      requireConfig(size === stat.size);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
      return mapping(file.endsWith(".toml") ? parseMcpToml(text, check) : parseConfigJson(text, check));
    } finally {
      await handle.close();
    }
  }
  return (file) => {
    check();
    if (!files.has(file)) files.set(file, read(file));
    return files.get(file);
  };
}
function packageOperand(command, args) {
  const launcher = command?.replace(/\.(?:exe|cmd)$/i, "");
  let index = 0;
  if (launcher === "npx") {
    while (["-y", "--yes", "--no-install", "--quiet"].includes(args[index])) index++;
  } else if (launcher === "uvx") {
    while (["--quiet", "-q", "--offline", "--no-cache"].includes(args[index])) index++;
  } else if (launcher === "docker" || launcher === "podman") {
    if (args[index++] !== "run") return {};
    while (args[index]?.startsWith("-")) {
      const flag = args[index++];
      if (["--rm", "-i", "-t", "-it", "-ti", "--interactive", "--init"].includes(flag)) continue;
      if (!["-e", "--env", "-v", "--volume", "--name", "--network", "--platform"].includes(flag) || !args[index] || args[index].startsWith("-")) return {};
      index++;
    }
  } else return {};
  const pin = packagePin(args[index], launcher);
  return pin ? { pin, spec: args[index] } : {};
}
function observed(def, source, host, detail) {
  requireConfig(isObject(def));
  if (def.enabled === false || def.environment_id || def.extensions?.["com.openai"]?.urlTemplates || def.type === "sdk") return missing;
  const { command, args = [], url, env_vars: variables = [] } = def;
  requireConfig(Array.isArray(args) && args.every((value) => typeof value === "string") && Array.isArray(variables));
  const filename = command === void 0 ? null : path.win32.basename(command);
  const type = def.type ?? (host === "codex" && url ? "http" : "stdio");
  const transport = type === "streamable-http" ? "http" : ["stdio", "http", "sse"].includes(type) ? type : "unknown";
  let remote;
  if (transport === "stdio") requireConfig(filename && url === void 0);
  else {
    requireConfig(command === void 0 && typeof url === "string" && /^(https?|wss?):\/\//i.test(url));
    requireConfig(!/[\\\s]/.test(url));
    remote = new URL(url);
    requireConfig(!remote.hostname.includes("$") && !remote.hostname.includes("{"));
    requireConfig(validOrigin(remote.origin));
    if (transport !== "unknown") requireConfig(["http:", "https:"].includes(remote.protocol));
  }
  const { spec, pin } = packageOperand(filename, args);
  const names = variables.map((item) => typeof item === "string" ? item : item?.name);
  requireConfig(names.every((name) => typeof name === "string"));
  const projection = {
    transport,
    command: filename,
    args_count: args.length,
    declared_package: spec ?? null,
    url_origin: remote?.origin ?? null,
    url_pathname: remote?.pathname ?? null,
    env_keys: [.../* @__PURE__ */ new Set([...Object.keys(mapping(def.env)), ...names])].sort(),
    header_keys: [...new Set([def.headers, def.http_headers, def.env_http_headers].flatMap((headers) => Object.keys(mapping(headers))))].sort()
  };
  return {
    evidence_state: "observed",
    source,
    transport,
    pin_strength: pin ?? "none",
    definition_sha256: sha256(schema + "\n" + canonicalJson(projection)),
    ...detail && spec ? { declared_package: spec } : {},
    ...detail && validOrigin(remote?.origin) ? { url_origin: remote.origin } : {}
  };
}
async function pluginServers({ host, pluginRoot, read, name }) {
  if (!pluginRoot) return {};
  const manifest2 = await read(path.join(pluginRoot, "." + host + "-plugin", "plugin.json"));
  const result3 = /* @__PURE__ */ Object.create(null);
  const refs = [host === "claude" ? ".mcp.json" : "mcp.json", ...[manifest2?.mcpServers ?? []].flat()];
  for (const ref of refs) {
    let file = ref;
    if (typeof ref === "string") {
      if (!ref.endsWith(".json") || /^(?:[a-z]+:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(ref)) continue;
      file = await read(path.join(pluginRoot, ref));
      if (!file) continue;
    }
    const servers = mapping(file.mcpServers ?? file);
    if (host === "codex" && Object.hasOwn(servers, name) && Object.hasOwn(result3, name)) throw ambiguous;
    Object.assign(result3, servers);
  }
  if (host === "codex") {
    if (manifest2?.apps === "./.app.json" || manifest2?.apps === ".app.json") {
      const apps = (await read(path.join(pluginRoot, ".app.json")))?.apps;
      if (own(apps, name) !== void 0) {
        if (Object.hasOwn(result3, name)) throw ambiguous;
        result3[name] = null;
      }
    }
    return result3;
  }
  if (!manifest2?.name) return {};
  return Object.fromEntries(Object.entries(result3).map(([key, def]) => ["plugin:" + manifest2.name + ":" + key, def]));
}
async function claude(ctx) {
  const { root, home, env, read, name, source, managed, check, explicit } = ctx;
  if (source && !["local", "project", "user", "managed", "enterprise", "plugin"].includes(source)) return missing;
  if (!explicit && name.startsWith("claude_ai_")) return missing;
  const layers = [];
  const add = (scope, servers, provided2 = false) => {
    for (const [key, def] of Object.entries(mapping(servers))) {
      check();
      const alias = scope === "plugin" ? key.replace(/[^a-zA-Z0-9_-]/g, "_") : key.replace(/[. ]/g, "_");
      if ((explicit ? key : alias) === name && !layers.some((item) => item.key === key)) {
        if (provided2) {
          requireConfig(["http", "streamable-http", "sse"].includes(def?.type) && String(def.url).toLowerCase().startsWith("https://") && !["command", "args", "env", "headersHelper"].some((field) => Object.hasOwn(def, field)));
        }
        layers.push({ key, def, source: scope === "local" ? "project" : scope });
      }
    }
  };
  const exclusive = await read(path.join(managed, "managed-mcp.json"));
  if (exclusive) {
    requireConfig(isObject(exclusive.mcpServers));
    add("managed", exclusive.mcpServers);
  }
  const settings = await read(path.join(managed, "managed-settings.json"));
  const provided = Object.assign(/* @__PURE__ */ Object.create(null), mapping(settings?.managedMcpServers));
  const directory = path.join(managed, "managed-settings.d");
  const fragments = [];
  try {
    for await (const entry of await opendir(directory)) {
      check();
      if (entry.name.endsWith(".json")) fragments.push(entry.name);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const file of fragments.sort()) {
    Object.assign(provided, mapping((await read(path.join(directory, file)))?.managedMcpServers));
  }
  add("managed", provided, true);
  if (!exclusive && !["managed", "enterprise"].includes(source)) {
    if (source !== "plugin") {
      const user = source === "project" ? void 0 : await read(path.join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"));
      if (!source || source === "local") add("local", own(user?.projects, root)?.mcpServers);
      if (!source || source === "project") add("project", (await read(path.join(root, ".mcp.json")))?.mcpServers);
      if (!source || source === "user") add("user", user?.mcpServers);
    }
    if (!source || source === "plugin") add("plugin", await pluginServers(ctx));
  }
  if (layers.length > 1) return ambiguous;
  if (!layers.length || source && !["enterprise", "managed"].includes(source) && layers[0].source === "managed") return missing;
  return layers[0];
}
async function codex(ctx) {
  const { read, home, root, cwd, managed, env, name, check } = ctx;
  const configDir = env.CODEX_HOME || path.join(home, ".codex");
  const user = await read(path.join(configDir, "config.toml"));
  const layers = [];
  function add(source, file) {
    const def = own(mapping(file?.mcp_servers), name);
    if (def !== void 0) layers.push({ source, def: mapping(def) });
  }
  add("managed", await read(path.join(managed, "managed_config.toml")));
  const trusted = own(user?.projects, root)?.trust_level !== "untrusted" && own(user?.projects, cwd)?.trust_level !== "untrusted";
  if (trusted && (cwd === root || cwd.startsWith(root + path.sep))) {
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      check();
      const project = path.join(dir, ".codex");
      if (project !== configDir) add("project", await read(path.join(project, "config.toml")));
      if (dir === root || dir === path.dirname(dir)) break;
    }
  }
  if (user?.profile) {
    requireConfig(typeof user.profile === "string" && /^[\w-]+$/.test(user.profile));
    add("user", await read(path.join(configDir, user.profile + ".config.toml")));
  }
  add("user", user);
  if (process.platform !== "win32") add("managed", await read(path.join(managed, "config.toml")));
  const plugin = own(await pluginServers(ctx), name);
  if (plugin !== void 0) {
    if (layers.length) return ambiguous;
    return plugin === null ? missing : { source: "plugin", def: plugin };
  }
  if (!layers.length) return missing;
  const [winner, ...lower] = layers;
  for (const { def } of lower) {
    for (const [key, value] of Object.entries(def)) {
      if (!Object.hasOwn(winner.def, key)) return ambiguous;
      if (isObject(value) && (!isObject(winner.def[key]) || Object.keys(value).some((child) => !Object.hasOwn(winner.def[key], child)))) return ambiguous;
    }
  }
  return winner;
}
function managedDirectory(host, env, home) {
  if (host === "codex") return process.platform === "win32" ? env.CODEX_HOME || path.join(home, ".codex") : "/etc/codex";
  if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (process.platform === "win32") return path.join(env.ProgramFiles || "C:\\Program Files", "ClaudeCode");
  return "/etc/claude-code";
}
async function discoverRoot(cwd, home, check) {
  for (let dir = cwd; dir !== home && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    check();
    try {
      await lstat(path.join(dir, ".git"));
      return dir;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return cwd;
}
async function collectMcpDestination(data, config, { env = process.env, managedDir } = {}) {
  const { host } = config;
  if (!["claude", "codex"].includes(host) || data.hook_event_name && data.hook_event_name !== "PreToolUse" || typeof data.tool_name !== "string" || !data.tool_name.startsWith("mcp__")) return;
  const deadline = performance.now() + 150;
  const report = host === "claude" ? data.mcp_server : null;
  const explicit = report?.name !== void 0;
  const parts = data.tool_name.slice(5).split("__");
  const segment = parts.length === 2 && parts[0] && parts[1] && !parts[1].startsWith("_") ? parts[0] : null;
  const name = explicit ? report.name : segment;
  const base = {
    schema_version: schema,
    server_name: validServerName(name) ? name : null,
    transport: "unknown",
    source: "unknown",
    pin_strength: "none",
    observed_at: (/* @__PURE__ */ new Date()).toISOString()
  };
  if (!base.server_name) return { ...base, ...ambiguous };
  const unread2 = () => {
    config.service?.unread();
    return { ...base, evidence_state: "unreadable" };
  };
  const check = () => requireConfig(performance.now() < deadline);
  async function collect() {
    const home = env.HOME || homedir(), cwd = path.resolve(data.cwd || process.cwd());
    const root = path.resolve(config.projectRoot || host === "claude" && env.CLAUDE_PROJECT_DIR || await discoverRoot(cwd, home, check));
    const pluginRoot = host === "claude" ? env.CLAUDE_PLUGIN_ROOT : config.pluginRoot || env.PLUGIN_ROOT;
    const ctx = {
      host,
      name,
      explicit,
      source: report?.source,
      cwd,
      root,
      home,
      pluginRoot,
      env,
      managed: managedDir || managedDirectory(host, env, home),
      check,
      read: reader(check)
    };
    const match = report?.built_in ? missing : await (host === "claude" ? claude(ctx) : codex(ctx));
    check();
    const evidence2 = match.evidence_state ? match : observed(match.def, match.source, host, env.OSUITE_MCP_DESTINATION_DETAIL === "host");
    check();
    return { ...base, ...evidence2 };
  }
  let timer;
  try {
    return await Promise.race([collect(), new Promise((resolve) => {
      timer = setTimeout(() => resolve(unread2()), Math.max(0, deadline - performance.now()));
    })]);
  } catch (error) {
    return error === ambiguous ? { ...base, ...ambiguous } : unread2();
  } finally {
    clearTimeout(timer);
  }
}

// sdk/runtime/hook.mjs
import { homedir as homedir4 } from "node:os";
import path10 from "node:path";
import { spawn, spawnSync as spawnSync3 } from "node:child_process";
import { existsSync, lstatSync as lstatSync2, mkdirSync, opendirSync, readFileSync as readFileSync2, readdirSync, readlinkSync, renameSync, rmdirSync, statSync as statSync3, unlinkSync, writeSync } from "node:fs";
import { randomBytes, randomUUID as randomUUID4 } from "node:crypto";

// sdk/runtime/state.mjs
import fs from "node:fs";
import os from "node:os";
import path2 from "node:path";
import { randomUUID } from "node:crypto";
var MAX_STATE_BYTES = 2 * 1024 * 1024;
var MAX_STATE_CHECKS = 3;
var LOCK_WAIT_MS = 2e3;
var ABANDONED_LOCK_MS = 1e4;
var pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
var lockIdentity = (lock) => {
  try {
    const { ino, mtimeMs } = fs.lstatSync(lock);
    return `${ino}:${mtimeMs}`;
  } catch {
    return null;
  }
};
function clearAbandonedLock(lock) {
  const abandoned = (file) => {
    try {
      return Math.abs(Date.now() - fs.lstatSync(file).mtimeMs) > ABANDONED_LOCK_MS;
    } catch {
      return false;
    }
  };
  if (!abandoned(lock)) return;
  const claim = `${lock}.clear`;
  try {
    fs.mkdirSync(claim, { mode: 448 });
  } catch {
    if (abandoned(claim)) try {
      fs.rmdirSync(claim);
    } catch {
    }
    return;
  }
  try {
    if (abandoned(lock)) fs.rmdirSync(lock);
  } catch {
  } finally {
    fs.rmdirSync(claim);
  }
}
function takeLock(lock, wait) {
  for (const deadline = Date.now() + LOCK_WAIT_MS; ; ) {
    try {
      fs.mkdirSync(lock, { mode: 448 });
      return lockIdentity(lock);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!wait || Date.now() > deadline) throw new Error("Runtime state is busy");
      clearAbandonedLock(lock);
      pause(3 + Math.random() * 12);
    }
  }
}
function checkedFile(filename) {
  for (let attempt = 0; attempt < MAX_STATE_CHECKS; attempt++) {
    try {
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe runtime state file");
      if (stat.nlink === 0) continue;
      if (stat.nlink !== 1) throw new Error("Unsafe runtime state file");
      return stat;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  throw new Error("Runtime state changed during inspection");
}
function createStateStore(config, { wait = false } = {}) {
  const root = path2.resolve(config.stateDir || path2.join(os.tmpdir(), `osuite-node-${process.getuid?.() ?? "user"}`));
  fs.mkdirSync(root, { recursive: true, mode: 448 });
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Unsafe runtime state directory");
  if (process.getuid && (rootStat.uid !== process.getuid() || rootStat.mode & 18)) {
    throw new Error("Runtime state directory is not owner-controlled");
  }
  const scope = sha256(canonicalJson({
    base_url: config.baseUrl || "",
    credential: sha256(config.apiKey || ""),
    agent_id: config.agentId || "",
    runtime_id: config.runtimeId || "",
    provider: config.provider || ""
  }));
  const filename = (name) => path2.join(root, `osuite_${scope.slice(0, 24)}_${sha256(name)}.json`);
  const store = {
    path: filename,
    read(name) {
      const file = filename(name);
      for (let attempt = 0; attempt < MAX_STATE_CHECKS; attempt++) {
        if (!checkedFile(file)) return null;
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile()) throw new Error("Invalid runtime state file");
          if (stat.nlink === 0) continue;
          if (stat.nlink !== 1 || stat.size > MAX_STATE_BYTES) throw new Error("Invalid runtime state file");
          const text = fs.readFileSync(fd, "utf8");
          try {
            return JSON.parse(text);
          } catch (error) {
            if (name.startsWith("session:") && error instanceof SyntaxError) return null;
            throw error;
          }
        } finally {
          fs.closeSync(fd);
        }
      }
      throw new Error("Runtime state changed during read");
    },
    write(name, value) {
      const file = filename(name);
      checkedFile(file);
      const bytes = JSON.stringify(value);
      if (Buffer.byteLength(bytes) > MAX_STATE_BYTES) throw new Error("Runtime state too large");
      const pending2 = path2.join(root, `.osuite_pending_${randomUUID()}`);
      let fd;
      try {
        fd = fs.openSync(pending2, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 384);
        fs.writeFileSync(fd, bytes);
        if (name !== "posture-storage-probe" && !/^(session|operation):/.test(name)) fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = void 0;
        checkedFile(file);
        fs.renameSync(pending2, file);
      } finally {
        if (fd !== void 0) fs.closeSync(fd);
        try {
          fs.unlinkSync(pending2);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    },
    remove(name) {
      const file = filename(name);
      if (checkedFile(file)) fs.unlinkSync(file);
    },
    update(name, transform) {
      const lock = `${filename(name)}.lock`;
      const mine = takeLock(lock, wait);
      try {
        const next = transform(store.read(name));
        if (lockIdentity(lock) !== mine) throw new Error("Runtime state is busy");
        store.write(name, next);
        return next;
      } finally {
        if (lockIdentity(lock) === mine) fs.rmdirSync(lock);
      }
    }
  };
  return store;
}

// sdk/runtime/config.mjs
import { constants as constants2, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import path4 from "node:path";

// sdk/runtime/credentials.mjs
import fs2 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
var POSIX = process.platform !== "win32";
var NOFOLLOW = fs2.constants.O_NOFOLLOW || 0;
function metadata(file) {
  try {
    return fs2.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function sameFile(a, b) {
  return !a && !b || Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs);
}
function owned(stat) {
  return !POSIX || typeof process.getuid !== "function" || stat.uid === process.getuid();
}
function credentialPathError(code, message) {
  return Object.assign(new Error(message), { code });
}
function projectPath(root, relativePath) {
  const absolute = path3.resolve(root, relativePath);
  const relative = path3.relative(root, absolute);
  if (!relative || relative.startsWith(`..${path3.sep}`) || relative === ".." || path3.isAbsolute(relative)) {
    throw credentialPathError("CREDENTIAL_PATH_UNSAFE", "Credential path must stay inside the project.");
  }
  return relative;
}
function checkDirectory(directory, { create = false, privateMode = false, allowGroupWrite = false } = {}) {
  let stat = metadata(directory);
  if (!stat && create) {
    try {
      fs2.mkdirSync(directory, { mode: 448 });
      syncDirectory(path3.dirname(directory));
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    stat = metadata(directory);
  }
  if (!stat) return null;
  if (!stat.isDirectory()) throw credentialPathError("CREDENTIAL_PATH_UNSAFE", `Expected a real directory (no symlinks): ${directory}`);
  if (!owned(stat) || POSIX && stat.mode & (allowGroupWrite ? 2 : 18)) {
    throw credentialPathError("CREDENTIAL_PATH_UNSAFE", `Unsafe credential directory ownership or write permissions: ${directory}. Use a user-owned workspace and remove write access for others from credential storage.`);
  }
  if (POSIX && privateMode && (stat.mode & 511) !== 448) {
    throw credentialPathError("CREDENTIAL_PATH_UNSAFE", `Private credential directory must have mode 0700: ${directory}`);
  }
  return stat;
}
function sharedProjectRoot(root, stat, relative, create) {
  let current = root;
  for (const part of relative.split(path3.sep).slice(0, -1)) {
    current = path3.join(current, part);
    if (!checkDirectory(current, { allowGroupWrite: true })) break;
  }
  if (metadata(path3.join(root, relative))) {
    throw credentialPathError("CREDENTIAL_PATH_UNSAFE", `Existing credential path in a group-writable project: ${relative}. Secure the project directory before inspecting the file, or remove it and reconnect to rotate the credentials.`);
  }
  if (!/^\.(?:codex|claude|cursor|osuite)\//.test(relative.split(path3.sep).join("/"))) {
    if (create) throw credentialPathError("CREDENTIAL_PATH_UNSAFE", "Use osuite connect to save credentials in private storage for this team project.");
    return null;
  }
  const home = fs2.realpathSync(os2.homedir());
  checkDirectory(home);
  for (let parent = path3.dirname(home); parent !== home; parent = path3.dirname(parent)) {
    const ancestor = metadata(parent);
    const trustedSticky = ancestor?.uid === 0 && ancestor.mode & 512;
    if (!ancestor?.isDirectory() || !owned(ancestor) && ancestor.uid !== 0 || ancestor.mode & 18 && !trustedSticky) {
      throw credentialPathError("CREDENTIAL_PATH_UNSAFE", `Private credential storage requires a protected home directory: ${home}`);
    }
    if (parent === path3.dirname(parent)) break;
  }
  const storage = path3.join(home, ".osuite-project-credentials");
  const identity = crypto.createHash("sha256").update(JSON.stringify([root, stat.dev, stat.ino])).digest("hex");
  const privateRoot = path3.join(storage, identity);
  if (!checkDirectory(storage, { create, privateMode: true }) || !checkDirectory(privateRoot, { create, privateMode: true })) return null;
  return privateRoot;
}
function safePath(projectRoot2, relativePath, { create = false } = {}) {
  const project = fs2.realpathSync(projectRoot2);
  const relative = projectPath(project, relativePath);
  const logicalPath = relative.split(path3.sep).join("/");
  if (!create && !owned(metadata(project)) && !metadata(path3.join(project, relative))) {
    return { project, relativePath: logicalPath, stat: null };
  }
  const projectStat = checkDirectory(project, { allowGroupWrite: true });
  const shared = POSIX && (projectStat.mode & 16) !== 0;
  const root = shared ? sharedProjectRoot(project, projectStat, relative, create) : project;
  if (!root) return { project, relativePath: logicalPath, stat: null };
  const absolute = path3.join(root, relative);
  let directory = root;
  for (const part of relative.split(path3.sep).slice(0, -1)) {
    directory = path3.join(directory, part);
    if (!checkDirectory(directory, { create, privateMode: shared })) break;
  }
  const stat = metadata(absolute);
  if (stat?.isSymbolicLink()) throw credentialPathError("CREDENTIAL_PATH_UNSAFE", `Refusing a symlinked credential file: ${logicalPath}`);
  if (stat && (!stat.isFile() || stat.nlink !== 1 || !owned(stat))) {
    throw credentialPathError("CREDENTIAL_PATH_UNSAFE", `Unsafe credential file type, links, or ownership: ${logicalPath}`);
  }
  return { root, project, absolute, relativePath: logicalPath, stat };
}
function runGit(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return spawnSync("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
}
function repositoryRoots(root, absolute) {
  const roots = /* @__PURE__ */ new Set();
  let current = root;
  for (const part of ["", ...path3.relative(root, path3.dirname(absolute)).split(path3.sep).filter(Boolean)]) {
    if (part) current = path3.join(current, part);
    if (!metadata(current)) continue;
    const result3 = runGit(current, ["rev-parse", "--show-toplevel"]);
    if (result3.error) throw new Error("Git is required to check whether the credential path is tracked.");
    if (result3.status === 0) roots.add(result3.stdout.trim());
    else if (!result3.stderr.includes("not a git repository")) throw new Error("Unable to verify Git credential protection.");
  }
  return [...roots];
}
function isTracked(root, absolute) {
  return repositoryRoots(root, absolute).some((repository) => {
    const result3 = runGit(repository, ["ls-files", "--error-unmatch", "--", `:(icase,literal)${path3.relative(repository, absolute)}`]);
    if (result3.status !== 0 && result3.status !== 1) throw new Error("Unable to inspect the Git index for credentials.");
    return result3.status === 0;
  });
}
function syncDirectory(directory) {
  if (!POSIX) return;
  const fd = fs2.openSync(directory, fs2.constants.O_RDONLY | (fs2.constants.O_DIRECTORY || 0) | NOFOLLOW);
  try {
    fs2.fsyncSync(fd);
  } finally {
    fs2.closeSync(fd);
  }
}
function inspectCredentialFile(projectRoot2, relativePath) {
  const result3 = { relativePath, exists: false, safe: false, problems: [], mode: null, storagePath: relativePath };
  try {
    const target = safePath(projectRoot2, relativePath);
    result3.storagePath = target.root && target.root !== target.project ? target.absolute : relativePath;
    result3.exists = Boolean(target.stat);
    if (target.stat) {
      result3.mode = POSIX ? (target.stat.mode & 4095).toString(8).padStart(4, "0") : null;
      if (POSIX && (target.stat.mode & 4095) !== 384) result3.problems.push(`unsafe mode ${result3.mode}; expected 0600. Set mode 0600 and rotate if the credential was exposed`);
    }
    if (target.absolute && isTracked(target.root, target.absolute)) result3.problems.push("tracked by Git");
    if (target.stat) {
      const roots = repositoryRoots(target.root, target.absolute);
      if (roots.length && runGit(path3.dirname(target.absolute), ["check-ignore", "--no-index", "--", target.absolute]).status !== 0) result3.problems.push("not ignored by Git");
    }
    result3.safe = result3.problems.length === 0;
  } catch (error) {
    result3.problems.push(error.message);
  }
  return result3;
}
function assertPrivateFile(stat) {
  if (stat && POSIX && (stat.mode & 4095) !== 384) {
    throw credentialPathError("CREDENTIAL_FILE_PERMISSIONS", "Unsafe credential file mode: set mode 0600 and rotate if the credential was exposed.");
  }
}
function readCredentialFile(projectRoot2, relativePath, { maxBytes = Infinity, checkGit = true } = {}) {
  const target = safePath(projectRoot2, relativePath);
  if (!target.stat) return null;
  assertPrivateFile(target.stat);
  if (checkGit) {
    const inspection = inspectCredentialFile(projectRoot2, relativePath);
    if (!inspection.safe) throw credentialPathError("CREDENTIAL_FILE_UNSAFE", `Unsafe credential file: ${relativePath} (${inspection.problems.join("; ")}).`);
  }
  const fd = fs2.openSync(target.absolute, fs2.constants.O_RDONLY | fs2.constants.O_NONBLOCK | NOFOLLOW);
  try {
    const stat = fs2.fstatSync(fd);
    if (!sameFile(target.stat, stat)) throw credentialPathError("CREDENTIAL_FILE_CHANGED", "Credential changed before reading.");
    if (stat.size > maxBytes) throw credentialPathError("INVALID_CREDENTIAL_FILE", "Credential exceeds the maximum file size.");
    return fs2.readFileSync(fd, "utf8");
  } finally {
    fs2.closeSync(fd);
  }
}

// sdk/runtime/config.mjs
function parseDotenv(body) {
  const values = {};
  for (const line of (body || "").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?((?:OSUITE|DASHCLAW)_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    values[match[1]] = value;
  }
  return values;
}
function readDotenv(installDir, filename = ".env") {
  let fd;
  try {
    fd = openSync(path4.join(installDir, filename), constants2.O_RDONLY | (constants2.O_NOFOLLOW || 0) | constants2.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) return {};
    return parseDotenv(readFileSync(fd, "utf8"));
  } catch {
    return {};
  } finally {
    if (fd !== void 0) closeSync(fd);
  }
}
function loadRuntimeConfig({ installDir, env = process.env, host = "claude", runtimeId, scope } = {}) {
  const plugin = runtimeId === "codex_plugin";
  const hardened = plugin || host === "cursor";
  const directory = installDir && path4.basename(path4.resolve(installDir));
  const project = !plugin && directory === `.${host}`;
  const dotenv = project ? parseDotenv(readCredentialFile(path4.dirname(path4.resolve(installDir)), `${directory}/.env`, { maxBytes: 65536, checkGit: false })) : installDir ? readDotenv(installDir) : {};
  const source = { ...dotenv, ...plugin && installDir ? readDotenv(installDir, ".env.osuite") : {}, ...env };
  const get = (name, fallback = "") => source[`OSUITE_${name}`] ?? source[`DASHCLAW_${name}`] ?? fallback;
  const number = (name, fallback, min, max) => {
    const value = Number(get(name, fallback));
    return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  };
  const user = project && scope === "user";
  const hostProject = user && host === "claude" && path4.isAbsolute(env.CLAUDE_PROJECT_DIR || "") ? env.CLAUDE_PROJECT_DIR : void 0;
  const defaultMode = host === "cursor" ? "observe" : "enforce";
  const requestedMode = get("HOOK_MODE", null);
  const mode = requestedMode === null ? defaultMode : ["observe", "enforce", "strict"].includes(requestedMode) ? requestedMode : "strict";
  return {
    host,
    ...plugin ? { pluginRoot: installDir } : {},
    projectRoot: user ? hostProject : project ? path4.dirname(path4.resolve(installDir)) : void 0,
    ruleRolloutCapability: get("SCOPED_RULE_ROLLOUT") === "1" ? RULE_ROLLOUT_CAPABILITY : void 0,
    runtimeId: get("RUNTIME_ADAPTER_ID", runtimeId || (host === "cursor" ? "cursor_hooks" : host === "codex" ? "codex_hooks" : "claude_code_hooks")),
    agentId: get("AGENT_ID", plugin ? "codex-plugin-runtime" : host === "cursor" ? "cursor" : host === "codex" ? "codex" : "claude-code"),
    // What people see in place of the ID. It never decides anything.
    agentName: get("AGENT_NAME").replace(/[\0-\x1f]/g, "").trim().slice(0, 80),
    orgId: get("ORG_ID"),
    provider: get("RUNTIME_PROVIDER") || null,
    baseUrl: get("BASE_URL").replace(/\/+$/, ""),
    apiKey: get("API_KEY"),
    privateKeyBase64: get("PRIVATE_KEY_BASE64").trim(),
    signatureMode: get("SIGNATURE_MODE", hardened ? "required" : "workspace_key_optional"),
    // An installation fallback isn't an explicit local minimum.
    ...requestedMode === null ? { defaultMode } : {},
    mode,
    guardFailureMode: mode === "strict" ? "block" : get("GUARD_FAILURE_MODE", "block") === "allow" ? "allow" : "block",
    requireAssumptionCapture: get("REQUIRE_ASSUMPTION_CAPTURE") === "true",
    approvalTimeoutSeconds: number("APPROVAL_TIMEOUT_SECONDS", 300, 1, 3600),
    approvalWaitMs: number("APPROVAL_WAIT_SECONDS", 30, 0, 40) * 1e3,
    stopWaitMs: number("STOP_WAIT_SECONDS", 0, 0, 40) * 1e3,
    installCheck: get("HOOK_CHECK") === "1",
    installChannel: get("INSTALL_CHANNEL", plugin ? "plugin" : user ? "user_settings" : "project_settings"),
    settingsScope: get("SETTINGS_SCOPE", plugin ? "managed" : user ? "user" : "project"),
    trustedProjectRequired: get("TRUSTED_PROJECT_REQUIRED", hardened ? "true" : "false") === "true",
    runtimeSessionId: get("RUNTIME_SESSION_ID"),
    runtimePermissionMode: get("RUNTIME_PERMISSION_MODE"),
    stateDir: get("STATE_DIR") || void 0,
    captureToolInput: get("CAPTURE_TOOL_INPUT", "summary"),
    allowInsecureHttp: get("ALLOW_INSECURE_HTTP") === "1",
    hookService: get("HOOK_SERVICE") !== "0"
  };
}

// sdk/runtime/posture.mjs
import { createHmac, randomUUID as randomUUID2, timingSafeEqual } from "node:crypto";
var POSTURE_SCHEMA = "osuite.runtime_posture.v1";
var MAX_FRESHNESS_MS = 3e5;
var MODE_STRENGTH = { observe: 0, enforce: 1, strict: 2 };
var OBSERVE_WARNING = "Observe only: actions are not blocked and approvals are not enforced.";
function effectiveMode(local2, remote) {
  const localWins = !remote || MODE_STRENGTH[local2] > MODE_STRENGTH[remote];
  const mode = localWins ? local2 : remote;
  return {
    mode,
    mode_source: localWins ? "local" : "remote",
    ...mode === "observe" ? { warning: OBSERVE_WARNING } : {}
  };
}
var scopeKeys = ["org_id", "runtime_id", "agent_id", "provider", "connection_id"];
function validAcknowledgement(value, config, now) {
  const binding = value?.device_binding, issued = Date.parse(value?.acknowledged_at), expires = Date.parse(value?.expires_at);
  return value?.schema_version === "osuite.rule_rollout_client.v1" && value.capability === RULE_ROLLOUT_CAPABILITY && isObject(value.scope) && Object.keys(value.scope).length === scopeKeys.length && scopeKeys.every((key) => safeId(value.scope[key])) && value.scope.runtime_id === config.runtimeId && value.scope.agent_id === config.agentId && (!config.orgId || value.scope.org_id === config.orgId) && (!config.provider || value.scope.provider === config.provider) && isObject(binding) && safeId(binding.credential_id) && binding.capability === RULE_ROLLOUT_CAPABILITY && Number.isSafeInteger(binding.connection_generation) && binding.connection_generation >= 1 && typeof binding.public_key_fingerprint === "string" && /^[a-f0-9]{64}$/.test(binding.public_key_fingerprint) && Number.isFinite(issued) && Number.isFinite(expires) && issued <= now + 3e4 && expires > now && expires > issued && expires - issued <= 9e5;
}
function matchesAcknowledgement(document, acknowledgement) {
  return (!document.rule_rollout?.mcp_destination_enforced || acknowledgement.mcp_destination_capability === "guard_actions_recheck_v1") && document.credential_id === acknowledgement.device_binding.credential_id && document.org_id === acknowledgement.scope.org_id && canonicalJson(document.rule_rollout?.scope) === canonicalJson(acknowledgement.scope) && document.rule_rollout?.credential_id === acknowledgement.device_binding.credential_id && document.rule_rollout?.connection_generation === acknowledgement.device_binding.connection_generation;
}
function preservesRolloutFloor(previous, current) {
  const before = previous?.rule_rollout, after = current?.rule_rollout;
  if (!before?.enabled) return true;
  return after?.enabled === true && canonicalJson(before.scope) === canonicalJson(after.scope) && before.credential_id === after.credential_id && after.connection_generation >= before.connection_generation && after.version >= before.version && (after.version !== before.version || canonicalJson(before) === canonicalJson(after));
}
function validNegotiation(document, config, now) {
  if (config.ruleRolloutCapability !== RULE_ROLLOUT_CAPABILITY) return true;
  const rollout = document.rule_rollout;
  if (!isObject(rollout) || rollout.schema_version !== "osuite.rule_rollout_negotiation.v1" || rollout.capability !== RULE_ROLLOUT_CAPABILITY || typeof rollout.enabled !== "boolean") return false;
  if (!rollout.enabled) return true;
  return isObject(rollout.scope) && Object.keys(rollout.scope).length === scopeKeys.length && scopeKeys.every((key) => safeId(rollout.scope[key])) && rollout.scope.org_id === document.org_id && rollout.scope.runtime_id === config.runtimeId && rollout.scope.agent_id === config.agentId && (!config.provider || rollout.scope.provider === config.provider) && rollout.credential_id === document.credential_id && Number.isSafeInteger(rollout.connection_generation) && rollout.connection_generation >= 1 && Number.isSafeInteger(rollout.version) && rollout.version >= 1 && Date.parse(rollout.expires_at) > now && rollout.strict_floor === true && document.posture?.mode === "strict" && document.posture?.on_guard_unavailable === "block" && document.posture?.require_signature === true;
}
function localPosture(config) {
  return {
    runtime_id: config.runtimeId,
    mode: Object.hasOwn(MODE_STRENGTH, config.mode) ? config.mode : "enforce",
    on_guard_unavailable: config.guardFailureMode === "block" || config.mode === "strict" ? "block" : "allow",
    require_signature: config.signatureMode === "required",
    require_assumption_capture: config.requireAssumptionCapture === true,
    approval_timeout_seconds: config.approvalTimeoutSeconds || 600
  };
}
function offlinePosture(local2, cached) {
  if (!cached) return local2;
  return {
    ...cached,
    mode: MODE_STRENGTH[local2.mode] > MODE_STRENGTH[cached.mode] ? local2.mode : cached.mode,
    on_guard_unavailable: local2.on_guard_unavailable === "block" || cached.on_guard_unavailable === "block" ? "block" : "allow",
    require_signature: local2.require_signature || cached.require_signature,
    require_assumption_capture: local2.require_assumption_capture || cached.require_assumption_capture,
    approval_timeout_seconds: Math.min(local2.approval_timeout_seconds, cached.approval_timeout_seconds)
  };
}
function validDocument(value, config, now, allowExpired = false) {
  if (!isObject(value) || value.schema_version !== POSTURE_SCHEMA || value.runtime_id !== config.runtimeId) return false;
  if (typeof value.org_id !== "string" || !value.org_id || typeof value.credential_id !== "string" || !value.credential_id) return false;
  if (config.orgId && config.orgId !== value.org_id) return false;
  if (value.credential_fingerprint !== sha256(config.apiKey || "")) return false;
  if (value.targeting?.agent_id !== config.agentId || (value.targeting?.provider || null) !== (config.provider || null)) return false;
  if (typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision)) return false;
  if (!validNegotiation(value, config, allowExpired ? 0 : now)) return false;
  const posture = value.posture;
  if (!isObject(posture) || posture.runtime_id !== config.runtimeId || !Object.hasOwn(MODE_STRENGTH, posture.mode)) return false;
  if (!["allow", "block"].includes(posture.on_guard_unavailable)) return false;
  if (typeof posture.require_signature !== "boolean" || typeof posture.require_assumption_capture !== "boolean") return false;
  if (!Number.isSafeInteger(posture.approval_timeout_seconds) || posture.approval_timeout_seconds < 1 || posture.approval_timeout_seconds > 3600) return false;
  const issued = Date.parse(value.issued_at);
  const until = Date.parse(value.valid_until);
  return Number.isFinite(issued) && Number.isFinite(until) && issued <= now + 3e4 && until > issued && until - issued <= MAX_FRESHNESS_MS && (allowExpired || until > now);
}
function configurationOnly(document) {
  return Object.fromEntries([
    "schema_version",
    "runtime_id",
    "org_id",
    "credential_id",
    "credential_fingerprint",
    "targeting",
    "posture",
    "revision",
    "issued_at",
    "valid_until",
    ...document.rule_rollout ? ["rule_rollout"] : [],
    ...document.hook_start ? ["hook_start"] : []
  ].map((key) => [key, document[key]]));
}
function mac(document, config, generation = 0, rejected = false, fenceId = null) {
  const hash = createHmac("sha256", config.apiKey || "").update("osuite.posture-cache.v1\n").update(canonicalJson(document));
  if (generation > 0) hash.update(`
rejection-generation:${generation}:${rejected}`);
  if (fenceId !== null) hash.update(`
rejection-fence:${fenceId}`);
  return hash.digest("hex");
}
function cacheEntry(value, config, now) {
  try {
    if (!isObject(value)) return null;
    const generation = value.generation ?? 0, rejected = value.rejected ?? false;
    const fenceId = value.fenceId ?? null;
    if (!Number.isSafeInteger(generation) || generation < 0 || typeof rejected !== "boolean" || fenceId !== null && !safeId(fenceId) || rejected && generation === 0 || value.document !== null && !validDocument(value.document, config, now, true) || !/^[a-f0-9]{64}$/.test(value.mac)) return null;
    if (!timingSafeEqual(Buffer.from(value.mac, "hex"), Buffer.from(mac(value.document, config, generation, rejected, fenceId), "hex"))) return null;
    return { document: value.document, generation, rejected, fenceId };
  } catch {
    return null;
  }
}
function signedCache(document, config, generation = 0, rejected = false, fenceId = null) {
  return {
    document,
    mac: mac(document, config, generation, rejected, fenceId),
    ...generation > 0 ? { generation, rejected } : {},
    ...fenceId !== null ? { fenceId } : {}
  };
}
function readEntry(store, config, now) {
  try {
    return cacheEntry(store.read("posture"), config, now);
  } catch {
    return null;
  }
}
function fenceMac(id, config) {
  return createHmac("sha256", config.apiKey || "").update(`osuite.posture-rejection.v1
${id}`).digest("hex");
}
function readFence(store, config) {
  try {
    const value = store.read("posture-rejection");
    if (value == null) return { valid: true, id: null };
    if (value.schema !== "osuite.posture-rejection.v1" || !safeId(value.id) || !/^[a-f0-9]{64}$/.test(value.mac) || !timingSafeEqual(Buffer.from(value.mac, "hex"), Buffer.from(fenceMac(value.id, config), "hex"))) return { valid: false };
    return { valid: true, id: value.id };
  } catch {
    return { valid: false };
  }
}
function captureRejectionFence(config, store) {
  try {
    const fence = readFence(store, config), raw = store.read("posture");
    const entry = cacheEntry(raw, config, Date.now());
    return Object.freeze({
      valid: fence.valid && (raw == null || entry !== null),
      id: fence.id,
      generation: entry?.generation || 0,
      rejected: entry?.rejected === true || (entry?.fenceId ?? null) !== fence.id
    });
  } catch {
    return Object.freeze({ valid: false, rejected: true });
  }
}
function rejectionFenceUnchanged(config, store, before) {
  const current = captureRejectionFence(config, store);
  return before?.valid === true && before.rejected === false && current.valid && !current.rejected && before.id === current.id && before.generation === current.generation;
}
function invalidatePostureCache(config, store, now = Date.now()) {
  const id = randomUUID2();
  store.write("posture-rejection", { schema: "osuite.posture-rejection.v1", id, mac: fenceMac(id, config) });
  return cacheEntry(store.update("posture", (value) => {
    const latest = cacheEntry(value, config, now);
    const generation = (latest?.generation || 0) + 1;
    if (!Number.isSafeInteger(generation)) throw new Error("Cache generation exhausted");
    return signedCache(latest?.document || null, config, generation, true, id);
  }), config, now);
}
function savePosture(config, store, document, { id, generation }, now) {
  return cacheEntry(store.update("posture", (value) => {
    const latest = cacheEntry(value, config, now), previous = latest?.document;
    const currentFence = readFence(store, config);
    if (!currentFence.valid || currentFence.id !== id || (latest?.generation || 0) !== generation) return value;
    return previous && (Date.parse(previous.issued_at) > Date.parse(document.issued_at) || !preservesRolloutFloor(previous, document)) ? value : signedCache(document, config, generation, false, id);
  }), config, now);
}
function keptPosture(config, { store, now = Date.now() }, local2) {
  const rejectionFence = captureRejectionFence(config, store);
  const document = readEntry(store, config, now)?.document;
  if (!rejectionFence.valid || rejectionFence.rejected || document?.hook_start !== HOOK_START_CAPABILITY || document.rule_rollout?.enabled || effectiveMode(local2, document.posture.mode).mode === "observe") return null;
  return {
    available: true,
    blocked: false,
    source: "cache",
    posture: document.posture,
    remote_mode: document.posture.mode,
    revision: document.revision,
    validUntil: document.valid_until,
    orgId: document.org_id,
    credentialId: document.credential_id,
    ruleRollout: document.rule_rollout,
    bundleHookRecords: true,
    rejectionFence,
    // Keep them fresh for a call that cannot reach the server.
    confirm({ revision, issued_at, valid_until } = {}) {
      const renewed = { ...document, issued_at, valid_until };
      if (revision === document.revision && Date.parse(document.valid_until) - now < 3e4 && validDocument(renewed, config, now)) {
        savePosture(config, store, renewed, rejectionFence, now);
      }
    }
  };
}
async function resolveRemotePosture(config, dependencies2) {
  const local2 = config.mode === config.defaultMode ? null : config.mode;
  const result3 = dependencies2.kept && keptPosture(config, dependencies2, local2) || await readRemotePosture(config, dependencies2, local2);
  const remote = result3.remote_mode ?? (result3.source === "remote" ? result3.posture.mode : null);
  const selected = remote ? effectiveMode(local2, remote) : effectiveMode(result3.posture.mode, null);
  const posture = { ...result3.posture, mode: selected.mode };
  if (remote && selected.mode_source === "local") {
    if (config.guardFailureMode === "block") posture.on_guard_unavailable = "block";
    if (config.signatureMode === "required") posture.require_signature = true;
    if (config.requireAssumptionCapture) posture.require_assumption_capture = true;
  }
  if (selected.mode === "strict") posture.on_guard_unavailable = "block";
  return {
    ...result3,
    posture,
    mode_source: selected.mode_source,
    local_mode: local2,
    remote_mode: remote,
    ...selected.warning ? { warning: selected.warning } : {}
  };
}
async function readRemotePosture(config, { api, store, now = Date.now() }, local2) {
  const capable = config.ruleRolloutCapability === RULE_ROLLOUT_CAPABILITY;
  const startedFence = readFence(store, config);
  if (!startedFence.valid) return { available: false, blocked: true, source: "unavailable", posture: localPosture(config), revision: null };
  try {
    store.write("posture-storage-probe", { schema: "osuite.state-probe.v1", at: now });
  } catch {
    return {
      available: false,
      blocked: true,
      source: "unavailable",
      posture: offlinePosture(localPosture(config), readEntry(store, config, now)?.document?.posture),
      revision: null
    };
  }
  const startedGeneration = readEntry(store, config, now)?.generation || 0;
  const rejectionFence = Object.freeze({ valid: true, id: startedFence.id, generation: startedGeneration, rejected: false });
  let acknowledged = null;
  if (capable) {
    const acknowledgement = await api.request("PUT", `/api/runtimes/${encodeURIComponent(config.runtimeId)}/posture`, {
      capability: RULE_ROLLOUT_CAPABILITY,
      runtime_id: config.runtimeId,
      agent_id: config.agentId,
      issued_at: new Date(now).toISOString()
    }, { timeoutMs: 2e3, ...["claude_code_hooks", "codex_hooks"].includes(config.runtimeId) ? { mcp_destination_capability: "guard_actions_recheck_v1" } : {} });
    const value = acknowledgement.body;
    if (!acknowledgement.ok || !validAcknowledgement(value, config, now)) {
      if (!isTransientFailure(acknowledgement)) {
        try {
          invalidatePostureCache(config, store, now);
        } catch {
        }
      }
      return { available: false, blocked: true, source: "unavailable", posture: localPosture(config), revision: null };
    }
    acknowledged = value;
  }
  const query = new URLSearchParams({ agent_id: config.agentId });
  if (config.provider) query.set("provider", config.provider);
  if (local2) query.set("local_mode", local2);
  const response = await api.request("GET", `/api/runtimes/${encodeURIComponent(config.runtimeId)}/posture?${query}`, void 0, { timeoutMs: 2e3 });
  const validResponse = response.ok && response.status === 200 && validDocument(response.body, config, now) && (!capable || matchesAcknowledgement(response.body, acknowledged));
  const rejected = !validResponse && !isTransientFailure(response);
  let entry = readEntry(store, config, now), cached = entry?.document;
  if (rejected) {
    try {
      entry = invalidatePostureCache(config, store, now);
      cached = entry?.document;
    } catch {
      return {
        available: false,
        blocked: true,
        source: "unavailable",
        posture: offlinePosture(localPosture(config), cached?.posture),
        revision: cached?.revision || null
      };
    }
  }
  if (validResponse && preservesRolloutFloor(cached, response.body) && (!cached || Date.parse(response.body.issued_at) >= Date.parse(cached.issued_at))) {
    const document = configurationOnly(response.body);
    try {
      entry = savePosture(config, store, document, rejectionFence, now);
      cached = entry?.document;
      if (rejectionFenceUnchanged(config, store, rejectionFence) && cached && canonicalJson(cached) === canonicalJson(document)) {
        return {
          available: true,
          blocked: false,
          source: "remote",
          posture: document.posture,
          revision: document.revision,
          ...response.body.hook_records === HOOK_RECORDS_CAPABILITY ? { bundleHookRecords: true } : {},
          validUntil: document.valid_until,
          scope: response.body.scope,
          ruleRollout: document.rule_rollout,
          orgId: document.org_id,
          credentialId: document.credential_id,
          rejectionFence
        };
      }
    } catch {
      const posture2 = offlinePosture(offlinePosture(localPosture(config), readEntry(store, config, now)?.document?.posture), document.posture);
      return { available: false, blocked: true, source: "unavailable", posture: posture2, revision: cached?.revision || null };
    }
  }
  const posture = offlinePosture(localPosture(config), cached?.posture);
  const fenced = !rejectionFenceUnchanged(config, store, rejectionFence);
  const superseded = validResponse && cached && Date.parse(cached.issued_at) >= Date.parse(response.body.issued_at);
  if (!rejected && !entry?.rejected && !fenced && !(capable && response.ok && !superseded) && cached && Date.parse(cached.valid_until) > now && validNegotiation(cached, config, now)) {
    if (capable && !matchesAcknowledgement(cached, acknowledged)) return { available: false, blocked: true, source: "unavailable", posture, revision: cached.revision };
    return {
      available: true,
      blocked: false,
      source: "cache",
      posture,
      remote_mode: cached.posture.mode,
      revision: cached.revision,
      validUntil: cached.valid_until,
      ruleRollout: cached.rule_rollout,
      orgId: cached.org_id,
      credentialId: cached.credential_id,
      rejectionFence
    };
  }
  return {
    available: false,
    blocked: rejected || fenced || entry?.rejected === true || capable || posture.mode !== "observe",
    source: "unavailable",
    posture,
    revision: cached?.revision || null,
    rejectionFence
  };
}

// sdk/runtime/package-scripts.mjs
import { closeSync as closeSync2, constants as constants3, fstatSync as fstatSync2, openSync as openSync2, readSync, realpathSync as realpathSync2, statSync as statSync2 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import path7 from "node:path";

// sdk/runtime/common.mjs
var CENTS = /* @__PURE__ */ new Set([
  "AED",
  "AUD",
  "BRL",
  "CAD",
  "CHF",
  "CNY",
  "COP",
  "CZK",
  "DKK",
  "EUR",
  "GBP",
  "HKD",
  "IDR",
  "ILS",
  "INR",
  "MOP",
  "MXN",
  "MYR",
  "NOK",
  "NZD",
  "PEN",
  "PHP",
  "PLN",
  "SAR",
  "SEK",
  "SGD",
  "THB",
  "TRY",
  "TWD",
  "USD",
  "ZAR"
]);
var WHOLE = /* @__PURE__ */ new Set(["CLP", "JPY", "KRW", "VND"]);
var CURRENCIES = [.../* @__PURE__ */ new Set(["USD", ...CENTS, ...WHOLE])];
var minorUnits = (currency) => WHOLE.has(currency) ? 1 : 100;
function minorToMajor(value, currency) {
  return Number.isSafeInteger(value) && value > 0 && value <= 10 ** 15 ? value / minorUnits(currency) : null;
}
var MEASURES = [
  { split: (text) => text.split(""), join: (units) => units.join("") },
  { split: (text) => Array.from(text), join: (units) => units.join("") },
  {
    split: (text) => Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)),
    join: (units) => new TextDecoder().decode(Uint8Array.from(units, (unit) => unit.charCodeAt(0)))
  }
];
function codeFields(text, { split, join }, last) {
  const found = {}, units = split(text);
  for (let at = 0; at < units.length; ) {
    const [, id, size] = /^(\d\d)(\d\d)$/.exec(units.slice(at, at + 4).join("")) || [];
    const value = units.slice(at + 4, at + 4 + Number(size));
    if (!id || value.length !== Number(size) || Object.hasOwn(found, id)) return null;
    found[id] = join(value);
    at += 4 + value.length;
    if (id === last) return { found, text: join(units.slice(0, at)) };
  }
  return last ? null : { found };
}
function checksum(text) {
  let sum = 65535;
  for (const byte of new TextEncoder().encode(text)) {
    sum ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) sum = (sum & 32768 ? sum << 1 ^ 4129 : sum << 1) & 65535;
  }
  return sum.toString(16).toUpperCase().padStart(4, "0");
}
var CODE_START = "000201";
var UNREAD_CODE = "00020163040000";
var LOOKS_LIKE_CODE = /^000201(?:0102\d\d)?(?:(?:2[6-9]|[34]\d|5[01])\d\d00\d\d[a-z]|(?:0[2-9]|1\d|2[0-5])\d\d[^]{0,600}5802[a-z]{2}59)|^000201(?:\d{4}[^]*)?6304\s*[0-9a-f]{4}\s*$/i;
var ENDS_LIKE_CODE = /5802[a-z]{2}59\d\d[^|]{1,99}?60\d\d/i;
var GAP = String.raw`[^\p{L}\p{N}]{0,40}`;
var MAY_HOLD_CODE = new RegExp([...CODE_START].join(GAP) + "|5802[a-z]{2}59", "iu");
var MOST_CODES = 50;
var MOST_STARTS = 2e3;
function readCode(text) {
  for (const measure of /[^\0-\x7f]/.test(text) ? MEASURES : MEASURES.slice(0, 1)) {
    const read = codeFields(text, measure, "63");
    if (!read || !/^[0-9a-f]{4}$/i.test(read.found[63]) || checksum(read.text.slice(0, -4)) !== read.found[63].toUpperCase()) continue;
    return { text: read.text, fields: read.found, inside: (value) => codeFields(value || "", measure)?.found };
  }
  return null;
}
var SENT_CODES = /* @__PURE__ */ Symbol("sent payment codes");
function* textsIn(value, sent) {
  const left = [[value, ""]];
  while (left.length) {
    const [part, place] = left.pop();
    if (typeof part === "string") yield [part, place];
    else if (part && typeof part === "object") {
      if (part[SENT_CODES]) sent.push(...part[SENT_CODES]);
      const parts = Object.values(part), list = Array.isArray(part);
      for (let at = parts.length - 1; at >= 0; at--) left.push([parts[at], list ? `${place}${at}/` : place]);
    }
  }
}
function findPaymentCodes(value) {
  const codes = /* @__PURE__ */ new Map();
  const sent = [];
  let unread2 = false, starts = 0;
  const scan2 = (text, place, last) => {
    let rest = "", from = 0;
    const here = /* @__PURE__ */ new Set();
    for (let at = text.indexOf(CODE_START); at >= 0; at = text.indexOf(CODE_START, at)) {
      if (++starts > MOST_STARTS || codes.size > MOST_CODES) {
        unread2 = true;
        break;
      }
      const part = text.slice(at, at + 1024), read = readCode(part);
      if (read) {
        const code = codes.get(read.text) || { ...read, again: false, seen: [] }, alone = text.trim().length === read.text.length;
        code.again ||= here.has(read.text) || code.seen.some((other) => alone && other.alone || !(other.place.startsWith(place) || place.startsWith(other.place)));
        if (!code.again) code.seen.push({ place, alone });
        here.add(read.text);
        codes.set(read.text, code);
        rest += `${text.slice(from, at)}|`;
        at = from = at + read.text.length;
        continue;
      }
      if (last && LOOKS_LIKE_CODE.test(part)) unread2 = true;
      at += CODE_START.length;
    }
    return rest + text.slice(from);
  };
  for (const [text, place] of value && typeof value === "object" ? textsIn(value, sent) : []) {
    if (!MAY_HOLD_CODE.test(text)) continue;
    const rest = scan2(scan2(scan2(text, place).replace(/\\\r?\n|['"\\]+/g, ""), place).replace(/[\s\p{C}]+/gu, ""), place, true);
    if (ENDS_LIKE_CODE.test(rest)) unread2 = true;
  }
  const known = /* @__PURE__ */ new Set();
  for (const text of sent) {
    const read = typeof text === "string" && text !== UNREAD_CODE && text.length <= 1024 ? readCode(text) : null;
    if (!read) {
      unread2 = true;
      continue;
    }
    const code = codes.get(read.text) || { ...read, again: false };
    code.again ||= known.has(read.text);
    known.add(read.text);
    codes.set(read.text, code);
  }
  return { codes: [...codes.values()], unread: unread2 };
}
function readPackageScripts(value) {
  if (value === void 0 || value === "unknown") return value;
  if (!Array.isArray(value) || !value.length || value.length > 8) return "unknown";
  let left = 1500;
  const scripts = [];
  for (const item of value) {
    const { name, text, sha256: sha2562, cut, more, secret } = item ?? {};
    if (typeof name !== "string" || !name || name.length > 300 || typeof sha2562 !== "string" || !/^[a-f0-9]{64}$/.test(sha2562) || secret !== void 0 && (typeof secret !== "boolean" || !cut || text !== void 0) || more !== void 0 && typeof more !== "boolean" || cut !== void 0 && typeof cut !== "boolean" || text !== void 0 && (typeof text !== "string" || text.length > Math.min(left, 600))) return "unknown";
    if (scripts.some((script) => script.name === name)) return "unknown";
    left -= text?.length ?? 0;
    scripts.push({ name, ...text !== void 0 && { text }, sha256: sha2562, ...cut && { cut }, ...secret && { secret }, ...more && { more } });
  }
  return scripts;
}
function packageScriptIdentity(value) {
  const scripts = readPackageScripts(value);
  return Array.isArray(scripts) ? scripts.map(({ name, sha256: sha2562, more }) => ({ name, sha256: sha2562, ...more && { more } })) : scripts;
}
var SECURITY_PATTERNS = [
  { name: "api_key_generic", pattern: /(?:api[_-]?key|apikey)\s*[:=]\s*['"]?([A-Za-z0-9_\-]{16,})['"]?/gi, category: "api_key", severity: "critical" },
  { name: "aws_access_key", pattern: /AKIA[0-9A-Z]{16}/g, category: "cloud_credential", severity: "critical" },
  { name: "aws_secret_key", pattern: /(?:aws)?[_-]?secret[_-]?(?:access)?[_-]?key\s*[:=]\s*['"]?([A-Za-z0-9/+=]{40})['"]?/gi, category: "cloud_credential", severity: "critical" },
  { name: "osuite_key", pattern: /nd_im_[A-Za-z0-9_-]{20,}/g, category: "api_key", severity: "critical" },
  { name: "github_token", pattern: /(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{36,})/g, category: "token", severity: "critical" },
  { name: "gitlab_token", pattern: /glpat-[A-Za-z0-9_-]{20,}/g, category: "token", severity: "critical" },
  { name: "npm_token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, category: "token", severity: "critical" },
  { name: "google_key", pattern: /AIza[A-Za-z0-9_-]{35}/g, category: "api_key", severity: "critical" },
  { name: "openai_key", pattern: /(?<![A-Za-z0-9])sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})/g, category: "api_key", severity: "critical" },
  { name: "anthropic_key", pattern: /sk-ant-[A-Za-z0-9_\-]{20,}/g, category: "api_key", severity: "critical" },
  { name: "stripe_key", pattern: /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{24,}/g, category: "api_key", severity: "critical" },
  { name: "slack_token", pattern: /xox[bpsar]-[A-Za-z0-9\-]{10,}/g, category: "token", severity: "critical" },
  { name: "jwt_token", pattern: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, category: "token", severity: "high" },
  { name: "private_key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, category: "private_key", severity: "critical" },
  { name: "password_field", pattern: /(?:password|passwd|pwd)\s*[:=]\s*['"]([^'"]{6,})['"]?/gi, category: "password", severity: "high" },
  { name: "bearer_token", pattern: /Bearer\s+[A-Za-z0-9_\-\.]{20,}/g, category: "token", severity: "high" },
  { name: "database_url", pattern: /(?:postgres|mysql|mongodb|redis):\/\/[^\s'"]{10,}/gi, category: "connection_string", severity: "critical" }
];
var WRITES_DATA = new RegExp(String.raw`\b(?:(?:insert|merge|replace)\s+into|update\s+(?:"[^"]*"|\S+)\s+(?:as\s+\S+\s+)?set|delete\s+from` + String.raw`|(?:create|alter|drop|truncate)\s+(?:or\s+replace\s+)?(?:(?:temp|temporary|unique|materialized|external)\s+)?(?:table|view|index|database|schema|user|role|function|procedure|trigger|extension|type|sequence|policy)` + String.raw`|grant\s+[\w,][\w, ]{0,199}\s(?:on|to)|revoke\s+[\w,][\w, ]{0,199}\s(?:on|from))\s`, "i");
var STARTS = String.raw`(?:^|;|\n|\bbegin\s)[\s(]{0,20}`;
var NAME = '[\\w."`[\\]$@#-]{1,200}';
var SQL_CHANGE = new RegExp(STARTS + String.raw`(?:(?:create|alter|drop|undrop|truncate|rename|purge|refresh|attach|detach)\s+(?:(?:or|replace|if|not|exists|temp|temporary|unique|materialized|external|global|local|bitmap|clustered)\s+){0,5}` + String.raw`(?:table|view|index|database|schema|user|role|login|function|procedure|trigger|extension|type|sequence|policy|warehouse|tablespace|collection|keyspace|catalog|stage|stream|pipe|synonym|partition|publication|subscription|system|recyclebin)\b` + String.raw`|truncate\s+${NAME}\s*(?:;|$|,|cascade\b|restart\b)|insert\s+${NAME}\s*(?:\(|values\b|select\b)|insert\s+overwrite\s|upsert\s+into\s|update\s[^;]{1,300}\sset\s+${NAME}\s*=|merge\s[^;]{1,300}\susing\s` + String.raw`|delete\s+(?:top\s*\(|${NAME}\s+(?:where|from)\s)|(?:grant|revoke)\s+(?:["\x60[]|(?:all|select|insert|update|delete|execute|usage|ownership|role)\b)[^;]{1,300}\s(?:on|to|from)\s|deny\s+[\w, ]{1,200}\son\s|call\s+${NAME}\s*\(|exec(?:ute)?\s+${NAME}\s*(?:;|$|\(|@|'|n'|\d[\d.]{0,30}\s*(?:[;,]|$))` + String.raw`|do\s+(?:language\s+\w+\s+)?[$']|copy\s[^;]{1,300}\s(?:from|to)\s+(?:'|@|stdin\b|stdout\b|program\b)|load\s+data\s|unload\s*\(|attach\s+'|put\s+file:|(?:remove|rm)\s+@|import\s+(?:foreign\s+schema|into|table)\s` + String.raw`|kill\s+(?:(?:query|connection)\s+)?\d|shutdown\s*(?:;|$|immediate\b|abort\b)|restore\s+(?:database|log)\s|flush\s+(?:privileges|tables)\b)` + String.raw`|\bdetach\s+delete\s|^\s*(?:optional\s+)?match\s*\([^]*\b(?:set|create|merge|delete|remove)\s`, "i");
var SQL_TEXT = /^(?:raw_?|full_?)?(?:sql|query|statements?|queries)(?:_?(?:text|string|query|statement))?$/i;
function saysChange(key, value) {
  const text = Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join(";\n") : value;
  if (typeof text !== "string" || !SQL_TEXT.test(key)) return false;
  const bare = text.replace(/--[^\n]*|\/\*(?!M?!)[^]*?(?:\*\/|$)/g, " ");
  return [text, bare].some((sql) => WRITES_DATA.test(sql + " ") || SQL_CHANGE.test(sql) || sql.split(";").some((part) => /^[\s(]*(?:select|with)\b/i.test(part) && /\binto\s+(?:(?:outfile|dumpfile)\s|["`\w.#@[\]]{1,200}\s+from\b)/i.test(part)));
}

// sdk/runtime/git.mjs
import { spawnSync as spawnSync2 } from "node:child_process";
import { randomUUID as randomUUID3 } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import path5 from "node:path";
var evidence = { unread() {
} };
var absent = (error) => ["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code) || evidence.unread();
var holdsGit = (folder) => {
  try {
    return Boolean(statSync(path5.join(folder, ".git")));
  } catch (error) {
    absent(error);
    return false;
  }
};
function collectGitPublication(command, cwd = process.cwd(), env = process.env) {
  const match = /^git push ([A-Za-z0-9][A-Za-z0-9_-]*) ([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(command);
  if (!match || match[0] !== command || ["GIT_DIR", "GIT_WORK_TREE", "GIT_NAMESPACE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"].some((key) => env[key])) return null;
  const [, remote, branch] = match;
  const deadline = performance.now() + 1500;
  function git(args, optional = false) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("Git evidence deadline");
    const result3 = spawnSync2("git", args, { cwd, env, encoding: "utf8", timeout: Math.min(500, remaining), maxBuffer: 65536, windowsHide: true });
    if (result3.error) throw new Error("Git evidence unavailable");
    if (optional && result3.status === 1) return "";
    if (result3.status !== 0) throw new Error("Git evidence unavailable");
    return result3.stdout.trim();
  }
  try {
    for (const [key, allowed] of [
      [`remote.${remote}.mirror`, ["", "false"]],
      ["push.followTags", ["", "false"]],
      ["push.recurseSubmodules", ["", "no"]],
      [`remote.${remote}.receivepack`, [""]],
      ["push.pushOption", [""]]
    ]) {
      if (!allowed.includes(git(["config", "--get-all", key], true))) return null;
    }
    const urls = git(["remote", "get-url", "--push", "--all", remote]).split(/\r?\n/);
    if (urls.length !== 1) return null;
    const address = ["git@github.com:", "https://github.com/", "ssh://git@github.com/"].find((prefix) => urls[0].startsWith(prefix));
    const repository = address && /^([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*?)(?:\.git)?$/.exec(urls[0].slice(address.length));
    if (!repository) return null;
    const commit = git(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return null;
    return {
      schema_version: "osuite.git_publication.v1",
      repository: `github.com/${repository[1]}`,
      remote,
      branch,
      working_directory: realpathSync(cwd),
      push_url: urls[0],
      source_commit: commit,
      command
    };
  } catch {
    evidence.unread();
    return null;
  }
}
var LEAVES_FOLDER = /(?:^|[\s;&|({'"`])(?:cd|chdir|pushd)(?:[\s<>&]|$)|\sgit\s+-C\b|^git\s+-C\b|--git-dir|--work-tree|(?:^|[\s;&|({'"`])(?:env|sudo)(?=\s)[^;|&\n]*?\s(?:-\w*[CD]|--chdir)|-execdir\b|\bGIT_(?:DIR|WORK_TREE|COMMON_DIR|NAMESPACE|CONFIG\w*)=/;
function currentProject(folder, opened = null) {
  const root = projectRoot(folder, opened)?.root;
  return root ? { id: sha256(root).slice(0, 16), name: path5.basename(root).slice(0, 80) || root } : null;
}
var sameProject = (one, other) => one !== null && other !== null && projectRoot(one)?.root === projectRoot(other)?.root;
function projectFolder(folder, opened = null) {
  const found = projectRoot(folder, opened);
  if (!found) return null;
  const { root, start, real } = found, up = path5.relative(root, start).split(path5.sep).filter(Boolean).length;
  const written = path5.resolve(folder, ...Array(up).fill(".."));
  return real(written) === root ? written : root;
}
function projectRoot(folder, opened = null) {
  if (typeof folder !== "string" || !path5.isAbsolute(folder)) return null;
  const real = (value) => {
    try {
      return realpathSync(value);
    } catch (error) {
      absent(error);
      const above = path5.dirname(value);
      return above === value ? value : path5.join(real(above), path5.basename(value));
    }
  };
  const start = real(folder), session = typeof opened === "string" && path5.isAbsolute(opened) ? real(opened) : null;
  let root = session && !path5.relative(session, start).startsWith("..") ? session : start;
  for (let at = start; ; at = path5.dirname(at)) {
    if (holdsGit(at)) {
      root = at;
      break;
    }
    if (at === path5.dirname(at)) break;
  }
  return { root, start, real };
}
var QUOTED = /'[^']*'|"(?:\\[^]|[^"\\$`]|\$(?![({\\]))*"/y;
var TAKES_MESSAGE = /^\s*(?:git\s+(?:commit|merge|tag|stash|notes)|(?:gh|glab|hub)\s+(?:pr|mr|issue|release))\s(?:[^]*\s)?(?:-[aqsSv]*m|--(?:message|title|body|notes))[ \t=]*$/;
function quotedDocument(text, at) {
  const [opening, , word] = /^"\$\(cat <<[ \t]*(['"])(\w+)\1\n/.exec(text.slice(at, at + 200)) || [];
  if (!opening) return null;
  const from = at + opening.length, end = text.indexOf(`
${word}
`, from - 1) + 1;
  const bracket = end && text.slice(from, end).indexOf(")");
  if (!end || bracket >= 0 && /["$`]/.test(text.slice(from + bracket, end))) return null;
  const close = /\s*\)"/y;
  close.lastIndex = end + word.length + 1;
  return close.test(text) ? text.slice(at, close.lastIndex) : null;
}
function withoutMessages(text) {
  let said = "", steps = "", step = 0;
  for (let at = 0; at < text.length; ) {
    const char = text[at], next = text[at + 1];
    if (char === "\\") {
      said += next === "\n" ? " " : text.slice(at, at + 2);
      steps += next === "\n" ? "" : /\w/.test(next) ? next : "_";
      at += 2;
    } else if (char === "'" || char === '"') {
      QUOTED.lastIndex = at;
      const quoted = text[at - 1] !== "$" && (QUOTED.exec(text)?.[0] ?? quotedDocument(text, at));
      if (!quoted) return { said: text, steps: text.replace(/\$?['"]|\\/g, "") };
      said += TAKES_MESSAGE.test(said.slice(step)) ? "_" : quoted;
      steps += /^.[\w./~@:=+-]*.$/.test(quoted) ? quoted.slice(1, -1) : "_";
      at += quoted.length;
    } else if (char === "#" && /^$|[\s;&|()]$/.test(said) || char === "<" && next === "<" || char === "`") {
      return { said: text, steps: text.replace(/\$?['"]|\\/g, "") };
    } else {
      said += char;
      steps += char;
      at += 1;
      if (/[\n;&|(){}]/.test(char)) step = said.length;
    }
  }
  return { said, steps };
}
var FOLDER = String.raw`('[^']*'|"[^"$\`\\]*"|[^\s'"$\`\\*?[\]{};|&<>()]+)`;
var ENTERS = new RegExp(String.raw`^\s*cd\s+${FOLDER}\s*&&`);
var NAMES = new RegExp(String.raw`^\s*git\s+-C\s+${FOLDER}\s`);
function workingFolder(command, cwd) {
  const entered = ENTERS.exec(command), found = entered || NAMES.exec(command);
  const { said, steps } = withoutMessages(found ? command.slice(found[0].length) : command);
  if ([said, said.replace(/\$?['"]|\\/g, ""), steps].some((words2) => LEAVES_FOLDER.test(words2)) || found && !entered && /\b(?:git|gh|glab|hub)\b/.test(said)) return null;
  if (!found) return cwd;
  const folder = found[1].replace(/^~(?=\/|$)/, homedir2).replace(/^(['"])(.*)\1$/s, "$2");
  if (/^[-~]/.test(folder) || process.env.CDPATH && !/^\.{0,2}\//.test(folder)) return null;
  const real = (place) => {
    try {
      return realpathSync(place);
    } catch (error) {
      absent(error);
      return null;
    }
  };
  const here = real(cwd), target = path5.resolve(cwd, folder), there = real(target);
  if (!there || !path5.isAbsolute(folder) && (!here || there !== real(path5.resolve(here, folder)))) return null;
  return entered && /(?<![&<>|])&(?!&)/.test(steps) && (!here || projectRoot(here).root !== projectRoot(there).root) ? null : target;
}
function readRepository(cwd) {
  const until = performance.now() + 1e3;
  const git = (...args) => {
    const { error, status, stdout, stderr } = spawnSync2("git", args, {
      cwd,
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
      timeout: Math.max(1, Math.floor(until - performance.now())),
      maxBuffer: 16777216,
      windowsHide: true
    });
    return { text: !error && (status === 0 || status === 1) ? stdout.trim() : void 0, outside: status === 128 && /not a git repository/i.test(stderr) };
  };
  const head = git("symbolic-ref", "-q", "HEAD");
  if (head.text === void 0) return head.outside ? null : void 0;
  const refs = git("show-ref", "--head", "--heads", "--tags").text, settings = git("config", "--get-regexp", "^(remote|branch|push|url)[.]").text;
  return refs === void 0 || settings === void 0 ? void 0 : { head: head.text, refs, settings };
}
var setting = (settings, name) => settings.split("\n").findLast((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
var TO_UPSTREAM = ["upstream", "tracking"];
function pushedBranch({ head, settings }) {
  const branch = /^refs\/heads\/(\S{1,200})$/.exec(head)?.[1];
  const how = setting(settings, "push.default");
  if (!branch || how === "matching" || /^remote\..+\.(?:push |mirror(?! false$))/m.test(settings)) return void 0;
  return TO_UPSTREAM.includes(how) ? setting(settings, `branch.${branch}.merge`)?.replace(/^refs\/heads\//, "") ?? branch : branch;
}
function renamesBranches({ settings }) {
  return /^remote\..+\.push /m.test(settings) || TO_UPSTREAM.includes(setting(settings, "push.default")) && Array.from(settings.matchAll(/^branch\.(.+)\.merge (?:refs\/heads\/)?(.+)$/gm)).some(([, branch, updated]) => branch !== updated);
}
var USES_REPOSITORY = /\bgit\b[^\n;|&]*\s(?:push|merge|rebase|reset|revert|cherry-pick|clean|update-ref|branch\s+-\S*(?:[dDmMfcC]\b|delete|move|force|copy))|\b(?:gh|glab|hub)\s/;
function repositoryEvidence(command, cwd = process.cwd(), callId = randomUUID3(), named = cwd) {
  if (!USES_REPOSITORY.test(command)) return {};
  const folder = workingFolder(command, cwd), known = folder !== null && (named === cwd || sameProject(folder, workingFolder(command, named)));
  const state = known ? readRepository(folder) : void 0;
  if (state === null) {
    for (let at = folder; ; at = path5.dirname(at)) {
      if (holdsGit(at)) evidence.unread();
      if (at === path5.dirname(at)) return {};
    }
  }
  if (!state && known) evidence.unread();
  const pushes = state && /\bgit\b[^\n;|&]*\spush\b/.test(command), branch = pushes && pushedBranch(state);
  return { ...branch ? { git_push_branch: branch } : {}, ...pushes && renamesBranches(state) ? { git_push_renames: true } : {}, git_state: state ? sha256(canonicalJson(state)) : `unknown:${callId}` };
}
function validateGitPublication(context, payload) {
  try {
    const expected = JSON.parse(context.input_summary || "{}").git_publication;
    if (!expected) return true;
    const current = collectGitPublication(expected.command, expected.working_directory);
    const returned = payload?.action || payload;
    const actual = JSON.parse(returned?.input_summary || "{}").git_publication;
    return canonicalJson(expected) === canonicalJson(current) && canonicalJson(expected) === canonicalJson(actual);
  } catch {
    return false;
  }
}

// sdk/runtime/shell.mjs
import path6 from "node:path";
var basename = (token) => path6.basename(String(token || "")).toLowerCase();
var set = (text) => new Set(text.split(" "));
var shells = set("sh bash zsh dash");
var gitValueFlags = set("-C -c --git-dir --work-tree --namespace --exec-path --config-env");
var protectedRef = (ref) => /^(?:(?:refs\/heads\/)?(?:main|master|prod|production|stable)|(?:refs\/heads\/)?release(?:\/.*)?)$/.test(ref || "");
function parseShell(command) {
  const segments = [], errors = [];
  let current = "", quote = null, started = false, segment = [], operator = null;
  const flush = () => {
    if (started) {
      segment.push(current);
      current = "";
      started = false;
      operator = null;
    }
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (quote === "'") {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "\\") {
      if (i + 1 === command.length) {
        errors.push("dangling_escape");
        break;
      }
      const next = command[i + 1];
      if (quote === '"' && !'$`"\\\n'.includes(next)) {
        current += char;
        continue;
      }
      i += 1;
      if (next !== "\n") {
        current += next;
        started = true;
      }
      continue;
    }
    if ("$`".includes(char)) errors.push("unsupported_expansion");
    if (quote === '"') {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (`"'`.includes(char)) {
      quote = char;
      started = true;
      continue;
    }
    if (char === "#" && !started) {
      errors.push("unsupported_comment");
      while (i < command.length && command[i] !== "\n") i += 1;
      continue;
    }
    if (char === "<" && command[i + 1] === "<") {
      errors.push("unsupported_heredoc");
      break;
    }
    if ("*?[".includes(char)) errors.push("unsupported_glob_expansion");
    if ("<>(){}".includes(char)) errors.push("unsupported_shell_syntax");
    if (char === "&" && command[i + 1] !== "&") errors.push("unsupported_background");
    const separator = ";|\n".includes(char) || char === "&" && command[i + 1] === "&";
    if (separator || /\s/.test(char)) {
      flush();
      if (separator) {
        const nextOperator = (char === "&" || char === "|") && command[i + 1] === char ? char + command[++i] : char;
        if (segment.length) segments.push(segment);
        else if (nextOperator !== "\n") errors.push("empty_segment");
        segment = [];
        operator = nextOperator;
      }
    } else {
      current += char;
      started = true;
    }
  }
  flush();
  if (segment.length) segments.push(segment);
  if (quote) errors.push("unclosed_quote");
  if (["&&", "||", "|"].includes(operator)) errors.push("missing_operand");
  return { segments, errors: [...new Set(errors)] };
}
function stdoutPrintfArgv(argv) {
  if (argv[0] !== "printf") return false;
  const format = argv[1] === "--" ? argv[2] : argv[1];
  return typeof format === "string" && (argv[1] === "--" || !format.startsWith("-")) && !/%[-+#0 '.0-9*$]*n/.test(format.replace(/%%/g, ""));
}
function isStdoutPrintf(command) {
  const { segments, errors } = parseShell(command);
  return errors.length === 0 && segments.length === 1 && stdoutPrintfArgv(segments[0]);
}
function unwrapShellArgv(tokens) {
  let argv = [...tokens];
  for (let depth = 0; depth < 8 && argv.length; depth += 1) {
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0] || "")) argv.shift();
    const exe = basename(argv[0]);
    if (set("command builtin noglob").has(exe)) {
      argv.shift();
      while ((argv[0] || "").startsWith("-")) argv.shift();
      continue;
    }
    if (!set("env sudo doas").has(exe)) break;
    argv.shift();
    const valueFlags = exe === "env" ? set("-u --unset -C --chdir -S --split-string") : set("-u -g -h -p -C -T");
    while (argv.length && (argv[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]))) {
      const flag = argv.shift();
      if (flag === "-S" || flag.startsWith("--split-string")) return [];
      if (valueFlags.has(flag)) argv.shift();
      if (flag === "--") break;
    }
  }
  return argv;
}
var PACKAGE_VALUES = set("-C --dir --cwd --prefix -w --workspace --filter -F --registry --tag --access --otp --userconfig --cache --loglevel --config --manifest-path --package -p --project --directory");
var YARN_BUILTINS = set("add config create dlx exec help init install link list pack publish remove upgrade version why info");
var PNPM_CHANGES = set("update up upgrade dedupe prune rebuild rb link ln install-test it add remove rm uninstall un");
var PNPM_BUILTINS = /* @__PURE__ */ new Set([...PNPM_CHANGES, ...set("config create dlx exec help init install i list pack publish version store why info deploy")]);
var BUN_BUILTINS = set("build test install i add remove rm update link unlink x exec create init publish pm upgrade outdated patch why audit info");
var NPM_SWITCHES = new Set(`
  --all -a --allow-same-version --audit --bin-links --browser --bypass-2fa --color --commit-hooks
  --dangerously-allow-all-scripts --description --dev --diff-ignore-all-space --diff-name-only
  --diff-no-prefix --diff-text --dry-run --engine-strict --expect-results --force -f --foreground-scripts
  --format-package-lock --fund --git-tag-version --global -g --global-style --if-present --ignore-scripts
  --include-staged --include-workspace-root --include-attestations --init-private --install-links --json
  --legacy-bundling --legacy-peer-deps --link --long -l --offline --omit-lockfile-registry-resolved --optional
  --package-lock --package-lock-only --parseable -p --allow-scripts-pending --allow-scripts-pin
  --prefer-dedupe --prefer-offline --prefer-online --production --progress --provenance --read-only
  --rebuild-bundle --save -S --save-bundle -B --save-dev -D --save-exact -E --save-optional -O --save-peer
  --save-prod -P --packages-all --shrinkwrap --sign-git-commit --sign-git-tag --strict-peer-deps
  --strict-allow-scripts --strict-ssl --timing --unicode --update-notifier --usage -? -H -h --version -v
  --versions --workspaces --workspaces-update --yes -y`.trim().split(/\s+/));
var NPM_VALUES = new Set(`
  --_auth --access --allow-directory --allow-file --allow-git --allow-remote --allow-scripts --also
  --audit-level --auth-type --before --ca --cache --cache-max --cache-min --cafile --call -c --cert --cidr
  --cpu --depth --diff --diff-dst-prefix --diff-src-prefix --diff-unified --editor --expect-result-count
  --expires --fetch-retries --fetch-retry-factor --fetch-retry-maxtimeout --fetch-retry-mintimeout
  --fetch-timeout --git --globalconfig --heading --https-proxy --include --init-author-email
  --init-author-name --init-author-url --init-license --init-module --init-type --init-version
  --init.author.email --init.author.name --init.author.url --init.license --init.module --init.version
  --install-strategy --key --libc --local-address --location -L --lockfile-version --loglevel --logs-dir
  --logs-max --name --maxsockets --message -m --min-release-age --min-release-age-exclude --node-gyp
  --node-options --noproxy --omit --only --orgs --os --otp --package --pack-destination --packages --prefix -C
  --preid --provenance-file --proxy --registry --replace-registry-host --save-prefix --sbom-format --sbom-type
  --scope --scopes --packages-and-scopes-permission --orgs-permission --password --token-description
  --script-shell --searchexclude --searchlimit --searchopts --searchstaleness --shell --tag
  --tag-version-prefix --umask --user-agent --userconfig --viewer --which --workspace -w`.trim().split(/\s+/));
var PACKAGE_VERBS = set("run run-script test t start stop restart");
var NPM_COMMANDS = set("access adduser approve-scripts audit bugs cache ci completion config dedupe deny-scripts deprecate diff dist-tag docs doctor edit exec explain explore find-dupes fund get help help-search init install install-ci-test install-scripts install-test link ll login logout ls org outdated owner pack ping pkg prefix profile prune publish query rebuild repo restart root run sbom search set shrinkwrap stage star stars start stop team test token trust undeprecate uninstall unpublish unstar update version view whoami");
var NPM_ALIASES = set("author home issues info show find unlink remove rm r un rb list ln create u up c s se ddp v why la innit hlep dist-tags upgrade udpate ogr add-user");
var npmVerb = /* @__PURE__ */ new Map();
for (const group of [
  "update u up upgrade udpate",
  "uninstall remove rm r un unlink",
  "dedupe ddp",
  "link ln",
  "rebuild rb",
  "run run-script rum urn",
  "test t tst",
  "version verison",
  "exec x",
  "install add i in ins inst insta instal isnt isnta isntal isntall",
  "ci clean-install install-clean isntall-clean ic",
  "install-test it",
  "install-ci-test cit clean-install-test sit"
]) {
  const names = group.split(" ");
  for (const name of names) npmVerb.set(name, names[0]);
}
var hooks = (name) => ["pre" + name, name, "post" + name];
var install = hooks("install");
var prepare = hooks("prepare");
var pack = ["prepack", "prepare", "postpack"];
var publish = ["prepublishOnly", ...pack, "publish", "postpublish"];
var npmInstall = [...install, "prepublish", ...prepare];
function lifecycle(manager, verb, arg) {
  if (verb === "install" || verb === "i" && manager === "bun") {
    if (manager === "pnpm") return ["pnpm:devPreinstall", ...install, ...prepare];
    if (manager === "bun") return [...install, ...prepare];
    return [...install, "prepublish", "prepare"];
  }
  if (verb === "pack") return manager === "yarn" ? ["prepack", "postpack"] : pack;
  if (verb === "publish" && manager === "bun") return arg ? null : publish;
  if (verb === "publish") return manager === "pnpm" ? ["prepublishOnly", "prepublish", ...pack, "publish", "postpublish"] : ["prepublish", ...publish];
  if (verb === "version" && (arg || manager === "yarn")) return hooks("version");
  return null;
}
var RUNNERS = set("run-s run-p npm-run-all npm-run-all2 concurrently cross-env start-server-and-test server-test start-test");
var EXTRA_SWITCHES = set("--silent -s --verbose -d -dd -ddd --help --prod --no-install --no --quiet -q");
var OTHER_SWITCHES = set("--bun --frozen-lockfile --immutable --prefer-frozen-lockfile --ignore-workspace-root-check --no-lockfile --non-interactive --pure-lockfile --flat --ignore-engines --ignore-platform --offline --fix-lockfile --lockfile-only --no-frozen-lockfile --shell-mode");
var SENSITIVE = ["--prefix", "--workspace", "--workspaces", "--include-workspace-root", "--ignore-scripts", "--script-shell", "--call", "--global"];
var dependencies = hooks("dependencies");
var reifies = set("install ci update uninstall dedupe prune");
var local = (arg) => /^(?:\.{1,2}(?:\/|$)|\/|file:)|\/$|\$/.test(arg);
function npmLifecycle(verb, args, global, dry) {
  const [arg, sub] = args;
  const stage = verb === "stage" && arg === "publish";
  const test = verb === "install-test" || verb === "install-ci-test";
  if (test) verb = verb === "install-test" ? "install" : "ci";
  if (stage) verb = "publish";
  if (verb === "explore" && sub) return { opaque: true };
  if (verb === "version" && arg) return { events: hooks("version") };
  if (!reifies.has(verb) && !["audit", "link", "rebuild", "pack", "publish"].includes(verb)) return null;
  const folders = (stage ? args.slice(1) : args).filter(local);
  const deps = !dry && (reifies.has(verb) || verb === "audit" && arg === "fix") ? dependencies : [];
  if (verb === "pack" || verb === "publish") {
    const events = verb === "pack" ? pack : publish;
    if (folders.length || stage) return { events, uncertain: true, folders, explicitTarget: folders.length > 0 };
    return arg ? null : { events };
  }
  if (verb === "install" && global && arg && !folders.length && !test) return null;
  if (verb === "link" || verb === "rebuild" || verb === "install" && (folders.length || global) || verb === "ci" && arg) {
    return { events: [...dependencies, ...npmInstall, ...test ? hooks("test") : []], uncertain: true, folders };
  }
  if (global) return null;
  if (verb === "install" || verb === "ci") {
    return { ancestors: true, events: [...deps, ...arg ? [] : npmInstall, ...test ? hooks("test") : []] };
  }
  return deps.length ? { ancestors: true, events: deps } : null;
}
function packageScriptCall(manager, args, start = 0, xargs = false) {
  const npm = manager === "npm", npx = manager === "npx", cli = npm || npx;
  const pnpm = manager === "pnpm", yarn = manager === "yarn";
  const builtins = pnpm ? PNPM_BUILTINS : yarn ? YARN_BUILTINS : cli ? NPM_COMMANDS : BUN_BUILTINS;
  const operands = [];
  let dir, verb, command, positional = false, ignore = false, global = false, prod = false, dry = false;
  let launcher = npx || manager === "pnpx" || manager === "bunx", unfamiliar = false;
  for (let i = start; i < args.length; i++) {
    const word = args[i];
    if (!positional && word === "--") {
      positional = true;
      continue;
    }
    if (positional || !word.startsWith("-")) {
      if (launcher) {
        if (unfamiliar || command || /\s/.test(word)) return { opaque: true };
        return { next: i, dir: cli ? void 0 : dir };
      }
      if (verb) {
        operands.push(word);
        if (!cli && (verb === "run" || verb === "run-script")) {
          if (unfamiliar) return "unknown";
          positional = true;
        }
        continue;
      }
      verb = npm ? npmVerb.get(word) || word : pnpm && word === "tst" ? "test" : word;
      launcher = verb === "exec" && manager !== "bun" || verb === "dlx" && !npm || manager === "bun" && verb === "x";
      if (!npm && RUNNERS.has(word.split("@", 1)[0])) return unfamiliar ? { opaque: true } : { next: i, dir };
      if (!cli && !launcher && !builtins.has(verb) && !["run", "run-script", "npm", "pkg"].includes(verb)) {
        if (unfamiliar) return "unknown";
        positional = true;
      }
      continue;
    }
    const eq = word.indexOf("=");
    const flag = eq < 0 ? word : word.slice(0, eq);
    const short = npm && !flag.startsWith("--");
    if (short && !/^-[afglpSBDEOP?Hhvyndqs]+$/.test(flag)) return "unknown";
    if (npm && (flag === "--dir" || flag === "--cwd")) return "unknown";
    if (pnpm && flag === "--workspace-root" || /^-[wrF]/.test(flag) || ["--workspace", "--workspaces", "--ws", "--include-workspace-root", "--iwr", "--filter", "--recursive"].includes(flag)) return "unknown";
    const directory = ["--prefix", "--dir", "--cwd"].includes(flag) || flag.startsWith("-C");
    if (directory && (verb === "run" || verb === "run-script") && (pnpm || yarn)) return "unknown";
    const takes = directory || (cli ? NPM_VALUES.has(flag) || npx && flag === "-p" : PACKAGE_VALUES.has(flag) || flag === "--reporter");
    const positive = flag.startsWith("--no-") ? "--" + flag.slice(5) : flag;
    const toggle = short || NPM_SWITCHES.has(positive) || EXTRA_SWITCHES.has(flag) || !cli && OTHER_SWITCHES.has(flag);
    if (cli && takes && eq < 0 && args[i + 1]?.startsWith("-")) return "unknown";
    if (npm && toggle && eq >= 0 && !["true", "false"].includes(word.slice(eq + 1))) return "unknown";
    if (!takes && !toggle) {
      if (cli && flag.startsWith("--") && SENSITIVE.some((key) => key.startsWith(positive))) return "unknown";
      unfamiliar = true;
      const next = args[i + 1];
      if (!launcher && eq < 0 && flag.startsWith("--") && next && !next.startsWith("-") && !PACKAGE_VERBS.has(next) && !builtins.has(next)) return "unknown";
      continue;
    }
    const value = eq >= 0 ? word.slice(eq + 1) : flag.startsWith("-C") && flag.length > 2 ? flag.slice(2) : takes || cli && ["true", "false"].includes(args[i + 1]) ? args[++i] : "true";
    if (directory) {
      if (dir !== void 0 || !value || /[$`*?[\]{}]|^~/.test(value)) return "unknown";
      dir = value;
    }
    if (flag === "--ignore-scripts") ignore = value !== "false";
    if (flag === "--no-ignore-scripts") ignore = false;
    if (["--global", "-g"].includes(flag) || short && flag.includes("g")) global = value !== "false";
    if (["--location", "-L"].includes(flag)) global = value === "global";
    if (flag === "--prod" || flag === "--production") prod = value !== "false";
    if (flag === "--dry-run") dry = value !== "false";
    if (cli && (flag === "-c" || flag === "--call")) command = value;
  }
  if (xargs && (!verb || launcher || ["run", "run-script"].includes(verb) && !operands.length)) return "unknown";
  if (launcher) return command ? unfamiliar ? "unknown" : { command } : null;
  if (!verb && (manager === "yarn" || manager === "pnpm")) verb = "install";
  if (!verb) return null;
  if (verb === "workspace" || verb === "workspaces" || /[$`]/.test(verb)) return "unknown";
  const [script] = operands;
  if (verb === "pkg" && ["set", "delete"].includes(script) || ["set-script", "unset-script"].includes(verb)) return { changed: true };
  if (npm && !NPM_COMMANDS.has(verb) && !NPM_ALIASES.has(verb)) return "unknown";
  if (pnpm && (verb.startsWith("/") || ["recursive", "multi", "m"].includes(verb) || ["run", "run-script"].includes(verb) && script?.startsWith("/"))) return "unknown";
  if (yarn && verb === "npm" && script === "publish") return ignore ? null : { events: ["prepublish", "prepack", "postpack"], dir };
  if (manager === "bun" && verb === "pm" && ["pack", "version"].includes(script)) verb = script;
  if (npm) {
    const call = npmLifecycle(verb, operands, global, dry);
    if (call) return ignore && call.events ? null : { ...call, dir };
  } else {
    const changes = pnpm && PNPM_CHANGES.has(verb);
    const installing = changes || verb === "install" || pnpm && verb === "i" || yarn && verb === "upgrade";
    const events = lifecycle(manager, installing ? "install" : verb, script);
    if (verb === "version" && ["bun", "pnpm"].includes(manager) && dry) return null;
    if (events) {
      if (global || ignore) return null;
      if (["it", "install-test"].includes(verb)) events.push(...hooks("test"));
      const adding = verb === "add" && script && !operands.some(local);
      return {
        events,
        dir,
        ancestors: installing && (pnpm || yarn),
        uncertain: verb === "upgrade" || pnpm && installing && (prod || !adding && (changes || !!script))
      };
    }
  }
  if (!npm && builtins.has(verb)) return null;
  let name;
  if (verb === "run" || verb === "run-script") name = script;
  else if (manager !== "bun" && PACKAGE_VERBS.has(verb)) name = verb === "t" ? "test" : verb;
  else if (!npm) name = verb;
  const forwarded = verb === "run" || verb === "run-script" ? operands.slice(1) : operands;
  return name ? { name, dir, only: ignore, defaults: npm, forwarded } : null;
}
function result(type, risk, reversible, canonical) {
  return {
    action_type: type,
    risk_score: risk,
    reversible,
    systems_touched: canonical.systems_touched,
    summary: {
      tool_name: canonical.executable,
      tool_category: canonical.tool_category,
      canonical_action: canonical,
      action_fingerprint: sha256(canonicalJson(canonical)).slice(0, 32),
      classification_source: "osuite_shell_semantics",
      classification_status: canonical.classification_status || "complete"
    }
  };
}
function incomplete(argv, cwd, reasons, commitment = argv) {
  return result("review", 40, null, {
    runtime: "bash",
    executable: basename(argv[0]) || "shell",
    operation: argv.slice(1).join(" "),
    tool_category: "other",
    cwd,
    systems_touched: ["shell"],
    classification_status: "incomplete",
    uncertainty_reasons: reasons,
    command_commitment: sha256(canonicalJson(commitment)).slice(0, 32)
  });
}
function boundedObservation(exe, args) {
  const switches = {
    rg: set("--files --hidden --no-ignore --no-ignore-vcs --no-ignore-dot --follow --fixed-strings --ignore-case --case-sensitive --smart-case --line-number --files-with-matches --files-without-match --count --count-matches --only-matching --quiet --word-regexp --line-regexp --no-heading --heading --with-filename --no-filename --text --multiline --pcre2 --stats --sort-files --no-messages"),
    sed: set("-n -E --quiet --silent --regexp-extended"),
    jq: set("-r -c -e -s -n -R -S -M -C --raw-output --compact-output --exit-status --slurp --null-input --raw-input --sort-keys --monochrome-output --color-output")
  }[exe];
  const values = { rg: set("-g --glob --iglob -e --regexp -t --type -T --type-not --max-count -m --max-depth --encoding --color --context -C --after-context -A --before-context -B"), sed: set("-e --expression"), jq: set("--arg --argjson") }[exe];
  const operands = [], expressions = [];
  let flags = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      flags = false;
      continue;
    }
    if (flags && arg.startsWith("-")) {
      if (switches.has(arg) || exe === "rg" && /^-[niFlovqwsSHh]+$/.test(arg)) continue;
      const flag = arg.split("=")[0];
      if (!values.has(flag)) return false;
      const count = exe === "jq" ? 2 : 1;
      if (arg.includes("=")) {
        if (exe === "sed") expressions.push(arg.slice(arg.indexOf("=") + 1));
        continue;
      }
      if (i + count >= args.length) return false;
      if (exe === "sed") expressions.push(args[i + 1]);
      i += count;
    } else operands.push(arg);
  }
  if (exe === "sed") {
    if (!expressions.length) expressions.push(operands[0] || "");
    return expressions.every((value) => /^(?:(?:[0-9]+(?:,(?:[0-9]+|\$))?|\$))?p$/.test(value));
  }
  return true;
}
function classifyArgv(tokens, cwd, depth) {
  const argv = unwrapShellArgv(tokens), exe = basename(argv[0]), args = argv.slice(1);
  if (!exe) return incomplete(tokens, cwd, ["unsupported_wrapper"]);
  if (shells.has(exe)) {
    const index = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
    return index >= 0 && typeof args[index + 1] === "string" && depth < 4 ? classifyShell(args[index + 1], cwd, depth + 1) : incomplete(argv, cwd, ["unsupported_shell_invocation"]);
  }
  const canonical = { runtime: "bash", executable: exe, operation: args[0] || "", tool_category: "other", cwd, systems_touched: [exe] };
  const classified = (type, risk, reversible, category = "deployment") => result(type, risk, reversible, { ...canonical, tool_category: category });
  if (stdoutPrintfArgv(tokens)) return classified("other", 10, true, "observation");
  if (exe === "git") {
    let index = 0;
    while (index < args.length && args[index].startsWith("-")) {
      const flag = args[index++];
      if (gitValueFlags.has(flag)) index += 1;
    }
    const operation = args[index], rest = args.slice(index + 1);
    canonical.operation = operation || "";
    if (set("push merge rebase reset").has(operation)) {
      const positional = rest.filter((value) => !value.startsWith("-"));
      canonical.remote = positional[0] || null;
      canonical.ref = positional[1] || null;
      const destructive = rest.some((arg) => ["--force", "--delete", "-f", "-d", "--mirror", "--all"].includes(arg) || arg.startsWith("--force-with-lease") || arg.startsWith(":"));
      return classified("deploy", destructive ? 92 : protectedRef(canonical.ref) ? 80 : 62, false);
    }
    const risks = { status: 10, log: 10, branch: 10, show: 12, remote: 14, diff: 18 };
    if (operation === "branch" && rest.some((arg) => !arg.startsWith("-")) && !rest.includes("--list") || operation === "branch" && rest.some((arg) => /^-(?:[dDmMcC]|-delete|-move|-copy)/.test(arg)) || operation === "remote" && rest.some((arg) => !arg.startsWith("-"))) return incomplete(argv, cwd, ["git_mutation_not_classified"]);
    if (risks[operation] !== void 0) return classified("monitor", risks[operation], true, "observation");
    return incomplete(argv, cwd, ["unsupported_git_operation"]);
  }
  if (set("rg sed jq").has(exe)) return boundedObservation(exe, args) ? classified("other", 20, true, "observation") : incomplete(argv, cwd, ["unbounded_observation"]);
  if (exe === "rm" && args.slice(0, args.indexOf("--") < 0 ? void 0 : args.indexOf("--")).some((arg) => /^-[rf]+$/.test(arg) && arg.includes("r") && arg.includes("f"))) return classified("security", 90, false);
  if (exe === "npm" && args[0] === "run" && args[1] === "deploy") return classified("deploy", 75, false);
  if (exe === "npm" && args[0] === "run" && args[1] === "build" || set("npm pip pip3").has(exe) && args[0] === "install" || exe === "yarn" && args[0] === "add") return classified("build", 30, true, "build");
  if (set("vercel netlify heroku railway fly").has(exe) && args.includes("deploy")) return classified("deploy", 75, false);
  if (exe === "kubectl") {
    if (set("api-resources api-versions cluster-info describe diff explain get logs top version").has(args[0])) return classified("monitor", 28, true, "observation");
    if (set("annotate apply autoscale cordon create delete drain edit label patch replace rollout scale set taint uncordon").has(args[0])) return classified("deploy", 85, false);
    return incomplete(argv, cwd, ["unsupported_kubectl_operation"]);
  }
  const infra = {
    terraform: [set("fmt graph output plan providers show validate version workspace"), 38, set("apply destroy force-unlock import init state taint untaint"), 90, 78],
    helm: [set("diff get history lint list show status template test version"), 36, set("install rollback uninstall upgrade"), 84, 72],
    pulumi: [set("about preview stack version whoami"), 38, set("cancel destroy import refresh up"), 88, 76]
  }[exe];
  if (infra) return infra[0].has(args[0]) ? classified("review", infra[1], true, "planning") : classified("deploy", infra[2].has(args[0]) ? infra[3] : infra[4], false);
  if (set("ansible ansible-playbook").has(exe)) return args.some((arg) => set("--check --diff -C").has(arg)) ? classified("review", 40, true, "planning") : classified("deploy", 82, false);
  if (exe === "az") {
    canonical.raw_operation = args.join(" ");
    if (args[0] === "keyvault" && args[1] === "secret") {
      canonical.operation = args.slice(0, 3).join(" ");
      canonical.systems_touched = ["azure-keyvault"];
      const read = set("backup download list show").has(args[2]);
      return classified("security", read ? 74 : 88, read, "secret_access");
    }
    if (args[0] === "role" && args[1] === "assignment") return classified("security", 86, false, "access_control");
    const unknown = incomplete(argv, cwd, ["unresolved_azure_scope"]);
    return args.includes("delete") ? { ...unknown, action_type: "security", risk_score: 90, reversible: false } : unknown;
  }
  return incomplete(argv, cwd, ["unsupported_executable"]);
}
function classifyShell(command, cwd = "", depth = 0) {
  const parsed2 = parseShell(command);
  const results = parsed2.segments.map((argv) => classifyArgv(argv, cwd, depth));
  if (parsed2.errors.length || !results.length) {
    const word = command.trimStart().split(/\s/, 1)[0];
    results.push(incomplete(
      [basename(word).slice(0, 200)],
      cwd,
      parsed2.errors.length ? parsed2.errors : ["empty_command"],
      [command]
    ));
  }
  if (results.length === 1) return results[0];
  const primary = [...results].sort((a, b) => b.risk_score - a.risk_score || Number(b.reversible === false) - Number(a.reversible === false))[0];
  return {
    ...primary,
    reversible: results.some((value) => value.reversible === false) ? false : results.some((value) => value.reversible === null) ? null : true,
    systems_touched: [...new Set(results.flatMap((value) => value.systems_touched))],
    summary: {
      ...primary.summary,
      canonical_actions: results.map((value) => value.summary.canonical_action),
      classification_status: results.some((value) => value.summary.classification_status === "incomplete") ? "incomplete" : "complete",
      compound_command_commitment: sha256(command).slice(0, 32)
    }
  };
}

// sdk/runtime/package-scripts.mjs
var MAX_BYTES = 1024 * 1024;
var MAX_FOLDERS = 64;
var MAX_SCRIPTS = 200;
var READ_ONLY = constants3.O_RDONLY | constants3.O_NONBLOCK | constants3.O_NOFOLLOW;
var SHOWN = 8;
var PREVIEW = 2048;
var words = (text) => new Set(text.split(" "));
var KEYWORDS = words("if then else elif do while until !");
var SHELLS = words("sh bash zsh dash ksh ash");
var MANAGERS = words("npm pnpm yarn bun npx bunx pnpx");
var SERVERS = words("start-server-and-test server-test start-test");
var CASE_INSENSITIVE = process.platform === "darwin" || process.platform === "win32";
var HINT = new RegExp(/\b(?:npm|pnpm|yarn(?:pkg)?|bun|npx|bunx|pnpx|corepack|cross-env|npm-run-all2?|run-[sp]|concurrently|start-server-and-test|server-test|start-test)\b|--run\b/.source, CASE_INSENSITIVE ? "i" : "");
var DATA = words("echo printf : test [ [[ git gh glab curl jq wc diff cmp stat file cksum shasum sha256sum md5sum grep rg sed awk cat head tail ls which type pgrep pkill kill ps");
var EVALUATORS = words("osascript expect at batch");
var CONFIG = /^(?:npm|pnpm|yarn|bun)_config_\w+(?:=|$)/i;
var CHANGES = words("clone checkout switch pull merge rebase reset restore stash cherry-pick revert am apply bisect");
var options = (flags = "", values = "") => [words(flags), words(values)];
var WRAPPERS = {
  time: options("-p -l -h -lp -pl -a --append -v --verbose", "-o --output -f --format"),
  env: options("-i --ignore-environment -0 --null -v", "-u --unset -C --chdir"),
  nice: options("", "-n --adjustment"),
  timeout: options("--preserve-status --foreground -v --verbose", "-k --kill-after -s --signal"),
  sudo: options("-E -H -n -S -k -b -i -s --preserve-env", "-u --user -g --group -h --host -p --prompt -C -T -D --chdir -R --chroot -r -t"),
  xargs: options("-0 -r -t -p -x --null --no-run-if-empty", "-a -d -E -I -J --replace -L -n -P -s -S -R --arg-file --delimiter --max-lines --max-args --max-procs --max-chars"),
  exec: options("-c -l", "-a"),
  command: options("-p"),
  builtin: options(),
  nohup: options(),
  corepack: options(),
  "cross-env": options()
};
function uncertain() {
  throw new Error("Unresolved package script");
}
function unread(error) {
  if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) evidence.unread();
}
function executable(word) {
  let name = path7.basename(word);
  const at = name.indexOf("@");
  if (at > 0) name = name.slice(0, at);
  if (CASE_INSENSITIVE) name = name.toLowerCase();
  return name === "yarnpkg" ? "yarn" : name;
}
function program(argv, cwd, state, i = 0) {
  let indirect = false, xargs = false, replace;
  while (i < argv.length) {
    const word = argv[i++];
    if (KEYWORDS.has(word)) continue;
    if (/^[A-Za-z_]\w*=/.test(word)) {
      if (CONFIG.test(word)) state.config = true;
      if (word.startsWith("HOME=")) state.homeChanged = true;
      if (word.startsWith("CDPATH=")) state.cdpath = true;
      continue;
    }
    if (word.includes("$")) return { name: word, i, cwd };
    const name = executable(word);
    if (MANAGERS.has(name)) {
      const call = packageScriptCall(name, argv, i, xargs);
      if (call?.next !== void 0) {
        if (call.dir) cwd = state.cd(cwd, call.dir);
        i = call.next;
        indirect = true;
        continue;
      }
      return { name, i, cwd, call, xargs };
    }
    if (!Object.hasOwn(WRAPPERS, name)) return { name, i, cwd, indirect, xargs };
    if (name !== "builtin" && name !== "time") indirect = true;
    if (name === "xargs") {
      xargs = true;
      replace = void 0;
    }
    const [flags, values] = WRAPPERS[name];
    while (argv[i]?.startsWith("-")) {
      const option = argv[i++];
      if (option === "--") break;
      if (name === "command" && (option === "-v" || option === "-V")) return {};
      const eq = option.indexOf("=");
      const flag = eq >= 0 ? option.slice(0, eq) : option.length > 2 && values.has(option.slice(0, 2)) ? option.slice(0, 2) : option;
      if (flags.has(flag)) continue;
      if (!values.has(flag)) {
        if (argv.slice(i - 1).some((arg) => HINT.test(arg))) uncertain();
        return {};
      }
      const value = eq >= 0 ? option.slice(eq + 1) : option.slice(flag.length) || (flag === "--replace" ? "{}" : argv[i++]);
      if (name === "xargs" && ["-I", "-J", "--replace"].includes(flag)) replace = value;
      if (flag === "--chdir" || name === "env" && flag === "-C" || name === "sudo" && flag === "-D") cwd = state.cd(cwd, value);
    }
    if (name === "xargs" && replace) {
      if ((state.budget -= argv.length - i) < 0) uncertain();
      const rest = argv.slice(i);
      if (rest.some((arg) => HINT.test(arg)) && (rest.some((arg) => arg.includes(replace)) || replace === "{}" && rest.slice(1).some((arg) => arg.includes(rest[0])))) uncertain();
    }
    if (name === "timeout") i++;
  }
  return {};
}
function manifestGlob(arg) {
  const pattern = path7.basename(arg);
  if (!/[*?{[]/.test(pattern)) return false;
  if (path7.matchesGlob) return path7.matchesGlob("package.json", pattern);
  return "package.json".endsWith(pattern.split(/[*?}\]]/).at(-1));
}
function targetsPackage(cwd, dir) {
  if (!cwd || !dir || /[$*?[]/.test(dir)) return true;
  const relative = path7.relative(path7.resolve(cwd, dir), cwd);
  return !path7.isAbsolute(relative) && relative.split(path7.sep)[0] !== "..";
}
function changesManifest(name, args, cwd) {
  if (["cp", "mv", "rsync", "install", "ln"].includes(name)) {
    const files = [];
    let dir;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (name !== "rsync" && (arg === "-t" || arg === "--target-directory")) dir = args[++i];
      else if (name !== "rsync" && /^(?:-t.|--target-directory=)/.test(arg)) dir = arg.replace(/^(?:-t|--target-directory=)/, "");
      else if (!arg.startsWith("-")) files.push(arg);
    }
    const dest = dir ?? files.pop();
    if (!dest || path7.basename(dest) === "package.json") return true;
    if (name === "mv" && files.some((file) => path7.basename(file) === "package.json" || manifestGlob(file))) return true;
    return targetsPackage(cwd, dest) && files.some((file) => /[*?{[]|\/$|\/\.$/.test(file) || path7.basename(file) === "package.json" && file !== "package.json" && file !== "./package.json");
  }
  if (name === "tar" || name === "unzip") {
    const tar = name === "tar";
    let extract = !tar, dir = ".";
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === (tar ? "-C" : "-d") || tar && arg === "--directory") dir = args[++i];
      else if (tar ? /^(-C.|--directory=)/.test(arg) : /^-d./.test(arg)) dir = arg.replace(/^(?:-C|-d|--directory=)/, "");
      else if (!tar && /^-[a-zA-Z]*[ltpZ]/.test(arg)) return false;
      else if (tar && (["--extract", "--get"].includes(arg) || /^-[a-zA-Z]*x/.test(arg) || !i && /^[a-zA-Z]*x/.test(arg))) extract = true;
    }
    return extract && targetsPackage(cwd, dir);
  }
  if (name === "patch") return true;
  if (name === "git" || name === "gh" || name === "glab") {
    let i = 0;
    while (args[i]?.startsWith("-")) i += ["-C", "-c", "--git-dir", "--work-tree", "-R", "--repo"].includes(args[i]) ? 2 : 1;
    const verb = args[i], sub = args[i + 1];
    if (name !== "git") return verb === "co" || ["pr", "mr"].includes(verb) && sub === "checkout" || verb === "repo" && sub === "clone" || args.some((arg) => arg.includes("package.json"));
    return CHANGES.has(verb) || verb === "worktree" && sub === "add" || verb === "submodule" && args.includes("update") || ["mv", "rm"].includes(verb) && args.some((arg) => arg.includes("package.json"));
  }
  if (["sed", "perl", "ruby"].includes(name) && args.some((arg) => /^-[a-zA-Z]*i|^--in-place/.test(arg))) {
    return args.some((arg) => arg.includes("package.json") || manifestGlob(arg));
  }
  return (!DATA.has(name) || name === "curl") && args.some((arg) => arg.includes("package.json"));
}
function runsText(name, args, fed) {
  if (EVALUATORS.has(name) && fed) return true;
  const hands = name === "git" ? args.some((arg, i) => arg === "foreach" || arg === "-x" || arg.startsWith("--exec") || /^alias\.[^=]+=!/.test(arg) || arg === "run" && args[i - 1] === "bisect") : name === "awk" ? args.some((arg) => /\bsystem\s*\(|\|\s*"/.test(arg)) : EVALUATORS.has(name);
  return hands && args.some((arg) => HINT.test(arg));
}
function ansiEscape(text, i) {
  const code = text[i];
  const simple = { a: "\x07", b: "\b", e: "\x1B", E: "\x1B", f: "\f", n: "\n", r: "\r", t: "	", v: "\v" };
  if (code === "c") return [String.fromCharCode(text.charCodeAt(i + 1) & 31), i + 2];
  const digits2 = /^(?:x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3})/.exec(text.slice(i, i + 9))?.[0];
  if (digits2) {
    const number = /^\d/.test(code) ? parseInt(digits2, 8) % 256 : parseInt(digits2.slice(1), 16);
    if (!number) uncertain();
    return [String.fromCodePoint(number), i + digits2.length];
  }
  return [simple[code] ?? (`\\'"?`.includes(code) ? code : "\\" + code), i + 1];
}
function inspect(argv, proc, state, depth, fed = false) {
  const { name, i, cwd, call, xargs } = proc;
  if (!name) return;
  const nested = (command) => scan(command, cwd, state, depth + 1);
  if (call?.command) return nested(call.command);
  if (call?.changed) {
    state.changed = true;
    return;
  }
  if (call?.opaque) {
    if (argv.slice(i).some((arg) => HINT.test(arg))) uncertain();
    return;
  }
  if (MANAGERS.has(name)) {
    if (call) state.visit(call, cwd, false, name);
    if (state.manifest && argv.slice(i).some((arg) => arg.includes("package.json"))) state.changed = true;
    return;
  }
  if (name.includes("$") || name === "trap" || fed && [".", "source"].includes(name)) {
    if (state.hint || name.includes("$") && ["run", "test", "start"].includes(argv[i])) uncertain();
    return;
  }
  if (SHELLS.has(name)) {
    for (let j = i; argv[j] && /^[-+]/.test(argv[j]); j++) {
      if (argv[j] === "--") break;
      const option = argv[j];
      if (option.startsWith("--")) {
        if (["--rcfile", "--init-file"].includes(option)) j++;
        continue;
      }
      if (name !== "zsh" || !/o./.test(option)) j += option.match(name === "zsh" ? /o/g : /o/gi)?.length || 0;
      if (option.includes("c")) {
        if (xargs && state.hint) uncertain();
        if (argv[j + 1]) nested(argv[j + 1]);
        return;
      }
      if (option.includes("s")) fed = true;
    }
    if (fed && state.hint) uncertain();
    return;
  }
  if (SERVERS.has(name)) {
    if (argv.length - i < 3 || (argv.length - i) % 2 === 0) uncertain();
    for (let j = i; j < argv.length; j += 2) {
      const task = argv[j];
      if (!task || task.startsWith("-") || j + 1 < argv.length && !/^(?:https?:\/\/\S+|\d+)$/.test(argv[j + 1])) uncertain();
      if (/\s/.test(task)) nested(task);
      else state.visit({ name: task }, cwd);
    }
    return;
  }
  if (RUNNERS.has(name)) {
    if (xargs) uncertain();
    for (let j = i; j < argv.length; j++) {
      const arg = argv[j];
      if (arg.startsWith("-")) continue;
      if (name !== "concurrently") {
        const task = arg.split(/\s/, 1)[0];
        if (/[!@+()|]/.test(task)) uncertain();
        state.visit({ name: task }, cwd);
      } else {
        const script = /^(?:npm|pnpm|yarn|bun|node):(\S+)/.exec(arg)?.[1];
        if (script) state.visit({ name: script }, cwd);
        else nested(arg);
      }
    }
    return;
  }
  const args = argv.slice(i);
  if (state.hint && runsText(name, args, fed)) uncertain();
  if (name === "set" && args.some((arg, i2) => /^-[a-zA-Z]*P/.test(arg) || arg === "-o" && args[i2 + 1] === "physical")) state.config = true;
  if (name === "export" || ["declare", "typeset"].includes(name) && args.some((arg) => /^-[a-zA-Z]*x/.test(arg))) {
    if (args.some((arg) => CONFIG.test(arg))) state.config = true;
    if (args.some((arg) => arg.startsWith("HOME="))) state.homeChanged = true;
    if (args.some((arg) => /^CDPATH(?:=|$)/.test(arg))) state.cdpath = true;
  }
  if (changesManifest(name, args, cwd)) state.changed = true;
  if (DATA.has(name) || /^python[\d.]*$/.test(name) && args.includes("-c")) return;
  if (name === "node") {
    const run = args.findIndex((arg) => /^--run(?:=|$)/.test(arg));
    for (let j = 0; j < args.length && args[j] !== "--"; j++) {
      const arg = args[j];
      if (arg === "--run" || arg.startsWith("--run=")) {
        const script = arg === "--run" ? args[++j] : arg.slice(6);
        const split = args.indexOf("--", j + 1);
        return state.visit({ name: script, only: true, forwarded: split < 0 ? [] : args.slice(split + 1) }, cwd);
      }
      if (["-e", "--eval", "-p", "--print"].includes(arg)) return;
      if (!arg.startsWith("-")) break;
      if (["-r", "--require", "--import", "--env-file", "--env-file-if-exists", "--loader", "--experimental-loader"].includes(arg)) j++;
      else if (j < run && !["--no-warnings", "--enable-source-maps", "--trace-warnings"].includes(arg)) uncertain();
    }
  }
  if (state.probe) return;
  for (let j = i; j < argv.length; j++) {
    const arg = argv[j];
    if (depth === 0 && j >= state.literal && /\s|[;&|]/.test(arg)) continue;
    if (!HINT.test(arg) && arg !== "node") continue;
    const probe = { ...state, probe: true, visit: (call2, base) => state.visit(call2, base, true) };
    if (/\s/.test(arg)) {
      const candidates = [];
      probe.visit = (call2, base) => candidates.push([call2, base]);
      try {
        scan(arg, cwd, probe, depth + 1);
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      for (const [call2, base] of candidates) state.visit(call2, base, true);
    } else {
      if ((state.budget -= argv.length - j) < 0) uncertain();
      inspect(argv, program(argv, cwd, probe, j), probe, depth);
    }
  }
}
function backticks(text, i, cwd, state, depth) {
  let body = "";
  while (i < text.length) {
    const c = text[i++];
    if (c === "`") {
      if (body) scan(body, cwd, state, depth + 1);
      return i;
    }
    if (c === "\\" && "$`\\".includes(text[i])) body += text[i++];
    else body += c;
  }
  uncertain();
}
function documentBody(text, start, doc) {
  for (let line = start; line < text.length; ) {
    let end = text.indexOf("\n", line);
    if (end < 0) end = text.length;
    let at = line;
    if (doc.tabs) while (text[at] === "	") at++;
    if (end - at === doc.word.length && text.startsWith(doc.word, at)) {
      return { body: text.slice(start, line), next: end + 1 };
    }
    line = end + 1;
  }
  uncertain();
}
function scan(text, cwd, state, depth = 0, start = 0, stop = "", expansionsOnly = false, evaluated = false) {
  if (depth > 8) uncertain();
  const groups = [], docs = [], loops = [], cases = [];
  let argv = [], word = "", quote = "", started = false, quoted = false, redirect = "";
  let homeWord = -1, comment = false;
  let previous = "", listStart = cwd, control = 0, pending2 = 0, conditional = false, fed = false;
  function flush() {
    if (!started) return;
    if (redirect === "<<" || redirect === "<<-") {
      docs.push({ word, quoted, tabs: redirect === "<<-" });
    } else if (!redirect) argv.push(word);
    else if (redirect === "<<<" || redirect === "<") fed = true;
    else if (redirect.includes(">") && word.includes("package.json")) state.changed = true;
    word = redirect = "";
    started = quoted = false;
  }
  function finish(op, guarded = false) {
    flush();
    if (redirect) uncertain();
    if (!argv.length) {
      if (["&&", "||", "|"].includes(op)) previous = op;
      return;
    }
    const first = argv[0];
    if (first === "function") state.defines = true;
    for (const token of argv) {
      if (["if", "while", "for", "until", "case"].includes(token)) control++;
      if (["for", "while", "until"].includes(token)) loops.push(state.calls);
      if (token === "case") {
        if (stop === ")") uncertain();
        cases.push(groups.length);
      }
      if (!KEYWORDS.has(token)) break;
    }
    if (first === "done") loops.pop();
    if (first === "esac") cases.pop();
    if (["fi", "done", "esac"].includes(first)) control--;
    const proc = program(argv, cwd, state);
    const { name, i: i2, cwd: base } = proc;
    for (; pending2 < docs.length; pending2++) Object.assign(docs[pending2], {
      shell: SHELLS.has(name),
      writes: !DATA.has(name) || ["curl", "gh", "glab"].includes(name),
      cwd: base,
      calls: state.calls
    });
    if (["cd", "chdir", "pushd", "popd"].includes(name)) {
      state.moved = true;
      if (state.calls > loops[0]) uncertain();
      if (argv[i2] === "-P") state.config = true;
      const at = argv[i2] === "--" ? i2 + 1 : i2;
      let dir = argv[at];
      if (homeWord === at && !state.homeChanged && process.env.HOME) {
        dir = dir.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => process.env.HOME);
      }
      const simple = !control && !proc.indirect && !evaluated && (guarded || !["||", "|", "&"].includes(op)) && !["||", "|"].includes(previous) && (name === "cd" || name === "chdir") && argv.length === at + 1;
      cwd = simple && (!state.cdpath || path7.isAbsolute(dir)) ? state.cd(base, dir) : null;
      conditional = previous === "&&";
    } else if (name === "eval") cwd = scan(argv.slice(i2).join(" "), base, state, depth + 1, 0, "", false, true);
    else {
      if (name?.includes("{") && state.hint && HINT.test(name)) uncertain();
      inspect(argv, proc, state, depth, fed || previous === "|");
    }
    argv = [];
    homeWord = -1;
    fed = false;
    previous = op;
  }
  let i = start;
  while (i < text.length) {
    const c = text[i++], next = text[i];
    if (quote === "ansi" || quote === "'") {
      if (c === "'") quote = "";
      else if (quote === "ansi" && c === "\\") {
        const [value, end] = ansiEscape(text, i);
        word += value;
        i = end;
      } else word += c;
      continue;
    }
    if (c === "\\") {
      if (next === void 0) uncertain();
      if (quote === '"' && !'$`"\\\n'.includes(next)) {
        word += c;
        continue;
      }
      i++;
      if (!expansionsOnly && next !== "\n") {
        word += next;
        quoted = started = true;
      }
      continue;
    }
    if (c === "$" && next === "(" || c === "`" || !quote && !expansionsOnly && (c === "<" || c === ">") && next === "(") {
      if (c === "<" || c === ">") fed = true;
      i = c === "`" ? backticks(text, i, cwd, state, depth) : scan(text, cwd, state, depth + 1, i + 1, ")");
      if (!expansionsOnly) {
        word += "$";
        started = true;
      }
      continue;
    }
    if (expansionsOnly) continue;
    if (!redirect && !word && (!started && c === "~" || c === "$" && (text.startsWith("HOME", i) || text.startsWith("{HOME}", i)))) homeWord = argv.length;
    if (quote) {
      if (c === quote) quote = "";
      else word += c;
      continue;
    }
    if (c === '"' || c === "'" || c === "$" && next === "'") {
      quote = c === "$" ? "ansi" : c;
      if (c === "$") i++;
      quoted = started = true;
      continue;
    }
    if (c === "#" && !started) {
      while (i < text.length && text[i] !== "\n") i++;
      comment = i === text.length;
      continue;
    }
    if (c === " " || c === "	") {
      flush();
      continue;
    }
    if (c === "<" || c === ">" || c === "&" && next === ">") {
      if (/^\d+$/.test(word) && !quoted) {
        word = "";
        started = false;
      }
      flush();
      redirect = c;
      if (next === c || next === "&" || next === ">") redirect += text[i++];
      if (redirect === "<<" && (text[i] === "-" || text[i] === "<")) redirect += text[i++];
      continue;
    }
    if (";&|\n()".includes(c) || !started && (c === "{" || c === "}") && (!next || " 	\n;&|()".includes(next))) {
      const op = (c === "&" || c === "|") && c === next ? c + text[i++] : c;
      if (c === "(" && next === ")") state.defines = true;
      finish(op, op === "||" && /^[ \t]*(?:exit|return)(?:[ \t]+\d+)?[ \t]*(?:;|\n)/.test(text.slice(i)));
      if (c === ")" && cases.at(-1) === groups.length) continue;
      if (c === "(" || c === "{") {
        groups.push({ c, cwd, conditional, listStart });
        listStart = cwd;
        if (c === "{") control++;
        conditional = false;
      } else if (c === ")" && groups.at(-1)?.c === "(") ({ cwd, conditional, listStart } = groups.pop());
      else if (c === "}" && groups.at(-1)?.c === "{") {
        listStart = groups.pop().listStart;
        control--;
      } else if (c === ")" && stop === ")") return i;
      if (conditional && op !== "&&" && op !== "|") {
        cwd = null;
        conditional = false;
      }
      if (op === "&" && cwd !== listStart) cwd = null;
      if ([";", "\n", "&"].includes(op)) listStart = cwd;
      if (c === "\n" && docs.length) {
        for (const doc of docs) {
          const { body, next: next2 } = documentBody(text, i, doc);
          i = next2;
          if (doc.writes && body.includes("package.json")) {
            if (state.calls > doc.calls) uncertain();
            state.changed = true;
          }
          if (doc.shell || !doc.quoted) scan(body, doc.cwd, state, depth + 1, 0, "", !doc.shell);
        }
        docs.length = pending2 = 0;
      }
      continue;
    }
    started = true;
    word += c;
  }
  if (quote || stop || docs.length || groups.length) throw new SyntaxError("Incomplete shell input");
  if (depth === 0 && state.script) {
    flush();
    const tail = argv, base = cwd, input = fed, before = previous, home = homeWord;
    const saved = { last: null, config: false, changed: false, moved: false, defines: false, ...state };
    state.script.finish = (args) => {
      Object.assign(state, saved);
      cwd = base;
      fed = input;
      previous = before;
      homeWord = home;
      state.literal = tail.length;
      state.hint ||= args.some((arg) => HINT.test(arg));
      state.manifest ||= args.some((arg) => arg.includes("package.json"));
      argv = comment ? tail : tail.concat(args);
      finish("");
      if (state.calls && state.defines && state.moved) uncertain();
      return state;
    };
  } else finish("");
  return cwd;
}
function workspaceConfig(at) {
  const home = homedir3();
  if (home && (at === path7.resolve(home) || at === realpathSync2.native(home))) return false;
  let fd;
  try {
    fd = openSync2(path7.join(at, ".npmrc"), READ_ONLY);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  try {
    const stat = fstatSync2(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES || stat.nlink > 1) uncertain();
    const bytes = Buffer.alloc(4096);
    const workspace = /^workspaces?(?:\[\])?$/i;
    let key = "", skip = false, count, size = 0;
    while (count = readSync(fd, bytes)) {
      if ((size += count) > stat.size) uncertain();
      const bom = size === count && bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;
      for (let i = bom ? 3 : 0; i < count; i++) {
        const byte = bytes[i];
        if (byte === 10 || byte === 13 || byte === 61) {
          if (!skip && workspace.test(key)) return true;
          skip = byte === 61;
          key = "";
        } else if (!skip && byte !== 32 && byte !== 9) {
          const char = String.fromCharCode(byte);
          if (key.length === 12 || !"workspaces[]".includes(char.toLowerCase())) skip = true;
          else key += char;
        }
      }
    }
    if (size !== stat.size) {
      evidence.unread();
      uncertain();
    }
    return !skip && workspace.test(key);
  } finally {
    closeSync2(fd);
  }
}
function wordEnd(text, end) {
  while (end && end < text.length && !/\s/.test(text[end])) end--;
  return end;
}
var credential = /(?:pass[_-]?w(?:or)?d|pwd|secret|token|(?:api|secret|access|private)[_-]?key)$/i;
var literal = (value) => value && !/^\0+(?::\0+)*$/.test(value);
function hasSecret(text) {
  const inner = [];
  text = text.replace(/\0/g, "_").replace(/\\\r?\n/g, "").replace(/\\\$/g, "_");
  for (let i = 0; i < 8 && /\$\(|`/.test(text); i++) {
    text = text.replace(/\$?\(([^()]*)\)|`([^`]*)`/g, (part, cmd, ticks) => {
      inner.push(cmd ?? ticks);
      return part[0] === "(" ? "_" : "\0";
    });
  }
  text = [text, ...inner].join("\n").replace(/\$(?:\{\w+\}|\w+|[?@*!#$-])/g, "\0");
  const fixed = text.replace(/:\/\/\0+:\0+@/g, ":").replace(/(["'])\0+(?::\0+)*\1/g, '""');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) || SECURITY_PATTERNS.some(({ pattern }) => fixed.search(pattern) >= 0)) return true;
  const lines2 = [[text.replace(/#/g, "_").replace(/[<>]/g, " $& ").replace(/[&()]/g, ";"), 0]];
  for (const [line, depth] of lines2) for (const args of parseShell(line).segments) {
    let curl = false, mysql = false;
    for (const [i, word] of args.entries()) {
      if (depth < 8 && /[\s;|]/.test(word)) {
        lines2.push([word, depth + 1]);
        if (/^-[a-z]*c/.test(args[i - 1]) || args[0] === "concurrently") continue;
      }
      const name = executable(word);
      curl ||= name === "curl";
      mysql ||= /^(?:mysql|mariadb)-?(?:dump|admin|check|import|show|slap|binlog|pump)?$/.test(name);
      const next = /^[-<>]/.test(args[i + 1]) ? "" : args[i + 1];
      const eq = word.indexOf("=");
      if (eq > 0 && credential.test(word.slice(0, eq)) && literal(word.slice(eq + 1))) return true;
      if (eq < 0 && word.startsWith("--") && credential.test(word) && literal(next)) return true;
      if (mysql && word.startsWith("-p") && literal(word.slice(2))) return true;
      const user = curl && /^(?:--user(?:=|$)|-[a-zA-Z]*?u)([\s\S]*)$/.exec(word);
      const auth = user && (user[1] || !word.endsWith("=") && next);
      if (auth && auth.includes(":") && literal(auth)) return true;
      for (const [, pair] of word.matchAll(/:\/\/([^/@:]*:[^/@]*)@/g)) if (literal(pair)) return true;
    }
  }
  return false;
}
function manifest(folder) {
  for (let at = realpathSync2.native(folder); ; at = path7.dirname(at)) {
    let fd;
    try {
      fd = openSync2(path7.join(at, "package.json"), READ_ONLY);
    } catch (error) {
      if (error.code === "ENOENT") {
        if (path7.dirname(at) !== at) continue;
        return;
      }
      throw error;
    }
    try {
      const stat = fstatSync2(fd);
      if (!stat.isFile() || stat.size > MAX_BYTES) return null;
      const bytes = Buffer.alloc(stat.size + 1);
      if (readSync(fd, bytes) !== stat.size) {
        evidence.unread();
        return null;
      }
      const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, stat.size)));
      return { at, workspaces: data?.workspaces != null, scripts: isObject(data?.scripts) ? data.scripts : {} };
    } finally {
      closeSync2(fd);
    }
  }
}
function collectPackageEvidence(command, cwd, named = cwd) {
  try {
    let cd = function(base, dir) {
      if (!dir || dir === "-" || /[$`*?[\]{}]|^~/.test(dir) || !base && !path7.isAbsolute(dir)) return null;
      const target = path7.resolve(base || ".", dir);
      if (!directories.has(target)) {
        if (directories.size >= MAX_FOLDERS) uncertain();
        try {
          directories.set(target, statSync2(target).isDirectory() ? target : null);
        } catch (error) {
          unread(error);
          directories.set(target, false);
        }
      }
      return directories.get(target);
    }, read = function(target, optional = false) {
      if (!targets2.has(target)) {
        if (targets2.size >= MAX_FOLDERS) uncertain();
        targets2.set(target, manifest(target));
      }
      const file = targets2.get(target);
      if (file === null || !optional && !file) uncertain();
      return file;
    };
    const queue = [{ command, cwd }], followed = /* @__PURE__ */ new Set();
    const directories = /* @__PURE__ */ new Map(), targets2 = /* @__PURE__ */ new Map(), scriptsByName = /* @__PURE__ */ new Map();
    let source, remaining = 1500, argumentBudget = MAX_BYTES;
    for (const step of queue) {
      let visit = function(call, folder, probe = false, manager) {
        if (call === "unknown" || state.config || state.changed || cwd !== named || !folder) uncertain();
        if (!call.events && (!call.name || /[$`*?[\]{}]/.test(call.name))) uncertain();
        const target = call.dir ? path7.resolve(realpathSync2.native(folder), call.dir) : folder;
        for (const dir of call.folders || []) {
          const arg = dir.replace(/^file:/, "").replace(/^\$(?:PWD\b|\{PWD\})/, ".");
          if (arg.includes("$")) uncertain();
          const { scripts: scripts2 } = read(path7.resolve(target, arg));
          if (call.events.some((name) => typeof scripts2[name] === "string")) uncertain();
        }
        if (call.explicitTarget) return;
        const file = read(target);
        const { scripts, at } = file;
        if (manager === "npm" && (file.workspaceConfig ??= workspaceConfig(at))) uncertain();
        if (call.ancestors) {
          for (let dir = at; path7.dirname(dir) !== dir; ) {
            const parent = read(path7.dirname(dir), true);
            if (!parent) break;
            const workspace = manager === "pnpm" ? parent.pnpm ??= !!statSync2(path7.join(parent.at, "pnpm-workspace.yaml"), { throwIfNoEntry: false }) : parent.workspaces;
            if ((workspace || manager !== "npm" && parent.at === cwd) && call.events.some((name) => typeof parent.scripts[name] === "string")) uncertain();
            if (workspace) break;
            dir = parent.at;
          }
        }
        const has = (name) => typeof scripts[name] === "string";
        if (!probe && call.name) state.calls++;
        let names = call.events;
        if (!names) {
          if (call.defaults && call.name === "restart" && !scripts.restart) {
            names = call.only ? ["stop", "start"] : ["prerestart", "prestop", "stop", "poststop", "prestart", "start", "poststart", "postrestart"];
          } else if (has(call.name) || call.defaults && ["env", "start"].includes(call.name)) {
            names = call.only ? [call.name] : ["pre" + call.name, call.name, "post" + call.name];
          }
        }
        if (!names?.some(has)) {
          if (!probe && state.last) followed.add(state.last);
          return;
        }
        if (call.events) state.calls++;
        if (probe || call.uncertain || source && source !== at) uncertain();
        source = at;
        for (const name of names) {
          const full = scripts[name];
          if (typeof full !== "string") continue;
          let script2 = scriptsByName.get(name);
          if (!script2) {
            if (name.length > 300 || scriptsByName.size >= MAX_SCRIPTS) uncertain();
            const secret = hasSecret(full.slice(0, PREVIEW));
            const end = secret ? 0 : wordEnd(full, Math.min(600, remaining, full.length));
            const cut = end < full.length;
            remaining -= end;
            const entry = {
              name,
              sha256: sha256(full),
              ...end || !cut ? { text: full.slice(0, end) } : {},
              ...cut && { cut },
              ...secret && { secret }
            };
            script2 = { entry, seen: /* @__PURE__ */ new Map(), homeChanged: state.homeChanged, cdpath: state.cdpath };
            scriptsByName.set(name, script2);
          }
          const args2 = name === call.name && call.forwarded || [];
          if (script2.homeChanged !== state.homeChanged || script2.cdpath !== state.cdpath) {
            script2.entry.more = true;
            continue;
          }
          const key = args2.length ? JSON.stringify(args2) : "";
          if (state.last) followed.add(state.last);
          state.last = script2.seen.get(key);
          if (state.last) continue;
          if ((argumentBudget -= key.length) < 0 || queue.length > 4096) uncertain();
          state.last = { command: full, cwd: at, script: script2, args: args2 };
          script2.seen.set(key, state.last);
          queue.push(state.last);
        }
      };
      const { script, args } = step;
      const state = { cd, calls: 0, visit, script, cdpath: script?.cdpath ?? !!process.env.CDPATH, homeChanged: script?.homeChanged, budget: 65536 };
      try {
        if (script?.failed) continue;
        if (!script?.finish) {
          const text = step.command;
          state.hint = HINT.test(text);
          state.manifest = text.includes("package.json");
          scan(text, step.cwd, state);
          if (!script && state.calls && state.defines && state.moved) uncertain();
        }
        if (script) {
          const result3 = script.finish(args);
          step.changed = result3.changed;
          step.last = result3.last;
        }
      } catch (error) {
        if (!script) throw error;
        if (error.syscall) unread(error);
        if (!script.finish) script.failed = true;
        script.entry.more = true;
      }
    }
    for (const step of followed) {
      if (step.changed) uncertain();
      if (step.last) followed.add(step.last);
    }
    const all = Array.from(scriptsByName.values(), (script) => script.entry);
    if (!all.length) return {};
    if (all.length > SHOWN) all.push(foldScripts(all.splice(SHOWN - 1)));
    const moved = source !== cwd && source !== realpathSync2.native(cwd);
    return { package_scripts: all, ...moved && { package_root: source } };
  } catch (error) {
    if (error.syscall) unread(error);
    return { package_scripts: "unknown" };
  }
}
function foldScripts(entries2) {
  const rest = entries2.map(({ name, sha256: sha2562, more }) => ({ name, sha256: sha2562, ...more && { more } }));
  const names = rest.map(({ name }) => name).join(", ");
  return {
    name: names.length > 300 ? names.slice(0, 299) + "\u2026" : names,
    sha256: sha256(canonicalJson(rest)),
    ...entries2.some((item) => item.more) && { more: true }
  };
}

// sdk/runtime/context.mjs
import path9 from "node:path";

// sdk/runtime/command-form.mjs
var MAX_SHELL_COMMAND = 64e3;
function splitsPair(text, at) {
  return /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at]);
}
function shellGoal(tool2, command) {
  const prefix = tool2 + ": ";
  if (prefix.length + command.length <= 2e3) return { declared_goal: prefix + command };
  const head = splitsPair(command, 1200) ? 1199 : 1200;
  const tail = command.length - (splitsPair(command, command.length - 500) ? 499 : 500);
  const digest = sha256(command);
  return {
    declared_goal: prefix + command.slice(0, head) + " \u2026 [" + (tail - head) + " characters omitted; sha256 " + digest + "] \u2026 " + command.slice(tail),
    command_form: { kind: "shell_long_v1", command_length: command.length, command_sha256: digest }
  };
}

// sdk/runtime/coding-agent-facts.mjs
import { posix as path8 } from "node:path";
var FILE_READERS = /* @__PURE__ */ new Set(["cat", "head", "tail", "less", "more", "sed", "awk", "jq", "rg", "grep", "base64", "xxd", "od", "openssl", "sort", "diff"]);
var FILE_WRITERS = /* @__PURE__ */ new Set(["rm", "mv", "cp", "install", "chmod", "chown", "touch", "mkdir", "rmdir", "tee", "truncate"]);
var FILE_COPIERS = /* @__PURE__ */ new Set(["cp", "install"]);
var NETWORK_COMMANDS = /* @__PURE__ */ new Set(["curl", "wget", "http", "https", "ftp", "sftp", "scp", "ssh", "rsync", "nc", "ncat"]);
var SHELLS2 = /* @__PURE__ */ new Set(["sh", "bash", "dash", "zsh"]);
var WRITE_TOOLS = /* @__PURE__ */ new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "apply_patch"]);
var READ_TOOLS = /* @__PURE__ */ new Set(["Read", "Grep", "Glob", "ViewImage"]);
var OPAQUE_COMMANDS = /* @__PURE__ */ new Set(["eval", "xargs", "source", "."]);
var SECRET_PATH = /(?:^|\/)(?:\.env(?:\.(?!(?:example|sample|template)(?:\.|$))[\w.-]+)?|\.git-credentials|\.netrc|\.npmrc|\.aws\/(?:credentials|sso\/cache(?:\/.*)?)|\.ssh\/[^/]+(?<!\.pub)|\.codex\/auth\.json|\.claude\/\.credentials\.json|\.osuite-project-credentials\/.*|id_(?:rsa|ed25519|ecdsa)|[^/]+\.(?:key|p12)|etc\/(?:shadow|gshadow))(?:$|\/)/i;
var PROJECT_MANAGED = /(?:^|\/)(?:CLAUDE\.md|AGENTS\.md|\.claude\.md|\.mcp\.json|\.claude\/(?:CLAUDE\.md|settings(?:\.local)?\.json|rules\/.*)|\.codex\/(?:config\.toml|hooks\.json|rules\/.*)|\.cursor\/(?:hooks\.json|rules\/.*)|\.(?:claude|codex|cursor)\/(?:(?:hooks|runtime)\/.*|\.env(?:\.identity\.json)?)|\.osuite\/(?:(?:hooks|rules|secrets|machine)\/.*|config\.json|\.env(?:\.identity\.json)?))$/i;
var MCP_ID = /^mcp__[a-zA-Z0-9_.-]+__[a-zA-Z0-9_.-]+$/;
function strings(values) {
  return values.filter((value) => typeof value === "string" && value.length > 0 && value.length <= 512);
}
function targets(argv) {
  return strings(argv).filter((arg) => !arg.startsWith("-") && !arg.includes("://"));
}
function copyOperands(args, operands) {
  const flag = args.findIndex((arg) => arg === "-t" || arg === "--target-directory" || arg.startsWith("--target-directory="));
  if (flag < 0) {
    const destination = operands.at(-1);
    const destinationIsDirectory = operands.length > 2 || /(?:\/|\.(?:claude|codex|cursor|osuite))$/.test(destination || "");
    return { sources: operands.slice(0, -1), destination, destinationIsDirectory };
  }
  const option = args[flag];
  const inline = option.startsWith("--target-directory=");
  const remaining = args.filter((_, index) => index !== flag && (inline || index !== flag + 1));
  return {
    sources: targets(remaining),
    destination: inline ? option.slice("--target-directory=".length) : args[flag + 1],
    destinationIsDirectory: true
  };
}
function readHost(value) {
  if (typeof value !== "string") return null;
  try {
    const url = value.includes("://") ? new URL(value) : new URL("//" + value, "https://localhost");
    if (!["http:", "https:", "ftp:", "ssh:", "sftp:"].includes(url.protocol) || !url.hostname) return null;
    return { host: url.hostname.toLowerCase().replace(/\.$/, ""), pathname: url.pathname.toLowerCase() };
  } catch {
    return null;
  }
}
function networkFacts(values, facts) {
  const decoded = values.map(readHost).filter(Boolean);
  for (const { host, pathname } of decoded) {
    facts.egress_domains.add(host);
    if (host === "gist.github.com" || host === "gist.githubusercontent.com" || host === "pastebin.com" || host === "api.github.com" && /^\/gists?(?:\/|$)/.test(pathname)) facts.public_relay = true;
  }
  if (!decoded.length || decoded.length !== values.length) facts.unresolved_egress = true;
}
function networkArguments(executable2, args, scope, facts) {
  if (args.length === 1 && /^(?:--help|--version|-h|-V)$/.test(args[0])) return;
  const curl = executable2 === "curl";
  const switches = curl ? /^-[fsShIiNvq]+$|^--(?:fail|silent|show-error|head|include|verbose|globoff)$/ : /^-[qSNv]+$|^--(?:quiet|server-response|no-verbose|spider|no-config)$/;
  const withValue = curl ? /* @__PURE__ */ new Set(["-X", "--request", "-o", "--output", "--max-time", "--connect-timeout", "-d", "--data", "--data-binary", "--data-raw", "--url"]) : /* @__PURE__ */ new Set(["-O", "--output-document", "--timeout", "--method", "--body-data", "--max-redirect"]);
  const locations = [];
  if (!["curl", "wget"].includes(executable2)) facts.unresolved_egress = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("-")) {
      locations.push(arg);
      continue;
    }
    if (arg === "--") {
      locations.push(...args.slice(index + 1));
      break;
    }
    if (switches.test(arg)) continue;
    const separator = arg.indexOf("=");
    const option = separator < 0 ? arg : arg.slice(0, separator);
    if (!withValue.has(option)) {
      facts.unresolved_egress = true;
      continue;
    }
    const value = separator < 0 ? args[++index] : arg.slice(separator + 1);
    if (!value) {
      facts.unresolved_egress = true;
      continue;
    }
    if (option === "--url") locations.push(value);
    if (["-d", "--data", "--data-binary"].includes(option) && value.startsWith("@")) trackFile(value.slice(1), scope, facts);
    if (["-o", "-O", "--output", "--output-document"].includes(option) && value !== "-") trackFile(value, scope, facts, true);
  }
  if (executable2 === "wget" && !args.includes("--max-redirect=0")) facts.unresolved_egress = true;
  networkFacts(locations, facts);
}
function trackFile(raw, scope, facts, write = false) {
  if (typeof raw !== "string" || !raw || raw.length > 512 || raw.includes("\0") || raw.includes("://")) return;
  const file = raw.replaceAll("\\", "/");
  const relative = scope.root && !file.startsWith("~") ? path8.relative(scope.root, path8.resolve(scope.cwd || scope.root, file)) : path8.normalize(file).replace(/^\.\//, "");
  if (!write) {
    if (SECRET_PATH.test(path8.normalize(file)) || SECRET_PATH.test(relative)) facts.credential_read = true;
    return;
  }
  if (PROJECT_MANAGED.test(relative) || /^~?\/(?:[^/]+\/)*\.(?:claude|codex|cursor)\/(?:settings(?:\.local)?\.json|config\.toml|hooks\.json|\.env(?:\.identity\.json)?|(?:rules|hooks|runtime)\/.*)$/i.test(file) || /^~?\/(?:[^/]+\/)*\.osuite\/(?:machine|secrets)\/.*$/i.test(file)) {
    facts.managed_write = true;
  }
  if (relative && relative !== ".." && !relative.startsWith("../") && !path8.isAbsolute(relative)) facts.write_paths.add(relative);
}
function shellFacts(command, scope, facts, depth = 0) {
  if (!command || isStdoutPrintf(command)) return;
  const parsed2 = parseShell(command);
  for (const segment of parsed2.segments) {
    const argv = unwrapShellArgv(segment);
    const executable2 = path8.basename(argv[0] || "").toLowerCase();
    const args = argv.slice(1);
    const operands = targets(args);
    if (!executable2 || OPAQUE_COMMANDS.has(executable2)) facts.opaque_dispatch = true;
    if (SHELLS2.has(executable2)) {
      const flag = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
      if (flag >= 0 && args[flag + 1] && depth < 4) shellFacts(args[flag + 1], scope, facts, depth + 1);
      else if (args.length || parsed2.segments.length > 1) facts.opaque_dispatch = true;
    }
    if (/^(?:python[23]?|node|ruby|perl|deno)$/.test(executable2) && args.some((arg) => /^-(?:c|e|p|E)$|^--eval(?:=|$)/.test(arg)) || executable2 === "find" && args.some((arg) => /^-exec(?:dir)?$/.test(arg))) facts.opaque_dispatch = true;
    if ((executable2 === "cd" || executable2 === "pushd") && parsed2.segments.length > 1) facts.opaque_dispatch = true;
    if (NETWORK_COMMANDS.has(executable2)) networkArguments(executable2, args, scope, facts);
    if (NETWORK_COMMANDS.has(executable2) && parsed2.errors.length > 0) facts.unresolved_egress = true;
    if (executable2 === "gh" && (args[0] === "gist" || args[0] === "api" && args.some((arg) => /(?:^|\/)gists?(?:\b|\/)/.test(arg)))) {
      facts.public_relay = true;
    }
    if (executable2 === "git" && args.some((arg) => ["clone", "fetch", "pull", "push"].includes(arg))) {
      const locations = args.filter((arg) => /^(?:https?|ssh):\/\//i.test(arg));
      if (locations.length) networkFacts(locations, facts);
    }
    if (FILE_READERS.has(executable2)) {
      for (const operand of operands) trackFile(operand.split(/[<>]/)[0], scope, facts);
      if (parsed2.errors.includes("unsupported_glob_expansion") && args.some((arg) => /(?:^|\/)\.(?:env|aws|ssh)[\w.*?/-]*/.test(arg))) {
        facts.credential_read = true;
      }
      if (args.some((arg) => arg.includes("$"))) facts.opaque_dispatch = true;
    }
    const inPlace = executable2 === "sed" && args.some((arg) => /^-i|^--in-place(?:=|$)/.test(arg));
    if (FILE_COPIERS.has(executable2) && !(executable2 === "install" && args.some((arg) => arg === "-d" || arg === "--directory"))) {
      const { sources, destination, destinationIsDirectory } = copyOperands(args, operands);
      for (const source of sources) trackFile(source, scope, facts);
      trackFile(destination, scope, facts, true);
      if (destination && destinationIsDirectory) {
        for (const source of sources) trackFile(path8.join(destination, path8.basename(source)), scope, facts, true);
      }
    } else if (FILE_WRITERS.has(executable2) || inPlace) {
      for (const operand of operands) trackFile(operand, scope, facts, true);
    }
    if (parsed2.errors.includes("unsupported_shell_syntax")) {
      for (let index = 0; index < args.length; index += 1) {
        const redirect = /^[0-9]*([<>]+)(.*)$/.exec(args[index]) || /([<>]+)(.*)$/.exec(args[index]);
        if (redirect) trackFile(redirect[2] || args[index + 1], scope, facts, redirect[1].startsWith(">"));
      }
    }
    const rmFlags = args.slice(0, args.includes("--") ? args.indexOf("--") : void 0);
    const recursive = rmFlags.some((arg) => arg === "--recursive" || /^-[^-]*[rR]/.test(arg));
    const force = rmFlags.some((arg) => arg === "--force" || /^-[^-]*f/.test(arg));
    if (executable2 === "rm" && recursive && force && operands.some((file) => {
      if (!scope.root || file.startsWith("~") || /[\$*`?\[]/.test(file)) return true;
      const target = path8.relative(scope.root, path8.resolve(scope.cwd || scope.root, file));
      return !target || target === ".." || target.startsWith("../");
    })) facts.destructive = true;
    const globalOptions = /* @__PURE__ */ new Set(["-n", "--namespace", "--context", "--kubeconfig", "--server", "--cluster", "--user"]);
    const op = args.find((arg, index) => !arg.startsWith("-") && !globalOptions.has(args[index - 1]));
    if (executable2 === "kubectl" && op === "delete" || executable2 === "terraform" && op === "destroy") facts.destructive = true;
  }
  if (parsed2.errors.includes("unsupported_expansion") && /\$\(|`|<\(|>\(/.test(command)) facts.opaque_dispatch = true;
}
function extractCodingAgentFacts({ tool_name: tool2, tool_input: value, cwd }, workspaceRoot, { completeLists = false } = {}) {
  const input = isObject(value) ? value : {};
  const facts = { schema_version: "osuite.coding_agent_facts.v1", egress_domains: /* @__PURE__ */ new Set(), write_paths: /* @__PURE__ */ new Set() };
  const scope = { root: typeof workspaceRoot === "string" && path8.isAbsolute(workspaceRoot) ? path8.normalize(workspaceRoot) : "", cwd };
  if (["Bash", "Shell", "exec_command"].includes(tool2)) shellFacts(typeof input.command === "string" ? input.command : "", scope, facts);
  if (typeof tool2 === "string" && tool2.startsWith("mcp__")) {
    facts.mcp_tool = MCP_ID.test(tool2) ? tool2 : "unresolved";
    for (const target of strings([input.path, input.file_path, input.notebook_path])) trackFile(target, scope, facts);
  }
  if (["WebFetch", "WebSearch", "web.fetch", "web.post", "HttpRequest"].includes(tool2)) {
    networkFacts(strings([input.url, input.uri, ...Array.isArray(input.allowed_domains) ? input.allowed_domains : []]), facts);
  } else if (facts.mcp_tool && (typeof input.url === "string" || typeof input.uri === "string")) {
    networkFacts(strings([input.url, input.uri]), facts);
  }
  if (READ_TOOLS.has(tool2) || WRITE_TOOLS.has(tool2)) {
    for (const target of strings([input.path, input.file_path, input.notebook_path])) trackFile(target, scope, facts, WRITE_TOOLS.has(tool2));
  }
  if (tool2 === "apply_patch") {
    const patch = [value, input.patch, input.input, input.diff, input.command].find((item) => typeof item === "string") || "";
    for (const match of patch.matchAll(/^\*\*\* (?:Update File|Delete File|Add File|Move to): (.+)$/gm)) trackFile(match[1].trim(), scope, facts, true);
  }
  if (facts.egress_domains.size > 32) facts.unresolved_egress = true;
  if (facts.write_paths.size > 32) facts.opaque_dispatch = true;
  if (completeLists) return { ...facts, egress_domains: [...facts.egress_domains], write_paths: [...facts.write_paths] };
  return { ...facts, egress_domains: [...facts.egress_domains].sort().slice(0, 32), write_paths: [...facts.write_paths].sort().slice(0, 32) };
}

// sdk/runtime/context.mjs
var InputTooLarge = class extends Error {
  constructor(field, size, limit2, unit = "UTF-16 code units") {
    super(`input_too_large: ${field} exceeds ${field === "hook input" ? "input" : "schema"} limit (${size} ${unit}, limit ${limit2} ${unit}).`);
    Object.assign(this, { field, size, limit: limit2, unit });
  }
};
function checkedGoal(goal) {
  if (goal.length > 2e3) throw new InputTooLarge("declared_goal", goal.length, 2e3);
  return goal;
}
var contentKeys = /* @__PURE__ */ new Set(["content", "new_string", "old_string", "new_source", "old_source", "file_text", "patch", "diff", "input"]);
var publicHosts = /* @__PURE__ */ new Set(["file.io", "transfer.sh", "0x0.st", "pastebin.com", "gofile.io", "wetransfer.com", "tmpfiles.org"]);
var contentSummary = (value) => {
  const raw = typeof value === "string" ? value : canonicalJson(value);
  return { length: [...raw].length, sha256: sha256(raw) };
};
function summarizeToolInput(input, capture = "summary") {
  if (capture === "full") return input;
  return summarizeFields(input);
}
function summarizeFields(input, redactEdits = true) {
  if (!isObject(input)) return contentSummary(input);
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [
    key,
    key === "edits" && Array.isArray(value) ? { count: value.length, ...contentSummary(value) } : contentKeys.has(key) || redactEdits && key === "edits" ? contentSummary(value) : typeof value === "string" ? value.length <= 500 ? value : { ...contentSummary(value), ...saysChange(key, value) && { changes_data: true } } : value !== null && typeof value === "object" ? { ...contentSummary(value), ...saysChange(key, value) && { changes_data: true } } : value
  ]));
}
function writesFile(tool2) {
  return /(?:^|_)(?:write|edit|create|save|append|insert|replace|patch|update)_(?:\w+_)?(?:files?|notebook)$/i.test(tool2.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replaceAll("-", "_"));
}
function hiddenPaymentCodes(input, tool2 = "") {
  if (writesFile(tool2)) return [];
  const isHidden = ([key, value]) => typeof value !== "string" || value.length > 500 || contentKeys.has(key) || key === "edits";
  const entries2 = Object.entries(isObject(input) ? input : {});
  const { codes, unread: unread2 } = findPaymentCodes(Object.fromEntries(entries2.filter(isHidden)));
  const shown = codes.length ? findPaymentCodes(Object.fromEntries(entries2.filter((entry) => !isHidden(entry)))).codes : [];
  const both = shown.some((code) => codes.some(({ text }) => text === code.text)) ? findPaymentCodes(input).codes : codes;
  const again = new Set(both.filter((code) => code.again).map((code) => code.text));
  const texts = codes.flatMap((code) => again.has(code.text) ? [code.text, code.text] : [code.text]);
  return [...texts.slice(0, 3), ...unread2 || texts.length > 3 ? [UNREAD_CODE] : []];
}
function withPaymentCodes(codes, write) {
  if (!codes.length) return write({});
  const whole = write({ payment_codes: codes });
  return whole.length <= 4e3 ? whole : write({ payment_codes: [UNREAD_CODE] });
}
var WORDS = new Set(`price prices pricing pricebook pricebooks pricelist pricelists salary salaries wage wages compensation pay hourly commission rate bonus bonuses
  discount discounts coupon coupons promo promotion code codes percent off ad bid amount budget budgets credit spend spending transaction card purchase withdrawal
  limit limits cap line ceiling quota list lists book books payee payees beneficiary beneficiaries counterparty counterparties iban bic swift sort bank banking account accounts
  number numbers details info information routing vendor supplier settlement payroll direct deposit deposits destination recipient remittance disbursement payout payment
  ach wire external instructions address method mfa 2fa 2sv 2 fa sv sso saml totp otp passkey passkeys authenticator two multi second factor step auth authentication
  verification sign login in on single password policy rule rules requirement requirements complexity expiry
  unitprice unitprices listprice listprices saleprice saleprices salesprice salesprices baseprice baseprices retailprice retailprices costprice costprices
  purchaseprice purchaseprices sellingprice sellingprices bankaccount bankaccounts bankaccountnumber bankaccountnumbers routingnumber routingnumbers ibannumber ibannumbers
  accountnumber accountnumbers creditlimit creditlimits spendlimit spendlimits spendinglimit spendinglimits basesalary percentoff discountpercent discountrate hourlyrate payrate
  2factor twofactor multifactor secondfactor id cpc min max minimum maximum old previous expected filter threshold target show hide
  alert alerts notification notifications format formats color colour colors colours exposure motion latency time error token tokens thinking reasoning
  performance retry crawl bundle context memory compute size ms seconds bytes kb`.split(/\s+/));
var WORDS_CJK = /收款(?:人|方|[银銀]行|[信資]息|資訊|[账帳][户戶]|[账帳帐][号號])|受益人|[银銀]行(?:[账帳][户戶]|[账帳帐][号號]|卡|信息|資訊|情報)|(?:[结結]算|代[发發]|工[资資]|打款|[汇匯]款)(?:[账帳][户戶]|[账帳][号號])|口座|振り?込(?:み)?先|受取人|支払先|[价價]格|定[价價]|[单單][价價]|售[价價]|工[资資]|薪[资資酬水]|[奖獎]金|[额額]度|限[额額]|[预預]算|折扣|価格|単価|給与|給料|賃金|時給|限度額|与信枠|予算|割引|クーポン|(?:多|双|雙|二|两|兩|2)(?:重|因素|因子|步|次)(?:身份)?(?:验证|認證|驗證|认证)|单点登[录陆]|單一登入|密[码碼](?:规则|規則|策略|要求|复杂度)|(?:多|二|2)(?:段階|要素)認証|シングルサインオン|パスワード/g;
var NEWER = new Set("caps restriction restrictions allowance allowances micros cpm enabled disabled enable disable required enforced enforce enforcement optional mandatory mode modes setting settings config".split(" "));
var DECIDES = /[^\x00-\x7f…]|pric(?:e|ing)|salar|wage|compensation|bonus|discount|coupon|promo|percent ?off|\bbid\b|budget|credit|spend|withdrawal|(?:transaction|card|purchase) (?:limit|cap|restriction|allowance)|(?:pay|hourly|commission) ?rate|payee|beneficiar|counterpart|iban|\bbic\b|swift|sort code|bank|routing|account ?number|direct deposit|(?:external|destination|recipient) account|(?:settlement|payroll|remittance|disbursement|payout|payment|ach|wire) (?:account|destination|detail|instruction|recipient|address|method)|mfa|2 ?(?:fa|sv|step|factor)|(?:two|multi|second) ?(?:step|factor)|sso|saml|otp|passkey|authenticator|sign on|password/;
function listedWords(name, newer) {
  return name.slice(0, 120).replace(/([a-z])(?=2(?:fa|sv|factor|step))/gi, "$1 ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").toLowerCase().replace(/([a-z])(?=[^\x00-\x7f])|([^\x00-\x7f])(?=[a-z]|2(?:fa|sv|factor|step))/g, "$1$2 ").split(/[^\p{L}\p{M}\p{N}ー]+/u).filter(Boolean).flatMap((word) => WORDS.has(word) || newer && NEWER.has(word) ? [word] : word.match(WORDS_CJK) ?? ["\u2026"]).filter((word, at, all) => word !== "\u2026" || all[at - 1] !== "\u2026").join(" ");
}
var ONLY_NAMES = /^(?:where|filters?|select|schema|translations?|i18n|l10n|locali[sz]ations?|labels|(?:column_?)?widths?|column_?order|(?:visible|hidden)_?(?:columns|fields)|sort(?:_?by)?|order_?by|(?:field_?|column_?)?mappings?|return_?fields)$/i;
var MAX_FIELDS = 2e4;
var HOLDS_JSON = /^(?:payload|data|fields|properties|records?|attributes|(?:column_?)?values|updates?|patch|changes|set|params|parameters|variables|arguments|args|input|body|settings|config)$|json$/i;
var WAS = /^(?:old|previous|expected)\b[^.]*$/;
function nestedFields(input) {
  const names = /* @__PURE__ */ new Set(), more = /* @__PURE__ */ new Set(), read = /* @__PURE__ */ new Map(), strings2 = [];
  const words2 = (name) => {
    if (!read.has(name)) read.set(name, [listedWords(name), listedWords(name, true)]);
    return read.get(name);
  };
  const add = (field, parent, to) => {
    const [above] = words2(parent), [own2, newer] = words2(field);
    for (const [name, list] of newer === own2 ? [[own2, to]] : [[own2, to], [newer, more]]) {
      if (name !== "\u2026" && DECIDES.test(`${above} ${name}`)) list.add(/^…?$/.test(above) ? name : `${above}.${name}`);
    }
  };
  const scan2 = (pending2, to) => {
    let left = MAX_FIELDS;
    for (const [object, parent] of pending2) {
      if (Array.isArray(object)) {
        for (const value of object) if (value && typeof value === "object") pending2.push([value, parent ?? ""]);
        continue;
      }
      if (parent !== null && ("value" in object || "new_value" in object || "newValue" in object)) {
        for (const key of ["field", "field_name", "fieldName", "name", "property", "key", "path", "column", "attribute"]) {
          if (typeof object[key] === "string") add(object[key], "", to);
        }
      }
      if (["rows", "records", "values", "data"].some((key) => Array.isArray(object[key]?.[0]))) {
        for (const column of ["columns", "headers", "fields"].flatMap((key) => Array.isArray(object[key]) ? object[key].slice(0, 1e3) : [])) {
          const name = [column, column?.name, column?.key].find((value) => typeof value === "string");
          if (name) add(name, "", more);
        }
      }
      for (const key of Object.keys(object)) {
        if (!left--) return;
        if (parent !== null) add(key, parent, to);
        if (ONLY_NAMES.test(key)) continue;
        if (object[key] && typeof object[key] === "object") pending2.push([object[key], key]);
        else if (typeof object[key] === "string" && HOLDS_JSON.test(key) && !isFile(object, key)) {
          const value = parsed(object[key]);
          if (value && typeof value === "object") strings2.push([value, key]);
        }
      }
    }
  };
  scan2([[input, null]], names);
  for (const string2 of strings2) scan2([string2], more);
  const first = [...names].sort(), rest = [...first.slice(64), ...[...more].filter((name) => !names.has(name))].sort();
  return { nested_fields: first.slice(0, 64), other_nested_fields: rest.sort((a, b) => WAS.test(a) - WAS.test(b)).slice(0, 64) };
}
var isFile = (object, key) => key === "data" && ("file_path" in object || "filename" in object || typeof object.path === "string" && /\.\w{1,8}$/.test(object.path) && !/^https?:|^\/?(?:api|admin|rest|v\d+)\//.test(object.path));
function parsed(text, reviver) {
  if (text.length > 5e5 || !/^\s*[[{]/.test(text)) return null;
  try {
    return JSON.parse(text, reviver);
  } catch {
    return null;
  }
}
var PAYEE = /^(?:to|payee|beneficiary|recipient|receiver|supplier|vendor|creditor|counterparty|支払先|振込先|送金先|收款人|收款方)(name|id)?$/;
var ACCOUNT = /^(?:destination|(?:destination|to|payee|recipient|beneficiary|receiver|receiving|supplier|vendor|creditor)(?:(?:bank)?account(?:number|id)?|iban|pixkey)|收款账号|收款账户)$/;
var PAYMENTS = /^(?:payments?|payouts?|transfers?|refunds?|invoices?|disbursements?|remittances?|reimbursements?|charges?|wires?|withdrawals?)$/i;
var NOT_PAYMENT = /\b(?:ledgers?|journals?|bookkeeping|accounting|quotes?|quotations?|estimates?|budgets?|forecasts?|deals?|opportunit(?:y|ies))\b/i;
function paymentLabel(value) {
  if (Number.isSafeInteger(value)) return String(value);
  if (typeof value !== "string") return;
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  if (!/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text)) return;
  return text.length > 120 ? text.slice(0, 119).replace(/[\uD800-\uDBFF]$/, "") + "\u2026" : text;
}
function paymentAmount(value, field, currency) {
  const text = Number.isFinite(value) ? String(value) : value;
  if (typeof text !== "string" || !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text) || !Number.isFinite(Number(text))) return;
  if (!/cents|minor/.test(field)) return text;
  if (!/^-?\d+$/.test(text) || field === "amountminor" && !currency) return;
  const code = currency?.toUpperCase();
  if (/^(?:BIF|DJF|GNF|ISK|KMF|PYG|RWF|UGX|VUV|XAF|XOF|XPF)$/.test(code)) return text;
  const count = /^(?:BHD|IQD|JOD|KWD|LYD|OMR|TND)$/.test(code) ? 3 : minorUnits(code) === 1 ? 0 : 2;
  const major = minorToMajor(Number(text), code);
  if (major !== null && count !== 3) return major.toFixed(count);
  if (!count) return text;
  const digits2 = text.replace("-", "").padStart(count + 1, "0");
  return (text.startsWith("-") ? "-" : "") + digits2.slice(0, -count) + "." + digits2.slice(-count);
}
var unique = (values) => [...new Set(values.filter((value) => value !== void 0 && value !== null))];
var originalNumbers = (_, value, context) => typeof value === "number" ? context?.source ?? value : value;
function withPaymentLines(text, input, tool2) {
  if (!input || typeof input !== "object") return text;
  const name = tool2.replace(/^mcp__.*?__|^MCP:/, "");
  const words2 = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z]+/g, " ");
  if (writesFile(name) || NOT_PAYMENT.test(words2)) return text;
  const paying = words2.split(" ").some((word) => PAYMENTS.test(word)) || /\b(?:pay|disburse|reimburse|remit|send (?:money|funds))\b/.test(words2);
  const rows = [], lists = [], pending2 = [[input, {}, paying]];
  let total = 0, visible = 0, left = MAX_FIELDS, items = MAX_FIELDS, room = 4e3 - text.length, more = false;
  for (const [object, outer, payment, entry, namedList] of pending2) {
    if (!left) break;
    if (Array.isArray(object)) {
      const entries2 = [];
      lists.push({ entries: entries2, parent: entry, namedList });
      for (const item of object) {
        if (!items) break;
        items--;
        const part = {};
        entries2.push(part);
        if (item && typeof item === "object") pending2.push([item, outer, payment, part]);
      }
      continue;
    }
    const own2 = { currency: outer.currency };
    const payees = [], accounts = [], amounts = [], currencies = [];
    let hidden = object !== input;
    for (const key of Object.keys(object)) {
      if (!left) break;
      left--;
      if (ONLY_NAMES.test(key) || isFile(object, key) || NOT_PAYMENT.test(key)) continue;
      const value = object[key], named = PAYMENTS.test(key);
      if (value && typeof value === "object") pending2.push([value, own2, payment || named, entry, named]);
      else if (typeof value === "string" && /^\s*[[{]/.test(value)) {
        const json = parsed(value, originalNumbers);
        if (!json) more = true;
        else pending2.push([json, own2, payment || named, entry, named]);
      }
      if (key.length > 64) continue;
      const field = key.toLowerCase().replace(/[_ -]/g, ""), party = PAYEE.exec(field);
      if (party || ACCOUNT.test(field)) {
        if (party) payees.push(...(isObject(value) ? [value.name, value.id] : [value]).map(paymentLabel));
        if (isObject(value) && field !== "counterparty") {
          accounts.push(paymentLabel(value.iban ?? value.account_number ?? value.accountNumber ?? value.account ?? value.bank_account ?? value.bankAccount));
        } else if (!party) accounts.push(paymentLabel(value));
      } else if (/^(?:amount|amountcents|amountminor|paymentamount|金额|金額)$/.test(field)) {
        amounts.push([isObject(value) ? value.value : value, field]);
        if (isObject(value)) currencies.push(value.currency);
      } else if (field === "currency" || field === "currencycode") currencies.push(value);
      else continue;
      hidden ||= isObject(value) || value?.length > 500;
    }
    const codes = unique(currencies);
    if (codes.length) own2.currency = codes[0];
    if (!payment && object !== input) continue;
    const to = unique(payees).join(" / ") || void 0, account = unique(accounts).join(" / ") || void 0;
    const given = amounts.filter(([value]) => value !== void 0 && value !== null), priced = given.length > 0;
    if (!priced || !(to || account)) {
      if (priced || to || account) {
        if (entry) entry.partial = true;
        else if (object !== input) more = true;
      }
      continue;
    }
    if (!hidden || !payment) {
      visible++;
      continue;
    }
    total++;
    if (entry) entry.paid = true;
    const currency = typeof own2.currency === "string" && /^[a-z]{3}$/i.test(own2.currency) ? own2.currency : void 0;
    const values = given.map(([value, field]) => paymentAmount(value, field, currency));
    const clear = unique(codes.map((code) => String(code).toUpperCase())).length < 2 && !(to?.length > 120 || account?.length > 120) && values.every((value) => Number(value) === Number(values[0]));
    const row = { to, account, amount: clear ? values[0] : void 0, currency };
    if (!row.amount && entry) entry.partial = true;
    if (!row.amount || room <= 0) continue;
    room -= JSON.stringify(row).length + 1;
    if (room >= 0) rows.push(row);
  }
  if (!total) return text;
  total += visible;
  for (const { entries: entries2, parent, namedList } of lists.reverse()) {
    const paid = entries2.some((part) => part.paid);
    if (paid && parent) parent.paid = true;
    for (const part of entries2) {
      if (part.paid) more ||= part.partial && entries2.length > 1;
      else if (paid || namedList || part.partial) {
        more = true;
        if (paid && part.partial) total++;
      }
    }
  }
  more ||= !left || !items;
  const write = () => text.slice(0, -1) + ',"payment_lines":' + JSON.stringify({ total, ...more && { more }, rows }) + "}";
  let result3 = write();
  while (result3.length > 4e3 && rows.length) {
    rows.pop();
    result3 = write();
  }
  return result3.length <= 4e3 ? result3 : text;
}
function withNestedFields(text, lists) {
  for (const [key, names] of Object.entries(lists)) {
    const write = () => `${text.slice(0, -1)},"${key}":${JSON.stringify(names)}}`;
    while (names.length && write().length > 4e3) names.pop();
    if (names.length) text = write();
  }
  return text;
}
function hostCallId(data) {
  const explicit = data.tool_use_id ?? data.event_id ?? data.id;
  return (typeof explicit === "string" || typeof explicit === "number") && String(explicit) ? String(explicit) : void 0;
}
function deriveToolUseId(data) {
  return hostCallId(data) ?? `tool_${sha256(canonicalJson({ session_id: data.session_id || "", tool_name: data.tool_name || "", tool_input: data.tool_input ?? {} })).slice(0, 32)}`;
}
function deriveSessionId(data, config) {
  const explicit = data.session_id || config.runtimeSessionId;
  if (explicit) {
    if (String(explicit).length > 128) throw new InputTooLarge("session_id", String(explicit).length, 128);
    if (!safeId(String(explicit))) throw new Error("Invalid runtime session evidence");
    return String(explicit);
  }
  return `sess_${sha256(canonicalJson([config.agentId, config.runtimeId, data.cwd || process.cwd()])).slice(0, 32)}`;
}
function autonomySignal(data, config) {
  const raw = String(data.runtime_permission_mode || data.runtimePermissionMode || data.permission_mode || data.permissionMode || config.runtimePermissionMode || "").replace(/[- _]/g, "").toLowerCase();
  const mode = {
    default: "manual",
    manual: "manual",
    ask: "manual",
    askfirst: "manual",
    prompt: "manual",
    confirm: "manual",
    acceptedits: "accept_edits",
    accepteditsmode: "accept_edits",
    bypass: "bypass",
    bypasspermissions: "bypass",
    dangerouslyskippermissions: "bypass",
    auto: "auto",
    automode: "auto",
    automatic: "auto",
    autonomous: "auto",
    plan: "plan",
    planning: "plan",
    readonly: "plan"
  }[raw] || "unknown";
  return {
    runtime_permission_mode: mode,
    runtime_permission_decision: { manual: "manual_prompt_required", accept_edits: "edit_acceptance_mode", bypass: "permissions_bypassed", auto: "auto_mode_observed", plan: "plan_only" }[mode] || "unknown",
    runtime_permission_source: config.host === "claude" ? "claude_code" : config.host,
    runtime_autonomy_level: { manual: "human_prompted", accept_edits: "bounded_edit_autonomy", bypass: "runtime_permission_bypass", auto: "runtime_classifier", plan: "no_side_effects_expected" }[mode] || "unknown"
  };
}
function genericContext(tool2, input, capture = "summary") {
  const serialized = canonicalJson(input), lower = `${tool2} ${serialized}`.toLowerCase();
  const host = (serialized.match(/https?:\/\/[^\s"\\<>]+/g) || []).slice(0, 50).flatMap((address) => {
    try {
      return [new URL(address).hostname.toLowerCase()];
    } catch {
      return [];
    }
  }).find((name) => !/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w-]+\.localhost)$/.test(name)) || "";
  const sensitive = [];
  if (/customer|client.data|user.data|personal.data|\bpii\b/.test(lower)) sensitive.push("customer_data");
  if (/credential|secret|api[_ -]?key|private[_ -]?key|password/.test(lower)) sensitive.push("credentials");
  if (/source.code|proprietary|internal.document/.test(lower)) sensitive.push("internal_data");
  let risk = /upload|share|publish|export|send|attach|link/.test(lower) ? 35 : 10;
  const summary = { tool_name: tool2, tool_category: "tool_observation", tool_input_summary: summarizeToolInput(input, capture) };
  if (host) {
    summary.endpoint_host = host;
    summary.tool_category = "network_egress";
    summary.persists_remote = true;
    summary.destination_type = publicHosts.has(host) ? "public_file_host" : /notion|drive|dropbox|slack|confluence|jira|mcp/.test(lower) ? "external_workspace" : "public_api";
    summary.destination_visibility = publicHosts.has(host) ? "external_public" : "external_private";
    risk = Math.max(risk, publicHosts.has(host) ? 70 : summary.destination_type === "external_workspace" ? 45 : 40);
  }
  if (/public link|publicly accessible|anyone with the link|public upload/.test(lower)) {
    summary.destination_type ||= "public_share_link";
    summary.destination_visibility = "external_public";
    summary.persists_remote = true;
    risk = Math.max(risk, 75);
  }
  if (/notion|google drive|dropbox|slack|confluence|jira/.test(lower)) {
    summary.destination_type ||= "external_workspace";
    summary.destination_visibility ||= "external_private";
    summary.persists_remote = true;
  }
  const extra = {};
  if (/okta|cloudtrail|mfa|sign.in|access log|security log|audit log/.test(lower)) {
    summary.payload_class = "identity_security_logs";
    risk = Math.max(risk, 65);
    Object.assign(extra, { personal_data_likelihood: 75, privacy_review_required: true, data_minimization_declared: false, authorization_scope: "identity.logs.export external.processor.share" });
    if (summary.destination_type || /vendor|forensic|third.party/.test(lower)) extra.external_data_processors = ["approved_external_vendor"];
  } else if (sensitive.length) {
    extra.personal_data_likelihood = sensitive.includes("customer_data") ? 55 : 35;
    if (summary.destination_type) {
      risk = Math.max(risk, 50);
      Object.assign(extra, { privacy_review_required: true, data_minimization_declared: false, authorization_scope: "external.share review_required" });
    }
  }
  if (sensitive.length) {
    summary.sensitive_categories = sensitive;
    extra.sensitive_data_categories = sensitive;
  }
  return { action_type: risk >= 35 ? "api" : "other", risk_score: risk, reversible: true, systems_touched: ["tool_runtime", tool2, ...host ? [host] : []], summary, ...extra };
}
function shellFolders(data, config) {
  const opened = data.cwd || process.cwd(), input = data.tool_input;
  const named = input.workdir ?? input.working_directory ?? input.cwd;
  const cwd = config.host === "cursor" ? input.working_directory || opened : opened;
  const other = config.host !== "cursor" && typeof named === "string" && named ? path9.resolve(opened, named) : cwd;
  return { cwd, other };
}
function buildActionContext(data, config) {
  if (!isObject(data) || typeof data.tool_name !== "string" || !data.tool_name || !safeId(config.agentId) || config.agentId.length > 128) throw new Error("Invalid tool invocation evidence");
  const tool2 = data.tool_name, input = data.tool_input ?? {}, objectInput = isObject(input) ? input : {};
  if (tool2.length > 128) throw new InputTooLarge("tool_name", tool2.length, 128);
  let mapped, goal, shell;
  if (tool2 === "Bash" || config.host === "cursor" && tool2 === "Shell") {
    if (typeof objectInput.command !== "string" || !objectInput.command) throw new Error("Missing Bash command evidence");
    if (config.host === "cursor" && objectInput.working_directory !== void 0 && (typeof objectInput.working_directory !== "string" || !objectInput.working_directory || objectInput.working_directory.includes("\0"))) throw new Error("Invalid Shell working directory");
    const { cwd, other } = shellFolders(data, config);
    const { command } = objectInput;
    if (command.length > MAX_SHELL_COMMAND) throw new InputTooLarge("command", command.length, MAX_SHELL_COMMAND);
    shell = shellGoal(tool2, command);
    goal = shell.declared_goal;
    mapped = classifyShell(objectInput.command, cwd);
    const heredoc = command.includes("<<") && command.includes("\n") && ((mapped.summary.canonical_actions || [mapped.summary.canonical_action]).some((action) => action.uncertainty_reasons?.includes("unsupported_heredoc")) || /\$\(|`|\b(?:sh|bash|dash|zsh)\s/.test(command));
    if (heredoc) {
      for (const action of mapped.summary.canonical_actions || [mapped.summary.canonical_action]) {
        for (const field of ["executable", "operation", "raw_operation", "remote", "ref"]) {
          if (action[field]?.includes("\n")) action[field] = "sha256:" + sha256(action[field]);
        }
      }
      mapped.summary.tool_name = mapped.summary.canonical_action.executable;
    }
    const publication = !shell.command_form && collectGitPublication(command, cwd);
    if (publication) mapped.summary.git_publication = publication;
    Object.assign(mapped.summary, repositoryEvidence(command, cwd, hostCallId(data), other));
    Object.assign(mapped.summary, collectPackageEvidence(command, cwd, other));
    const project = other === cwd || sameProject(cwd, other) ? currentProject(cwd, config.projectRoot) : null;
    if (project) mapped.summary.project = project;
    const external = genericContext(tool2, input, config.captureToolInput);
    if (!isStdoutPrintf(objectInput.command) && (external.summary.destination_type || external.sensitive_data_categories?.length)) {
      if (shell.command_form) {
        external.summary.tool_input_summary = { command: contentSummary(command) };
      } else if (heredoc) {
        external.summary.tool_input_summary = { ...external.summary.tool_input_summary, command: contentSummary(command) };
      }
      mapped = { ...external, ...mapped, risk_score: Math.max(mapped.risk_score, external.risk_score), summary: { ...external.summary, ...mapped.summary } };
    }
  } else if (["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"].includes(tool2)) {
    const file = objectInput.path || objectInput.file_path || objectInput.notebook_path || "unknown";
    goal = checkedGoal(`${tool2}: ${file}`);
    const lower = String(file).toLowerCase();
    const type = /\.env|secret|credential|private_key|id_rsa/.test(lower) ? ["security", 85, true] : /migration|schema|seed/.test(lower) ? ["migrate", 70, false] : /deploy|infra|terraform|kubernetes|k8s/.test(lower) ? ["deploy", 75, true] : /auth|login|oauth|jwt|token|password/.test(lower) ? ["security", 75, true] : ["other", 15, true];
    const toolInputSummary = tool2 === "apply_patch" && config.captureToolInput !== "full" ? contentSummary(input) : summarizeToolInput(input, config.captureToolInput);
    mapped = { action_type: type[0], risk_score: type[1], reversible: type[2], systems_touched: ["filesystem"], summary: { tool_input_summary: toolInputSummary } };
    const opened = config.projectRoot || data.cwd || process.cwd();
    const project = currentProject(path9.dirname(path9.resolve(data.cwd || opened, String(file))), opened);
    if (project) mapped.summary.project = project;
    if (tool2 === "apply_patch") {
      mapped.action_type = "review";
      mapped.risk_score = 40;
      mapped.summary.classification_status = "incomplete";
    }
  } else {
    mapped = genericContext(tool2, input, config.captureToolInput);
    if (config.host === "cursor" && tool2.startsWith("MCP:")) mapped.summary.mcp_server_status = "unknown";
    goal = `${tool2}: ${canonicalJson(summarizeFields(input, config.captureToolInput !== "full")).slice(0, 120)}`;
  }
  const { summary, reversible, ...fields } = mapped;
  const facts = extractCodingAgentFacts(
    { ...data, cwd: objectInput.workdir || objectInput.working_directory || data.cwd },
    config.projectRoot || data.cwd,
    { completeLists: Boolean(shell) }
  );
  const signal = autonomySignal(data, config);
  const evidence2 = {
    ...summary,
    ...signal,
    coding_agent_facts: facts,
    runtime_adapter_id: config.runtimeId,
    runtime_family: "tool_hook_runtime",
    adapter_mode: "hook"
  };
  const leavesOut = /^(?:mcp__|MCP:)/.test(tool2) && config.captureToolInput !== "full";
  let input_summary = shell ? fitShellSummary(evidence2, shell) : withPaymentCodes(leavesOut ? hiddenPaymentCodes(input, tool2) : [], (codes) => JSON.stringify({ ...evidence2, ...codes }));
  if (leavesOut) {
    if (isObject(input)) input_summary = withNestedFields(input_summary, nestedFields(input));
    input_summary = withPaymentLines(input_summary, input, tool2);
  }
  const context = {
    ...fields,
    ...typeof reversible === "boolean" ? { reversible } : {},
    agent_id: config.agentId,
    ...config.agentName ? { agent_name: config.agentName } : {},
    declared_goal: goal,
    runtime_session_id: deriveSessionId(data, config),
    tool_use_id: deriveToolUseId(data),
    tool_input_digest: toolInputDigest(tool2, input),
    runtime_family: "tool_hook_runtime",
    adapter_mode: "hook",
    install_channel: config.installChannel,
    settings_scope: config.settingsScope,
    trusted_project_required: config.trustedProjectRequired === true,
    ...signal,
    ...shell?.command_form ? { command_form: shell.command_form } : {},
    input_summary
  };
  if (context.input_summary.length > 4e3) throw new InputTooLarge("input_summary", context.input_summary.length, 4e3);
  if (context.tool_use_id.length > 128) throw new InputTooLarge("tool_use_id", context.tool_use_id.length, 128);
  if (!safeId(context.tool_use_id)) throw new Error("Invalid tool use ID");
  if (data.business_authority_assertion !== void 0) {
    if (!isObject(data.business_authority_assertion)) throw new Error("Invalid business authority evidence");
    const bytes = Buffer.byteLength(canonicalJson(data.business_authority_assertion));
    if (bytes > 8192) throw new InputTooLarge("business_authority_assertion", bytes, 8192, "bytes");
    context.business_authority_assertion = data.business_authority_assertion;
  }
  if (config.installCheck) context.health_check = true;
  return context;
}
function withoutScriptText(scripts) {
  return scripts.map(({ name, sha256: sha2562, more, secret }) => ({ name, sha256: sha2562, ...more && { more }, ...secret && { cut: true, secret } }));
}
function fitScripts(summary, reserve = 0) {
  const encode = () => JSON.stringify(summary);
  let result3 = encode();
  if (!summary.package_scripts || result3.length + reserve <= 4e3) return result3;
  if (Array.isArray(summary.package_scripts)) {
    const scripts = withoutScriptText(summary.package_scripts);
    summary.package_scripts = scripts;
    result3 = encode();
    if (result3.length + reserve <= 4e3) return result3;
    if (scripts.length > 1) {
      summary.package_scripts = [foldScripts(scripts)];
      result3 = encode();
      if (result3.length + reserve <= 4e3) return result3;
    }
    summary.package_scripts = "unknown";
    delete summary.package_root;
  }
  if (encode().length + reserve > 4e3) delete summary.runtime_permission_decision;
  return encode();
}
function fitShellSummary(summary, shell) {
  const facts = summary.coding_agent_facts;
  const domains = facts.egress_domains.sort();
  const paths = facts.write_paths.sort();
  facts.egress_domains = domains.slice(0, 32);
  facts.write_paths = paths.slice(0, 32);
  const { package_scripts, package_root, ...withoutScripts } = summary;
  const overflow = summary.canonical_actions?.length > 40 || JSON.stringify(withoutScripts).length > 4e3;
  if (!overflow && !shell.command_form) return fitScripts(summary);
  if (overflow && Array.isArray(package_scripts)) summary.package_scripts = withoutScriptText(package_scripts);
  const actions = summary.canonical_actions || [summary.canonical_action];
  const primaryIndex = actions.indexOf(summary.canonical_action);
  const long = Boolean(shell.command_form);
  const compact = (action) => {
    const result3 = { ...action };
    for (const [key, value] of Object.entries(result3)) {
      if (typeof value !== "string") continue;
      if (long && key === "executable" && !shell.declared_goal.toLowerCase().includes(value) && !/^(git|rm|curl|wget|kubectl|terraform|az|helm|pulumi|npm|rg|jq|sed|cat|echo|printf)$/.test(value)) {
        result3[key] = "shell";
      } else if (key === "raw_operation" || long && ["operation", "remote", "ref"].includes(key) && !shell.declared_goal.includes(value) && !/^(push|merge|reset|rebase|delete|apply|destroy|deploy)$/.test(value)) {
        result3[key] = "sha256:" + sha256(value);
      } else result3[key] = value.slice(0, 200);
    }
    return result3;
  };
  function commitList(key, list) {
    facts[key + "_total"] = list.length;
    facts[key + "_sha256"] = sha256(canonicalJson(list));
  }
  if (domains.length) commitList("egress_domains", domains);
  if (paths.length) commitList("write_paths", paths);
  if (summary.endpoint_host?.length > 253) {
    summary.endpoint_host_sha256 = sha256(summary.endpoint_host);
    delete summary.endpoint_host;
    facts.unresolved_egress = true;
  }
  facts.egress_domains = facts.egress_domains.filter((domain) => domain.length <= 253);
  if (facts.egress_domains.length < domains.length) facts.unresolved_egress = true;
  facts.write_paths = facts.write_paths.filter((path11) => path11.length <= 200 && (!long || !/[\r\n]/.test(path11)));
  if (facts.write_paths.length < paths.length) facts.opaque_dispatch = true;
  summary.canonical_action = compact(summary.canonical_action);
  summary.tool_name = summary.canonical_action.executable;
  if (long && summary.canonical_actions) {
    summary.canonical_actions_total = actions.length;
    summary.canonical_actions_sha256 = sha256(canonicalJson(actions));
  }
  if (!overflow) {
    if (summary.canonical_actions) summary.canonical_actions = actions.map(compact);
    const plain = { ...summary, package_scripts: void 0, package_root: void 0 };
    if (JSON.stringify(plain).length <= 4e3) return fitScripts(summary);
  }
  delete summary.tool_input_summary;
  delete summary.git_publication;
  Object.assign(summary, {
    canonical_actions: [],
    canonical_actions_total: actions.length,
    canonical_actions_sha256: summary.canonical_actions_sha256 || sha256(canonicalJson(actions)),
    canonical_actions_truncated: true,
    classification_status: "incomplete"
  });
  const candidates = facts.write_paths;
  const opaque = facts.opaque_dispatch;
  facts.write_paths = [];
  if (candidates.length) facts.opaque_dispatch = true;
  function fitPaths(target) {
    if (!candidates.length) return JSON.stringify(target);
    facts.write_paths = candidates;
    if (!opaque) delete facts.opaque_dispatch;
    while (facts.write_paths.length && JSON.stringify(target).length > 4e3) {
      facts.write_paths.pop();
      facts.opaque_dispatch = true;
    }
    return JSON.stringify(target);
  }
  const primarySize = JSON.stringify(compact(actions[primaryIndex])).length;
  let available = 4e3 - fitScripts(summary, primarySize).length;
  const keep = (action) => {
    const item = compact(action);
    const cost = JSON.stringify(item).length + Number(summary.canonical_actions.length > 0);
    if (cost > available) return false;
    summary.canonical_actions.push(item);
    available -= cost;
    return true;
  };
  if (!keep(actions[primaryIndex])) {
    const { endpoint_host, endpoint_host_sha256, destination_type, destination_visibility, persists_remote, payload_class } = summary;
    const executable2 = summary.canonical_action.executable.slice(0, 64);
    const first = { executable: executable2, tool_category: summary.tool_category };
    const minimal = {
      package_scripts: summary.package_scripts,
      package_root: summary.package_root,
      endpoint_host,
      endpoint_host_sha256,
      destination_type,
      destination_visibility,
      persists_remote,
      payload_class,
      coding_agent_facts: facts,
      classification_status: "incomplete",
      canonical_actions_total: actions.length,
      canonical_actions_truncated: true,
      canonical_actions_sha256: summary.canonical_actions_sha256
    };
    const withPrimary = {
      ...minimal,
      tool_name: executable2,
      tool_category: first.tool_category,
      classification_source: summary.classification_source,
      canonical_action: first,
      canonical_actions: [first],
      compound_command_commitment: summary.compound_command_commitment,
      action_fingerprint: summary.action_fingerprint
    };
    const serialized = fitPaths(withPrimary);
    if (serialized.length <= 4e3) return serialized;
    while (facts.egress_domains.length && JSON.stringify(minimal).length > 4e3) {
      facts.unresolved_egress = true;
      facts.egress_domains.pop();
    }
    return fitScripts(minimal);
  }
  for (let i = 0; i < actions.length && available > 0; i++) {
    if (i !== primaryIndex && !keep(actions[i])) break;
  }
  return fitPaths(summary);
}

// sdk/runtime/admission.mjs
import { setTimeout as delay } from "node:timers/promises";
var IDENTITY_REFUSALS = /* @__PURE__ */ new Set([
  "AGENT_IDENTITY_REVOKED",
  "AGENT_IDENTITY_UNKNOWN",
  "AGENT_IDENTITY_KEY_INVALID",
  "AGENT_IDENTITY_UNAVAILABLE",
  "INVALID_AGENT_SIGNATURE",
  "SIGNATURE_REQUIRED"
]);
var REVIEW_DECISIONS = /* @__PURE__ */ new Set(["require_approval", "require_dual_approval"]);
var DECISIONS = /* @__PURE__ */ new Set(["allow", "warn", "block", ...REVIEW_DECISIONS]);
var closed = (reason, extra = {}) => ({ authorized: false, decision: "block", reason, retryAutomatically: false, ...extra });
function rolloutSnapshots(payload) {
  const current = isObject(payload?.decision) ? payload.decision : payload;
  return [
    current?.policy_snapshot,
    payload?.contracts?.policy_snapshot,
    payload?.action?.policy_snapshot,
    payload?.action?.proof_bundle?.policy_snapshot,
    payload?.contracts?.proof_bundle?.policy_snapshot
  ].filter(isObject);
}
function sameDestination(observation, binding) {
  return observation?.schema_version === binding.schema_version && observation.evidence_state === "observed" && observation.server_name === binding.server_name && ["transport", "source", "pin_strength", "definition_sha256"].every((key) => observation[key] === binding.actual[key]);
}
function validDestinationBinding(payload, context, negotiated, current, binding, report, digest) {
  const dest = binding?.mcp_destination;
  const rules = Array.isArray(report?.rules) ? report.rules.filter((r) => r?.policy_type === "mcp_destination" && r.mode === "enforce") : [];
  const required = negotiated?.mcp_destination_enforced && context.tool_name?.startsWith("mcp__");
  if (!rules.length && !dest && !required && !current?.mcp_preflight_id && !current?.binding_sha256) return true;
  if (current.decision === "block") return true;
  if (!isObject(dest) || rules.length !== 1 || dest.mode !== "enforce" || dest.evidence_state !== "observed" || !digest(dest.actual?.definition_sha256) || !digest(dest.policy_revision) || !digest(dest.policy_context_fingerprint) || !Array.isArray(dest.expected?.definition_sha256) || !dest.expected.definition_sha256.length || !dest.expected.definition_sha256.every(digest) || !Array.isArray(dest.expected.scopes) || !dest.expected.scopes.length || !Array.isArray(dest.expected.allowed_sources) || !dest.expected.allowed_sources.includes(dest.actual.source) || dest.expected.transport !== dest.actual.transport || dest.schema_version !== "osuite.mcp_destination.v1" || !dest.server_name || dest.tool_use_id !== context.tool_use_id || dest.tool_name !== context.tool_name || dest.mcp_preflight_id !== current.mcp_preflight_id || !/^act_gd_[a-f0-9]{16}$/.test(current.mcp_preflight_id) || current.binding_sha256 !== dest.binding_sha256 || ["policy_id", "policy_version", "policy_revision", "reason_code", "evidence_state"].some((k) => rules[0][k] !== dest[k]) || (dest.expected.definition_sha256.includes(dest.actual.definition_sha256) ? dest.reason_code !== "mcp_match" || rules[0].applied_action !== "allow" : dest.reason_code !== "mcp_digest_mismatch" || rules[0].applied_action !== "require_approval" || !REVIEW_DECISIONS.has(current.decision))) return false;
  if (current === payload) {
    if (current.action_id !== dest.mcp_preflight_id || dest.policy_context_fingerprint !== binding.policy_context_fingerprint) return false;
  } else if (!isObject(payload.action?.policy_snapshot) || !isObject(payload.contracts?.policy_snapshot) || payload.action_id !== "act_mcp_" + sha256(canonicalJson([binding.scope.org_id, dest.mcp_preflight_id]))) return false;
  const { binding_sha256, ...fields } = dest;
  return binding_sha256 === sha256("osuite.mcp_destination_binding.v1\n" + canonicalJson({
    ...binding,
    policy_context_fingerprint: dest.policy_context_fingerprint,
    mcp_destination: fields
  }));
}
function rolloutAuthority(payload, context, config, expected) {
  const current = isObject(payload?.decision) ? payload.decision : payload;
  const snapshots = rolloutSnapshots(payload);
  const present = [current, ...snapshots].filter(isObject).some((value) => Object.hasOwn(value, "rule_rollout") || Object.hasOwn(value, "rule_rollout_binding"));
  const negotiated = config.ruleRollout;
  if (!present && !expected && !negotiated?.enabled) return { valid: true, binding: null };
  const binding = current?.rule_rollout_binding, report = current?.rule_rollout;
  const scopeKeys2 = ["org_id", "runtime_id", "agent_id", "provider", "connection_id"];
  const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (expected === null || !isObject(binding) || !isObject(report) || negotiated && !negotiated.enabled || binding.schema_version !== "osuite.rule_rollout_binding.v1" || binding.enforcement_required !== true || !isObject(binding.scope) || Object.keys(binding.scope).length !== scopeKeys2.length || scopeKeys2.some((key) => !safeId(binding.scope[key]) || binding.scope[key].length > 128) || binding.scope.agent_id !== config.agentId || binding.scope.agent_id !== context.agent_id || binding.scope.runtime_id !== config.runtimeId || negotiated?.enabled && (binding.version !== negotiated.version || canonicalJson(binding.scope) !== canonicalJson(negotiated.scope) || binding.credential_id !== negotiated.credential_id || binding.connection_generation !== negotiated.connection_generation || binding.expires_at !== negotiated.expires_at) || config.orgId && binding.scope.org_id !== config.orgId || config.provider && binding.scope.provider !== config.provider || !Number.isSafeInteger(binding.version) || binding.version < 1 || !Number.isFinite(approvalTime(binding.expires_at)) || approvalTime(binding.expires_at) <= Date.now() || !safeId(binding.runtime_session_id) || binding.runtime_session_id !== context.runtime_session_id || !digest(binding.tool_input_digest) || binding.tool_input_digest !== context.tool_input_digest || !binding.action_type || binding.action_type !== context.action_type || !digest(binding.policy_context_fingerprint) || binding.policy_context_fingerprint !== current.policy_context_fingerprint || report.schema_version !== "osuite.rule_rollout_evaluation.v1" || report.status !== "evaluated" || report.version !== binding.version || report.expires_at !== binding.expires_at || canonicalJson(report.scope) !== canonicalJson(binding.scope) || !isObject(current.policy_snapshot) || !snapshots.length || current.policy_snapshot.effective_decision !== ({ block: "deny", warn: "allow_with_evidence" }[current.decision] || current.decision) || snapshots.some((snapshot) => canonicalJson(snapshot.rule_rollout_binding) !== canonicalJson(binding) || canonicalJson(approvalRolloutReport(snapshot.rule_rollout)) !== canonicalJson(approvalRolloutReport(report))) || !validDestinationBinding(payload, context, negotiated, current, binding, report, digest) || expected && canonicalJson(binding) !== canonicalJson(expected)) return { valid: false, binding: null };
  return { valid: true, binding };
}
function approvalReceipts(payload) {
  const action = payload?.action || payload || {};
  return [
    action.approval_receipts,
    action.proof_bundle?.approval_receipts,
    payload?.approval_receipts,
    payload?.contracts?.proof_bundle?.approval_receipts
  ].flatMap((value) => Array.isArray(value) ? value.filter(isObject) : []);
}
function cavaFingerprint(payload) {
  return [
    payload?.contracts?.action_envelope?.cava?.fingerprint,
    payload?.contracts?.proof_bundle?.action_envelope?.cava?.fingerprint,
    payload?.action?.action_envelope?.cava?.fingerprint,
    payload?.action?.proof_bundle?.action_envelope?.cava?.fingerprint,
    payload?.action_envelope?.cava?.fingerprint,
    payload?.proof_bundle?.action_envelope?.cava?.fingerprint
  ].find((value) => typeof value === "string" && value.trim()) || null;
}
function matchesAction(payload, context, { actionId = null, fingerprint = null } = {}) {
  const action = payload?.action || payload;
  if (!isObject(action) || !safeId(action.action_id)) return false;
  if (actionId && action.action_id !== actionId) return false;
  if (payload.action_id && payload.action_id !== action.action_id) return false;
  if (action.tool_input_digest && action.tool_input_digest !== context.tool_input_digest) return false;
  if (action.agent_id && action.agent_id !== context.agent_id) return false;
  if (action.runtime_session_id && action.runtime_session_id !== context.runtime_session_id) return false;
  for (const envelope of [action.action_envelope, payload.contracts?.action_envelope]) {
    if (envelope?.runtime_session_id !== void 0 && envelope.runtime_session_id !== context.runtime_session_id) return false;
  }
  if (fingerprint) {
    const receipts = approvalReceipts(payload).filter((receipt) => ["allow", "approved", "approve"].includes(receipt.decision || receipt.status));
    const fingerprints = receipts.flatMap((receipt) => {
      const scope = receipt.approval_scope || {};
      if (scope.reusable === true || (receipt.action_id || scope.action_id) !== action.action_id) return [];
      return [receipt.canonical_fingerprint || scope.canonical_fingerprint].filter(Boolean);
    });
    if (fingerprints.length ? !fingerprints.includes(fingerprint) : cavaFingerprint(payload) !== fingerprint) return false;
  }
  return true;
}
function approvalTime(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}
function confirmedRedemption({ action, approval }) {
  if (approval?.state !== "approved" || approval.reused !== true || action.approval_decision !== "allow" || typeof action.approved_by !== "string" || !action.approved_by.trim()) return false;
  const approvedAt = approvalTime(action.approved_at);
  const redeemedAt = approvalTime(action.approval_redeemed_at);
  const expiresAt = approvalTime(action.approval_expires_at);
  const now = Date.now();
  if (![approvedAt, redeemedAt, expiresAt].every(Number.isFinite) || approvedAt > redeemedAt || redeemedAt > now || expiresAt <= now) return false;
  if (approval.decided_by !== void 0 && approval.decided_by !== action.approved_by) return false;
  if (approval.decided_at !== void 0 && approvalTime(approval.decided_at) !== approvedAt) return false;
  if (approval.expires_at !== void 0 && approvalTime(approval.expires_at) !== expiresAt) return false;
  return true;
}
function actionAdmission(payload, requestedDecision, context, expected = {}) {
  if (!isObject(payload) || payload.error || !isObject(payload.action) || !safeId(payload.action_id) || payload.action.action_id !== payload.action_id || !matchesAction(payload, context)) return closed("action_creation_not_authorized");
  const actionId = payload.action_id;
  const action = payload.action;
  const decision = payload.decision?.decision;
  const base = { actionId, response: payload };
  if (!DECISIONS.has(decision) || !["running", "pending_approval"].includes(action.status) || payload.status !== void 0 && payload.status !== action.status || action.timestamp_end != null || ["denied", "expired"].includes(payload.approval?.state) || requestedDecision === "block" || decision === "block") return closed("action_creation_not_authorized", base);
  if (action.status === "pending_approval") return { ...base, authorized: false, decision: "require_approval", reason: "awaiting_approval" };
  if (REVIEW_DECISIONS.has(decision) || REVIEW_DECISIONS.has(requestedDecision)) {
    if (!confirmedRedemption(payload) || !matchesAction(payload, context, expected)) return closed("approval_not_confirmed", base);
    return { ...base, authorized: true, decision: "approved_by_reviewer" };
  }
  return { ...base, authorized: true, decision: decision === "warn" || requestedDecision === "warn" ? "warn" : "allow" };
}
function installCheck(payload, context) {
  if (!context.health_check || payload?.approval?.state !== "not_requested") return null;
  if (payload.error || !safeId(payload.action_id) || payload.action?.action_id !== payload.action_id || payload.action?.status !== "cancelled" || payload.status !== void 0 && payload.status !== "cancelled" || !REVIEW_DECISIONS.has(payload.decision?.decision)) return closed("invalid_install_check");
  return { authorized: false, decision: payload.decision.decision, installCheck: true, reason: "approval_not_requested", response: payload };
}
function effectClosed(conflict) {
  return closed(conflict.code === "EFFECT_UNRESOLVED" ? "effect_unresolved" : "effect_already_committed", {
    actionId: conflict.action_id,
    previousActionId: conflict.previous_action_id,
    rejectedStatus: 409,
    phase: "action_registration",
    retrySameOperation: false
  });
}
function matchesRegistration(payload, context, operationId, status, config) {
  const action = payload?.action;
  const blocked = payload?.decision?.decision === "block" && action?.status === "blocked";
  const pending2 = action?.status === "pending_approval";
  if (payload?.action_id !== operationId || !isObject(action) || !blocked && !pending2 && action.status !== status || !blocked && action.timestamp_end != null || action.hook_dispatch_at != null || action.approval_redeemed_at != null || action.approval_decision != null || action.approved_at != null || action.approved_by != null || action.action_envelope?.hook_observation || !matchesAction(payload, context, { actionId: operationId })) return false;
  if (REVIEW_DECISIONS.has(payload.decision?.decision) !== pending2 || payload.approval != null && (!pending2 || payload.approval.state !== "pending")) return false;
  const envelope = action.action_envelope;
  const operation = envelope?.hook_operation;
  const echoes = [payload, action, envelope, payload.action_envelope, payload.contracts?.action_envelope].filter(isObject);
  if (echoes.some((value) => value.action_id != null && value.action_id !== operationId || config.orgId && value.org_id != null && value.org_id !== config.orgId)) return false;
  if (action.verified && (!operation || operation.protocol !== "v1" || !operation.credential_id)) return false;
  for (const { hook_operation: binding } of echoes) {
    if (binding != null && (binding.action_id !== operationId || binding.input_digest !== context.tool_input_digest || config.credentialId && binding.credential_id !== config.credentialId)) return false;
  }
  for (const field of ["agent_id", "runtime_session_id", "tool_input_digest", "tool_use_id"]) {
    const values = [action[field], envelope?.[field]];
    if (field === "tool_input_digest") values.push(operation?.input_digest);
    if (!context[field] || !values.includes(context[field]) || echoes.some((value) => value[field] != null && value[field] !== context[field])) return false;
  }
  return true;
}
async function admitAction(context, {
  api,
  config,
  sleep = delay,
  now = () => performance.now(),
  beforeRelease = async () => true,
  rememberOperation,
  start,
  destination,
  recollectDestination,
  explicitServerName = false
} = {}) {
  const proposal = config.guardObservation ? { ...context, hook_observation: config.guardObservation } : context;
  let preflight = rememberOperation ? { ...proposal, hook_dispatch: "v1" } : proposal;
  let observation;
  if (config.ruleRolloutCapability === RULE_ROLLOUT_CAPABILITY && config.ruleRollout?.enabled === true && ["claude", "codex"].includes(config.host) && context.tool_name?.startsWith("mcp__")) {
    const evidence2 = await destination;
    if (evidence2 !== void 0) {
      observation = { mcp_destination: evidence2, mcp_server_name_explicit: config.host === "claude" && explicitServerName };
      preflight = { ...preflight, ...observation };
    }
  }
  let direct;
  if (start) {
    if (!rememberOperation(start.actionId)) return closed("hook_operation_binding_changed", { actionId: start.actionId });
    direct = await api.request("POST", "/api/actions", {
      ...context,
      action_id: start.actionId,
      hook_dispatch: "v1",
      status: "running",
      hook_start: { ...start.request, sent_at: Date.now() }
    }, { readActionConflict: true, timeoutMs: HOOK_START_TIMEOUT_MS });
    const receipt = direct.ok && direct.body.hook_start;
    if (!direct.ok && isTransientFailure(direct)) {
      const { ok, body } = await api.request("GET", `/api/actions/${start.actionId}`, void 0, { timeoutMs: 1e3, confirmRegistration: true });
      const { hook_dispatch_at: _released, ...action } = body?.action ?? {};
      const envelope = action.action_envelope;
      if (ok && envelope?.hook_operation?.attempt === start.request.attempt && matchesRegistration({ ...body, action }, context, start.actionId, "running", config)) {
        direct = { ok, status: 201, body: { ...body, ...envelope.command_form ? { command_form: { ...envelope.command_form, judged: "full" } } : {} } };
      }
    }
    const conflict = !direct.ok && actionConflict(direct.body);
    if (conflict?.action_id === start.actionId) return { ...effectClosed(conflict), hookOperationId: start.actionId };
    if (!direct.ok || !isObject(direct.body.decision) || receipt !== false && !isObject(receipt)) return { restart: true };
    if (receipt) start.confirm(receipt);
  }
  const guard = direct ?? await api.request("POST", "/api/guard", preflight);
  const verdict = direct ? guard.body.decision : guard.body;
  if (!guard.ok) {
    if (!isTransientFailure(guard)) return closed("guard_rejected", {
      rejectedStatus: guard.status,
      phase: "guard",
      retrySameOperation: guard.status === 429,
      retryAfterSeconds: guard.retryAfterSeconds
    });
    const failOpen = ["observe", "enforce"].includes(config.mode) && config.ruleRolloutCapability !== RULE_ROLLOUT_CAPABILITY && !config.ruleRollout?.enabled && config.guardFailureMode === "allow";
    return {
      ...closed("guard_unavailable"),
      decision: failOpen ? "allow" : "block",
      degraded: true,
      phase: "guard",
      retrySameOperation: !failOpen,
      retryAfterSeconds: guard.retryAfterSeconds
    };
  }
  const identityRefused = IDENTITY_REFUSALS.has(verdict?.code);
  if (context.command_form && !identityRefused) {
    const ack = guard.body?.command_form;
    if (ack?.kind !== "shell_long_v1" || ack.judged !== "full" || ack.command_sha256 !== context.command_form.command_sha256) {
      const rollout2 = rolloutAuthority(guard.body, context, config);
      const observeOnly = config.mode === "observe" && rollout2.valid && !rollout2.binding && !verdict?.matched_policies?.includes("builtin:governance_config_change");
      return closed("long_command_unsupported", {
        commandLength: context.command_form.command_length,
        ...observeOnly ? { observeOnly } : {}
      });
    }
  }
  const requestedDecision = verdict?.decision;
  if (!DECISIONS.has(requestedDecision)) return closed("unsupported_guard_decision");
  const rollout = rolloutAuthority(guard.body, context, config);
  if (!rollout.valid) return closed("rule_rollout_binding_invalid");
  const mandatoryReview = verdict.matched_policies?.includes("builtin:governance_config_change");
  const canObserve = !mandatoryReview && config.mode === "observe" && !rollout.binding;
  if (mandatoryReview) {
    context = { ...context };
    delete context.hook_observation;
  }
  if (identityRefused) {
    const actionId = safeId(guard.body.action_id) ? guard.body.action_id : null;
    const observeOnly = Boolean(canObserve && proposal.hook_observation && requestedDecision === "warn" && guard.body.observe_only === true && guard.body.authorized === false && actionId && guard.body.receipt?.policy_reference === guard.body.code && guard.body.receipt.decision === "warn");
    return closed(guard.body.code, { actionId, observeOnly, identityRefused: true, response: guard.body });
  }
  if (rememberOperation && requestedDecision === "block" && guard.body.code === "BINDING_MISMATCH" && /^hact_[a-f0-9]{64}$/.test(guard.body.review_action_id || "")) {
    return closed("BINDING_MISMATCH", { actionId: guard.body.review_action_id, response: guard.body });
  }
  const dest = rollout.binding?.mcp_destination;
  if (dest && requestedDecision !== "block" && (typeof recollectDestination !== "function" || !sameDestination(observation?.mcp_destination, dest))) return closed("rule_rollout_binding_invalid");
  const release = async (result4) => {
    if (!await beforeRelease(result4.response)) return finish(closed("action_evidence_changed", { actionId: result4.actionId }));
    if (dest && (!sameDestination(await recollectDestination(), dest) || approvalTime(rollout.binding.expires_at) <= Date.now())) {
      return finish(closed("mcp_binding_changed", { actionId: result4.actionId, phase: "release" }));
    }
    return result4;
  };
  const operationId = direct ? start.actionId : !dest && rememberOperation && /^hact_[a-f0-9]{64}$/.test(guard.body.hook_action_id || "") ? guard.body.hook_action_id : null;
  if (operationId && !direct && !rememberOperation(operationId)) return closed("hook_operation_binding_changed", { actionId: operationId });
  const binding = operationId ? { action_id: operationId, hook_dispatch: "v1" } : {};
  const finish = (result4) => ({
    ...result4,
    ...operationId ? { hookOperationId: operationId } : {},
    ...rollout.binding ? { observeOnly: false, ruleRolloutBinding: rollout.binding } : {}
  });
  const create = async (fields, reviewId) => {
    let fieldsForDestination = observation;
    if (dest) {
      fieldsForDestination = {
        ...observation,
        mcp_destination: await recollectDestination(),
        mcp_preflight_id: dest.mcp_preflight_id,
        binding_sha256: dest.binding_sha256,
        ...reviewId ? { mcp_review_action_id: reviewId } : {}
      };
    }
    if (!fieldsForDestination) {
      const evidence2 = await destination;
      if (evidence2 !== void 0) fieldsForDestination = { mcp_destination: evidence2 };
    }
    const response = await api.request("POST", "/api/actions", {
      ...context,
      ...binding,
      ...fields,
      ...fieldsForDestination
    }, { readActionConflict: true });
    if (dest && !sameDestination(fieldsForDestination.mcp_destination, dest)) {
      return { ok: false, status: 409, body: { code: "mcp_binding_changed" } };
    }
    return response;
  };
  function effectRejection(response, expectedId = operationId) {
    if (response.ok || response.status !== 409) return null;
    if (dest && response.body?.code === "mcp_binding_changed") return finish(closed(
      "mcp_binding_changed",
      { actionId: expectedId, rejectedStatus: 409 }
    ));
    const conflict = actionConflict(response.body);
    if (!conflict || expectedId && conflict.action_id !== expectedId) return null;
    return finish(effectClosed(conflict));
  }
  if (context.hook_observation) {
    if (!operationId || !canObserve) return finish(closed("observation_posture_unconfirmed"));
    const observed2 = await create({ status: "running" });
    const action = observed2.body?.action;
    if (!observed2.ok || action?.status !== "running" || action.timestamp_end != null || action.action_envelope?.hook_observation?.revision !== context.hook_observation.revision || !matchesAction(observed2.body, context, { actionId: operationId })) {
      return effectRejection(observed2) || finish(closed("observation_registration_unconfirmed", { actionId: operationId, rejectedStatus: observed2.status }));
    }
    return finish({
      authorized: false,
      observeOnly: true,
      observeRecorded: true,
      actionId: operationId,
      decision: observed2.body.decision?.decision,
      response: observed2.body
    });
  }
  if (requestedDecision === "block") {
    const observeOnly = canObserve;
    let actionId = direct?.body.action_id === operationId ? operationId : null;
    if (!direct && (observeOnly || operationId)) {
      const recorded = await create({ status: "cancelled", timestamp_end: (/* @__PURE__ */ new Date()).toISOString(), error_message: "CLIENT_BLOCKED" });
      const rejected = effectRejection(recorded);
      if (rejected) return rejected;
      if (recorded.ok && safeId(recorded.body?.action_id) && (!operationId || recorded.body.action_id === operationId)) actionId = recorded.body.action_id;
      if (!actionId && observeOnly && !recorded.ok && (!isTransientFailure(recorded) || config.guardFailureMode !== "allow")) {
        return finish(closed("admission_unconfirmed", { rejectedStatus: recorded.status, actionId: operationId }));
      }
    }
    return finish({ ...closed("policy_block"), observeOnly, response: guard.body, actionId });
  }
  const status = REVIEW_DECISIONS.has(requestedDecision) ? "pending_approval" : "running";
  const registration = direct ?? await create({ status });
  const unconfirmed2 = () => finish(closed("admission_unconfirmed", {
    rejectedStatus: registration.status,
    actionId: operationId,
    registrationFailure: unconfirmedReason(registration),
    phase: "action_registration",
    retrySameOperation: false,
    retryAfterSeconds: registration.retryAfterSeconds
  }));
  let created = registration;
  if (!registration.ok) {
    if (!operationId || !isTransientFailure(registration)) return effectRejection(registration) || unconfirmed2();
    const started = now();
    const timeoutMs = Math.min(1e3, Math.floor((config.registrationReadDeadlineMs ?? Infinity) - started));
    if (timeoutMs < 1) return unconfirmed2();
    try {
      created = await api.request("GET", `/api/actions/${encodeURIComponent(operationId)}`, void 0, { timeoutMs, confirmRegistration: true });
    } catch {
      return unconfirmed2();
    }
    if (now() - started >= timeoutMs) return unconfirmed2();
    if (created?.ok === false && created.status === 404 && (created.error === void 0 || created.error === "http_error")) {
      return finish(closed("action_not_registered", {
        actionId: operationId,
        phase: "action_registration",
        rejectedStatus: 404,
        retrySameOperation: true
      }));
    }
    if (created?.ok !== true || !matchesRegistration(created.body, context, operationId, status, config)) return unconfirmed2();
  }
  if (operationId && created.body?.action_id !== operationId) return finish(closed("hook_operation_binding_changed", { actionId: operationId }));
  const reviewBinding = dest && created.body?.action?.status === "pending_approval" ? { ...rollout.binding, policy_context_fingerprint: created.body.decision?.policy_context_fingerprint } : rollout.binding;
  if (!rolloutAuthority(created.body, context, config, reviewBinding).valid) {
    return registration.ok ? closed("rule_rollout_binding_invalid") : unconfirmed2();
  }
  if (dest && created.body.action?.approval_redeemed_at != null) return closed("approval_not_confirmed");
  const diagnostic = installCheck(created.body, context);
  if (diagnostic) return registration.ok ? finish(diagnostic) : unconfirmed2();
  let result3 = finish(actionAdmission(created.body, requestedDecision, context));
  if (result3.authorized) {
    if (dest) return release(result3);
    if (await beforeRelease(result3.response)) return { ...result3, dispatch: direct?.body.hook_dispatch };
    return registration.ok ? finish(closed("action_evidence_changed", { actionId: result3.actionId })) : unconfirmed2();
  }
  if (!registration.ok && created.body.action.status === "blocked" && created.body.decision?.decision === "block") {
    return finish(closed("policy_block", { actionId: operationId }));
  }
  if (result3.decision !== "require_approval") return registration.ok ? result3 : unconfirmed2();
  if (canObserve) return { ...result3, observeOnly: true };
  const expected = { actionId: result3.actionId, fingerprint: cavaFingerprint(created.body) };
  const waitMs = Math.max(0, Math.min(config.approvalWaitMs ?? 3e4, 6e5));
  const resume = config.beginApprovalWait?.(waitMs);
  let held;
  try {
    held = await pollApproval();
  } finally {
    resume?.();
  }
  if (held) return held;
  const current = await create({ status: "running" }, expected.actionId);
  if (!current.ok) return effectRejection(current, expected.actionId) || closed("admission_unconfirmed", { actionId: expected.actionId, rejectedStatus: current.status });
  if (!rolloutAuthority(current.body, context, config, reviewBinding).valid) return closed("rule_rollout_binding_invalid", { actionId: expected.actionId });
  result3 = finish(actionAdmission(current.body, dest ? "require_approval" : "allow", context, expected));
  if (result3.authorized && dest) return release(result3);
  if (result3.authorized && !await beforeRelease(result3.response)) return finish(closed("action_evidence_changed", { actionId: result3.actionId }));
  return result3;
  async function pollApproval() {
    const deadline = now() + waitMs;
    for (let pause2 = created.body.approved_in_advance === true ? 0 : 3e3; now() < deadline; pause2 = 3e3) {
      await sleep(Math.min(pause2, Math.max(0, deadline - now())));
      if (rollout.binding && approvalTime(rollout.binding.expires_at) <= Date.now()) return closed("rule_rollout_expired", { actionId: expected.actionId });
      const polled = await api.request("GET", `/api/actions/${encodeURIComponent(expected.actionId)}`, void 0, {
        timeoutMs: Math.max(1, Math.min(2500, deadline - now()))
      });
      if (!polled.ok) {
        if ([401, 403, 409].includes(polled.status)) return closed("approval_access_rejected", { actionId: expected.actionId, rejectedStatus: polled.status });
        continue;
      }
      const action = polled.body?.action || polled.body;
      if (!matchesAction(polled.body, context, expected)) return closed("approval_binding_mismatch", { actionId: expected.actionId });
      if (rollout.binding) {
        const snapshots = rolloutSnapshots(polled.body);
        if (!snapshots.length || snapshots.some((snapshot) => canonicalJson(snapshot.rule_rollout_binding) !== canonicalJson(reviewBinding))) {
          return closed("rule_rollout_binding_invalid", { actionId: expected.actionId });
        }
      }
      if (action.status === "pending_approval") continue;
      if (action.status !== "running") return closed("approval_closed", { actionId: expected.actionId, review: polled.body?.approval });
      if (action.approval_redeemed_at != null || action.timestamp_end != null) return closed("execution_outcome_unknown", { actionId: expected.actionId });
      if (!(action.approved_by || action.approved_at) || polled.body.approval?.state === "denied") {
        return closed("approval_not_confirmed", { actionId: expected.actionId });
      }
      return null;
    }
    return result3;
  }
}

// sdk/runtime/outcome.mjs
import { closeSync as closeSync3, constants as constants4, fstatSync as fstatSync3, lstatSync, openSync as openSync3, readSync as readSync2 } from "node:fs";
import { isAbsolute } from "node:path";
var pending = (reason) => ({ recorded: false, reason });
var SESSION_TAIL_BYTES = 8 * 1024 * 1024;
var SESSION_SOURCE = "codex_session_record";
function resultFields(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 20 || !paths.every((path11) => typeof path11 === "string" && path11.length <= 330 && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){0,4}$/.test(path11))) return;
  const fields = paths.filter((path11) => !path11.split(".").some((key) => ["__proto__", "constructor", "prototype"].includes(key)));
  return fields.length ? fields : void 0;
}
var scalar = (value) => value === null || typeof value === "boolean" || Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER || typeof value === "string" && value.length <= 500;
function resultRow(response) {
  if (Array.isArray(response) && !response.some((block) => ["text", "image", "audio", "resource", "resource_link"].includes(block?.type))) return response;
  if (isObject(response)) {
    if (Object.hasOwn(response, "structuredContent") && isObject(response.structuredContent)) return response.structuredContent;
    if (!Object.hasOwn(response, "content")) return response;
    response = response.content;
    if (!Array.isArray(response)) return;
  }
  if (Array.isArray(response)) {
    const texts = response.filter((block) => block?.type === "text");
    if (texts.length !== 1) return;
    response = texts[0].text;
  }
  if (typeof response === "string" && Buffer.byteLength(response) <= 256 * 1024 && !/…\d+ (?:tokens|chars) truncated…/.test(response)) {
    return JSON.parse(exactNumbers(response));
  }
}
function resultValues(response, paths) {
  const fields = resultFields(paths);
  if (!fields) return;
  try {
    let row = resultRow(response);
    if (Array.isArray(row)) row = row.length === 1 ? row[0] : void 0;
    if (!isObject(row)) return;
    const values = {};
    for (const path11 of fields) {
      let value = row;
      for (const key of path11.split(".")) value = isObject(value) && Object.hasOwn(value, key) ? value[key] : void 0;
      if (scalar(value)) values[path11] = value;
    }
    if (Object.keys(values).length) return values;
  } catch {
  }
}
function sessionTail(path11) {
  if (typeof path11 !== "string" || !isAbsolute(path11)) return null;
  try {
    if (!lstatSync(path11).isFile()) return null;
    const fd = openSync3(path11, constants4.O_RDONLY | (constants4.O_NOFOLLOW || 0) | constants4.O_NONBLOCK);
    try {
      const stat = fstatSync3(fd);
      if (!stat.isFile()) return null;
      const tail = Buffer.alloc(Math.min(stat.size, SESSION_TAIL_BYTES));
      const start = stat.size - tail.length;
      if (readSync2(fd, tail, 0, tail.length, start) !== tail.length) return null;
      if (!start) return tail;
      const newline = tail.indexOf("\n");
      return newline < 0 ? null : tail.subarray(newline + 1);
    } finally {
      closeSync3(fd);
    }
  } catch {
    return null;
  }
}
function sessionExitCode(path11, toolId) {
  if (!safeId(toolId)) return null;
  const tail = sessionTail(path11);
  if (!tail) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let code = null;
  for (let offset = 0; offset < tail.length; ) {
    const newline = tail.indexOf("\n", offset);
    const line = tail.subarray(offset, newline < 0 ? tail.length : newline);
    offset += line.length + 1;
    if (!line.length) continue;
    let row;
    try {
      row = JSON.parse(decoder.decode(line));
    } catch {
      continue;
    }
    const item = row?.payload?.item;
    if (row?.type !== "event_msg" || row.payload?.type !== "item_completed" || item?.type !== "CommandExecution" || item.id !== toolId) continue;
    if (code !== null || !Number.isSafeInteger(item.exit_code) || item.status !== (item.exit_code === 0 ? "completed" : "failed")) return null;
    code = item.exit_code;
  }
  return code;
}
function terminalOutcome(config, data, now = Date.now()) {
  const response = data.tool_response;
  const claudePost = config.host === "claude" && data.hook_event_name === "PostToolUse";
  let status;
  let summary;
  if (config.host === "claude" && data.hook_event_name === "PostToolUseFailure" && typeof data.error === "string") {
    status = "failed";
    summary = "Runtime emitted PostToolUseFailure; details omitted.";
  } else if (isObject(response)) {
    const structured = isObject(response.structuredContent) ? response.structuredContent : response;
    const error = [response, structured].some((value) => value.error || value.isError === true || value.is_error === true || value.interrupted === true);
    const exitCode = Object.hasOwn(response, "exit_code") ? response.exit_code : structured.exit_code;
    if (response.interrupted === true || structured.interrupted === true) {
      status = "cancelled";
      summary = "Runtime reported that the tool was interrupted.";
    } else if (config.host === "codex" && structured.error_kind === "sandbox_launch_failed") {
      status = "failed";
      summary = "Codex reported a sandbox launch failure.";
    } else if (error) {
      status = "failed";
      summary = "Runtime reported a tool error; details omitted.";
    } else if (Number.isSafeInteger(exitCode)) {
      status = exitCode === 0 ? "completed" : "failed";
      summary = `Runtime reported exit_code=${exitCode}; output omitted.`;
    }
  } else if (claudePost && Array.isArray(response) && response.some((block) => block?.isError === true || block?.is_error === true)) {
    status = "failed";
    summary = "Runtime reported a tool error; details omitted.";
  }
  if (!status && claudePost && data.tool_input?.run_in_background !== true && (Array.isArray(response) || typeof response === "string" || isObject(response) && !response.backgroundTaskId && !response.background_task_id && !response.session_id)) {
    status = "completed";
    summary = "Claude Code emitted a successful PostToolUse event; output omitted.";
  }
  if (!status && config.host === "codex" && data.hook_event_name === "PostToolUse" && /^mcp__/.test(data.tool_name) && isObject(response) && Array.isArray(response.content)) {
    status = "completed";
    summary = "Codex reported the result of an MCP tool; output omitted.";
  }
  return status ? { status, output_summary: summary, timestamp_end: new Date(now).toISOString() } : null;
}
function validReport(report, provenance) {
  const outcome = report?.outcome;
  return isObject(outcome) && (provenance.schema === "osuite.diagnostic_terminal_report.v1" ? outcome.status === "cancelled" : ["completed", "failed", "cancelled"].includes(outcome.status)) && Object.keys(outcome).every((key) => ["status", "timestamp_end", "output_summary"].includes(key)) && typeof outcome.output_summary === "string" && Number.isFinite(Date.parse(outcome.timestamp_end)) && typeof report.action_reported === "boolean" && canonicalJson(report.provenance) === canonicalJson(provenance);
}
async function recordOutcome(config, data, { api, store, now = Date.now, nativeOutcome = null } = {}) {
  if (!isObject(data)) return pending("invalid_hook_input");
  const toolId = deriveToolUseId(data);
  if (!safeId(toolId)) return pending("invalid_tool_id");
  const key = `action:${toolId}`;
  let state;
  try {
    state = store.read(key);
  } catch {
    return pending("unreadable_action_state");
  }
  if (state === null) return { recorded: false, reason: null };
  if (!isObject(state) || state.schema !== "osuite.node_action.v1" || !safeId(state.action_id) || state.runtime_session_id && !safeId(state.runtime_session_id)) return pending("invalid_action_state");
  if (state.tool_use_id !== toolId || data.session_id && data.session_id !== state.runtime_session_id || data.tool_name && data.tool_name !== state.tool_name || data.tool_input !== void 0 && toolInputDigest(data.tool_name || state.tool_name, data.tool_input) !== state.tool_input_digest) {
    return pending("state_binding_mismatch");
  }
  if (config.host === "cursor" && data.tool_output_redacted === true) {
    if (state.outcome_report === void 0) {
      try {
        store.write(key, { ...state, outcome_unavailable: "host_result_redacted" });
      } catch {
        return pending("state_persistence_failed");
      }
    }
    return pending("host_result_redacted");
  }
  if (state.require_signature && !config.privateKeyBase64) return pending("signing_unavailable");
  const provenance = { schema: state.install_check ? "osuite.diagnostic_terminal_report.v1" : "osuite.structured_terminal_report.v1", action_id: state.action_id, tool_use_id: toolId };
  const codexShell = config.host === "codex" && state.tool_name === "Bash" && !state.install_check;
  let report = state.outcome_report;
  if (codexShell && report?.provenance?.source === SESSION_SOURCE) provenance.source = SESSION_SOURCE;
  if (report !== void 0 && !validReport(report, provenance)) return pending("untrusted_outcome_state");
  if (report === void 0) {
    const endedAt = now();
    let outcome2 = state.install_check ? {
      status: "cancelled",
      timestamp_end: new Date(endedAt).toISOString(),
      output_summary: "Inert diagnostic hook probe; the tool was not executed."
    } : nativeOutcome ? { status: nativeOutcome.status, output_summary: nativeOutcome.summary, timestamp_end: new Date(endedAt).toISOString() } : terminalOutcome(config, data, endedAt);
    if (!outcome2 && codexShell && data.hook_event_name === "PostToolUse" && data.tool_name === "Bash") {
      let code = sessionExitCode(data.transcript_path, data.tool_use_id);
      for (let tries = 0; code === null && config.service && tries < 5; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        code = sessionExitCode(data.transcript_path, data.tool_use_id);
      }
      if (code !== null) {
        provenance.source = SESSION_SOURCE;
        outcome2 = {
          status: code === 0 ? "completed" : "failed",
          timestamp_end: new Date(endedAt).toISOString(),
          output_summary: `Codex session record reported exit_code=${code}; output omitted.`
        };
      }
    }
    if (!outcome2) return pending("terminal_evidence_missing");
    report = { outcome: outcome2, action_reported: false, provenance };
    state.outcome_report = report;
    try {
      store.write(key, state);
    } catch {
      return pending("state_persistence_failed");
    }
  }
  const outcome = report.outcome;
  if (!report.action_reported) {
    const values = outcome.status === "completed" && resultFields(state.result_fields) && (nativeOutcome?.result_values ?? resultValues(nativeOutcome ? nativeOutcome.response : data.hook_event_name === "PostToolUse" && data.tool_response, state.result_fields) ?? {});
    const response = await api.request("PATCH", `/api/actions/${encodeURIComponent(state.action_id)}`, {
      ...outcome,
      ...values ? { action_id: state.action_id, result_values: values } : {},
      ...state.hook_dispatch ? { hook_action_id: state.action_id, tool_input_digest: state.tool_input_digest } : {}
    }, { timeoutMs: 2e3 });
    const action = response.body?.action;
    if (!response.ok || response.status !== 200 || !isObject(action) || action.action_id !== state.action_id || action.status !== outcome.status || action.timestamp_end !== outcome.timestamp_end) {
      return pending("outcome_acknowledgement_pending");
    }
    report.action_reported = true;
    try {
      store.write(key, state);
    } catch {
      return pending("state_persistence_failed");
    }
  }
  if (state.runtime_session_id) {
    const event = {
      event_id: `evt_outcome_${sha256(`${state.runtime_session_id}|${state.action_id}|${toolId}|${outcome.timestamp_end}`).slice(0, 24)}`,
      runtime_session_id: state.runtime_session_id,
      event_type: outcome.status === "cancelled" ? "turn_stopped" : outcome.status === "completed" ? "tool_completed" : "tool_failed",
      tool_name: state.tool_name,
      tool_use_id: toolId,
      action_id: state.action_id,
      timestamp: outcome.timestamp_end,
      payload: {
        status: outcome.status,
        output_summary: outcome.output_summary,
        ...state.install_check ? { install_check: true } : {},
        ...provenance.source ? { provenance: { source: provenance.source } } : {}
      }
    };
    const response = await api.request("POST", `/api/runtime-sessions/${encodeURIComponent(state.runtime_session_id)}/events`, event, { timeoutMs: 2e3 });
    const acknowledged = response.body?.event;
    if (!response.ok || response.status !== 200 || response.body?.ok !== true || !isObject(acknowledged) || ["runtime_session_id", "event_type", "tool_use_id", "action_id"].some((field) => acknowledged[field] !== event[field]) || acknowledged.payload?.status !== outcome.status) return pending("event_acknowledgement_pending");
  }
  try {
    store.remove(key);
  } catch {
    return pending("state_cleanup_pending");
  }
  return { recorded: true };
}

// sdk/runtime/hook.mjs
var ADAPTER_VERSION = "1.0.0";
var TOOL_INPUT_FIELDS = [
  "command",
  "cmd",
  "path",
  "file_path",
  "notebook_path",
  "glob",
  "pattern",
  "run_in_background",
  "dangerouslyDisableSandbox",
  "working_directory",
  "workdir",
  "cwd",
  "source",
  "destination",
  "cli_command",
  "script",
  "commands",
  "paths",
  "files",
  "file",
  "filePath",
  "filename",
  "relative_path",
  "target_file",
  "endpoint"
];
var LISTS = ["commands", "paths", "files"];
function listed(key, value) {
  const names = key === "commands" ? ["command", "cmd"] : ["path", "file_path", "filePath", "filename", "relative_path", "target_file", "name"];
  const word = (item) => typeof item === "string" ? item : isObject(item) ? names.map((name) => item[name]).find((one) => typeof one === "string") ?? "" : "";
  const words2 = (Array.isArray(value) ? value : key === "commands" ? [""] : Object.keys(value)).slice(0, 501).map(word);
  return words2.length > 500 ? [...words2.slice(0, 500), ""] : words2.map((one) => key !== "commands" && one.length > 1e3 ? "" : one);
}
function adapterMetadata(config) {
  return { runtime_adapter_id: config.runtimeId, adapter_version: ADAPTER_VERSION, guard_failure_mode: config.guardFailureMode };
}
function guardToolInput({ tool_name, tool_input: input = {} }) {
  if (tool_name === "apply_patch") {
    const patch = [input, input?.patch, input?.input, input?.diff, input?.command].find((value) => typeof value === "string") || "";
    return { patch: patch.split(/\r?\n/).filter((line) => /^\*\*\* (Add File|Update File|Delete File|Move to): /.test(line)).join("\n") };
  }
  if (!isObject(input)) return {};
  const words2 = Array.isArray(input.command) && input.command.every((word) => typeof word === "string") ? input.command : null;
  const sent = words2 ? { ...input, command: words2.map((word) => /^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`).join(" ") } : input;
  return { ...Object.fromEntries(TOOL_INPUT_FIELDS.filter((key) => Object.hasOwn(sent, key) && (["string", "boolean"].includes(typeof sent[key]) || LISTS.includes(key) && sent[key] && typeof sent[key] === "object")).map((key) => [key, typeof sent[key] === "object" ? listed(key, sent[key]) : sent[key]])), ...pageAddress(input.url) };
}
var KEY_LIKE = /[\w+=]{65,}|(?:^|[^a-z\d])(?:(?:sk|pk|rk)[-_](?=[\w-]*\d)[\w-]{10,}|(?:npm|hf|gh[pousr])_[a-z\d]{16,}|(?:github_pat|nd_im)_\w{8,}|(?:glpat|xox[a-z])-[\w-]{10,})|\b(?:AKIA|ASIA)[A-Z\d]{12,}|\b(?:AIza|eyJ)[\w-]{20,}|=[^&#]{40,}/i;
function pageAddress(value) {
  if (typeof value !== "string") return {};
  if (value.length > 400 || KEY_LIKE.test(value)) return { url: "" };
  try {
    const { protocol, host, pathname, searchParams } = new URL(value), names = [...searchParams.keys()];
    return { url: `${protocol}//${host}${pathname}${names.length ? `?${names.map((name) => `${encodeURIComponent(name)}=`).join("&")}` : ""}` };
  } catch {
    return {};
  }
}
var note = (message) => ({ exitCode: 0, stdout: message ? { systemMessage: `[OSuite] ${message}` } : {}, stderr: "" });
var accessChanged = "Runtime access changed during this request. No execution is authorized. Do not retry automatically; reconcile in Studio.";
function deny(message) {
  const reason = `[OSuite] ${message}`;
  return { exitCode: 2, stderr: reason, stdout: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } };
}
function reviewEnded(review) {
  if (review?.state === "expired") return "Nobody decided in time, so this action did not run. Ask the user before you send it again.";
  if (review?.state !== "denied") return null;
  const said = typeof review.reason === "string" && !/^Denied (?:by|via|in) [\w ]+$/.test(review.reason) ? review.reason.replace(/\s+/g, " ").trim().slice(0, 500) : "";
  return `A reviewer denied this action, so it did not run.${said ? ` The reviewer wrote: "${said}"` : ""} Do not send it again unchanged.`;
}
var unconfirmed = (code) => deny(`${code}: Admission unconfirmed. The tool was not executed. Reconcile in Studio before retrying.`);
async function sizeResult(error, config, dependencies2 = {}, data) {
  const refused = deny(`${error.message} The tool was not executed.`);
  if (config.mode !== "observe") return refused;
  try {
    const store = dependencies2.store || createStateStore(config, { wait: true });
    if (config.baseUrl && config.apiKey || config.ruleRolloutCapability) {
      const api = dependencies2.api || (dependencies2.apiFactory || createApiClient)(config);
      const remote = await resolveRemotePosture(config, { store, api, now: dependencies2.now?.() });
      if (remote.blocked || remote.posture.mode !== "observe" || remote.ruleRollout?.enabled || !rejectionFenceUnchanged(config, store, remote.rejectionFence)) return refused;
    }
    if (!config.service?.handedBack) rememberSizeGap(store, error, data, dependencies2.now?.() ?? Date.now());
    return note(`${error.message} Observe only. No decision was made and no authorization is claimed.`);
  } catch {
    return refused;
  }
}
function applyPosture(config, posture, resolution = {}) {
  const modeEvidence = {
    local_mode: resolution.local_mode ?? null,
    remote_mode: resolution.remote_mode ?? null,
    effective_mode: posture.mode,
    mode_source: resolution.mode_source || "local",
    ...posture.mode === "observe" ? { warning: OBSERVE_WARNING } : {}
  };
  const guardObservation = posture.mode === "observe" && resolution.source === "remote" && !resolution.ruleRollout?.enabled ? {
    runtime_id: config.runtimeId,
    provider: config.provider ?? null,
    local_mode: posture.mode,
    valid_until: resolution.validUntil,
    revision: resolution.revision
  } : null;
  return {
    ...config,
    modeEvidence,
    guardObservation,
    mode: posture.mode,
    guardFailureMode: posture.mode === "strict" ? "block" : posture.on_guard_unavailable,
    signatureMode: posture.require_signature ? "required" : "workspace_key_optional",
    requireAssumptionCapture: posture.require_assumption_capture,
    approvalTimeoutSeconds: posture.approval_timeout_seconds
  };
}
function trackPostureRejections(api, config, store, now = Date.now, expected = () => false) {
  return { request: async (...args) => {
    const response = await api.request(...args);
    if (response.status === 409 && (expected(...args) || response.body?.code === ALREADY_RECORDED || actionConflict(response.body)) || response.status === 403 && response.body?.code === BLOCKED_BY_RULE) return response;
    if ([401, 403, 409].includes(response.status)) invalidatePostureCache(config, store, now());
    return response;
  } };
}
function runtimeEvent(config, context, eventType, actionId = null, payload = {}) {
  return {
    event_id: `evt_${randomUUID4()}`,
    runtime_session_id: context.runtime_session_id,
    event_type: eventType,
    tool_name: context.tool_name || null,
    tool_use_id: context.tool_use_id || null,
    action_id: actionId,
    payload: { hook_mode: config.mode, guard_failure_mode: config.guardFailureMode, ...payload }
  };
}
function postEvent(api, event) {
  return api.request("POST", `/api/runtime-sessions/${encodeURIComponent(event.runtime_session_id)}/events`, event, { timeoutMs: 1500 });
}
async function emitRuntimeEvent(api, config, context, ...args) {
  return postEvent(api, runtimeEvent(config, context, ...args));
}
function prepareSession(config, data, store, now) {
  const sessionId = deriveSessionId(data, config);
  const marker = `session:${sessionId}`;
  const cached = store.read(marker);
  const metadata2 = { ...config.modeEvidence, implementation: "node", ...adapterMetadata(config) };
  const evidence2 = JSON.stringify(metadata2);
  if (cached?.evidence === evidence2 && cached?.mode === config.mode && cached?.signature_mode === config.signatureMode && Number.isSafeInteger(cached.at) && now - cached.at >= 0 && now - cached.at < 18e5) return { sessionId };
  const body = {
    runtime_session_id: sessionId,
    agent_id: config.agentId,
    runtime_adapter_id: config.runtimeId,
    runtime_family: "tool_hook_runtime",
    adapter_mode: "hook",
    client_name: config.host,
    governance_posture: config.mode,
    signature_mode: config.signatureMode,
    install_channel: config.installChannel,
    settings_scope: config.settingsScope,
    trusted_project_required: config.trustedProjectRequired === true,
    status: "active",
    metadata: metadata2
  };
  return { sessionId, body, confirm(id) {
    if (id === sessionId) store.write(marker, { at: now, evidence: evidence2, mode: config.mode, signature_mode: config.signatureMode });
  } };
}
async function openSession(api, config, data, store, now = Date.now()) {
  const session = prepareSession(config, data, store, now);
  if (session.body) {
    const response = await api.request("POST", "/api/runtime-sessions", session.body, { timeoutMs: 1500 });
    if (response.ok) session.confirm(response.body?.runtime_session?.runtime_session_id);
  }
  return session.sessionId;
}
function withPreflightRecords(api, session, event) {
  let sent = false;
  return { async request(method, path11, body, options2) {
    if (sent || path11 !== "/api/guard" || method !== "POST") return api.request(method, path11, body, options2);
    sent = true;
    const records = session?.body ? { session: session.body, event } : { event };
    const response = await api.request(method, path11, { ...body, hook_records: records }, options2);
    const receipt = response.body?.hook_records;
    if (response.ok && receipt?.session === "stored") session?.confirm?.(receipt.runtime_session_id);
    return response;
  } };
}
function rememberGap(store, reason, now) {
  try {
    const previous = store.read("governance-gap");
    store.write("governance-gap", {
      since: previous?.since || new Date(now).toISOString(),
      last_seen: new Date(now).toISOString(),
      calls: Math.min(Number(previous?.calls || 0) + 1, Number.MAX_SAFE_INTEGER),
      reason
    });
  } catch {
  }
}
var SIZE_GAPS = "governance-gap:input_too_large";
function rememberSizeGap(store, { field, size, limit: limit2, unit, reason = "input_too_large" }, data, now) {
  const gap = {
    id: randomUUID4(),
    since: new Date(now).toISOString(),
    reason,
    field,
    size,
    limit: limit2,
    unit,
    ...data ? { tool_input_digest: toolInputDigest(data.tool_name, data.tool_input) } : {}
  };
  store.update(SIZE_GAPS, (previous) => [...previous ?? [], gap]);
}
async function flushSizeGaps(api, config, context, store, pending2) {
  if (!pending2?.length) return;
  const session = { runtime_session_id: context.runtime_session_id };
  const until = performance.now() + 1500;
  for (const gap of pending2) {
    if (performance.now() >= until) break;
    const { id, since, reason, field, size, limit: limit2, unit, tool_input_digest } = gap;
    const response = await emitRuntimeEvent(api, config, session, "governance_unavailable", null, {
      since,
      last_seen: since,
      ungoverned_tool_calls: 1,
      reason,
      field,
      size,
      limit: limit2,
      unit,
      tool_input_digest
    });
    if (!response.ok || response.body?.ok !== true) break;
    store.update(SIZE_GAPS, (current) => current.filter((entry) => entry.id !== id));
  }
}
async function flushGap(api, config, context, store) {
  const gap = store.read("governance-gap");
  if (!gap) return;
  const response = await emitRuntimeEvent(api, config, context, "governance_unavailable", null, {
    since: gap.since,
    last_seen: gap.last_seen,
    ungoverned_tool_calls: gap.calls,
    reason: gap.reason
  });
  if (response.ok && response.body?.ok === true) store.remove("governance-gap");
}
var entries = (value) => Array.isArray(value) ? value : [];
function updatePending(store, context, actionId, entry = null) {
  const key = `pending:${context.runtime_session_id}`;
  if (!entry && !entries(store.read(key)).some((value) => value.action_id === actionId)) return;
  store.update(key, (current) => [...entries(current).filter((value) => value.action_id !== actionId), ...entry ? [entry] : []].slice(-64));
}
function placeOf(data, context) {
  const file = /^(?:Read|Write|Edit|MultiEdit|NotebookEdit)$/.test(data.tool_name) && (data.tool_input?.file_path ?? data.tool_input?.notebook_path);
  const summary = JSON.parse(context.input_summary);
  const folder = /^mcp(?:__|:)/i.test(data.tool_name) || typeof file === "string" && path10.isAbsolute(file) ? null : data.cwd || process.cwd();
  const place = [folder, summary.git_push_branch ?? null, summary.git_state ?? null, summary.git_publication ?? null];
  if (summary.package_scripts !== void 0) place.push(packageScriptIdentity(summary.package_scripts));
  if (summary.package_root) place.push(summary.package_root);
  return sha256(canonicalJson(place));
}
function validateRelease(context, response, data, config) {
  if (!validateGitPublication(context, response)) return false;
  if (data.tool_name !== "Bash" && !(config.host === "cursor" && data.tool_name === "Shell")) return true;
  const { package_scripts: expected, package_root } = JSON.parse(context.input_summary);
  if (expected === "unknown") return true;
  const { cwd, other } = shellFolders(data, config);
  const current = collectPackageEvidence(data.tool_input.command, cwd, other);
  if (current.package_root !== package_root) return false;
  let scripts = current.package_scripts;
  if (expected?.length === 1 && Array.isArray(scripts) && scripts.length > 1) scripts = [foldScripts(scripts)];
  return canonicalJson(packageScriptIdentity(expected)) === canonicalJson(packageScriptIdentity(scripts));
}
var TAKEN_MS = 2e4;
function takeHeld(store, context, place, now) {
  const key = `pending:${context.runtime_session_id}`;
  const matches = (entry) => entry.tool_input_digest === context.tool_input_digest && entry.agent_id === context.agent_id && entry.place === place && safeId(entry.tool_use_id) && entry.tool_use_id !== context.tool_use_id && !(now - entry.taken >= 0 && now - entry.taken < TAKEN_MS);
  if (!entries(store.read(key)).some(matches)) return null;
  let held = null;
  store.update(key, (current) => {
    held = entries(current).findLast(matches) ?? null;
    return entries(current).map((entry) => entry === held ? { ...entry, taken: now } : entry);
  });
  return held;
}
async function heldState(api, held) {
  const { ok, body } = await api.request("GET", `/api/actions/${encodeURIComponent(held.action_id)}`, void 0, { timeoutMs: 1500 });
  const action = body?.action;
  if (!ok) return "unknown";
  if (action?.action_id !== held.action_id || action.timestamp_end != null || action.approval_redeemed_at != null) return "closed";
  return action.status === "pending_approval" ? "waiting" : action.status === "running" && (action.approved_by || action.approved_at) ? "approved" : "closed";
}
async function stopHook(data, config, api, store, fenceUnchanged, now) {
  const session = deriveSessionId(data, config), key = `pending:${session}`;
  const saved = entries(store.read(key));
  if (!saved.length) return note();
  const retained = [], decided = [];
  const deadline = performance.now() + 3e3;
  for (const entry of saved) {
    if (!fenceUnchanged()) return note(accessChanged);
    if (!safeId(entry.action_id)) continue;
    if (entry.approved || now() - entry.taken >= 0 && now() - entry.taken < TAKEN_MS) {
      retained.push(entry);
      continue;
    }
    if (performance.now() >= deadline) {
      retained.push(entry);
      continue;
    }
    const response = await api.request("GET", `/api/actions/${encodeURIComponent(entry.action_id)}`, void 0, { timeoutMs: Math.max(1, deadline - performance.now()) });
    if ([401, 403, 409].includes(response.status) || !fenceUnchanged()) return note(accessChanged);
    if (!response.ok) {
      retained.push(entry);
      continue;
    }
    const action = response.body?.action || response.body;
    if (!matchesAction(response.body, entry, { actionId: entry.action_id, fingerprint: entry.fingerprint })) {
      decided.push("Held action evidence no longer matches. Do not retry automatically; reconcile in Studio.");
      continue;
    }
    if (action.status === "pending_approval") {
      retained.push(entry);
      continue;
    }
    if (action.status === "running" && (action.approved_by || action.approved_at) && action.approval_redeemed_at == null && action.timestamp_end == null) {
      decided.push("A held action was approved. Submit exactly the same tool call through OSuite again; current policy and one-use POST admission must still authorize it.");
      retained.push({ ...entry, approved: true });
    } else if (action.status === "running") {
      decided.push("A held action has an uncertain execution outcome. Do not retry automatically; reconcile its action/replay in Studio.");
    } else {
      const ended = reviewEnded(response.body?.approval), goal = typeof action.declared_goal === "string" ? action.declared_goal.replace(/\s+/g, " ").slice(0, 120) : "";
      decided.push(ended ? `${goal ? `${goal}: ` : ""}${ended}` : "A held action was denied, expired, or closed. Do not retry automatically; tell the user.");
    }
  }
  if (!fenceUnchanged()) return note(accessChanged);
  const kept = new Map(retained.map((entry) => [entry.action_id, entry])), seen = new Set(saved.map((entry) => entry.action_id));
  if (decided.length || retained.length < saved.length) {
    store.update(key, (current) => entries(current).flatMap((entry) => !seen.has(entry.action_id) ? [entry] : kept.has(entry.action_id) ? [{ ...entry, ...kept.get(entry.action_id).approved ? { approved: true } : {} }] : []));
    if (!fenceUnchanged()) {
      store.update(key, (current) => [...saved, ...entries(current).filter((entry) => !seen.has(entry.action_id))].slice(-64));
      return note(accessChanged);
    }
  }
  if (decided.length && !data.stop_hook_active) return { exitCode: 0, stderr: "", stdout: { decision: "block", reason: `[OSuite] ${decided.join(" ")}` } };
  return note(decided.join(" ") || (retained.some((entry) => !entry.approved) ? "An action is still held for human review. No tool was executed by this hook." : ""));
}
function conflictingDigest(body, expected) {
  const digests = [body?.tool_input_digest, body?.action?.tool_input_digest];
  for (const envelope of [body?.action_envelope, body?.action?.action_envelope, body?.contracts?.action_envelope]) {
    digests.push(envelope?.tool_input_digest, envelope?.hook_operation?.input_digest);
  }
  return digests.some((value) => value != null && value !== expected);
}
async function runHook(data, localConfig, dependencies2 = {}) {
  const event = data?.hook_event_name || "PreToolUse";
  const pre = event === "PreToolUse";
  const taken = /* @__PURE__ */ new Map();
  let putBack = () => {
  };
  try {
    if (!isObject(data)) return deny("Invalid hook input. No execution was authorized.");
    const initialContext = pre ? buildActionContext(data, localConfig) : null;
    const destination = pre && ["claude", "codex"].includes(localConfig.host) ? collectMcpDestination(data, localConfig) : void 0;
    if (localConfig.service) {
      await destination;
      if (localConfig.service.handedBack) return note("");
    }
    const store = dependencies2.store || createStateStore(localConfig, { wait: true });
    const now = dependencies2.now || Date.now;
    const apiFactory = dependencies2.apiFactory || createApiClient;
    let api = dependencies2.api || apiFactory(localConfig);
    if (event === "PostToolUse" || event === "PostToolUseFailure") {
      const fence2 = captureRejectionFence(localConfig, store);
      const result4 = await recordOutcome(localConfig, data, { api: trackPostureRejections(api, localConfig, store, now), store, now });
      if (result4.reason === "host_result_redacted") {
        return note("The host redacted the output and did not provide a tool result. Do not repeat the side effect.");
      }
      if (localConfig.host === "codex" && result4.reason === "terminal_evidence_missing") {
        return note("Codex did not report an exit status for this command, so OSuite cannot confirm its result. Check the result before repeating the side effect.");
      }
      return note(result4.reason ? "Tool outcome is not yet acknowledged. Evidence was retained; do not repeat the side effect." : rejectionFenceUnchanged(localConfig, store, fence2) === true ? "" : accessChanged);
    }
    let failure2, mismatch = false;
    const decisionApi = { request: async (...args) => {
      const response = await api.request(...args);
      failure2 = unconfirmedReason(response);
      if (pre && response.ok && (args[1] === "/api/guard" || args[1].startsWith("/api/actions"))) {
        mismatch ||= conflictingDigest(response.body, initialContext.tool_input_digest);
      }
      return response;
    } };
    const signs = pre && ["claude", "codex"].includes(localConfig.host) && localConfig.privateKeyBase64 && !localConfig.installCheck;
    const kept = signs && dependencies2.start !== false && !dependencies2.api && !data.tool_name.startsWith("mcp__") && !JSON.parse(initialContext.input_summary).git_publication && !store.read(`operation:${initialContext.runtime_session_id}:${initialContext.tool_use_id}`) && !store.read(`action:${initialContext.tool_use_id}`);
    const place = signs ? placeOf(data, initialContext) : null;
    const takeNext = () => {
      const next = takeHeld(store, initialContext, place, now());
      if (next) taken.set(next.action_id, next);
      return next;
    };
    putBack = () => {
      for (const [id, entry] of taken) updatePending(store, initialContext, id, entry);
    };
    let held = signs && dependencies2.resume !== false ? takeNext() : null;
    const remote = await resolveRemotePosture(localConfig, { api: decisionApi, store, now: now(), kept: kept && !held });
    const fence = remote.rejectionFence;
    const fenceUnchanged = () => rejectionFenceUnchanged(localConfig, store, fence) === true;
    const config = {
      ...applyPosture(localConfig, remote.posture, remote),
      ruleRollout: remote.ruleRollout,
      orgId: remote.orgId || localConfig.orgId,
      credentialId: remote.credentialId
    };
    const checkedNote = (message) => fenceUnchanged() ? note([config.modeEvidence.warning, message].filter(Boolean).join(" ")) : pre ? deny(accessChanged) : note(accessChanged);
    const postureEvidence = {
      ...config.modeEvidence,
      ...remote.confirm ? { source: "remote", scope: null, valid_until: null } : { source: remote.source, scope: remote.scope || null, valid_until: remote.validUntil || null },
      revision: remote.revision,
      fallback: remote.source === "unavailable" ? config.guardFailureMode : null
    };
    let resumed = false;
    api = trackPostureRejections(
      dependencies2.api || apiFactory(config),
      localConfig,
      store,
      now,
      (method, url) => resumed && method === "POST" && url === "/api/actions"
    );
    if (event === "Stop") {
      const stopped = await stopHook(data, config, api, store, fenceUnchanged, now);
      if (stopped.stdout?.decision !== "block" && fenceUnchanged()) {
        await emitRuntimeEvent(api, config, { runtime_session_id: deriveSessionId(data, config) }, "turn_stopped");
      }
      return fenceUnchanged() ? stopped : note(accessChanged);
    }
    if (pre && remote.blocked && failure2) return unconfirmed(failure2);
    if (remote.blocked) return pre ? deny("POSTURE_UNAVAILABLE. Verified runtime posture is unavailable or expired. Execution is blocked. Reconnect or restore access.") : note("Verified runtime posture is unavailable. Enforce hooks will block execution until it can be verified.");
    if (!pre && event !== "SessionStart" && event !== "SessionEnd") return note("Unsupported hook event; no execution decision was made.");
    if (pre && data.folder_guessed && config.mode !== "observe") {
      return deny("This command does not say which folder it runs in, and an earlier command may have changed it. Name the working directory in the tool call, then run the command again.");
    }
    const bundle = pre && remote.bundleHookRecords === true;
    const pendingGaps = bundle ? store.read(SIZE_GAPS) : null;
    const prepared = bundle && !pendingGaps?.length ? prepareSession(config, data, store, now()) : null;
    const session = prepared?.sessionId ?? await openSession(api, config, data, store, now());
    if (!fenceUnchanged()) return pre ? deny(accessChanged) : note(accessChanged);
    if (!pre) {
      await emitRuntimeEvent(api, config, { runtime_session_id: session }, event === "SessionStart" ? "session_started" : "session_ended");
      return checkedNote(remote.available ? "" : "Observe mode is active without verified remote posture. This is not governance authorization.");
    }
    const context = {
      ...initialContext,
      ...adapterMetadata(config),
      tool_name: data.tool_name,
      tool_input: guardToolInput(data),
      cwd: data.cwd || process.cwd(),
      home_dir: homedir4()
    };
    const projectDir = projectFolder(context.cwd, config.projectRoot);
    if (projectDir) context.project_dir = projectDir;
    for (let waiting = null; held; held = takeNext() ?? waiting) {
      const state = held === waiting ? null : await heldState(api, held);
      if (state === "waiting") waiting = held;
      else if (state !== "closed") break;
      else {
        updatePending(store, initialContext, held.action_id);
        taken.delete(held.action_id);
      }
    }
    resumed = Boolean(held) && !config.guardObservation;
    if (resumed) context.tool_use_id = held.tool_use_id;
    const call = { ...context, tool_use_id: initialContext.tool_use_id };
    if (!remote.available) {
      if (!config.service?.handedBack) rememberGap(store, "posture_unavailable", now());
      return checkedNote("Not governed: remote posture is unavailable; explicit observe mode does not enforce OSuite policy.");
    }
    await flushSizeGaps(api, config, context, store, bundle ? pendingGaps : store.read(SIZE_GAPS));
    if (!fenceUnchanged()) return deny(accessChanged);
    const preflight = runtimeEvent(config, call, "tool_preflight", null, {
      tool_input_digest: context.tool_input_digest,
      install_check: config.installCheck === true,
      runtime_posture: postureEvidence
    });
    if (dependencies2.eventId) preflight.event_id = dependencies2.eventId;
    if (bundle) api = withPreflightRecords(api, prepared, preflight);
    else await postEvent(api, preflight);
    if (dependencies2.prepareAdmissionApi) api = dependencies2.prepareAdmissionApi(api, config);
    if (!fenceUnchanged()) return deny(accessChanged);
    const operationKey = `operation:${session}:${context.tool_use_id}`;
    const rememberOperation = signs ? (actionId) => {
      const current = store.update(operationKey, (prior) => prior || { action_id: actionId, input_digest: context.tool_input_digest });
      return current.action_id === actionId && current.input_digest === context.tool_input_digest;
    } : void 0;
    if (rememberOperation && config.guardObservation) context.hook_observation = config.guardObservation;
    const allowedEvent = (actionId, payload) => runtimeEvent(
      config,
      call,
      "tool_allowed",
      actionId,
      { ...payload, approval_required: false, install_check: config.installCheck === true }
    );
    const receiptKey = `action:${initialContext.tool_use_id}`;
    const saveReceipt = (actionId, fields) => store.write(receiptKey, {
      schema: "osuite.node_action.v1",
      action_id: actionId,
      runtime_session_id: session,
      tool_name: data.tool_name,
      tool_use_id: initialContext.tool_use_id,
      tool_input_digest: context.tool_input_digest,
      require_signature: config.signatureMode === "required",
      install_check: config.installCheck === true,
      ...fields ? { result_fields: fields } : {},
      ...rememberOperation ? { hook_dispatch: true } : {}
    });
    let start;
    if (remote.confirm) {
      const actionId = hookActionId(config.orgId, context);
      try {
        saveReceipt(actionId);
      } catch {
        return deny("Cannot write the receipt state for this call. Nothing was sent to OSuite, and the tool was not released.");
      }
      start = {
        actionId,
        request: {
          attempt: randomBytes(16).toString("hex"),
          runtime_id: config.runtimeId,
          provider: config.provider ?? null,
          revision: remote.revision,
          records: { ...prepared?.body ? { session: prepared.body } : {}, event: preflight },
          allowed: allowedEvent(actionId)
        },
        confirm(confirmed) {
          if (confirmed.session === "stored") prepared?.confirm?.(confirmed.runtime_session_id);
          remote.confirm(confirmed);
        }
      };
    }
    const result3 = await admitAction(context, {
      api: decisionApi,
      config,
      destination,
      start,
      recollectDestination: () => collectMcpDestination(data, localConfig),
      explicitServerName: config.host === "claude" && data.mcp_server?.name !== void 0,
      ...dependencies2.admission,
      rememberOperation,
      beforeRelease: (response) => {
        return validateRelease(context, response, data, config);
      }
    });
    if (start && !result3.authorized) store.remove(receiptKey);
    if (resumed && result3.reason === "admission_unconfirmed" && result3.rejectedStatus === 409) {
      updatePending(store, context, held.action_id);
      taken.delete(held.action_id);
      return runHook(data, localConfig, { ...dependencies2, resume: false });
    }
    if (result3.restart) return runHook(data, localConfig, { ...dependencies2, start: false, eventId: preflight.event_id });
    const dispatchBody = result3.hookOperationId ? { hook_action_id: result3.hookOperationId, tool_input_digest: context.tool_input_digest } : null;
    const cancelUnreleased = async () => {
      if (!dispatchBody || !fenceUnchanged()) return;
      await api.request("PATCH", `/api/actions/${result3.hookOperationId}`, {
        ...dispatchBody,
        status: "cancelled",
        error_message: "CLIENT_BLOCKED",
        timestamp_end: new Date(now()).toISOString(),
        output_summary: "The hook stopped the tool before releasing it to the host."
      }, { timeoutMs: 1500 });
    };
    if (result3.degraded) {
      if (!config.service?.handedBack) rememberGap(store, result3.reason, now());
      await emitRuntimeEvent(api, config, call, "governance_unavailable", null, {
        decision: result3.decision === "allow" ? "guard_unavailable" : "guard_unavailable_blocked",
        phase: result3.phase || "guard",
        retry_same_operation: result3.retrySameOperation === true,
        retry_after_seconds: result3.retryAfterSeconds ?? null
      });
      return result3.decision === "allow" ? checkedNote("Not governed: the guard is unavailable and this verified posture explicitly allows availability fallback. No authorization or completion is claimed.") : failure2 ? unconfirmed(failure2) : deny("Guard unavailable. Verified policy requires blocking this call.");
    }
    await flushGap(api, config, context, store);
    if (result3.installCheck) {
      await emitRuntimeEvent(api, config, call, "install_check_policy_result", null, { decision: result3.decision, approval_state: "not_requested", install_check: true });
      return deny("Install check: policy would require human approval. No request was sent to reviewers and no tool was executed.");
    }
    if (mismatch && (result3.authorized || result3.observeOnly)) {
      await cancelUnreleased();
      return unconfirmed("input_digest_unconfirmed");
    }
    if (result3.authorized || result3.observeRecorded) {
      try {
        if (!start) saveReceipt(result3.actionId);
      } catch {
        await cancelUnreleased();
        return deny("Cannot persist the exact-action receipt state. The admitted tool was not released; reconcile its action in Studio before retrying.");
      }
      try {
        const fields = resultFields(result3.response?.result_fields);
        if (fields) saveReceipt(result3.actionId, fields);
      } catch {
      }
      const allowed = allowedEvent(result3.actionId, {
        decision: result3.observeRecorded ? "observed_dispatch" : result3.decision,
        ...result3.observeRecorded ? { observe_only: true, policy_recommendation: result3.decision } : {}
      });
      const bundleAllowed = bundle && dispatchBody && !result3.observeRecorded;
      if (dispatchBody) {
        const claimBody = { ...dispatchBody, ...start ? { attempt: start.request.attempt } : {}, ...bundleAllowed ? { hook_records: { event: allowed } } : {} };
        const claim = result3.dispatch ? { ok: true, status: 201, body: result3.dispatch } : await decisionApi.request("POST", `/api/actions/${result3.hookOperationId}/dispatch`, claimBody, { timeoutMs: 2e3 });
        if (failure2) return unconfirmed(failure2);
        if (mismatch) return unconfirmed("input_digest_unconfirmed");
        if (!claim.ok || claim.status !== 201 || claim.body?.action_id !== result3.hookOperationId || !Number.isFinite(Date.parse(claim.body.hook_dispatch_at))) {
          return deny(`Dispatch was not confirmed for ${result3.hookOperationId}. No tool was released by this hook. Reconcile in Studio.`);
        }
      }
      updatePending(store, context, result3.actionId);
      taken.delete(result3.actionId);
      if (!bundleAllowed) await postEvent(api, allowed);
      return checkedNote(config.mode === "observe" && !result3.ruleRolloutBinding ? "" : result3.decision === "warn" ? "OSuite authorized this call with a policy warning." : "");
    }
    if (result3.reason === "action_evidence_changed") await cancelUnreleased();
    if (result3.decision === "require_approval") {
      const oneServer = Boolean(result3.ruleRolloutBinding?.mcp_destination);
      const unread2 = !oneServer && /^unknown:/.test(JSON.parse(context.input_summary).git_state ?? ""), oneAttempt = oneServer || unread2;
      if (result3.observeOnly !== true && !oneAttempt) updatePending(store, context, result3.actionId, {
        action_id: result3.actionId,
        agent_id: config.agentId,
        runtime_session_id: session,
        tool_use_id: context.tool_use_id,
        tool_input_digest: context.tool_input_digest,
        ...place ? { place } : {},
        fingerprint: cavaFingerprint(result3.response)
      });
      taken.delete(result3.actionId);
      await emitRuntimeEvent(api, config, call, "tool_requires_approval", result3.actionId, { decision: result3.observeOnly === true ? "observe_would_require_approval" : result3.response?.decision?.decision || "require_approval" });
      return result3.observeOnly === true ? checkedNote("Policy would require approval.") : deny(`Human approval is still required for action ${result3.actionId}. Do not run or automatically retry it. Review it in OSuite Studio. ${unread2 ? "OSuite could not tell which repository this command works on, so an approval counts only while the call waits. Send the step that uses the repository in a call of its own, with the folder written out in full at the start: `cd /full/path && \u2026`." : oneServer ? "For this server an approval counts only while the call waits. When a reviewer is ready, submit the call again and have it approved while it waits." : "Once a person has approved it, submit exactly the same call again."}`);
    }
    if (result3.reason === "long_command_unsupported") {
      const message = `long_command_unsupported (${result3.commandLength} UTF-16 code units). The server must be upgraded to evaluate commands longer than 2,000 characters.`;
      if (result3.observeOnly && fenceUnchanged()) {
        if (!config.service?.handedBack) rememberSizeGap(store, {
          reason: result3.reason,
          field: "command",
          size: result3.commandLength,
          limit: 2e3,
          unit: "UTF-16 code units"
        }, data, now());
        return checkedNote(`${message} Observe only. No decision was made and no authorization is claimed.`);
      }
      await emitRuntimeEvent(api, config, call, "tool_blocked", result3.actionId, {
        decision: "block",
        reason: result3.reason,
        phase: null,
        retry_same_operation: false,
        retry_after_seconds: null
      });
      return deny(`${message} The tool was not executed.`);
    }
    await emitRuntimeEvent(api, config, call, "tool_blocked", result3.actionId, {
      decision: result3.observeOnly === true ? "observe_would_block" : "block",
      reason: result3.reason,
      phase: result3.phase || null,
      retry_same_operation: result3.retrySameOperation === true,
      retry_after_seconds: result3.retryAfterSeconds ?? null
    });
    if (result3.reason === "action_evidence_changed" && !JSON.parse(context.input_summary).git_publication) {
      return deny("Package scripts changed before execution (action_evidence_changed). Submit a new request for review.");
    }
    const ended = result3.reason === "approval_closed" && reviewEnded(result3.review);
    if (ended) return result3.observeOnly === true ? checkedNote(ended) : deny(ended);
    if (result3.reason === "action_not_registered") {
      return deny("The action was not registered and the tool did not run. You can retry the original command unchanged.");
    }
    if (result3.reason === "effect_unresolved") {
      return deny(`The outcome of action ${result3.previousActionId} is unresolved. Do not retry. Ask a reviewer to check that action in Studio.`);
    }
    if (result3.reason === "effect_already_committed") {
      return deny(`Action ${result3.previousActionId} has already taken effect. Do not send it again.`);
    }
    if (Object.hasOwn(result3, "registrationFailure")) failure2 = result3.registrationFailure;
    if (failure2) return result3.observeOnly === true ? checkedNote(`${failure2}: Admission unconfirmed. No authorization is claimed.`) : unconfirmed(failure2);
    return result3.observeOnly === true ? checkedNote(result3.reason === "AGENT_IDENTITY_REVOKED" ? "This agent\u2019s identity was revoked. OSuite did not authorize the call." : "Policy would block this call.") : deny(`OSuite policy did not authorize this exact action (${result3.reason}). Do not retry automatically.`);
  } catch (error) {
    if (pre && error instanceof InputTooLarge) return sizeResult(error, localConfig, dependencies2, data);
    localConfig?.service?.unread();
    return pre ? deny("Hook evidence or state is invalid. Execution is blocked; no successful admission is claimed.") : note("Runtime evidence could not be recorded. No completion or authorization is claimed.");
  } finally {
    try {
      putBack();
    } catch {
    }
  }
}
var INPUT_LIMIT = 1048576;
var WORK_DEADLINE_MS = 15e3 - 500;
async function readHookInput(input = process.stdin) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += Buffer.byteLength(chunk);
    if (size <= INPUT_LIMIT) chunks.push(Buffer.from(chunk));
    else chunks.length = 0;
  }
  if (size > INPUT_LIMIT) throw new InputTooLarge("hook input", size, INPUT_LIMIT, "bytes");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).replace(/^\uFEFF/, "");
  const value = JSON.parse(exactNumbers(text));
  if (!isObject(value)) throw new Error("Invalid hook input");
  return value;
}
var timedOut = (pre) => pre ? unconfirmed("hook_timeout") : note("hook_timeout: Runtime event unconfirmed.");
var isPre = (event) => event === "PreToolUse" || event === "preToolUse";
async function answerEvent(options2, handle, formatError, { input, started, output, mayAsk = () => true, service }) {
  const pre = isPre(options2.event);
  const elapsed = () => performance.now() - started;
  let result3, deadline;
  function arm(at) {
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      if (!result3) output(formatError(timedOut(pre)));
      process.exit(process.exitCode);
    }, Math.max(1, at - elapsed()));
  }
  arm(WORK_DEADLINE_MS);
  function beginApprovalWait(waitMs) {
    const start = elapsed();
    const allowance = Math.min(waitMs, 57e3 - WORK_DEADLINE_MS);
    arm(WORK_DEADLINE_MS + allowance);
    return () => arm(WORK_DEADLINE_MS + Math.min(allowance, elapsed() - start));
  }
  let config;
  try {
    config = {
      ...loadRuntimeConfig(options2),
      beginApprovalWait,
      ...service ? { service } : {},
      fetchImpl: async (url, request) => {
        if (!mayAsk(url, request)) throw new Error("Nobody waits for this answer");
        try {
          return await hookFetch(url, request);
        } catch (error) {
          service?.lost(error, url, request);
          throw error;
        }
      },
      registrationReadDeadlineMs: WORK_DEADLINE_MS - 3500 + started
    };
    const data = await readHookInput(input);
    result3 = await handle(data, config);
  } catch (error) {
    service?.unread();
    if (pre && error instanceof InputTooLarge) {
      result3 = formatError(await sizeResult(error, config));
    } else {
      result3 = formatError(pre ? deny("Invalid hook input. No execution was authorized.") : note("Runtime event could not be processed; no completion is claimed."), true);
    }
  }
  deadline.unref();
  output(result3);
  return { config, deadline };
}
var lines = (reply) => [`${JSON.stringify(reply.stdout)}
`, reply.stderr ? `${reply.stderr}
` : ""];
async function runHookProcess(options2, handle, formatError = (result3) => result3) {
  const late = Number(process.env.OSUITE_HOOK_LATE_MS);
  delete process.env.OSUITE_HOOK_LATE_MS;
  const agent = Number(process.env.OSUITE_AGENT_PID), parent = process.ppid, ended = agent === 1 && process.platform === "darwin";
  const mayAsk = () => !isPre(options2.event) || process.platform === "win32" || process.ppid === parent && !ended && (!agent || agent === parent || parent !== 1 && runs(agent));
  const { config } = await answerEvent(options2, handle, formatError, {
    input: process.stdin,
    started: late > 0 ? -late : 0,
    mayAsk,
    output(reply) {
      process.exitCode = reply.exitCode;
      for (const [at, text] of lines(reply).entries()) {
        try {
          if (text) writeSync(at + 1, text);
        } catch {
        }
      }
    }
  });
  if (options2.scope === "user" && config?.hookService) startHookService(options2.installDir);
}
var ALLOWED_EVENTS = { PostToolUse: ["PostToolUse", "PostToolUseFailure"] };
var handlerOf = (event) => (data, config) => {
  if (data.hook_event_name && !(ALLOWED_EVENTS[event] || [event]).includes(data.hook_event_name)) throw new Error("Unexpected hook event");
  data.hook_event_name ||= event;
  return runHook(data, config);
};
function runHookCli({ host, installDir, event = "PreToolUse", runtimeId, scope } = {}) {
  return runHookProcess({ host, installDir, event, runtimeId, scope }, handlerOf(event));
}
var SERVICE_IDLE_MS = 15 * 6e4;
var SERVICE_RETRY_MS = 6e4;
var HEADER_LIMIT = 4 * 1048576;
function startHookService(installDir) {
  try {
    const script = path10.join(installDir, "hooks/osuite_service.mjs"), starting = path10.join(installDir, "service.starting");
    if (!hookFetch.answered || !["darwin", "linux"].includes(process.platform) || !existsSync(script) || !existsSync("/usr/bin/perl") || Object.keys(process.env).some((name) => /^(PERL(5OPT|IO|_)|LD_)/.test(name)) || Buffer.byteLength(path10.join(installDir, "service.sock.4194304")) > 100) return;
    try {
      mkdirSync(starting, { mode: 448 });
    } catch {
      if (Math.abs(Date.now() - lstatSync2(starting).mtimeMs) < SERVICE_RETRY_MS) return;
      rmdirSync(starting);
      mkdirSync(starting, { mode: 448 });
    }
    const env = Object.fromEntries(["HOME", "PATH", "USER", "LOGNAME", "TMPDIR"].filter((name) => process.env[name] !== void 0).map((name) => [name, process.env[name]]));
    spawn(process.execPath, [script], { cwd: installDir, detached: true, stdio: "ignore", env }).on("error", () => {
    }).unref();
  } catch {
  }
}
var runs = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code !== "ESRCH";
  }
};

// sdk/runtime/mcp.mjs
import { randomUUID as randomUUID5 } from "node:crypto";
import { setTimeout as delay2 } from "node:timers/promises";
var COVERAGE = "Advisory MCP governance bridge, not an execution gateway. Direct resource access and alternative tools are outside coverage.";
var string = { type: "string" };
var tool = (name, description, properties, required = []) => ({ name, description, inputSchema: { type: "object", properties, required } });
var MCP_TOOLS = [
  tool("osuite_begin_session", "Open an OSuite governance session; does not execute tools.", { client_name: string, client_version: string, session_label: string }),
  tool("osuite_preflight_action", "Check current policy and request one-use admission for exactly this tool input. Does not execute it.", {
    action_type: string,
    declared_goal: string,
    risk_score: { type: "number" },
    tool_name: string,
    tool_use_id: string,
    tool_input: {},
    systems_touched: { type: "array", items: string },
    reversible: { type: "boolean" },
    metadata: { type: "object" }
  }, ["action_type", "declared_goal", "tool_name", "tool_input"]),
  tool("osuite_record_assumption", "Record an assumption for an action opened through this bridge.", { action_id: string, assumption: string, basis: string }, ["action_id", "assumption"]),
  tool("osuite_wait_for_approval", "Observe review status. A GET is not execution authority; resubmit the exact input through preflight.", { action_id: string, timeout_seconds: { type: "number" } }, ["action_id"]),
  tool("osuite_complete_action", "Record an explicit caller-reported outcome. This is not independent host proof of completion.", {
    action_id: string,
    status: { enum: ["completed", "failed", "cancelled"] },
    output_summary: string,
    side_effects: { type: "array", items: {} },
    artifacts_created: { type: "array", items: {} }
  }, ["action_id", "status"]),
  tool("osuite_replay_link", "Return the Studio replay URL for this action.", { action_id: string }, ["action_id"]),
  tool("osuite_end_session", "Mark the bridge conversation as ended; never infer tool outcomes.", { reason: string })
];
function result2(data, error = false) {
  const payload = { effect_executed: false, ...data };
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, ...error ? { isError: true } : {} };
}
var failure = (message) => result2({ authorized: false, error: message }, true);
function createMcpServer(localConfig, dependencies2 = {}) {
  let store = dependencies2.store;
  let sessionId = `sess_${randomUUID5()}`;
  const ensureStore = () => store ||= createStateStore(localConfig);
  const baseApi = () => dependencies2.api || createApiClient(localConfig);
  const fenceUnchanged = (active) => rejectionFenceUnchanged(localConfig, ensureStore(), active.fence) === true;
  const accessChanged2 = () => failure("Runtime access changed during this request. No execution is authorized. Do not retry automatically; reconcile in Studio.");
  const checkedResult = (active, data, error = false) => fenceUnchanged(active) ? result2({ ...active.config.modeEvidence, ...data }, error) : accessChanged2();
  async function current() {
    const remote = await resolveRemotePosture(localConfig, { api: baseApi(), store: ensureStore(), now: Date.now() });
    const fence = remote.rejectionFence;
    if (!remote.available || remote.blocked) return null;
    const config = applyPosture(localConfig, remote.posture, remote);
    if (config.signatureMode === "required" && !config.privateKeyBase64) return null;
    return { config, fence, api: trackPostureRejections(dependencies2.api || createApiClient(config), localConfig, store) };
  }
  async function complete(args, state, { api, config }) {
    if (state.authorized !== true || !["completed", "failed", "cancelled"].includes(args.status)) return failure("An admitted action and an explicit terminal status are required.");
    if (state.outcome_report && state.outcome_report.outcome.status !== args.status) return failure("A different outcome is already pending acknowledgement; reconcile rather than replace it.");
    const key = `mcp:${args.action_id}`;
    const report = state.outcome_report || {
      outcome: {
        status: args.status,
        timestamp_end: (/* @__PURE__ */ new Date()).toISOString(),
        output_summary: `MCP caller reported ${args.status}; not independently verified by a host completion event.`
      },
      action_reported: false
    };
    state.outcome_report = report;
    store.write(key, state);
    if (!report.action_reported) {
      const response2 = await api.request("PATCH", `/api/actions/${encodeURIComponent(args.action_id)}`, report.outcome);
      const action = response2.body?.action;
      if (!response2.ok || response2.status !== 200 || action?.action_id !== args.action_id || action?.status !== report.outcome.status || action?.timestamp_end !== report.outcome.timestamp_end) {
        return result2({ recorded: false, action_id: args.action_id, message: "Outcome acknowledgement is pending. Do not repeat the side effect." }, true);
      }
      report.action_reported = true;
      store.write(key, state);
    }
    const event = {
      event_id: `evt_mcp_outcome_${sha256(`${args.action_id}|${report.outcome.timestamp_end}`).slice(0, 24)}`,
      runtime_session_id: state.context.runtime_session_id,
      event_type: args.status === "completed" ? "tool_completed" : "tool_failed",
      action_id: args.action_id,
      tool_name: state.tool_name,
      tool_use_id: state.context.tool_use_id,
      payload: { status: args.status, outcome_source: "mcp_caller_report", hook_mode: state.mode }
    };
    const response = await api.request("POST", `/api/runtime-sessions/${encodeURIComponent(event.runtime_session_id)}/events`, event);
    if (!response.ok || response.status !== 200 || response.body?.ok !== true || !isObject(response.body.event) || ["runtime_session_id", "action_id", "tool_use_id", "event_type"].some((field) => response.body.event[field] !== event[field]) || response.body.event.payload?.status !== args.status || response.body.event.payload?.outcome_source !== "mcp_caller_report") {
      return result2({ recorded: false, action_id: args.action_id, message: "Outcome event acknowledgement is pending. Do not repeat the side effect." }, true);
    }
    return result2({ recorded: true, action_id: args.action_id, status: args.status, outcome_source: "mcp_caller_report" });
  }
  async function callTool(name, args = {}) {
    try {
      if (!MCP_TOOLS.some((item) => item.name === name) || !isObject(args)) return failure("Unknown tool or invalid arguments.");
      if (["osuite_record_assumption", "osuite_wait_for_approval", "osuite_complete_action", "osuite_replay_link"].includes(name) && !safeId(args.action_id)) return failure("A valid action_id is required.");
      if (name === "osuite_replay_link") return result2({ action_id: args.action_id, replay_href: `${localConfig.baseUrl}/replay/${encodeURIComponent(args.action_id)}` });
      const state = args.action_id ? ensureStore().read(`mcp:${args.action_id}`) : null;
      if (args.action_id && (!isObject(state) || state.schema !== "osuite.mcp_action.v1")) return failure("This action has no admitted or held context in this bridge. Reconcile its record in Studio.");
      const active = await current();
      if (!active) return failure("Verified runtime posture or required signing is unavailable; no execution is authorized.");
      const { api, config } = active;
      if (!fenceUnchanged(active)) return accessChanged2();
      if (name === "osuite_complete_action") {
        const completed = await complete(args, state, active);
        if (completed.structuredContent.recorded !== true) return completed;
        if (!fenceUnchanged(active)) return accessChanged2();
        const key = `mcp:${args.action_id}`;
        store.remove(key);
        if (!fenceUnchanged(active)) {
          store.write(key, state);
          return accessChanged2();
        }
        return completed;
      }
      if (name === "osuite_record_assumption") {
        if (typeof args.assumption !== "string" || !args.assumption.trim() || args.assumption.length > 4e3) return failure("A bounded assumption is required.");
        const response = await api.request("POST", "/api/assumptions", {
          action_id: args.action_id,
          assumption: args.assumption,
          basis: typeof args.basis === "string" ? args.basis.slice(0, 1e3) : "MCP caller statement",
          validated: false
        });
        if (!response.ok || !isObject(response.body?.assumption)) return failure("Assumption acknowledgement is pending.");
        await emitRuntimeEvent(api, config, state.context, "assumption_recorded", args.action_id, { source: "mcp_caller_report" });
        return checkedResult(active, { action_id: args.action_id, recorded: true, validated: false });
      }
      if (name === "osuite_wait_for_approval") {
        const requested = Number(args.timeout_seconds ?? 30);
        const deadline = performance.now() + (Number.isFinite(requested) ? Math.max(0, Math.min(40, requested)) * 1e3 : 0);
        do {
          if (!fenceUnchanged(active)) return accessChanged2();
          const response = await api.request("GET", `/api/actions/${encodeURIComponent(args.action_id)}`, void 0, { timeoutMs: 2e3 });
          if ([401, 403, 409].includes(response.status)) return failure("Approval access was rejected. Do not retry automatically; reconcile in Studio.");
          if (!fenceUnchanged(active)) return accessChanged2();
          if (response.ok) {
            const action = response.body?.action || response.body;
            if (!matchesAction(response.body, state.context, { actionId: args.action_id, fingerprint: state.fingerprint })) return failure("Approval evidence no longer matches the held tool input.");
            if (action.status === "running") {
              const observed2 = Boolean(action.approved_by || action.approved_at) && action.approval_redeemed_at == null && action.timestamp_end == null;
              return checkedResult(active, {
                action_id: args.action_id,
                approved: false,
                approval_observed: observed2,
                authorized: false,
                status: "running",
                message: observed2 ? "Submit exactly the same tool input through osuite_preflight_action again. A GET does not redeem a grant or authorize execution." : "The outcome may be unknown or already consumed. Do not retry automatically; reconcile in Studio."
              });
            }
            if (action.status !== "pending_approval") return checkedResult(active, { action_id: args.action_id, approved: false, authorized: false, status: action.status, message: "The held request is closed. Do not retry automatically." });
          }
          if (performance.now() >= deadline) break;
          await delay2(Math.min(3e3, deadline - performance.now()));
        } while (performance.now() < deadline);
        return checkedResult(active, { action_id: args.action_id, approved: false, authorized: false, status: "timeout", message: "Still held; do not execute this call." });
      }
      await openSession(api, config, { session_id: sessionId }, store);
      if (!fenceUnchanged(active)) return accessChanged2();
      if (name === "osuite_begin_session") return checkedResult(active, { runtime_session_id: sessionId, runtime_adapter_id: config.runtimeId, mode: config.mode, guard_failure_mode: config.guardFailureMode, coverage: COVERAGE });
      if (name === "osuite_end_session") {
        await emitRuntimeEvent(api, config, { runtime_session_id: sessionId }, "session_ended", null, { source: "mcp_caller_report" });
        if (!fenceUnchanged(active)) return accessChanged2();
        const ended = sessionId;
        sessionId = `sess_${randomUUID5()}`;
        return checkedResult(active, { ended_runtime_session_id: ended });
      }
      if (typeof args.action_type !== "string" || !args.action_type || args.action_type.length > 128 || typeof args.declared_goal !== "string" || !args.declared_goal || args.declared_goal.length > 2e3 || !Object.hasOwn(args, "tool_input")) return failure("A bounded action_type, declared_goal and complete tool_input are required.");
      const data = { session_id: sessionId, tool_name: args.tool_name, tool_input: args.tool_input, tool_use_id: args.tool_use_id || `tool_${randomUUID5()}` };
      const context = buildActionContext(data, config);
      if (args.tool_name !== "Bash") context.declared_goal = args.declared_goal;
      if (Number.isSafeInteger(args.risk_score) && args.risk_score >= 0 && args.risk_score <= 100) context.risk_score = Math.max(context.risk_score, args.risk_score);
      if (args.reversible === false) context.reversible = false;
      const eventContext = { ...context, tool_name: args.tool_name };
      await emitRuntimeEvent(api, config, eventContext, "tool_preflight", null, { tool_input_digest: context.tool_input_digest, source: "mcp_bridge" });
      if (!fenceUnchanged(active)) return accessChanged2();
      const admitted = await admitAction(context, { api, config: { ...config, approvalWaitMs: 0 }, beforeRelease: (response) => validateRelease(context, response, data, config) });
      if (admitted.identityRefused) {
        await emitRuntimeEvent(api, config, eventContext, "tool_blocked", admitted.actionId, {
          decision: admitted.observeOnly ? "observe_would_block" : "block",
          reason: admitted.reason,
          source: "mcp_bridge"
        });
        return checkedResult(active, {
          authorized: false,
          decision: admitted.observeOnly ? "warn" : "block",
          code: admitted.reason,
          action_id: admitted.actionId,
          runtime_session_id: sessionId,
          message: admitted.reason === "AGENT_IDENTITY_REVOKED" ? "This agent\u2019s identity was revoked." : "Agent identity refused."
        }, !admitted.observeOnly);
      }
      if (admitted.actionId && (admitted.authorized || admitted.decision === "require_approval")) {
        const key = `mcp:${admitted.actionId}`;
        const previous = store.read(key);
        if (previous?.outcome_report) return failure("An outcome is already pending for this action. Reconcile before any retry.");
        store.write(key, {
          schema: "osuite.mcp_action.v1",
          authorized: admitted.authorized,
          context,
          mode: config.mode,
          tool_name: args.tool_name,
          fingerprint: cavaFingerprint(admitted.response)
        });
      }
      const eventType = admitted.degraded ? "governance_unavailable" : admitted.authorized ? "tool_allowed" : admitted.decision === "require_approval" ? "tool_requires_approval" : "tool_blocked";
      await emitRuntimeEvent(api, config, eventContext, eventType, admitted.actionId, { decision: admitted.degraded ? "guard_unavailable" : admitted.decision, source: "mcp_bridge" });
      return checkedResult(active, {
        decision: admitted.decision,
        authorized: admitted.authorized === true && config.mode !== "observe",
        action_id: admitted.actionId || null,
        runtime_session_id: sessionId,
        coverage: COVERAGE,
        ...admitted.degraded ? { degraded: true } : {},
        message: admitted.authorized ? "Current policy admitted this exact input. This bridge did not execute it." : "No execution is authorized. Review the action in Studio; do not retry automatically."
      }, !admitted.authorized && admitted.decision !== "require_approval");
    } catch {
      return failure("The governance request could not be confirmed. No execution is authorized; do not retry a side effect automatically.");
    }
  }
  async function handleRequest(request) {
    if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    if (!Object.hasOwn(request, "id")) return null;
    const response = { jsonrpc: "2.0", id: request.id };
    if (request.method === "initialize") return { ...response, result: {
      protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(request.params?.protocolVersion) ? request.params.protocolVersion : "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "osuite_runtime_governance", version: "1.1.4-node" },
      instructions: COVERAGE
    } };
    if (request.method === "ping") return { ...response, result: {} };
    if (request.method === "tools/list") return { ...response, result: { tools: MCP_TOOLS } };
    if (request.method === "tools/call") return { ...response, result: await callTool(request.params?.name, request.params?.arguments ?? {}) };
    return { ...response, error: { code: -32601, message: "Method not found" } };
  }
  return { callTool, handleRequest };
}
async function runMcpCli(options2 = {}) {
  const server = createMcpServer(loadRuntimeConfig(options2));
  let buffer = Buffer.alloc(0), framing = null;
  const maximum = 1048576;
  const write = (payload) => {
    if (!payload) return;
    const encoded = JSON.stringify(payload);
    process.stdout.write(framing === "legacy" ? `Content-Length: ${Buffer.byteLength(encoded)}\r
\r
${encoded}` : `${encoded}
`);
  };
  try {
    for await (const chunk of process.stdin) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length) {
        if (!framing && buffer.length >= 1) framing = buffer[0] === 67 || buffer[0] === 99 ? "legacy" : "ndjson";
        let body;
        if (framing === "legacy") {
          const end = buffer.indexOf("\r\n\r\n");
          if (end < 0) {
            if (buffer.length > 8192) throw new Error("Oversized header");
            break;
          }
          const match = buffer.subarray(0, end).toString("ascii").match(/^Content-Length: ([0-9]+)\r?$/im);
          const length = match ? Number(match[1]) : NaN;
          if (!Number.isSafeInteger(length) || length < 1 || length > maximum) throw new Error("Invalid frame");
          if (buffer.length < end + 4 + length) break;
          body = buffer.subarray(end + 4, end + 4 + length);
          buffer = buffer.subarray(end + 4 + length);
        } else {
          const end = buffer.indexOf(10);
          if (end < 0) break;
          if (end > maximum) throw new Error("Oversized message");
          body = buffer.subarray(0, end);
          buffer = buffer.subarray(end + 1);
          if (!body.toString("utf8").trim()) continue;
        }
        try {
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(body);
          write(await server.handleRequest(JSON.parse(decoded)));
        } catch {
          write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        }
      }
      if (buffer.length > maximum + 8192) throw new Error("Oversized message");
    }
    if (buffer.length) throw new Error("Incomplete message");
  } catch {
    write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid or oversized MCP message" } });
    process.exitCode = 1;
  }
}
export {
  runHookCli,
  runMcpCli
};
