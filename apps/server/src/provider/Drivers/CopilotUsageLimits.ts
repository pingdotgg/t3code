// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";

import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const requireFromServer = NodeModule.createRequire(import.meta.url);
const QUOTA_TTL_MS = 5 * 60_000;
const REFRESH_COOLDOWN_MS = 15_000;

const quotaWindowLabels = {
  premium_interactions: "Copilot premium requests",
  chat: "Copilot chat requests",
  completions: "Copilot completions",
} as const;
const decodeQuota = Schema.decodeUnknownOption(
  Schema.Struct({
    isUnlimitedEntitlement: Schema.Boolean,
    entitlementRequests: Schema.Finite,
    remainingPercentage: Schema.Finite,
    resetDate: Schema.optional(Schema.String),
  }),
);

const decodeQuotaSnapshots = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Unknown),
);

export function copilotQuotaWindows(input: unknown) {
  const snapshots = decodeQuotaSnapshots(input);
  if (Option.isNone(snapshots)) return [];
  return Object.entries(quotaWindowLabels).flatMap(([key, label]) => {
    const quota = decodeQuota(snapshots.value[key]);
    if (
      Option.isNone(quota) ||
      quota.value.isUnlimitedEntitlement ||
      quota.value.entitlementRequests <= 0
    ) {
      return [];
    }
    const { remainingPercentage, resetDate } = quota.value;
    const resetsAt =
      resetDate === undefined
        ? undefined
        : DateTime.make(resetDate).pipe(Option.map(DateTime.formatIso), Option.getOrUndefined);
    return [
      {
        id: `copilot:${key}`,
        label,
        kind: "monthly" as const,
        usedPercent: clampPercent(100 - remainingPercentage),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      },
    ];
  });
}

function isCopilot(settings: AcpRegistrySettings): boolean {
  return settings.source === "local"
    ? /(?:^|[\\/])copilot(?:\.exe)?$/iu.test(settings.commandPath.trim()) &&
        settings.commandArgs.length === 1 &&
        settings.commandArgs[0] === "--acp"
    : settings.agentId.trim() === "github-copilot-cli";
}

const resolveSdkExecutable = Effect.fn("CopilotUsageLimits.resolveSdkExecutable")(function* (
  command: string,
  managedNpm: boolean,
) {
  if (!/\.(?:cmd|bat)$/iu.test(command)) return command;
  if (!managedNpm) return undefined;
  const path = yield* Path.Path;
  const files = yield* FileSystem.FileSystem;
  const arch = yield* HostProcess.Architecture;
  // npm's Windows shim needs a shell. Resolve the native binary its known Copilot loader uses.
  const loader = path.join(
    path.dirname(command),
    "node_modules",
    "@github",
    "copilot",
    "npm-loader.js",
  );
  if (!(yield* files.exists(loader))) return undefined;
  return yield* Effect.try(() =>
    NodeModule.createRequire(loader).resolve(`@github/copilot-win32-${arch}`),
  );
});

export const isLegacyCopilotProtocol = (cause: unknown) =>
  cause instanceof Error &&
  /^SDK protocol version mismatch: SDK supports versions \d+-\d+, but server reports version 3\./u.test(
    cause.message,
  );

type QuotaClient =
  | import("@microsoft/copilot-sdk").CopilotClient
  | import("@github/copilot-sdk").CopilotClient;

const readSdkQuota = Effect.fn("CopilotUsageLimits.readSdkQuota")(function* (
  makeClient: () => QuotaClient,
) {
  const client = yield* Effect.acquireRelease(Effect.try(makeClient), (client) =>
    Effect.tryPromise(() => client.forceStop()).pipe(Effect.ignore),
  );
  yield* Effect.tryPromise(() => client.start());
  const account = yield* Effect.tryPromise(() => client.getAuthStatus());
  if (!account.isAuthenticated) return;
  const { quotaSnapshots } = yield* Effect.tryPromise(() => client.rpc.account.getQuota({}));
  return { account, quotaSnapshots };
}, Effect.scoped);

const makeQuotaProbe = Effect.fn("CopilotUsageLimits.makeQuotaProbe")(function* (
  settings: AcpRegistrySettings,
  environment: NodeJS.ProcessEnv,
) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const cwd = (yield* ProviderHost.ProviderHost).paths.cwd;
  const files = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const arch = yield* HostProcess.Architecture;
  const digest = yield* Digest.Digest;
  const probeEnvironment = providerProbeEnvironment(environment);
  return Effect.gen(function* () {
    const { spawn, distribution } = yield* catalog.resolve(settings, cwd, probeEnvironment);
    if (spawn.args.length !== 1 || spawn.args[0] !== "--acp") return;
    const executable = yield* resolveSdkExecutable(
      spawn.command,
      distribution === "npx" && settings.commandPath.trim() === "",
    ).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(FileSystem.FileSystem, files),
      Effect.provideService(HostProcess.Architecture, arch),
    );
    if (executable === undefined) return;
    const options = {
      env: spawn.env ?? probeEnvironment,
      workingDirectory: spawn.cwd ?? cwd,
      logLevel: "none" as const,
    };
    // CLI distributions can advertise different protocols even at the same version.
    const quota = yield* readSdkQuota(() => {
      const sdk = requireFromServer(
        "@microsoft/copilot-sdk",
      ) as typeof import("@microsoft/copilot-sdk");
      return new sdk.CopilotClient({
        mode: "coding-agent",
        observability: { logLevel: options.logLevel },
        runtime: sdk.RuntimeConnection.forSpawnedStdio({
          path: executable,
          env: options.env,
          workingDirectory: options.workingDirectory,
        }),
      });
    }).pipe(
      Effect.catch((error) =>
        isLegacyCopilotProtocol(error.cause)
          ? readSdkQuota(() => {
              const sdk = requireFromServer(
                "@github/copilot-sdk",
              ) as typeof import("@github/copilot-sdk");
              return new sdk.CopilotClient({
                ...options,
                connection: sdk.RuntimeConnection.forStdio({ path: executable }),
              });
            })
          : Effect.fail(error),
      ),
    );
    if (!quota) return;
    const { account, quotaSnapshots } = quota;
    const windows = copilotQuotaWindows(quotaSnapshots);
    if (windows.length === 0) return;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const credentialFingerprint =
      account.login && account.host
        ? yield* digest
            .digest(
              Digest.sha256,
              new TextEncoder().encode(
                `github-copilot\0${account.host.toLowerCase()}\0${account.login.toLowerCase()}`,
              ),
            )
            .pipe(Effect.map((bytes) => Buffer.from(bytes).toString("hex")))
        : undefined;
    return {
      ...makeUsageLimits({ windows, checkedAt }),
      ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
    };
  }).pipe(
    Effect.timeout("6 seconds"),
    Effect.scoped,
    Effect.catch(() =>
      DateTime.now.pipe(
        Effect.map((now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
          }),
        ),
      ),
    ),
  );
});

const canShowQuota = (provider: ServerProvider) =>
  provider.enabled &&
  provider.installed &&
  provider.auth.status !== "unauthenticated" &&
  isProviderAvailable(provider);

export const attachCopilotUsageLimits = Effect.fn("CopilotUsageLimits.attach")(function* <
  Instance extends Pick<ProviderInstance, "snapshot" | "auth" | "acpSessionManagement">,
>(
  instance: Instance,
  probe: Effect.Effect<ServerProvider["usageLimits"]>,
  shouldAutoRefresh?: Effect.Effect<boolean>,
) {
  const { snapshot } = instance;
  const state = yield* Ref.make<
    | {
        readonly lastAttempt: number;
        readonly limits: ServerProvider["usageLimits"];
      }
    | undefined
  >(undefined);
  const changes = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
  const gate = yield* Semaphore.make(1);
  const clear = Ref.getAndSet(state, undefined).pipe(
    Effect.flatMap((previous) =>
      previous?.limits === undefined ? Effect.void : PubSub.publish(changes, undefined),
    ),
    Effect.asVoid,
  );
  const withQuota = (provider: ServerProvider) =>
    Ref.get(state).pipe(
      Effect.map((current) =>
        canShowQuota(provider) && current?.limits !== undefined
          ? { ...provider, usageLimits: current.limits }
          : provider,
      ),
    );
  const getSnapshot = snapshot.getSnapshot.pipe(Effect.flatMap(withQuota));
  const refreshQuota = Effect.fn("CopilotUsageLimits.refresh")(
    function* (manual: boolean) {
      const provider = yield* snapshot.getSnapshot;
      if (!canShowQuota(provider)) return yield* clear;
      const previous = yield* Ref.get(state);
      if (provider.nativeSessions === undefined && (!manual || previous === undefined)) return;
      const now = yield* Clock.currentTimeMillis;
      if (
        previous !== undefined &&
        now - previous.lastAttempt < (manual ? REFRESH_COOLDOWN_MS : QUOTA_TTL_MS)
      )
        return;
      const limits = yield* probe;
      if (!(yield* snapshot.getSnapshot.pipe(Effect.map(canShowQuota)))) return yield* clear;
      yield* Ref.set(state, { lastAttempt: now, limits });
      if (limits !== undefined || previous?.limits !== undefined)
        yield* PubSub.publish(changes, undefined);
    },
    (effect) => gate.withPermit(effect),
  );

  const suspendQuota = <A, E>(action: Effect.Effect<A, E>) =>
    gate.withPermit(clear.pipe(Effect.andThen(action)));
  yield* Stream.merge(snapshot.streamChanges, Stream.fromEffect(snapshot.getSnapshot)).pipe(
    Stream.runForEach((provider) =>
      !canShowQuota(provider) || provider.nativeSessions !== undefined
        ? refreshQuota(false)
        : Effect.void,
    ),
    Effect.forkScoped,
  );
  if (shouldAutoRefresh) {
    yield* Effect.forever(
      Effect.sleep(QUOTA_TTL_MS).pipe(
        Effect.andThen(shouldAutoRefresh),
        Effect.flatMap((enabled) => (enabled ? refreshQuota(false) : Effect.void)),
      ),
    ).pipe(Effect.forkScoped);
  }
  const { auth, acpSessionManagement } = instance;
  return {
    ...instance,
    ...(auth === undefined
      ? {}
      : {
          auth: {
            ...auth,
            logout: (...args: Parameters<typeof auth.logout>) => suspendQuota(auth.logout(...args)),
            invalidate: suspendQuota(auth.invalidate ?? Effect.void),
          },
        }),
    ...(acpSessionManagement === undefined
      ? {}
      : {
          acpSessionManagement: {
            ...acpSessionManagement,
            logout: (cwd: string) => suspendQuota(acpSessionManagement.logout(cwd)),
          },
        }),
    snapshot: {
      ...snapshot,
      getSnapshot,
      refresh: snapshot.refresh.pipe(
        Effect.andThen(refreshQuota(true)),
        Effect.andThen(getSnapshot),
      ),
      refreshUsage: refreshQuota(true),
      streamChanges: Stream.merge(
        snapshot.streamChanges.pipe(Stream.mapEffect(withQuota)),
        Stream.fromPubSub(changes).pipe(Stream.mapEffect(() => getSnapshot)),
      ),
    },
  };
});

export const AcpRegistryWithCopilotUsageDriver = {
  ...AcpRegistryDriver,
  create: Effect.fn("AcpRegistryWithCopilotUsageDriver.create")(function* (
    input: Parameters<typeof AcpRegistryDriver.create>[0],
  ) {
    const instance = yield* AcpRegistryDriver.create(input);
    if (!input.enabled || !isCopilot(input.config)) return instance;
    const environment = yield* mergeProviderInstanceEnvironment(
      input.environment,
      yield* HostProcess.Environment,
    );
    const probe = yield* makeQuotaProbe(input.config, environment);
    const host = yield* ProviderHost.ProviderHost;
    const shouldAutoRefresh = host.settings.get.pipe(
      Effect.map((settings) =>
        Duration.isPositive(
          resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
        ),
      ),
      Effect.orElseSucceed(() => false),
      Effect.flatMap((enabled) =>
        enabled ? host.shouldRunBackgroundWork({ type: "provider-status" }) : Effect.succeed(false),
      ),
    );
    return yield* attachCopilotUsageLimits(instance, probe, shouldAutoRefresh);
  }),
} satisfies typeof AcpRegistryDriver;
