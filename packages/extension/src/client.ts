import { ActionError } from "./actions.js";
import type { Json } from "./protocol.js";
import type { Caller } from "./runtime.js";

export function toActionError(action: string, error: Record<string, unknown>): ActionError {
  const code = typeof error.code === "string" ? error.code : "failed";
  const message = typeof error.message === "string" ? error.message : code;
  const options: ConstructorParameters<typeof ActionError>[2] = { action, details: error };
  if (typeof error.retry_after === "number") options.retryAfter = error.retry_after;
  if (typeof error.status === "number") options.status = error.status;
  if (error.body !== undefined) options.body = error.body as Json;
  return new ActionError(code, message, options);
}

export const TOKEN_HEADER = "bree-token";

/**
 * Calls the core's action API for one delivery or tool call. The token goes
 * in `bree-token`. A hosted worker also sends a placeholder `Authorization`,
 * which the sandbox's egress gateway replaces with the sandbox's identity.
 */
export function httpCaller(api: string, token: string, options: { fetch?: typeof fetch | undefined; hosted?: boolean } = {}): Caller {
  const base = api.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  return async (action, args, seq, signal) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      [TOKEN_HEADER]: token,
    };
    if (options.hosted) headers.authorization = "Bearer placeholder";
    if (seq !== undefined) headers["bree-call-seq"] = String(seq);
    const res = await fetchImpl(`${base}/${action}`, { method: "POST", headers, body: JSON.stringify(args), signal });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${action}: HTTP ${res.status} with a body that isn't JSON`);
    }
    const p = parsed as { ok?: unknown; result?: Json; error?: unknown };
    if (p && p.ok === true) return p.result;
    if (p && p.ok === false && p.error && typeof p.error === "object") throw toActionError(action, p.error as Record<string, unknown>);
    throw new Error(`${action}: HTTP ${res.status} without an {ok} answer`);
  };
}
