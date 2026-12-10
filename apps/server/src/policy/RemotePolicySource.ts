/**
 * HTTPS polling policy source with ETag caching and persisted fallback.
 * Boot reads distinguish Loaded (persists cache), NoPolicy (404 unmanaged), and Unreachable (retries, cache fallback, or fail-closed).
 */
// @effect-diagnostics nodeBuiltinImport:off - Atomic persisted policy cache writes use renameSync/mode 0600.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ManagedPolicyDocument } from "@t3tools/contracts";
import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export interface RemotePolicySourceOptions {
  readonly url: string;
  readonly bearerToken?: string | undefined;
  /** Optional dynamic auth header resolver; returning `null` defers polling until credentials exist. */
  readonly resolveHeaders?:
    | (() => Effect.Effect<Readonly<Record<string, string>> | null>)
    | undefined;
  readonly pollInterval?: Duration.Input | undefined;
  /** Optional path under `userdata/secrets/` for persisted policy + ETag fallback on boot outages. */
  readonly cachePath?: string | undefined;
  /** Bounded boot retry count when the policy endpoint is unreachable (default 3 retries = 4 attempts). */
  readonly bootRetries?: number | undefined;
  /** Delay between bounded boot retries (default 1 second). */
  readonly bootRetryDelay?: Duration.Input | undefined;
}

export interface RemotePolicyReadResult {
  readonly path: string;
  readonly document: ManagedPolicyDocument | undefined;
}

type FetchOutcome =
  | { readonly _tag: "Loaded"; readonly document: ManagedPolicyDocument; readonly etag?: string }
  | { readonly _tag: "NotModified" }
  | { readonly _tag: "Deferred" }
  | { readonly _tag: "NoPolicy" }
  | { readonly _tag: "Unreachable"; readonly reason: string; readonly cause?: unknown };

const REMOTE_POLICY_TIMEOUT = Duration.seconds(10);

const decodeRemoteDocumentJsonExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(ManagedPolicyDocument),
  { onExcessProperty: "error" },
);

const PersistedPolicyCacheSchema = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    etag: Schema.optionalKey(Schema.String),
    document: ManagedPolicyDocument,
  }),
);
const decodePersistedCacheExit = Schema.decodeUnknownExit(PersistedPolicyCacheSchema);
const encodePersistedCacheSync = Schema.encodeSync(PersistedPolicyCacheSchema);

// Require HTTPS unconditionally so fork builds stamped with telemetryChannel="dev" never permit cleartext policy transport.
export const isAllowedRemotePolicyUrl = (rawUrl: string): boolean => {
  try {
    return new URL(rawUrl).protocol === "https:";
  } catch {
    return false;
  }
};

function readPersistedCache(
  cachePath: string | undefined,
  expectedUrl: string,
): { readonly etag?: string; readonly document: ManagedPolicyDocument } | undefined {
  if (cachePath === undefined) return undefined;
  try {
    if (!NodeFS.existsSync(cachePath)) return undefined;
    const raw = NodeFS.readFileSync(cachePath, "utf8");
    const decoded = decodePersistedCacheExit(raw);
    if (!Exit.isSuccess(decoded) || decoded.value.url !== expectedUrl) return undefined;
    return decoded.value;
  } catch {
    return undefined;
  }
}

const redactSensitiveSettingValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const redacted = redactSensitiveSettingValue(item);
      if (redacted !== item) changed = true;
      return redacted;
    });
    return changed ? next : value;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const redacted = redactSensitiveSettingValue(entry);
      if (redacted !== entry) changed = true;
      next[key] = redacted;
    }
    if (record.sensitive === true && typeof record.value === "string" && record.value.length > 0) {
      next.value = "";
      changed = true;
    }
    return changed ? next : value;
  }
  return value;
};

/**
 * Strips plaintext overlay credentials (e.g. `T3CODE_WORKSPACE_MCP_TOKEN`, AI Gateway secrets)
 * before writing `managed-policy-cache.json` to disk. Returns `redacted: true` when any secret
 * was removed so callers avoid persisting an ETag that would later answer 304 for a redacted doc.
 */
function redactOverlayCredentialsForCache(document: ManagedPolicyDocument): {
  readonly document: ManagedPolicyDocument;
  readonly redacted: boolean;
} {
  let redacted = false;
  let nextSettings = document.settings;
  if (document.settings !== undefined) {
    const updated: Record<string, (typeof document.settings)[string]> = {};
    let settingsChanged = false;
    for (const [key, setting] of Object.entries(document.settings)) {
      const value = redactSensitiveSettingValue(setting.value);
      if (value !== setting.value) {
        settingsChanged = true;
        redacted = true;
        updated[key] = { ...setting, value };
      } else {
        updated[key] = setting;
      }
    }
    if (settingsChanged) nextSettings = updated;
  }

  let nextLimits = document.limits;
  const instances = document.limits?.providers?.instances;
  if (instances !== undefined) {
    type InstancesMap = NonNullable<typeof instances>;
    const updatedInstances: Record<string, InstancesMap[keyof InstancesMap]> = {};
    let instancesChanged = false;
    for (const [driver, instance] of Object.entries(instances)) {
      if (
        instance.environment !== undefined &&
        instance.environment.some(
          (variable) => variable.sensitive === true && variable.value.length > 0,
        )
      ) {
        instancesChanged = true;
        redacted = true;
        updatedInstances[driver] = {
          ...instance,
          environment: instance.environment.map((variable) =>
            variable.sensitive === true && variable.value.length > 0
              ? { ...variable, value: "" }
              : variable,
          ),
        };
      } else {
        updatedInstances[driver] = instance;
      }
    }
    if (instancesChanged) {
      nextLimits = {
        ...document.limits,
        providers: {
          ...document.limits?.providers,
          instances: updatedInstances as InstancesMap,
        },
      };
    }
  }

  if (!redacted) return { document, redacted: false };
  return {
    document: {
      ...document,
      ...(nextSettings === undefined ? {} : { settings: nextSettings }),
      ...(nextLimits === undefined ? {} : { limits: nextLimits }),
    },
    redacted: true,
  };
}

function writePersistedCache(
  cachePath: string | undefined,
  entry: { readonly url: string; readonly etag?: string; readonly document: ManagedPolicyDocument },
): void {
  if (cachePath === undefined) return;
  try {
    const sanitized = redactOverlayCredentialsForCache(entry.document);
    NodeFS.mkdirSync(NodePath.dirname(cachePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${cachePath}.tmp.${process.pid}`;
    const payload = encodePersistedCacheSync({
      url: entry.url,
      ...(!sanitized.redacted && entry.etag !== undefined ? { etag: entry.etag } : {}),
      document: sanitized.document,
    });
    NodeFS.writeFileSync(tmpPath, payload, { mode: 0o600 });
    NodeFS.renameSync(tmpPath, cachePath);
  } catch {
    // Cache persistence is best-effort; never fail a live policy load because of disk IO.
  }
}

export const makeRemotePolicySource = Effect.fn("RemotePolicySource.make")(function* (
  options: RemotePolicySourceOptions,
) {
  const client = yield* HttpClient.HttpClient;
  let cachedEtag: string | undefined;
  let cachedDocument: ManagedPolicyDocument | undefined;
  let hasValidatedCache = false;
  let hasCompletedInitialRead = false;
  const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? Duration.seconds(30));
  const bootRetries = options.bootRetries ?? 3;
  const bootRetryDelay = Duration.fromInputUnsafe(options.bootRetryDelay ?? Duration.seconds(1));

  const fetchOnce = Effect.gen(function* (): Effect.fn.Return<
    FetchOutcome,
    ManagedPolicyFileError
  > {
    let req = HttpClientRequest.get(options.url).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    if (options.bearerToken) {
      req = HttpClientRequest.bearerToken(req, options.bearerToken);
    }
    if (options.resolveHeaders !== undefined) {
      const extraHeaders = yield* options.resolveHeaders();
      if (extraHeaders === null) {
        return { _tag: "Deferred" };
      }
      for (const [name, value] of Object.entries(extraHeaders)) {
        req = HttpClientRequest.setHeader(req, name, value);
      }
    }
    if (hasValidatedCache && cachedEtag) {
      req = HttpClientRequest.setHeader(req, "if-none-match", cachedEtag);
    }
    const attempt = yield* client
      .execute(req)
      .pipe(Effect.timeoutOption(REMOTE_POLICY_TIMEOUT), Effect.result);
    if (Result.isFailure(attempt)) {
      return {
        _tag: "Unreachable",
        reason: "remote policy request failed",
        cause: attempt.failure,
      };
    }
    if (Option.isNone(attempt.success)) {
      return { _tag: "Unreachable", reason: "remote policy request timed out" };
    }
    const response = attempt.success.value;
    if (response.status === 304) {
      return { _tag: "NotModified" };
    }
    if (response.status === 404) {
      return { _tag: "NoPolicy" };
    }
    if (response.status >= 500) {
      return { _tag: "Unreachable", reason: `HTTP ${response.status}` };
    }
    if (response.status < 200 || response.status >= 300 || response.status === 204) {
      return yield* new ManagedPolicyFileError({
        path: options.url,
        reason: `HTTP ${response.status}`,
      });
    }
    const maybeText = yield* response.text.pipe(
      Effect.timeoutOption(REMOTE_POLICY_TIMEOUT),
      Effect.result,
    );
    if (Result.isFailure(maybeText)) {
      return {
        _tag: "Unreachable",
        reason: "failed to read remote policy body",
        cause: maybeText.failure,
      };
    }
    if (Option.isNone(maybeText.success)) {
      return { _tag: "Unreachable", reason: "timed out reading remote policy body" };
    }
    const decoded = decodeRemoteDocumentJsonExit(maybeText.success.value);
    if (Exit.isFailure(decoded)) {
      return yield* new ManagedPolicyFileError({
        path: options.url,
        reason: "response does not match ManagedPolicyDocument schema",
        cause: decoded.cause,
      });
    }
    const etag = response.headers.etag ?? undefined;
    return {
      _tag: "Loaded",
      document: decoded.value,
      ...(etag === undefined ? {} : { etag }),
    };
  });

  const read = Effect.gen(function* () {
    const isInitialRead = !hasCompletedInitialRead;
    const outcome = isInitialRead
      ? yield* fetchOnce.pipe(
          Effect.repeat({
            ...(Duration.toMillis(bootRetryDelay) > 0
              ? { schedule: Schedule.spaced(bootRetryDelay) }
              : {}),
            times: bootRetries,
            while: (result) => result._tag === "Unreachable",
          }),
        )
      : yield* fetchOnce;

    switch (outcome._tag) {
      case "Loaded": {
        cachedEtag = outcome.etag;
        cachedDocument = outcome.document;
        hasValidatedCache = true;
        hasCompletedInitialRead = true;
        writePersistedCache(options.cachePath, {
          url: options.url,
          ...(outcome.etag === undefined ? {} : { etag: outcome.etag }),
          document: outcome.document,
        });
        return { path: options.url, document: outcome.document } satisfies RemotePolicyReadResult;
      }
      case "NotModified": {
        if (!hasValidatedCache || cachedDocument === undefined) {
          return yield* new ManagedPolicyFileError({
            path: options.url,
            reason: "HTTP 304 received without a previously validated policy",
          });
        }
        hasCompletedInitialRead = true;
        return { path: options.url, document: cachedDocument } satisfies RemotePolicyReadResult;
      }
      case "Deferred": {
        return {
          path: options.url,
          document: cachedDocument,
        } satisfies RemotePolicyReadResult;
      }
      case "NoPolicy": {
        // After a valid policy has been loaded, treat mid-run 404 as unavailable so active
        // locks/pins are never dropped live.
        if (hasValidatedCache) {
          return yield* new ManagedPolicyFileError({ path: options.url, reason: "HTTP 404" });
        }
        hasCompletedInitialRead = true;
        return { path: options.url, document: undefined } satisfies RemotePolicyReadResult;
      }
      case "Unreachable": {
        if (hasValidatedCache) {
          return yield* new ManagedPolicyFileError({
            path: options.url,
            reason: outcome.reason,
            cause: outcome.cause,
          });
        }
        const persisted = readPersistedCache(options.cachePath, options.url);
        if (persisted !== undefined) {
          yield* Effect.logWarning(
            "Remote managed policy is unreachable at boot; falling back to persisted policy cache.",
            { url: options.url, reason: outcome.reason },
          );
          cachedEtag = persisted.etag;
          cachedDocument = persisted.document;
          hasValidatedCache = true;
          hasCompletedInitialRead = true;
          return {
            path: options.url,
            document: persisted.document,
          } satisfies RemotePolicyReadResult;
        }
        return yield* new ManagedPolicyFileError({
          path: options.url,
          reason: outcome.reason,
          cause: outcome.cause,
        });
      }
    }
  }).pipe(
    Effect.withSpan("RemotePolicySource.read"),
    // Refuse redirects so an HTTPS policy endpoint cannot redirect to cleartext HTTP.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );

  return {
    read,
    watch: Stream.tick(pollInterval).pipe(Stream.drop(1), Stream.as(undefined)),
  };
});
