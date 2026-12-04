// Webhook requests for an environment, taken at `/route/hooks` and held until
// the environment reads them. Routes match exact paths, so the target rides in
// the query: `?t3=<endpoint key>/<hook id>/<token>`, the last two as the
// environment encoded them.

export const HOOK_MAX_BODY_BYTES = 1_048_576;
export const HOOK_ENDPOINT_RATE_LIMIT_PER_MINUTE = 600;
export const HOOK_MAX_HELD = 1_000;
export const HOOK_MAX_HELD_BYTES = 50 * 1_048_576;
export const HOOK_MAX_HELD_PER_HOOK = 100;
export const HOOK_RETENTION_MICROS = 24n * 60n * 60n * 1_000_000n;
export const HOOK_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH"]);
export const ENDPOINT_KEY = /^[0-9a-f]{32}$/;

const TARGET_PARAM = "t3=";
const MAX_SEGMENT_LENGTH = 512;

export interface HookTarget {
  readonly endpointKey: string;
  readonly hookId: string;
  readonly token: string;
  /** The sender's own query, without `t3` and without the leading `?`. */
  readonly query: string;
}

const decode = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};

export function parseHookTarget(uri: string): HookTarget | null {
  const queryIndex = uri.indexOf("?");
  if (queryIndex === -1) return null;
  const params = uri.slice(queryIndex + 1).split("&");
  const targetIndex = params.findIndex((param) => param.startsWith(TARGET_PARAM));
  if (targetIndex === -1) return null;
  const [endpointKey, rawHookId, rawToken, ...rest] = params[targetIndex]!.slice(
    TARGET_PARAM.length,
  ).split("/");
  if (rest.length > 0 || !endpointKey || !ENDPOINT_KEY.test(endpointKey)) return null;
  if (!rawHookId || !rawToken) return null;
  const hookId = decode(rawHookId);
  const token = decode(rawToken);
  if (
    !hookId ||
    !token ||
    hookId.length > MAX_SEGMENT_LENGTH ||
    token.length > MAX_SEGMENT_LENGTH
  ) {
    return null;
  }
  return {
    endpointKey,
    hookId,
    token,
    query: params.filter((_, index) => index !== targetIndex).join("&"),
  };
}

const DROPPED_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "upgrade",
  "content-length",
  "cookie",
  "x-real-ip",
  // The environment trusts trace context only from its own spans.
  "traceparent",
  "tracestate",
  "b3",
]);
const DROPPED_HEADER_PREFIXES = ["proxy-", "cf-", "x-forwarded-", "x-b3-"];

/** The sender's end-to-end headers, lower-cased. */
export function heldHeaders(headers: Iterable<[string, string]>): Record<string, string> {
  const entries = Array.from(headers, ([name, value]) => [name.toLowerCase(), value] as const);
  // Headers the sender names in Connection are hop-by-hop too (RFC 9110 7.6.1).
  const nominated = new Set(
    (entries.find(([name]) => name === "connection")?.[1] ?? "")
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
  const result: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (
      DROPPED_HEADERS.has(name) ||
      nominated.has(name) ||
      DROPPED_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      continue;
    }
    result[name] = value;
  }
  return result;
}

/** Whether one more request of `bytes` for `hookId` fits beside what is held. */
export function heldRoomFor(
  held: Iterable<{ readonly hook_id: string; readonly body: Uint8Array }>,
  hookId: string,
  bytes: number,
): boolean {
  let count = 0;
  let total = bytes;
  let sameHook = 0;
  for (const row of held) {
    count += 1;
    total += row.body.length;
    if (row.hook_id === hookId) sameHook += 1;
  }
  return count < HOOK_MAX_HELD && total <= HOOK_MAX_HELD_BYTES && sameHook < HOOK_MAX_HELD_PER_HOOK;
}

const MINUTE_MICROS = 60n * 1_000_000n;

/** A fixed one-minute window: the window to store, or null when it is full. */
export function takeRateSlot(
  window: { readonly started: bigint; readonly count: number },
  now: bigint,
): { readonly started: bigint; readonly count: number } | null {
  if (now - window.started >= MINUTE_MICROS) return { started: now, count: 1 };
  if (window.count >= HOOK_ENDPOINT_RATE_LIMIT_PER_MINUTE) return null;
  return { started: window.started, count: window.count + 1 };
}
