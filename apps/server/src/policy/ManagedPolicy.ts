/**
 * ManagedPolicy - administrator policy from a swappable `PolicySource` (OS MDM/file or remote URL).
 * Startup is fail-closed; live reloads keep the last valid policy on transient/validation errors.
 */
import * as NodeModule from "node:module";

import { ManagedPolicyDocument, type ManagedPolicySummary } from "@t3tools/contracts";
import { validateManagedClientSettings } from "@t3tools/shared/managedPolicySettings";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ManagedPolicyFileError,
  managedPolicyPath,
  layerWindowsRegistry,
  readManagedPolicy,
  readManagedPolicyFile,
} from "@t3tools/shared/managedPolicyFile";

import { telemetryChannel } from "../config.ts";
import * as ManagedLimits from "./managedLimits.ts";
import * as ManagedProviders from "./managedProviders.ts";
import * as ManagedSettings from "./managedSettings.ts";

export interface ManagedPolicySnapshot {
  /** Where the policy is read from, whether or not a file exists there. */
  readonly path: string;
  readonly document: ManagedPolicyDocument | undefined;
  readonly settings: ManagedSettings.ManagedSettings;
  readonly providers: ManagedProviders.ManagedProviders;
  /** What clients are told; absent when no policy applies. */
  readonly summary: ManagedPolicySummary | undefined;
}

export interface LoadedPolicySource {
  readonly path: string;
  readonly document: ManagedPolicyDocument | undefined;
}

/**
 * Where `ManagedPolicy` reads its policy document from. The default layer reads OS MDM/files (or
 * polls `T3CODE_POLICY_URL` when configured); callers can swap this layer at the entrypoint.
 */
export class PolicySource extends Context.Service<
  PolicySource,
  {
    readonly read: Effect.Effect<LoadedPolicySource, ManagedPolicyFileError>;
    /** Emits whenever the source may have changed; consumed by `ManagedPolicy.watch`. */
    readonly watch?: Stream.Stream<void> | undefined;
  }
>()("t3/policy/ManagedPolicy/PolicySource") {}

export class ManagedPolicy extends Context.Service<
  ManagedPolicy,
  ManagedPolicySnapshot & {
    readonly current: Effect.Effect<ManagedPolicySnapshot>;
    readonly changes: Stream.Stream<ManagedPolicySnapshot>;
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<ManagedPolicySnapshot>,
      never,
      Scope.Scope
    >;
    readonly reload: Effect.Effect<ManagedPolicySnapshot, ManagedPolicyFileError>;
    /** Start watching `PolicySource.watch` for live reloads; invalid updates keep last known good. */
    readonly watch: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/policy/ManagedPolicy") {}

type LimitsSummary = NonNullable<ManagedPolicySummary["limits"]>;

const encodeDocumentJson = Schema.encodeEffect(Schema.fromJsonString(ManagedPolicyDocument));
const decodeRemoteDocumentJsonExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(ManagedPolicyDocument),
  { onExcessProperty: "error" },
);

const snapshotSignature = (snapshot: ManagedPolicySnapshot): string =>
  JSON.stringify({ path: snapshot.path, document: snapshot.document ?? null });

/** What `t3 policy show` compares to tell whether a running server loaded the installed policy. */
export const loadedPolicy = Effect.fn("ManagedPolicy.loadedPolicy")(function* (
  policy: Pick<ManagedPolicySnapshot, "path" | "document">,
) {
  if (policy.document === undefined) return null;
  const json = yield* encodeDocumentJson(policy.document).pipe(Effect.orDie);
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(json),
  );
  return {
    source: policy.path,
    organization: policy.document.organization,
    fingerprint: Hex.encode(digest).slice(0, 12),
  };
});

/**
 * The organization whose policy switches `capability` off, or undefined when it is allowed.
 * Only an explicit `false` restricts.
 */
export function deniedBy(
  policy: Pick<ManagedPolicySnapshot, "document">,
  capability: "webhookTasks" | "telemetry" | "previewTunnel" | "worktreeLayoutCommands",
): string | undefined {
  return policy.document?.limits?.[capability] === false ? policy.document.organization : undefined;
}

/** Build a validated policy snapshot from a decoded document; fails when it cannot be enforced. */
const snapshotFromDocument = Effect.fn("ManagedPolicy.snapshotFromDocument")(function* (
  path: string,
  document: ManagedPolicyDocument | undefined,
) {
  if (document === undefined) {
    return {
      path,
      document: undefined,
      settings: ManagedSettings.unmanagedSettings,
      providers: ManagedProviders.unmanagedProviders,
      summary: undefined,
    };
  }
  const maxRuntimeMode = document.limits?.maxRuntimeMode;
  const settings = ManagedSettings.makeManagedSettings(document.settings ?? {}, maxRuntimeMode);
  if (settings._tag === "Invalid") {
    return yield* new ManagedPolicyFileError({ path, reason: settings.reason });
  }
  const clientSettings = validateManagedClientSettings(document.clientSettings ?? {});
  if (clientSettings._tag === "Invalid") {
    return yield* new ManagedPolicyFileError({ path, reason: clientSettings.reason });
  }
  // A ceiling alone also shapes providers: their launch configuration becomes the administrator's.
  const providerLimits = document.limits?.providers;
  const providers =
    providerLimits === undefined && maxRuntimeMode === undefined
      ? undefined
      : ManagedProviders.makeManagedProviders(
          providerLimits ?? {},
          maxRuntimeMode,
          yield* HostProcess.Platform,
        );
  if (providers?._tag === "Invalid") {
    return yield* new ManagedPolicyFileError({ path, reason: providers.reason });
  }
  const lockedInstanceFields = providers?.providers.lockedInstanceFields ?? {};
  const hasClientSettings = Object.keys(clientSettings.entries).length > 0;
  return {
    path,
    document,
    settings: settings.settings,
    providers: providers?.providers ?? ManagedProviders.unmanagedProviders,
    summary: {
      organization: document.organization,
      ...(document.supportUrl === undefined ? {} : { supportUrl: document.supportUrl }),
      lockedSettings: settings.settings.lockedPaths,
      ...(hasClientSettings ? { clientSettings: clientSettings.entries } : {}),
      ...(document.limits === undefined
        ? {}
        : { limits: summarizeLimits(document, lockedInstanceFields) }),
      ...(document.ui === undefined ? {} : { ui: document.ui }),
    },
  };
});

/** Build a static `ManagedPolicy` service from a decoded document; fails when it cannot be enforced. */
export const fromDocument = Effect.fn("ManagedPolicy.fromDocument")(function* (
  path: string,
  document: ManagedPolicyDocument | undefined,
) {
  const snapshot = yield* snapshotFromDocument(path, document);
  return ManagedPolicy.of({
    ...snapshot,
    current: Effect.succeed(snapshot),
    changes: Stream.empty,
    subscribeChanges: Effect.succeed(Stream.empty),
    reload: Effect.succeed(snapshot),
    watch: Effect.void,
  });
});

// Copies only what clients may see; other limits can carry values that stay on the server.
function summarizeLimits(
  document: ManagedPolicyDocument,
  lockedInstanceFields: Readonly<Record<string, ReadonlyArray<string>>>,
): LimitsSummary {
  const {
    maxRuntimeMode,
    clients,
    webhookTasks,
    telemetry,
    browserCookieImport,
    previewTunnel,
    worktreeLayoutCommands,
    providers,
    updates,
  } = document.limits ?? {};
  const connect = ManagedLimits.allowsConnect({ document });
  return {
    ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
    ...(clients === undefined ? {} : { clients }),
    ...(connect ? {} : { connect: false }),
    ...(webhookTasks === undefined ? {} : { webhookTasks }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(browserCookieImport === undefined ? {} : { browserCookieImport }),
    ...(previewTunnel === undefined ? {} : { previewTunnel }),
    ...(worktreeLayoutCommands === undefined ? {} : { worktreeLayoutCommands }),
    ...(providers?.allowedDrivers === undefined && Object.keys(lockedInstanceFields).length === 0
      ? {}
      : {
          providers: {
            ...(providers?.allowedDrivers === undefined
              ? {}
              : { allowedDrivers: providers.allowedDrivers }),
            ...(Object.keys(lockedInstanceFields).length === 0 ? {} : { lockedInstanceFields }),
          },
        }),
    ...(updates === undefined
      ? {}
      : {
          updates: {
            mode: updates.mode,
            ...(updates.allowNightly === undefined ? {} : { allowNightly: updates.allowNightly }),
          },
        }),
  };
}

/** Read and validate the policy at `path`; a missing file means no policy. */
export const load = Effect.fn("ManagedPolicy.load")(function* (path: string) {
  return yield* fromDocument(path, yield* readManagedPolicyFile(path));
});

/** Watch a policy file's parent directory for edits, creations, and replacements. */
function makePolicyFileWatch(
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  filePath: string,
): Stream.Stream<void> {
  const resolved = pathService.resolve(filePath);
  const directory = pathService.dirname(resolved);
  const basename = pathService.basename(resolved);
  return Stream.unwrap(
    fs.exists(directory).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map((exists) =>
        exists
          ? fs.watch(directory).pipe(
              Stream.filter(
                (event) =>
                  event.path === basename ||
                  pathService.resolve(directory, event.path) === resolved,
              ),
              Stream.as(undefined),
              Stream.debounce(Duration.millis(150)),
              Stream.ignoreCause({ log: true }),
            )
          : Stream.empty,
      ),
    ),
  );
}

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const makeOsPolicySource = Effect.fn("ManagedPolicy.makeOsPolicySource")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Source builds may read a policy from elsewhere so it can be tried without root. Release
  // builds never do: any override a user can set is a way around the policy.
  const devPath =
    telemetryChannel === "dev"
      ? yield* Config.option(Config.String("T3CODE_DEV_MANAGED_POLICY_PATH")).pipe(
          Effect.orElseSucceed(() => Option.none<string>()),
        )
      : Option.none<string>();

  const knownDrivers = [
    ...ManagedProviders.knownDriverLabels().map(({ driver }) => driver),
    "grok",
  ];
  const targetFilePath = Option.getOrElse(devPath, () => managedPolicyPath(platform));
  const windowsRegistryLayer = layerWindowsRegistry(
    async () => requireForFfi("ffi-rs") as typeof import("ffi-rs"),
  );

  const read = Option.match(devPath, {
    onSome: (filePath) =>
      readManagedPolicyFile(filePath).pipe(
        Effect.map((document): LoadedPolicySource => ({ path: filePath, document })),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
    onNone: () =>
      readManagedPolicy(platform, knownDrivers).pipe(
        Effect.map((found): LoadedPolicySource => ({
          path: found?.source ?? targetFilePath,
          document: found?.document,
        })),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(windowsRegistryLayer),
      ),
  });

  return PolicySource.of({
    read,
    watch: makePolicyFileWatch(fs, pathService, targetFilePath),
  });
});

interface RemotePolicySourceOptions {
  readonly url: string;
  readonly bearerToken?: string | undefined;
  readonly pollInterval?: Duration.Input | undefined;
}

const REMOTE_POLICY_TIMEOUT = Duration.seconds(10);

// Require HTTPS unconditionally so fork builds stamped with telemetryChannel="dev" never permit cleartext policy transport.
const isAllowedRemotePolicyUrl = (rawUrl: string): boolean => {
  try {
    return new URL(rawUrl).protocol === "https:";
  } catch {
    return false;
  }
};

export const makeRemotePolicySource = (options: RemotePolicySourceOptions) => {
  let cachedEtag: string | undefined;
  let cachedDocument: ManagedPolicyDocument | undefined;
  let hasValidatedCache = false;
  const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? Duration.seconds(30));

  // Until the endpoint has served a policy, an outage reads as no policy so the server still
  // starts; it keeps polling and applies the policy once the endpoint answers. Afterwards an
  // outage fails the read, and the reload keeps the policy it has.
  const unavailable = (reason: string, cause?: unknown) =>
    Effect.suspend(() =>
      hasValidatedCache
        ? Effect.fail(new ManagedPolicyFileError({ path: options.url, reason, cause }))
        : Effect.logWarning(
            "Remote managed policy is unavailable; running unmanaged until it answers.",
            {
              url: options.url,
              reason,
            },
          ).pipe(Effect.as<LoadedPolicySource>({ path: options.url, document: undefined })),
    );

  const read = Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    let req = HttpClientRequest.get(options.url).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    if (options.bearerToken) {
      req = HttpClientRequest.bearerToken(req, options.bearerToken);
    }
    if (hasValidatedCache && cachedEtag) {
      req = HttpClientRequest.setHeader(req, "if-none-match", cachedEtag);
    }
    const attempt = yield* client
      .execute(req)
      .pipe(Effect.timeoutOption(REMOTE_POLICY_TIMEOUT), Effect.result);
    if (Result.isFailure(attempt)) {
      return yield* unavailable(
        attempt.failure.message || "remote policy request failed",
        attempt.failure,
      );
    }
    if (Option.isNone(attempt.success)) {
      return yield* unavailable("remote policy request timed out");
    }
    const response = attempt.success.value;
    if (response.status === 304) {
      if (!hasValidatedCache || cachedDocument === undefined) {
        return yield* new ManagedPolicyFileError({
          path: options.url,
          reason: "HTTP 304 received without a previously validated policy",
        });
      }
      return { path: options.url, document: cachedDocument } satisfies LoadedPolicySource;
    }
    // The policy API answers 404 for an org that has no policy, which is the same as unmanaged.
    if (response.status === 404) {
      cachedEtag = undefined;
      cachedDocument = undefined;
      hasValidatedCache = false;
      return { path: options.url, document: undefined } satisfies LoadedPolicySource;
    }
    if (response.status >= 500) {
      return yield* unavailable(`HTTP ${response.status}`);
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
      return yield* unavailable("failed to read remote policy body", maybeText.failure);
    }
    if (Option.isNone(maybeText.success)) {
      return yield* unavailable("timed out reading remote policy body");
    }
    const decoded = decodeRemoteDocumentJsonExit(maybeText.success.value);
    if (Exit.isFailure(decoded)) {
      return yield* new ManagedPolicyFileError({
        path: options.url,
        reason: "response does not match ManagedPolicyDocument schema",
        cause: decoded.cause,
      });
    }
    cachedEtag = response.headers.etag ?? undefined;
    cachedDocument = decoded.value;
    hasValidatedCache = true;
    return { path: options.url, document: decoded.value } satisfies LoadedPolicySource;
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    // Refuse redirects so an HTTPS policy endpoint cannot redirect to cleartext HTTP.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );

  return PolicySource.of({
    read,
    watch: Stream.tick(pollInterval).pipe(Stream.drop(1), Stream.as(undefined)),
  });
};

const limitsSignature = (document: ManagedPolicyDocument | undefined): string =>
  JSON.stringify(document?.limits ?? null);

/** Build `ManagedPolicy` from any injected `PolicySource` layer with live reload support. */
export const layerFromSource = Layer.effect(
  ManagedPolicy,
  Effect.gen(function* () {
    const source = yield* PolicySource;
    const platform = yield* HostProcess.Platform;

    const loadSnapshot = source.read.pipe(
      Effect.flatMap(({ path, document }) =>
        snapshotFromDocument(path, document).pipe(
          Effect.provideService(HostProcess.Platform, platform),
        ),
      ),
    );

    const initial = yield* loadSnapshot;
    if (initial.summary !== undefined) {
      yield* Effect.logInfo("Managed policy applies.", {
        path: initial.path,
        organization: initial.summary.organization,
        lockedSettings: initial.summary.lockedSettings,
      });
    }

    let currentSnapshot = initial;
    let currentSignature = snapshotSignature(initial);
    const startupLimits = initial.document?.limits;
    const startupLimitsOnly: ManagedPolicyDocument | undefined =
      initial.document?.limits === undefined
        ? undefined
        : {
            schemaVersion: 1,
            organization: initial.document.organization,
            limits: initial.document.limits,
          };
    const startupLimitsSignature = limitsSignature(initial.document);
    let lastWarnedLimitsSignature = startupLimitsSignature;
    const changesPubSub = yield* PubSub.unbounded<ManagedPolicySnapshot>();

    // Limits (clients, connect, providers, worktreeLayoutCommands, telemetry) are wired at startup;
    // when limits change, keep startup limits pinned while still applying live settings/UI updates.
    const reload = source.read.pipe(
      Effect.flatMap(({ path, document }) => {
        const incomingLimitsSignature = limitsSignature(document);
        const limitsChanged = incomingLimitsSignature !== startupLimitsSignature;
        const warnIfNeeded =
          limitsChanged && incomingLimitsSignature !== lastWarnedLimitsSignature
            ? Effect.sync(() => {
                lastWarnedLimitsSignature = incomingLimitsSignature;
              }).pipe(
                Effect.andThen(
                  Effect.logWarning(
                    "Managed policy limits changed; restart T3 Code to apply updated limits (live settings and UI changes still apply).",
                    { path },
                  ),
                ),
              )
            : Effect.void;
        const effectiveDocument = !limitsChanged
          ? document
          : document === undefined
            ? startupLimitsOnly
            : (() => {
                const { limits: _ignored, ...rest } = document;
                return startupLimits === undefined ? rest : { ...rest, limits: startupLimits };
              })();
        return warnIfNeeded.pipe(
          Effect.andThen(
            snapshotFromDocument(path, effectiveDocument).pipe(
              Effect.provideService(HostProcess.Platform, platform),
            ),
          ),
          Effect.flatMap((next) => {
            const nextSignature = snapshotSignature(next);
            if (nextSignature === currentSignature) return Effect.succeed(currentSnapshot);
            currentSnapshot = next;
            currentSignature = nextSignature;
            return PubSub.publish(changesPubSub, next).pipe(Effect.as(next));
          }),
        );
      }),
    );

    // Live reload keeps the last valid policy on transient/validation failures instead of crashing.
    const reloadSafely = reload.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Managed policy reload failed; keeping previous policy.", error),
      ),
      Effect.ignore,
    );

    const watch: Effect.Effect<void, never, Scope.Scope> =
      source.watch === undefined
        ? Effect.void
        : source.watch.pipe(
            Stream.runForEach(() => reloadSafely),
            Effect.ignoreCause({ log: true }),
            Effect.forkScoped,
            Effect.asVoid,
          );

    return ManagedPolicy.of({
      get path() {
        return currentSnapshot.path;
      },
      get document() {
        return currentSnapshot.document;
      },
      get settings() {
        return currentSnapshot.settings;
      },
      get providers() {
        return currentSnapshot.providers;
      },
      get summary() {
        return currentSnapshot.summary;
      },
      current: Effect.sync(() => currentSnapshot),
      changes: Stream.fromPubSub(changesPubSub),
      subscribeChanges: PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
      reload,
      watch,
    });
  }),
);

const defaultPolicySourceLayer = Layer.effect(
  PolicySource,
  Effect.gen(function* () {
    const osSource = yield* makeOsPolicySource();
    const remoteUrl = yield* Config.option(Config.String("T3CODE_POLICY_URL")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isNone(remoteUrl) || remoteUrl.value.trim().length === 0) {
      return osSource;
    }
    // OS MDM/file policy always takes precedence over environment variables so users cannot
    // override an administrator-installed machine policy by setting T3CODE_POLICY_URL.
    const existingOs = yield* osSource.read;
    if (existingOs.document !== undefined) {
      yield* Effect.logWarning(
        "Ignoring T3CODE_POLICY_URL because an OS managed policy is installed.",
        { path: existingOs.path },
      );
      return osSource;
    }
    const url = remoteUrl.value.trim();
    if (!isAllowedRemotePolicyUrl(url)) {
      return yield* new ManagedPolicyFileError({
        path: url,
        reason: "remote policy URL must use https://",
      });
    }
    const token = yield* Config.option(Config.String("T3CODE_POLICY_TOKEN")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const pollSeconds = yield* Config.option(
      Config.Number("T3CODE_POLICY_POLL_INTERVAL_SECONDS"),
    ).pipe(Effect.orElseSucceed(() => Option.none<number>()));
    const validatedPollSeconds =
      Option.isSome(pollSeconds) && Number.isFinite(pollSeconds.value)
        ? Math.max(5, pollSeconds.value)
        : 30;
    return makeRemotePolicySource({
      url,
      bearerToken: Option.getOrUndefined(token),
      pollInterval: Duration.seconds(validatedPollSeconds),
    });
  }),
);

export const layer = layerFromSource.pipe(Layer.provide(defaultPolicySourceLayer));

/** A policy for tests; `undefined` means unmanaged. */
export const layerTest = (document?: ManagedPolicyDocument) =>
  Layer.effect(ManagedPolicy, fromDocument("/test/policy.json", document));
