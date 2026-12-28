import * as NodeSqlite from "node:sqlite";

import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";

const MAX_CACHE_ENTRIES = 32;
const NO_REDIRECT: RequestInit = { redirect: "error" };
const textEncoder = new TextEncoder();

const AuthFile = Schema.Struct({ "opencode-go": Schema.optionalKey(Schema.Unknown) });
const ApiAuth = Schema.Struct({ type: Schema.Literal("api"), key: Schema.String });
const decodeAuthFile = Schema.decodeEffect(Schema.fromJsonString(AuthFile));
const decodeApiAuth = Schema.decodeUnknownOption(ApiAuth);
// OpenCode 2's database tags a stored key "key"; auth.json tags it "api".
const StoredKey = Schema.Struct({
  type: Schema.Literal("key"),
  key: Schema.String,
  metadata: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ server: Schema.optionalKey(Schema.Unknown) })),
  ),
});
const decodeStoredKey = Schema.decodeOption(Schema.fromJsonString(StoredKey));
const UsageWindow = Schema.Struct({
  percent: Schema.Finite,
  resetsAt: Schema.DateTimeUtcFromString,
});
const UsageResponse = Schema.Struct({
  usage: Schema.Struct({ rolling: UsageWindow, weekly: UsageWindow, monthly: UsageWindow }),
});

// Select before decoding so an OAuth or self-hosted connection cannot fall
// through to another stored account. NULL-active rows predate the selection flag.
class OpenCodeCredentialReadError extends Schema.TaggedError<OpenCodeCredentialReadError>()(
  "OpenCodeCredentialReadError",
  { databasePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read OpenCode credentials from ${this.databasePath}.`;
  }
}

interface CachedStoredKeys {
  readonly fingerprint: string;
  readonly consoleKey: string | undefined;
  readonly storedGoKey: string;
}

interface CachedAuthFile {
  readonly fingerprint: string;
  readonly auth: typeof AuthFile.Type;
}

const storedKeysCache = new Map<string, CachedStoredKeys>();
const authFileCache = new Map<string, CachedAuthFile>();
const lastSucceededKeyIndexCache = new Map<string, number>();

export function clearOpenCodeUsageCredentialCaches(): void {
  storedKeysCache.clear();
  authFileCache.clear();
  lastSucceededKeyIndexCache.clear();
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
  cache.delete(key);
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, value);
}

const extractStoredKey = (row: { readonly value?: unknown; readonly active?: unknown }): string => {
  const stored =
    row.active !== 0 && typeof row.value === "string"
      ? Option.getOrUndefined(decodeStoredKey(row.value))
      : undefined;
  const server = stored?.metadata?.server;
  if (typeof server === "string") {
    const url = URL.parse(server);
    if (
      !url ||
      `${url.origin}${url.pathname.replace(/\/+$/, "")}` !== "https://opencode.ai/console"
    )
      return "";
  }
  return stored?.key.trim() ?? "";
};

// Returns "" for a row without a usable key, so callers can tell it from no row.
const queryStoredApiKeys = (databasePath: string) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const rows = database
          .prepare(
            `SELECT integration_id, value, active FROM credential
             WHERE integration_id IN ('opencode', 'opencode-go')
             ORDER BY active IS NOT 0 DESC, active DESC, time_created DESC, id DESC`,
          )
          .all() as ReadonlyArray<{
          readonly integration_id?: unknown;
          readonly value?: unknown;
          readonly active?: unknown;
        }>;
        let consoleKey: string | undefined;
        let storedGoKey: string | undefined;
        for (const row of rows) {
          if (row.integration_id === "opencode" && consoleKey === undefined) {
            consoleKey = extractStoredKey(row);
          } else if (row.integration_id === "opencode-go" && storedGoKey === undefined) {
            storedGoKey = extractStoredKey(row);
          }
          if (consoleKey !== undefined && storedGoKey !== undefined) break;
        }
        return { consoleKey, storedGoKey: storedGoKey ?? "" };
      } finally {
        database.close();
      }
    },
    catch: (cause) => new OpenCodeCredentialReadError({ databasePath, cause }),
  }).pipe(Effect.option);

const statFingerprint = (info: FileSystem.File.Info): string => {
  const mtimeMs = Option.match(info.mtime, {
    onNone: () => "",
    onSome: (date) => String(date.getTime()),
  });
  return `${mtimeMs}:${String(info.size)}`;
};

const readDatabaseFingerprint = Effect.fn("opencodeUsageLimits.readDatabaseFingerprint")(function* (
  databasePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const opened = yield* Effect.scoped(
    fs.open(databasePath, { flag: "r" }).pipe(
      Effect.flatMap((file) =>
        Effect.gen(function* () {
          const info = yield* file.stat;
          // SQLite increments the 4-byte change counter at offset 24 on every write commit,
          // distinguishing same-millisecond writes even when coarse filesystem mtimes match.
          const header = new Uint8Array(28);
          const bytesRead = yield* file.read(header);
          const changeCounter =
            bytesRead >= 28 ? new DataView(header.buffer).getUint32(24, false) : -1;
          return { info, changeCounter };
        }),
      ),
    ),
  ).pipe(Effect.result);
  if (opened._tag === "Failure") {
    return opened.failure.reason._tag === "NotFound"
      ? ({ _tag: "missing" } as const)
      : ({ _tag: "uncacheable" } as const);
  }
  const walStat = yield* fs.stat(`${databasePath}-wal`).pipe(Effect.option);
  const walPart = Option.match(walStat, {
    onNone: () => "",
    onSome: statFingerprint,
  });
  return {
    _tag: "present" as const,
    fingerprint: `${statFingerprint(opened.success.info)}:${opened.success.changeCounter}:${walPart}`,
  };
});

const readStoredApiKeys = Effect.fn("opencodeUsageLimits.readStoredApiKeys")(function* (
  databasePath: string,
) {
  const probe = yield* readDatabaseFingerprint(databasePath);
  if (probe._tag === "missing") {
    storedKeysCache.delete(databasePath);
    return { consoleKey: "", storedGoKey: "", fingerprint: "missing" };
  }
  if (probe._tag === "uncacheable") {
    const queried = yield* queryStoredApiKeys(databasePath);
    return Option.match(queried, {
      onNone: () => ({ consoleKey: "", storedGoKey: "", fingerprint: undefined }),
      onSome: (keys) => ({ ...keys, fingerprint: undefined }),
    });
  }
  const cached = storedKeysCache.get(databasePath);
  if (cached !== undefined && cached.fingerprint === probe.fingerprint) {
    return cached;
  }
  const queried = yield* queryStoredApiKeys(databasePath);
  if (Option.isNone(queried)) {
    return { consoleKey: "", storedGoKey: "", fingerprint: undefined };
  }
  const entry: CachedStoredKeys = {
    fingerprint: probe.fingerprint,
    consoleKey: queried.value.consoleKey,
    storedGoKey: queried.value.storedGoKey,
  };
  setBoundedCache(storedKeysCache, databasePath, entry);
  return entry;
});

const readCachedAuthFile = Effect.fn("opencodeUsageLimits.readCachedAuthFile")(function* (
  authPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const statResult = yield* fs.stat(authPath).pipe(Effect.result);
  if (statResult._tag === "Success") {
    const fingerprint = statFingerprint(statResult.success);
    const cached = authFileCache.get(authPath);
    if (cached !== undefined && cached.fingerprint === fingerprint) {
      return { auth: cached.auth, fingerprint };
    }
    const contents = yield* fs.readFileString(authPath).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
      }),
    );
    const auth = yield* decodeAuthFile(contents);
    setBoundedCache(authFileCache, authPath, { fingerprint, auth });
    return { auth, fingerprint };
  }
  if (statResult.failure.reason._tag === "NotFound") {
    authFileCache.delete(authPath);
  }
  const contents = yield* fs.readFileString(authPath).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
    }),
  );
  const auth = yield* decodeAuthFile(contents);
  return {
    auth,
    fingerprint: statResult.failure.reason._tag === "NotFound" ? "missing" : undefined,
  };
});

/** External OpenCode servers own their credentials; never read the host's account for them. */
export const readOpenCodeGoUsageLimits = Effect.fn("readOpenCodeGoUsageLimits")(function* (input: {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const failed = (message: string) =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  if (!input.enabled || input.serverUrl.trim()) return unsupported;

  return yield* Effect.gen(function* () {
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const env = input.environment;
    const dataHome =
      env.XDG_DATA_HOME ||
      path.join(
        env.HOME || env.USERPROFILE || (yield* HostProcess.HomeDirectory),
        ".local",
        "share",
      );
    const authPath = path.join(dataHome, "opencode", "auth.json");
    const { auth, fingerprint: authFingerprint } = env.OPENCODE_AUTH_CONTENT
      ? { auth: yield* decodeAuthFile(env.OPENCODE_AUTH_CONTENT), fingerprint: "inline" }
      : yield* readCachedAuthFile(authPath);
    const apiAuth = decodeApiAuth(auth["opencode-go"]);
    // OpenCode overlays stored API credentials after environment credentials.
    const goKey = (Option.isSome(apiAuth) ? apiAuth.value.key : env.OPENCODE_API_KEY)?.trim();
    // Console supplies Go credentials in OpenCode 2. Inline auth explicitly
    // overrides local credentials, including the Console connection.
    const databaseFile = env.OPENCODE_DB ?? "opencode.db";
    const databasePath = path.resolve(dataHome, "opencode", databaseFile);
    const readsDatabase = !env.OPENCODE_AUTH_CONTENT && databaseFile !== ":memory:";
    const stored = readsDatabase
      ? yield* readStoredApiKeys(databasePath)
      : { consoleKey: "", storedGoKey: "", fingerprint: "disabled" };
    const { consoleKey, storedGoKey } = stored;
    // OpenCode 2 connects Go through Console when the environment key has Go, which
    // puts that key ahead of a stored Go key. Any Console row, even an inactive or
    // rejected one, stops OpenCode from using the environment key there.
    const environmentKey =
      storedGoKey && consoleKey === undefined ? env.OPENCODE_API_KEY?.trim() : undefined;
    const storedKeys = [consoleKey, environmentKey, storedGoKey];
    const keys = [...new Set([...storedKeys, goKey].filter((key): key is string => Boolean(key)))];
    if (keys.length === 0) return unsupported;

    const preferenceCacheKey =
      keys.length > 1 && authFingerprint !== undefined && stored.fingerprint !== undefined
        ? yield* digest
            .digest(
              Digest.sha256,
              textEncoder.encode(
                `${authPath}\0${authFingerprint}\0${databasePath}\0${stored.fingerprint}\0${keys.join("\0")}`,
              ),
            )
            .pipe(Effect.map(Hex.encode), Effect.orDie)
        : undefined;
    const preferredIndex =
      preferenceCacheKey !== undefined
        ? lastSucceededKeyIndexCache.get(preferenceCacheKey)
        : undefined;
    const candidateIndices =
      preferredIndex !== undefined && preferredIndex >= 0 && preferredIndex < keys.length
        ? [
            preferredIndex,
            ...keys.map((_, index) => index).filter((index) => index !== preferredIndex),
          ]
        : keys.map((_, index) => index);

    const client = yield* HttpClient.HttpClient;
    const readUsage = (key: string) =>
      client
        .execute(
          HttpClientRequest.get("https://opencode.ai/zen/go/v1/usage").pipe(
            HttpClientRequest.bearerToken(key),
          ),
        )
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT));

    let chosenIndex = candidateIndices[0]!;
    let apiKey = keys[chosenIndex]!;
    let response = yield* readUsage(apiKey);
    for (const index of candidateIndices.slice(1)) {
      if (response.status !== 401 && response.status !== 403) break;
      chosenIndex = index;
      apiKey = keys[chosenIndex]!;
      response = yield* readUsage(apiKey);
    }
    // A valid Zen key can exist without a Go subscription.
    if (response.status === 403) {
      if (preferenceCacheKey !== undefined) lastSucceededKeyIndexCache.delete(preferenceCacheKey);
      return unsupported;
    }
    if (response.status < 200 || response.status >= 300) {
      if (preferenceCacheKey !== undefined && response.status === 401) {
        lastSucceededKeyIndexCache.delete(preferenceCacheKey);
      }
      return failed(
        `OpenCode Go usage request failed (HTTP ${response.status}).${
          response.status === 401 ? " Check the OpenCode Go API key." : ""
        }`,
      );
    }
    if (preferenceCacheKey !== undefined) {
      setBoundedCache(lastSucceededKeyIndexCache, preferenceCacheKey, chosenIndex);
    }
    const decoded = yield* HttpClientResponse.schemaBodyJson(UsageResponse)(response).pipe(
      Effect.option,
    );
    if (Option.isNone(decoded))
      return failed("T3 Code could not read the OpenCode Go usage response.");
    const body = decoded.value;
    const windows: ServerProviderUsageWindow[] = [
      {
        id: "go_rolling",
        kind: "session",
        label: "Go session",
        windowDurationMins: 5 * 60,
        usedPercent: clampPercent(body.usage.rolling.percent),
        resetsAt: DateTime.formatIso(body.usage.rolling.resetsAt),
      },
      {
        id: "go_weekly",
        kind: "weekly",
        label: "Go weekly",
        windowDurationMins: 7 * 24 * 60,
        usedPercent: clampPercent(body.usage.weekly.percent),
        resetsAt: DateTime.formatIso(body.usage.weekly.resetsAt),
      },
      {
        id: "go_monthly",
        kind: "monthly",
        label: "Go monthly",
        usedPercent: clampPercent(body.usage.monthly.percent),
        resetsAt: DateTime.formatIso(body.usage.monthly.resetsAt),
      },
    ];
    // Unkeyed hashes match across environments; random Go keys resist offline guessing.
    const credentialFingerprint = yield* digest
      .digest(Digest.sha256, textEncoder.encode(`opencode-go\0${apiKey}`))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    return {
      ...makeUsageLimits({ checkedAt, windows }),
      credentialFingerprint,
    };
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch((error) =>
      Effect.succeed(
        failed(
          Cause.isTimeoutError(error)
            ? "The OpenCode Go usage check timed out after 5 seconds."
            : error._tag === "HttpClientError"
              ? "Could not reach OpenCode Go to read usage."
              : `Could not read OpenCode credentials (${
                  input.environment.OPENCODE_AUTH_CONTENT ? "OPENCODE_AUTH_CONTENT" : "auth.json"
                }).`,
        ),
      ),
    ),
  );
});
