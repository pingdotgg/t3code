import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  acquireAntigravityRuntimeTemp,
  antigravityAuthUsesBrowser,
  antigravityTokenFileNames,
  antigravityUsageEnvironment,
  encodeAntigravityCliToken,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";
const FAILURE_BACKOFF = ["2 minutes", "5 minutes", "15 minutes"] as const;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";
const BUSINESS_MESSAGE = "Limits are not available for Antigravity business sign-ins yet.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
// A runtime access token this close to expiry may lapse before Google sees it.
const ACCESS_TOKEN_EXPIRY_MARGIN_MS = 60_000;
// Only a runtime access token has a `validUntil`; one from a refresh is used at once.
interface OwnerAccessToken {
  readonly accessToken: string;
  readonly validUntil?: number;
}
const decodeTokenFile = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      auth_method: Schema.optional(Schema.String),
      client_id: Schema.optional(Schema.NonEmptyString),
      client_secret: Schema.optional(Schema.NonEmptyString),
      refresh_token: Schema.optional(Schema.NonEmptyString),
      project_id: Schema.optional(Schema.String),
      token: Schema.optional(
        Schema.Struct({
          access_token: Schema.optional(Schema.String),
          token_type: Schema.optional(Schema.String),
          refresh_token: Schema.optional(Schema.NonEmptyString),
          expiry: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);
const decodeTokenResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ access_token: Schema.NonEmptyString }),
);
const decodeUserInfo = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.NonEmptyString }));

// Every reading carries the source: readings without it are dropped from Usage → Limits.
function unavailableAntigravityLimits(
  checkedAt: string,
  reason: "unsupported" | "probeFailed",
  message?: string,
): ServerProviderUsageLimits {
  return {
    ...makeUnavailableUsageLimits({ checkedAt, reason, ...(message ? { message } : {}) }),
    source: "antigravity-acp",
  };
}

function groupScope(group: string): ServerProviderUsageWindow["scope"] {
  if (/^gemini(?: models)?$/i.test(group)) return "gemini-default";
  if (/^gemini(?: 4)? argon(?: models)?$/i.test(group)) return "gemini-argon";
  if (/^gemini(?: 4)? carbon(?: models)?$/i.test(group)) return "gemini-carbon";
  if (/^claude (?:and|&) gpt(?: models)?$/i.test(group)) return "third-party";
  return "unknown";
}

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
export function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return unavailableAntigravityLimits(checkedAt, "probeFailed", FAILED_MESSAGE);
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    const groupName = group.name?.trim() || "Antigravity";
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        scope: groupScope(groupName),
        label: `${groupName} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        observedAt: checkedAt,
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { ...makeUsageLimits({ checkedAt, windows }), source: "antigravity-acp" }
    : unavailableAntigravityLimits(
        checkedAt,
        "probeFailed",
        "Antigravity did not return usable quota information.",
      );
}

interface CredentialKey {
  readonly profileDirectory: string;
  readonly fingerprint: string;
  readonly generation: number;
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  /** Private to this instance; the probe replaces it whenever the credential changes. */
  readonly usageHome: string;
  readonly runtimeTemp: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
  readonly withReadPermit: <A, E, R>(read: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digester = yield* Digest.Digest;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const platform = yield* HostProcess.Platform;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const ownerLock = yield* Semaphore.make(1);
  let generation = 0;
  let cachedOwner:
    | {
        readonly key: CredentialKey;
        readonly account: string;
        readonly confirmed: boolean;
        readonly resolved: boolean;
        readonly refreshAt: number;
      }
    | undefined;
  // The CLI caches the account's project beside its token, so another account starts afresh.
  let usageHomeCredential: string | undefined;
  const tokenFiles = antigravityAuthUsesBrowser(input.authMethod)
    ? antigravityTokenFileNames(input.authMethod)
    : undefined;
  const usageTokenPath = path.join(
    input.usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );

  const hash = (text: string) =>
    digester.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));
  const readCredential = Effect.fn("AntigravityUsageProbe.readCredential")(
    function* () {
      if (!tokenFiles) return undefined;
      const profileDirectory = input.profileDirectory;
      const startedGeneration = generation;
      let contents = "";
      for (const tokenFile of tokenFiles) {
        contents = yield* fs
          .readFileString(path.join(profileDirectory, "antigravity-acp", tokenFile))
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
        if (contents.trim()) break;
      }
      if (!contents.trim()) return undefined;
      const token = yield* decodeTokenFile(contents).pipe(Effect.orElseSucceed(() => undefined));
      // The access token in a 1.5.25 token rotates, so only the refresh token identifies it.
      const refreshToken = token?.refresh_token ?? token?.token?.refresh_token;
      const fingerprint = yield* hash(
        refreshToken !== undefined
          ? `${token?.client_id ?? ""}\0${refreshToken}\0${token?.project_id ?? ""}`
          : `native-credential\0${contents}`,
      );
      return {
        contents,
        token,
        key: { profileDirectory, fingerprint, generation: startedGeneration },
      };
    },
    Effect.orElseSucceed(() => undefined),
  );
  type Credential = NonNullable<Effect.Success<ReturnType<typeof readCredential>>>;
  const isActiveProfile = (key: CredentialKey) =>
    key.profileDirectory === input.profileDirectory && key.generation === generation;
  const isCurrent = (key: CredentialKey, current: CredentialKey | undefined) =>
    isActiveProfile(key) && Equal.equals(key, current);
  const request = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
      Effect.flatMap((response) => response.json),
    );
  const unavailable = (reason: "unsupported" | "probeFailed", message?: string) =>
    DateTime.now.pipe(
      Effect.map((now) => unavailableAntigravityLimits(DateTime.formatIso(now), reason, message)),
    );

  const canReuseToken = Effect.fn("AntigravityUsageProbe.canReuseToken")(function* (
    stored: string | undefined,
    contents: string,
  ) {
    if (stored === contents) return true;
    if (!stored) return false;
    // The CLI refreshes its copy independently of the profile. Never roll it back to an
    // expired access token, including the empty token converted from a legacy sign-in.
    const copy = yield* decodeTokenFile(stored).pipe(Effect.orElseSucceed(() => undefined));
    const source = yield* decodeTokenFile(contents).pipe(Effect.orElseSucceed(() => undefined));
    if (
      !copy?.token?.access_token ||
      !source?.token?.refresh_token ||
      copy.auth_method !== "consumer" ||
      source.auth_method !== copy.auth_method ||
      copy.token.refresh_token !== source.token.refresh_token ||
      copy.token.token_type !== source.token.token_type ||
      copy.project_id !== source.project_id ||
      copy.client_id !== source.client_id
    )
      return false;
    const expires = Date.parse(copy.token.expiry ?? "");
    const sourceExpires = source.token.access_token ? Date.parse(source.token.expiry ?? "") : 0;
    return (
      expires > (yield* Clock.currentTimeMillis) + ACCESS_TOKEN_EXPIRY_MARGIN_MS &&
      !(sourceExpires > expires)
    );
  });

  const prepareToken = Effect.fn("AntigravityUsageProbe.prepareToken")(function* (
    credential: Credential,
  ) {
    if (usageHomeCredential !== credential.key.fingerprint) {
      yield* fs.remove(input.usageHome, { recursive: true, force: true });
      usageHomeCredential = credential.key.fingerprint;
    }
    // The CLI rejects the ACP credential an earlier runtime stores and can update its own copy.
    const contents = credential.token?.refresh_token
      ? encodeAntigravityCliToken(credential.token.refresh_token)
      : credential.contents;
    const stored = yield* fs
      .readFileString(usageTokenPath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
    if (yield* canReuseToken(stored, contents)) {
      if (platform !== "win32" && ((yield* fs.stat(usageTokenPath)).mode & 0o777) !== 0o600) {
        yield* fs.chmod(usageTokenPath, 0o600);
      }
      return;
    }
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
    yield* writeFileStringAtomically({ filePath: usageTokenPath, mode: 0o600, contents });
  });

  const readUsage = Effect.fn("AntigravityUsageProbe.readUsage")(function* (key: CredentialKey) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod === "oauth-business") {
      return unavailableAntigravityLimits(checkedAt, "unsupported", BUSINESS_MESSAGE);
    }
    const credential = yield* readCredential();
    if (!credential || !Equal.equals(credential.key, key)) {
      return unavailableAntigravityLimits(checkedAt, "probeFailed", FAILED_MESSAGE);
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return unavailableAntigravityLimits(checkedAt, "unsupported", UPDATE_MESSAGE);
    }
    yield* prepareToken(credential);
    yield* fs.makeDirectory(input.runtimeTemp, { recursive: true, mode: 0o700 });
    const tempDirectory = yield* acquireAntigravityRuntimeTemp(input.runtimeTemp);
    const child = yield* spawner.spawn(
      ChildProcess.make(executable.executablePath, ["usage", "--json"], {
        forceKillAfter: "1 second",
        cwd: input.usageHome,
        env: antigravityUsageEnvironment(
          input.environment,
          input.usageHome,
          caBundlePath,
          platform,
          tempDirectory,
        ),
        extendEnv: false,
        shell: false,
        stdin: "ignore",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) === 0) return antigravityUsageOutputToLimits(stdout.text, checkedAt);
    if (/please sign in/i.test(stderr.text)) {
      return unavailableAntigravityLimits(checkedAt, "unsupported", SIGN_IN_MESSAGE);
    }
    if (/unexpected argument "usage"/.test(stderr.text)) {
      // A PATH or custom executable has no known version until it rejects the subcommand. A
      // release that qualifies yet rejects it has moved the report, so say so instead of
      // dropping the account from Usage → Limits.
      return unavailableAntigravityLimits(
        checkedAt,
        "unsupported",
        executable.version === null
          ? UPDATE_MESSAGE
          : `Antigravity ${executable.version} does not report limits through \`agy usage\`.`,
      );
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(Effect.as(unavailableAntigravityLimits(checkedAt, "probeFailed", FAILED_MESSAGE)));
  });

  // Both quota and owner lookups can start the CLI. Count completed reads, not cache hits.
  let failure: { key: CredentialKey; step: number } | undefined;
  const quotas = yield* Cache.makeWith(
    (key: CredentialKey) =>
      input.withReadPermit(
        readUsage(key).pipe(
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.catch((error) =>
            Effect.logWarning("Antigravity usage read failed.", { error: error._tag }).pipe(
              Effect.andThen(unavailable("probeFailed", FAILED_MESSAGE)),
            ),
          ),
        ),
      ),
    {
      capacity: 1,
      timeToLive: (exit, key) => {
        if (!Exit.isSuccess(exit) || !isActiveProfile(key)) return 0;
        if (exit.value.unavailable?.reason !== "probeFailed") {
          failure = undefined;
          return "5 minutes";
        }
        const step =
          failure && Equal.equals(failure.key, key)
            ? Math.min(failure.step + 1, FAILURE_BACKOFF.length - 1)
            : 0;
        failure = { key, step };
        return FAILURE_BACKOFF[step]!;
      },
    },
  );
  // A 1.5.25 sign-in carries no OAuth client to refresh with, so its owner is read with an access
  // token the runtime refreshed: the usage read's copy, or the profile's own.
  const refreshedAccessToken = Effect.fn("AntigravityUsageProbe.refreshedAccessToken")(function* (
    { key, contents }: Credential,
    refreshToken: string,
  ) {
    if (input.authMethod !== "oauth-business") yield* Cache.get(quotas, key);
    const usageCopy = yield* fs.readFileString(usageTokenPath).pipe(Effect.orElseSucceed(() => ""));
    const now = yield* Clock.currentTimeMillis;
    for (const candidate of [usageCopy, contents]) {
      const stored = yield* decodeTokenFile(candidate).pipe(Effect.orElseSucceed(() => undefined));
      const token = stored?.token;
      const validUntil = Date.parse(token?.expiry ?? "") - ACCESS_TOKEN_EXPIRY_MARGIN_MS;
      if (token?.refresh_token === refreshToken && token.access_token && validUntil > now) {
        return Option.some<OwnerAccessToken>({ accessToken: token.access_token, validUntil });
      }
    }
    return Option.none<OwnerAccessToken>();
  });
  // "identity" (quota display and dedupe) keeps a resolved Google account until the credential
  // changes; "confirm" (Auto routing) re-checks that the credential still refreshes.
  const readOwner = Effect.fn("AntigravityUsageProbe.readOwner")(function* (
    credential: Credential,
    purpose: "identity" | "confirm",
  ) {
    const { key, token } = credential;
    const client =
      token?.client_id && token.client_secret && token.refresh_token
        ? {
            client_id: token.client_id,
            client_secret: token.client_secret,
            refresh_token: token.refresh_token,
          }
        : undefined;
    const runtimeRefreshToken = token?.token?.refresh_token;
    const accessToken: Effect.Effect<Option.Option<OwnerAccessToken>> | undefined = client
      ? request(
          HttpClientRequest.post("https://oauth2.googleapis.com/token").pipe(
            HttpClientRequest.bodyUrlParams({ ...client, grant_type: "refresh_token" }),
          ),
        ).pipe(
          Effect.flatMap(decodeTokenResponse),
          Effect.map(({ access_token }): OwnerAccessToken => ({ accessToken: access_token })),
          Effect.timeout("5 seconds"),
          Effect.option,
        )
      : runtimeRefreshToken
        ? refreshedAccessToken(credential, runtimeRefreshToken)
        : undefined;
    if (!accessToken) return { account: key.fingerprint, confirmed: false, resolved: false };
    const now = yield* Clock.currentTimeMillis;
    const previous = Equal.equals(cachedOwner?.key, key) ? cachedOwner : undefined;
    if (previous && (previous.refreshAt > now || (purpose === "identity" && previous.resolved)))
      return previous;
    const fallback = previous?.account ?? key.fingerprint;
    // `agy usage` omits the owner. The Google subject lets Auto recognize the same allowance on
    // different machines.
    const owner: {
      readonly account: string;
      readonly resolved: boolean;
      readonly confirmed: boolean;
      readonly validUntil?: number | undefined;
    } = yield* accessToken.pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.flatMap(({ accessToken, validUntil }) =>
        request(
          HttpClientRequest.get("https://www.googleapis.com/oauth2/v2/userinfo").pipe(
            HttpClientRequest.setHeaders({ Authorization: `Bearer ${accessToken}` }),
          ),
        ).pipe(
          Effect.flatMap(decodeUserInfo),
          Effect.flatMap(({ id }) => hash(`google-account\0${id}`)),
          Effect.timeout("2 seconds"),
          Effect.map((account) => ({ account, resolved: true, confirmed: true, validUntil })),
          // A refresh that succeeded confirms the credential on its own; a runtime access token is
          // confirmed only by Google accepting it, since it may outlive a revoked sign-in.
          Effect.orElseSucceed(() => ({
            account: fallback,
            resolved: previous?.resolved === true,
            confirmed: validUntil === undefined,
            validUntil,
          })),
        ),
      ),
      Effect.orElseSucceed(() => ({
        account: fallback,
        confirmed: false,
        resolved: previous?.resolved === true,
      })),
    );
    const settled = owner.confirmed && owner.resolved;
    // A confirmation by a runtime access token lasts no longer than that token.
    const refreshAt = Math.min(
      now + (settled ? 5 * 60_000 : 15_000),
      owner.validUntil ?? Number.POSITIVE_INFINITY,
    );
    const reading = {
      account: owner.account,
      confirmed: owner.confirmed,
      resolved: owner.resolved,
      key,
      refreshAt,
    };
    if (isActiveProfile(key)) {
      cachedOwner = reading;
    }
    return reading;
  }, ownerLock.withPermits(1));
  const readCurrent = Effect.gen(function* () {
    const credential = yield* readCredential();
    if (!credential) return yield* unavailable("unsupported", SIGN_IN_MESSAGE);
    if (!isActiveProfile(credential.key)) return undefined;
    const [quota, owner] = yield* Effect.all(
      [Cache.get(quotas, credential.key), readOwner(credential, "identity")],
      { concurrency: 2 },
    );
    const current = yield* readCredential();
    return isCurrent(credential.key, current?.key)
      ? {
          ...quota,
          credentialFingerprint: owner.account,
          ...(owner.resolved ? { accountKey: owner.account } : {}),
        }
      : undefined;
  });
  return {
    invalidateFailure: Effect.gen(function* () {
      if (!failure) return false;
      const { key } = failure;
      failure = undefined;
      const cached = yield* Cache.getSuccess(quotas, key);
      if (Option.isSome(cached) && cached.value.unavailable?.reason === "probeFailed") {
        yield* Cache.invalidate(quotas, key);
      }
      // Both an expired failure and a pending retry lack a result. Only the retry still has a key.
      return !(yield* Cache.has(quotas, key));
    }),
    probe: Effect.gen(function* () {
      // API-key and Agent Platform sign-ins have no account quota.
      if (!tokenFiles) return yield* unavailable("unsupported");
      // A sign-in that changes during the read is read again, so no account shows another's limits.
      for (let attempt = 0; attempt < 2; attempt++) {
        const reading = yield* readCurrent;
        if (reading) return reading;
      }
      return yield* unavailable("probeFailed", FAILED_MESSAGE);
    }),
    confirmCredentialOwner: Effect.fn("AntigravityUsageProbe.confirmCredentialOwner")(function* (
      expected: string,
    ) {
      const credential = yield* readCredential();
      if (!credential || !isActiveProfile(credential.key)) return false;
      const owner = yield* readOwner(credential, "confirm");
      if (!owner.confirmed || owner.account !== expected) return false;
      const current = yield* readCredential();
      return isCurrent(credential.key, current?.key);
    }),
    // Sign-out and sign-in remove the converted credential and the CLI's account cache with it.
    clear: Effect.sync(() => {
      generation++;
      failure = undefined;
      cachedOwner = undefined;
      usageHomeCredential = undefined;
    }).pipe(
      Effect.andThen(Cache.invalidateAll(quotas)),
      Effect.andThen(fs.remove(input.usageHome, { recursive: true, force: true })),
      Effect.ignore({ log: true }),
    ),
  };
});
