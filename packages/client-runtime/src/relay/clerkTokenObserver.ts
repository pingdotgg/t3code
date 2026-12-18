// oxlint-disable effecttsgo/global-timers -- Clerk FAPI request hooks run as plain Promises outside an Effect runtime.
const DEFAULT_CLERK_TOKEN_FETCH_TIMEOUT_MS = 10_000;
const MAX_FAILURE_MESSAGE_LENGTH = 180;

export type ClerkTokenFailureStage = "storage" | "network" | "timeout" | "http";

export interface ClerkTokenFailureInfo {
  readonly stage: ClerkTokenFailureStage;
  readonly message: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  readonly cause?: unknown;
}

interface ClerkFapiRequestInitLike {
  readonly method?: string;
  readonly path?: string;
  readonly signal?: AbortSignal | null;
}

interface ClerkFapiErrorEntryLike {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly long_message?: unknown;
}

interface ClerkFapiResponseLike {
  readonly ok?: boolean;
  readonly status?: number;
  readonly statusText?: string;
  readonly headers?: { readonly get?: (name: string) => string | null } | null;
  readonly payload?: { readonly errors?: ReadonlyArray<ClerkFapiErrorEntryLike> | null } | null;
}

interface ClerkFapiClientLike {
  request: (
    requestInit: ClerkFapiRequestInitLike,
    options?: unknown,
  ) => Promise<ClerkFapiResponseLike>;
}

interface InstalledObserver {
  template: string;
  fetchTimeoutMs: number;
  lastFailure: ClerkTokenFailureInfo | null;
}

const installedObservers = new WeakMap<object, InstalledObserver>();

export function isClerkTokenFailureInfo(value: unknown): value is ClerkTokenFailureInfo {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.stage === "storage" ||
      candidate.stage === "network" ||
      candidate.stage === "timeout" ||
      candidate.stage === "http") &&
    typeof candidate.message === "string"
  );
}

export function isClerkTokenStorageErrorMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.includes("clerk:token-cache:") || normalized.includes("clerk token storage");
}

function truncateMessage(text: string): string {
  if (text.length <= MAX_FAILURE_MESSAGE_LENGTH) return text;
  return `${text.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 1)}…`;
}

export function sanitizeClerkTokenFailureMessage(raw: string): string {
  let message = raw.replace(/\s+/gu, " ").trim();
  if (message.length === 0) return "";
  message = message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/iu, "");
  const clerkNetworkMatch = /^Clerk:\s*Network error at "[^"]*"\s*-\s*(.+)$/iu.exec(message);
  if (clerkNetworkMatch?.[1]) {
    message = clerkNetworkMatch[1].replace(/\.\s*Please try again\.?$/iu, "").trim();
  }
  message = message
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .replace(/(https?:\/\/[^\s?#"']+)\?[^\s#"']*/giu, "$1");
  return truncateMessage(message);
}

function parseRetryAfterSeconds(headers: ClerkFapiResponseLike["headers"]): number | undefined {
  const raw = headers?.get?.("retry-after");
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function extractClerkErrorDetail(payload: ClerkFapiResponseLike["payload"]): string | null {
  const first = payload?.errors?.[0];
  if (!first) return null;
  if (typeof first.code === "string" && first.code.trim().length > 0) {
    return sanitizeClerkTokenFailureMessage(first.code);
  }
  if (typeof first.message === "string" && first.message.trim().length > 0) {
    return sanitizeClerkTokenFailureMessage(first.message);
  }
  if (typeof first.long_message === "string" && first.long_message.trim().length > 0) {
    return sanitizeClerkTokenFailureMessage(first.long_message);
  }
  return null;
}

function classifyHttpResponse(response: ClerkFapiResponseLike): ClerkTokenFailureInfo {
  const status = typeof response.status === "number" ? response.status : 0;
  const statusText = typeof response.statusText === "string" ? response.statusText.trim() : "";
  const retryAfterSeconds = status === 429 ? parseRetryAfterSeconds(response.headers) : undefined;
  const clerkDetail = extractClerkErrorDetail(response.payload);
  let message = statusText ? `HTTP ${status} ${statusText}` : `HTTP ${status}`;
  if (retryAfterSeconds !== undefined) {
    message = `HTTP ${status} (retry after ${retryAfterSeconds}s)`;
  } else if (clerkDetail && clerkDetail.toLowerCase() !== statusText.toLowerCase()) {
    message = `${message} (${clerkDetail})`;
  }
  return {
    stage: "http",
    status,
    message: truncateMessage(message),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

export function classifyClerkTokenFailure(
  cause: unknown,
  options?: { readonly timedOut?: boolean; readonly timeoutMs?: number },
): ClerkTokenFailureInfo {
  if (isClerkTokenFailureInfo(cause)) return cause;
  if (
    typeof cause === "object" &&
    cause !== null &&
    "status" in cause &&
    typeof cause.status === "number"
  ) {
    const status = cause.status;
    const retryAfterSeconds =
      "retryAfter" in cause && typeof cause.retryAfter === "number" && cause.retryAfter >= 0
        ? cause.retryAfter
        : undefined;
    const raw = cause instanceof Error ? sanitizeClerkTokenFailureMessage(cause.message) : "";
    const message =
      retryAfterSeconds !== undefined
        ? `HTTP ${status} (retry after ${retryAfterSeconds}s)`
        : raw
          ? `HTTP ${status} (${raw})`
          : `HTTP ${status}`;
    return {
      stage: "http",
      status,
      message: truncateMessage(message),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      cause,
    };
  }

  const rawMessage =
    cause instanceof Error
      ? cause.message
      : typeof cause === "string"
        ? cause
        : cause === null || cause === undefined
          ? ""
          : String(cause);

  if (isClerkTokenStorageErrorMessage(rawMessage)) {
    return {
      stage: "storage",
      message:
        sanitizeClerkTokenFailureMessage(rawMessage) ||
        // oxlint-disable-next-line t3code/no-untranslated-copy -- technical diagnostic detail appended to logs and bug reports
        "Clerk token storage operation failed.",
      cause,
    };
  }

  if (
    options?.timedOut === true ||
    (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError"))
  ) {
    return {
      stage: "timeout",
      message:
        options?.timeoutMs !== undefined
          ? // oxlint-disable-next-line t3code/no-untranslated-copy -- technical diagnostic detail appended to logs and bug reports
            `Clerk session token request timed out after ${options.timeoutMs}ms`
          : sanitizeClerkTokenFailureMessage(rawMessage) ||
            // oxlint-disable-next-line t3code/no-untranslated-copy -- technical diagnostic detail appended to logs and bug reports
            "Clerk session token request timed out",
      cause,
    };
  }

  return {
    stage: "network",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- technical diagnostic detail appended to logs and bug reports
    message: sanitizeClerkTokenFailureMessage(rawMessage) || "Network request failed",
    cause,
  };
}

export function formatClerkTokenFailureDetail(failure: ClerkTokenFailureInfo): string {
  const message = sanitizeClerkTokenFailureMessage(failure.message);
  if (failure.stage === "storage" && !message.toLowerCase().includes("storage")) {
    return truncateMessage(`keychain storage: ${message}`);
  }
  return message || failure.stage;
}

function resolveFapiClient(clerk: unknown): ClerkFapiClientLike | null {
  if (typeof clerk !== "object" || clerk === null) return null;
  const candidate =
    "clerkjs" in clerk && typeof clerk.clerkjs === "object" && clerk.clerkjs !== null
      ? clerk.clerkjs
      : clerk;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !("getFapiClient" in candidate) ||
    typeof candidate.getFapiClient !== "function"
  ) {
    return null;
  }
  try {
    const fapiClient = candidate.getFapiClient();
    if (
      typeof fapiClient === "object" &&
      fapiClient !== null &&
      "request" in fapiClient &&
      typeof fapiClient.request === "function"
    ) {
      return fapiClient as ClerkFapiClientLike;
    }
  } catch {
    return null;
  }
  return null;
}

function isRelayTokenRequest(requestInit: ClerkFapiRequestInitLike | undefined, template: string) {
  if (!requestInit || template.length === 0) return false;
  if ((requestInit.method ?? "GET").toUpperCase() !== "POST") return false;
  if (typeof requestInit.path !== "string") return false;
  return requestInit.path.endsWith(`/tokens/${template}`);
}

/**
 * Observes Clerk Frontend API requests for the relay JWT template so callers can:
 * 1. Abort hung browser/Electron token fetches (clerk-js only sets a fetch timeout on native).
 * 2. Surface the last underlying failure (Keychain IPC timeout, 429/5xx, DNS/TLS/proxy error)
 *    even while `clerk.session.getToken()` is still sleeping inside its internal retry loop.
 */
export function observeClerkRelayTokenRequests(
  clerk: unknown,
  template: string | undefined,
  options?: { readonly fetchTimeoutMs?: number },
): () => ClerkTokenFailureInfo | null {
  const normalizedTemplate = template?.trim() ?? "";
  if (normalizedTemplate.length === 0) return () => null;
  const fapiClient = resolveFapiClient(clerk);
  if (!fapiClient) return () => null;
  const fetchTimeoutMs = options?.fetchTimeoutMs ?? DEFAULT_CLERK_TOKEN_FETCH_TIMEOUT_MS;

  const existing = installedObservers.get(fapiClient);
  if (existing) {
    existing.template = normalizedTemplate;
    existing.fetchTimeoutMs = fetchTimeoutMs;
    existing.lastFailure = null;
    return () => existing.lastFailure;
  }

  const state: InstalledObserver = {
    template: normalizedTemplate,
    fetchTimeoutMs,
    lastFailure: null,
  };
  const originalRequest = fapiClient.request.bind(fapiClient);

  const wrappedRequest: ClerkFapiClientLike["request"] = async (requestInit, requestOptions) => {
    if (!isRelayTokenRequest(requestInit, state.template)) {
      return await originalRequest(requestInit, requestOptions);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let nextInit = requestInit;
    if (
      requestInit.signal == null &&
      typeof AbortController !== "undefined" &&
      Number.isFinite(state.fetchTimeoutMs) &&
      state.fetchTimeoutMs > 0
    ) {
      const controller = new AbortController();
      const timeoutMs = state.fetchTimeoutMs;
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`Clerk session token request timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      nextInit = { ...requestInit, signal: controller.signal };
    }

    try {
      const response = await originalRequest(nextInit, requestOptions);
      if (response && typeof response.status === "number") {
        if (response.ok === true || (response.status >= 200 && response.status < 300)) {
          state.lastFailure = null;
        } else if (response.status >= 400) {
          state.lastFailure = classifyHttpResponse(response);
        }
      }
      return response;
    } catch (error) {
      state.lastFailure = classifyClerkTokenFailure(error, {
        timedOut,
        ...(timedOut ? { timeoutMs: state.fetchTimeoutMs } : {}),
      });
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  try {
    fapiClient.request = wrappedRequest;
  } catch {
    return () => null;
  }
  installedObservers.set(fapiClient, state);
  return () => state.lastFailure;
}
