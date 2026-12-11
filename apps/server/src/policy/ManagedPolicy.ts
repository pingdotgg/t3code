/**
 * ManagedPolicy - administrator policy from a swappable `PolicySource` (OS MDM/file or remote URL).
 * Startup is fail-closed; live reloads keep the last valid policy on transient/validation errors.
 */
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";

import {
  ManagedPolicyDocument,
  type ManagedPolicyLimits,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { validateManagedClientSettings } from "@t3tools/shared/managedPolicySettings";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ManagedPolicyFileError,
  managedPolicyPath,
  layerWindowsRegistry,
  readManagedPolicy,
  readManagedPolicyFile,
} from "@t3tools/shared/managedPolicyFile";

import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET } from "../cloud/config.ts";
import { telemetryChannel } from "../config.ts";
import * as ManagedLimits from "./managedLimits.ts";
import * as ManagedProviders from "./managedProviders.ts";
import * as ManagedSettings from "./managedSettings.ts";
import {
  isAllowedRemotePolicyUrl,
  makeRemotePolicySource as makeRemotePolicySourceService,
  type RemotePolicySourceOptions,
} from "./RemotePolicySource.ts";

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
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const snapshotSignature = (snapshot: ManagedPolicySnapshot): string =>
  encodeUnknownJson({ path: snapshot.path, document: snapshot.document ?? null });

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
  // Remote HTTPS policy overlays may inject server-owned MCP credentials (redacted on client reads).
  const settings = ManagedSettings.makeManagedSettings(document.settings ?? {}, maxRuntimeMode, {
    allowOverlayCredentials: isAllowedRemotePolicyUrl(path),
  });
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
  return {
    path,
    document,
    settings: settings.settings,
    providers: providers?.providers ?? ManagedProviders.unmanagedProviders,
    summary: {
      organization: document.organization,
      ...(document.supportUrl === undefined ? {} : { supportUrl: document.supportUrl }),
      lockedSettings: settings.settings.lockedPaths,
      ...(document.clientSettings === undefined || Object.keys(document.clientSettings).length === 0
        ? {}
        : { clientSettings: document.clientSettings }),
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

export const makeRemotePolicySource = (options: RemotePolicySourceOptions) =>
  makeRemotePolicySourceService(options).pipe(Effect.map((source) => PolicySource.of(source)));

/** Build `ManagedPolicy` from any injected `PolicySource` layer with live reload support. */
export const layerFromSource = Layer.effect(
  ManagedPolicy,
  Effect.gen(function* () {
    const source = yield* PolicySource;
    const platform = yield* HostProcess.Platform;

    const initialRead = yield* source.read;
    const initial = yield* snapshotFromDocument(initialRead.path, initialRead.document).pipe(
      Effect.provideService(HostProcess.Platform, platform),
    );
    if (initial.summary !== undefined) {
      yield* Effect.logInfo("Managed policy applies.", {
        path: initial.path,
        organization: initial.summary.organization,
        lockedSettings: initial.summary.lockedSettings,
      });
    }

    let currentSnapshot = initial;
    let currentSignature = snapshotSignature(initial);
    // Boot-only limit keys are wired into HTTP/WS/service layers at startup and require a restart
    // to change; `providers` (AI Gateway pins, allowedDrivers) and `maxRuntimeMode` reload live.
    const BOOT_ONLY_LIMIT_KEYS = [
      "clients",
      "connect",
      "telemetry",
      "updates",
      "previewTunnel",
      "worktreeLayoutCommands",
      "webhookTasks",
      "browserCookieImport",
    ] as const satisfies ReadonlyArray<keyof ManagedPolicyLimits>;
    const extractBootOnlyLimits = (
      limits: ManagedPolicyLimits | undefined,
    ): Partial<ManagedPolicyLimits> => {
      if (limits === undefined) return {};
      const out: Record<string, unknown> = {};
      for (const key of BOOT_ONLY_LIMIT_KEYS) {
        if (limits[key] !== undefined) out[key] = limits[key];
      }
      return out as Partial<ManagedPolicyLimits>;
    };
    // Boot-only limits stay strictly tied to what startup actually enforced so we never advertise
    // a late-arriving startup-only restriction (like `telemetry: false`) while services still run unmanaged.
    const startupBootOnlyLimits = extractBootOnlyLimits(initial.document?.limits);
    const startupLimitsOnly: ManagedPolicyDocument | undefined =
      Object.keys(startupBootOnlyLimits).length > 0
        ? {
            schemaVersion: 1,
            organization: initial.document!.organization,
            limits: startupBootOnlyLimits as ManagedPolicyLimits,
          }
        : undefined;
    const startupBootLimitsSignature = encodeUnknownJson(startupBootOnlyLimits);
    let lastWarnedBootLimitsSignature = startupBootLimitsSignature;
    const reloadLock = yield* Semaphore.make(1);
    const changesPubSub = yield* PubSub.unbounded<ManagedPolicySnapshot>();

    const withStartupBootOnlyLimits = (document: ManagedPolicyDocument | undefined) => {
      if (document === undefined) return startupLimitsOnly;
      const liveLimits: Record<string, unknown> = { ...startupBootOnlyLimits };
      if (document.limits?.providers !== undefined) {
        liveLimits.providers = document.limits.providers;
      }
      if (document.limits?.maxRuntimeMode !== undefined) {
        liveLimits.maxRuntimeMode = document.limits.maxRuntimeMode;
      }
      const { limits: _ignored, ...rest } = document;
      return Object.keys(liveLimits).length === 0
        ? rest
        : { ...rest, limits: liveLimits as ManagedPolicyLimits };
    };
    const reload = reloadLock.withPermits(1)(
      Effect.gen(function* () {
        const { path, document } = yield* source.read;
        const incomingBootOnlyLimits = extractBootOnlyLimits(document?.limits);
        const incomingBootLimitsSignature = encodeUnknownJson(incomingBootOnlyLimits);
        const bootLimitsChanged = incomingBootLimitsSignature !== startupBootLimitsSignature;
        if (bootLimitsChanged && incomingBootLimitsSignature !== lastWarnedBootLimitsSignature) {
          lastWarnedBootLimitsSignature = incomingBootLimitsSignature;
          yield* Effect.logWarning(
            "Managed policy startup-only limits changed; restart T3 Code to apply them (settings, UI, providers, and maxRuntimeMode still apply live).",
            { path },
          );
        }
        const next = yield* snapshotFromDocument(path, withStartupBootOnlyLimits(document)).pipe(
          Effect.provideService(HostProcess.Platform, platform),
        );
        const nextSignature = snapshotSignature(next);
        if (nextSignature === currentSignature) return currentSnapshot;
        currentSnapshot = next;
        currentSignature = nextSignature;
        yield* PubSub.publish(changesPubSub, next);
        return next;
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
    const explicitUrl = (yield* Config.String("T3CODE_POLICY_URL").pipe(
      Effect.orElseSucceed(() => ""),
    )).trim();
    const relayPolicyFlag = (yield* Config.String("T3CODE_RELAY_POLICY").pipe(
      Effect.orElseSucceed(() => ""),
    )).trim();
    const relayUrl = (yield* Config.String("T3CODE_RELAY_URL").pipe(
      Effect.orElseSucceed(() => ""),
    )).trim();
    const useRelayPolicy = explicitUrl === "" && relayPolicyFlag === "1" && relayUrl !== "";
    const url = useRelayPolicy ? new URL("/v1/host/policy", relayUrl).href : explicitUrl;
    if (url === "") return osSource;
    // OS MDM/file policy always takes precedence over environment variables so users cannot
    // override an administrator-installed machine policy by setting T3CODE_POLICY_URL.
    const existingOs = yield* osSource.read;
    if (existingOs.document !== undefined) {
      yield* Effect.logWarning(
        "Ignoring remote policy configuration because an OS managed policy is installed.",
        { path: existingOs.path },
      );
      return osSource;
    }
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
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const homeDir = (yield* Config.String("T3CODE_HOME").pipe(
      Effect.orElseSucceed(() => ""),
    )).trim();
    const secretsDir = pathService.join(
      homeDir || pathService.join(NodeOS.homedir(), ".t3"),
      "userdata",
      "secrets",
    );
    const cachePath = pathService.join(secretsDir, "managed-policy-cache.json");
    const credentialPath = pathService.join(
      secretsDir,
      `${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
    );
    return yield* makeRemotePolicySource({
      url,
      bearerToken: useRelayPolicy ? undefined : Option.getOrUndefined(token),
      resolveHeaders: useRelayPolicy
        ? () =>
            fs.readFileString(credentialPath).pipe(
              Effect.map((raw) => {
                const credential = raw.trim();
                return credential.length > 0 ? { authorization: `Bearer ${credential}` } : null;
              }),
              Effect.orElseSucceed(() => null),
            )
        : undefined,
      pollInterval: Duration.seconds(validatedPollSeconds),
      cachePath,
    });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

export const layer = layerFromSource.pipe(Layer.provide(defaultPolicySourceLayer));

/** A policy for tests; `undefined` means unmanaged. */
export const layerTest = (document?: ManagedPolicyDocument) =>
  Layer.effect(ManagedPolicy, fromDocument("/test/policy.json", document));
