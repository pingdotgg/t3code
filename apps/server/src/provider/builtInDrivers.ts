import {
  AntigravitySettings,
  CodexSettings,
  ProviderDriverKind,
  TextGenerationError,
} from "@t3tools/contracts";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import type { AcpRegistryDriverEnv } from "@t3tools/provider-acp-registry/server";
import type { CursorDriverEnv } from "@t3tools/provider-cursor/server";
import type * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import type * as CursorSdk from "@t3tools/provider-cursor/server/CursorSdk";
import { CursorSettings } from "@t3tools/provider-cursor/settings";
import type { FxDriverEnv } from "@t3tools/provider-fx/server";
import { FxSettings } from "@t3tools/provider-fx/settings";
import type { KiroDriverEnv } from "@t3tools/provider-kiro/server";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import type { MuseDriverEnv } from "@t3tools/provider-muse/server";
import { MuseSettings } from "@t3tools/provider-muse/settings";
import type { OpenCodeDriverEnv } from "@t3tools/provider-opencode/server";
import type * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import { OpenCodeSettings } from "@t3tools/provider-opencode/settings";
import type { PiDriverEnv } from "@t3tools/provider-pi/server";
import { PiSettings } from "@t3tools/provider-pi/settings";
import {
  defaultProviderContinuationIdentity,
  type AnyProviderDriver,
  type ProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderDriverCreateInput,
  type ProviderDriverMetadata,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { resolveManagedCodexHomeLayout } from "./CodexManagedHome.ts";
import type { AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import type { CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { codexContinuationIdentity, resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import { ProviderDriverError } from "./Errors.ts";
import * as LazyProviderRuntimes from "./LazyProviderRuntimes.ts";

const makeDisabledProviderInstance = Effect.fn("BuiltInDrivers.makeDisabledProviderInstance")(
  function* (input: {
    readonly driverKind: ProviderDriverKind;
    readonly metadata: ProviderDriverMetadata;
    readonly disabledMessage: string;
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationIdentity?: ProviderContinuationIdentity;
  }): Effect.fn.Return<ProviderInstance> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const continuationIdentity =
      input.continuationIdentity ??
      defaultProviderContinuationIdentity({
        driverKind: input.driverKind,
        instanceId: input.instanceId,
      });
    const disabledSnapshot = withInstanceIdentity({
      instanceId: input.instanceId,
      driverKind: input.driverKind,
      displayName: input.displayName,
      accentColor: input.accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    })(
      buildServerProvider({
        presentation: { displayName: input.metadata.displayName },
        enabled: false,
        checkedAt,
        models: [],
        skills: [],
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: input.disabledMessage,
        },
      }),
    );
    const maintenanceCapabilities = makeManualOnlyProviderMaintenanceCapabilities({
      provider: input.driverKind,
      packageName: null,
    });
    const snapshot: ManagedServerProvider = {
      resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
      getSnapshot: Effect.succeed(disabledSnapshot),
      refresh: Effect.succeed(disabledSnapshot),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    };
    const disabledAdapterError = new ProviderAdapter.ProviderAdapterCapabilitiesError({
      driver: input.driverKind,
      cause: new Error(input.disabledMessage),
    });
    const orchestrationAdapter = ProviderAdapter.ProviderAdapterV2.of({
      instanceId: input.instanceId,
      driver: input.driverKind,
      getCapabilities: Effect.fn("ProviderAdapter.ProviderAdapterV2.getCapabilities")(() =>
        Effect.fail(disabledAdapterError),
      ),
      planSelectionTransition: Effect.fn(
        "ProviderAdapter.ProviderAdapterV2.planSelectionTransition",
      )(() => Effect.fail(disabledAdapterError)),
      openSession: Effect.fn("ProviderAdapter.ProviderAdapterV2.openSession")((sessionInput) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: input.driverKind,
            providerSessionId: sessionInput.providerSessionId,
            cause: new Error(input.disabledMessage),
          }),
        ),
      ),
    });
    const failTextGeneration = (operation: string) =>
      Effect.fail(new TextGenerationError({ operation, detail: input.disabledMessage }));
    const textGeneration: ProviderTextGeneration = {
      generateTranscriptionPostProcessing: () =>
        failTextGeneration("generateTranscriptionPostProcessing"),
      generateCommitMessage: () => failTextGeneration("generateCommitMessage"),
      generatePrContent: () => failTextGeneration("generatePrContent"),
      generateBranchName: () => failTextGeneration("generateBranchName"),
      generateThreadTitle: () => failTextGeneration("generateThreadTitle"),
      generateReviewGuide: () => failTextGeneration("generateReviewGuide"),
    };
    return {
      instanceId: input.instanceId,
      driverKind: input.driverKind,
      continuationIdentity,
      displayName: input.displayName,
      accentColor: input.accentColor,
      enabled: false,
      snapshot,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  },
);

interface LazyProviderDriverSpec<Config, InnerR, DisabledR = never> {
  readonly driverKind: ProviderDriverKind;
  readonly metadata: ProviderDriverMetadata;
  readonly configSchema: Schema.Codec<Config, unknown>;
  readonly defaultConfig: () => Config;
  readonly disabledMessage: string;
  readonly load: () => Promise<ProviderDriver<Config, InnerR, any>>;
  readonly resolveDisabledContinuationIdentity?: (
    input: ProviderDriverCreateInput<Config>,
  ) => Effect.Effect<ProviderContinuationIdentity, never, DisabledR>;
}

function makeLazyProviderDriverWithRuntime<Config, InnerR, OuterR>(
  spec: LazyProviderDriverSpec<Config, InnerR, OuterR> & {
    readonly provideRuntime: (
      effect: Effect.Effect<ProviderInstance, ProviderDriverError, InnerR | Scope.Scope>,
      instanceId: ProviderInstance["instanceId"],
    ) => Effect.Effect<ProviderInstance, ProviderDriverError, OuterR | Scope.Scope>;
  },
): ProviderDriver<Config, OuterR> {
  let cachedPromise: Promise<ProviderDriver<Config, InnerR, any>> | undefined;
  const loadDriver = () =>
    (cachedPromise ??= spec.load().catch((error) => {
      cachedPromise = undefined;
      throw error;
    }));
  return {
    driverKind: spec.driverKind,
    metadata: spec.metadata,
    configSchema: spec.configSchema,
    defaultConfig: spec.defaultConfig,
    create: Effect.fn(`${spec.driverKind}Driver.create`)(function* (input) {
      if (!input.enabled) {
        const continuationIdentity =
          spec.resolveDisabledContinuationIdentity !== undefined
            ? yield* spec.resolveDisabledContinuationIdentity(input)
            : undefined;
        return yield* makeDisabledProviderInstance({
          driverKind: spec.driverKind,
          metadata: spec.metadata,
          disabledMessage: spec.disabledMessage,
          instanceId: input.instanceId,
          displayName: input.displayName,
          accentColor: input.accentColor,
          ...(continuationIdentity !== undefined ? { continuationIdentity } : {}),
        });
      }
      const driver = yield* Effect.tryPromise({
        try: loadDriver,
        catch: (cause) =>
          new ProviderDriverError({
            driver: spec.driverKind,
            instanceId: input.instanceId,
            detail: `Failed to load ${spec.metadata.displayName} driver.`,
            cause,
          }),
      });
      return yield* spec.provideRuntime(driver.create(input), input.instanceId);
    }),
  };
}

function makeLazyProviderDriver<Config, R>(
  spec: LazyProviderDriverSpec<Config, R, R>,
): ProviderDriver<Config, R> {
  return makeLazyProviderDriverWithRuntime<Config, R, R>({
    ...spec,
    provideRuntime: Function.identity,
  });
}

const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const decodeFxSettings = Schema.decodeSync(FxSettings);
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);
const decodeAntigravitySettings = Schema.decodeSync(AntigravitySettings);
const decodeKiroSettings = Schema.decodeSync(KiroSettings);
const decodePiSettings = Schema.decodeSync(PiSettings);
const decodeMuseSettings = Schema.decodeSync(MuseSettings);
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);

export const LazyCodexDriver = makeLazyProviderDriver<CodexSettings, CodexDriverEnv>({
  driverKind: ProviderDriverKind.make("codex"),
  metadata: { displayName: "Codex", supportsMultipleInstances: true },
  configSchema: CodexSettings,
  defaultConfig: () => decodeCodexSettings({}),
  disabledMessage: "Codex is disabled in T3 Code settings.",
  load: () => import("./Drivers/CodexDriver.ts").then((mod) => mod.CodexDriver),
  resolveDisabledContinuationIdentity: Effect.fn("CodexDriver.resolveDisabledContinuationIdentity")(
    function* (input) {
      if (input.config.setupMode === "managed") {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const layout = yield* resolveManagedCodexHomeLayout(
          serverConfig.stateDir,
          input.instanceId,
          input.config,
        );
        return codexContinuationIdentity(layout);
      }
      const processEnv = yield* mergeProviderInstanceEnvironment(
        input.environment,
        yield* HostProcess.Environment,
      );
      const environmentHome = processEnv.CODEX_HOME;
      const homeConfig =
        !input.config.homePath.trim() && environmentHome?.trim()
          ? { ...input.config, homePath: environmentHome }
          : input.config;
      return codexContinuationIdentity(yield* resolveCodexHomeLayout(homeConfig));
    },
  ),
});

type LazyCursorDriverEnv =
  | Exclude<CursorDriverEnv, CursorSdk.CursorSdk | CursorAgentSdk.CursorAgentSdkRunner>
  | LazyProviderRuntimes.LazyProviderRuntimes;

export const LazyCursorDriver = makeLazyProviderDriverWithRuntime<
  CursorSettings,
  CursorDriverEnv,
  LazyCursorDriverEnv
>({
  driverKind: ProviderDriverKind.make("cursor"),
  metadata: { displayName: "Grok Build", supportsMultipleInstances: true },
  configSchema: CursorSettings,
  defaultConfig: () => decodeCursorSettings({}),
  disabledMessage: "Grok Build is disabled in T3 Code settings.",
  load: () => import("@t3tools/provider-cursor/server").then((mod) => mod.CursorDriver),
  provideRuntime: Effect.fn("CursorDriver.provideRuntime")(function* (effect, instanceId) {
    const runtimes = yield* LazyProviderRuntimes.LazyProviderRuntimes;
    const [sdkTag, sdkService, runnerTag, runnerService] = yield* runtimes.getCursorSupport.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ProviderDriverKind.make("cursor"),
            instanceId,
            detail: "Failed to initialize Grok Build runtime.",
            cause,
          }),
      ),
    );
    return yield* effect.pipe(
      Effect.provideService(sdkTag, sdkService),
      Effect.provideService(runnerTag, runnerService),
    );
  }),
});

const LazyFxDriver = makeLazyProviderDriver<FxSettings, FxDriverEnv>({
  driverKind: ProviderDriverKind.make("fx"),
  metadata: { displayName: "fx", supportsMultipleInstances: true },
  configSchema: FxSettings,
  defaultConfig: () => decodeFxSettings({}),
  disabledMessage: "fx is disabled in T3 Code settings.",
  load: () => import("@t3tools/provider-fx/server").then((mod) => mod.FxDriver),
});

type LazyOpenCodeDriverEnv =
  | Exclude<OpenCodeDriverEnv, OpenCodeRuntime.OpenCodeRuntime>
  | LazyProviderRuntimes.LazyProviderRuntimes;

export const LazyOpenCodeDriver = makeLazyProviderDriverWithRuntime<
  OpenCodeSettings,
  OpenCodeDriverEnv,
  LazyOpenCodeDriverEnv
>({
  driverKind: ProviderDriverKind.make("opencode"),
  metadata: { displayName: "OpenCode", supportsMultipleInstances: true },
  configSchema: OpenCodeSettings,
  defaultConfig: () => decodeOpenCodeSettings({}),
  disabledMessage: "OpenCode is disabled in T3 Code settings.",
  load: () => import("@t3tools/provider-opencode/server").then((mod) => mod.OpenCodeDriver),
  provideRuntime: Effect.fn("OpenCodeDriver.provideRuntime")(function* (effect, instanceId) {
    const runtimes = yield* LazyProviderRuntimes.LazyProviderRuntimes;
    const [tag, service] = yield* runtimes.getOpenCodeRuntime.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ProviderDriverKind.make("opencode"),
            instanceId,
            detail: "Failed to initialize OpenCode runtime.",
            cause,
          }),
      ),
    );
    return yield* Effect.provideService(effect, tag, service);
  }),
});

export const LazyAntigravityDriver = makeLazyProviderDriver<
  AntigravitySettings,
  AntigravityDriverEnv
>({
  driverKind: ProviderDriverKind.make("antigravity"),
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeAntigravitySettings({}),
  disabledMessage: "Antigravity is disabled in T3 Code settings.",
  load: () => import("./Drivers/AntigravityDriver.ts").then((mod) => mod.AntigravityDriver),
});

const LazyKiroDriver = makeLazyProviderDriver<KiroSettings, KiroDriverEnv>({
  driverKind: ProviderDriverKind.make("kiro"),
  metadata: { displayName: "Kiro", supportsMultipleInstances: true },
  configSchema: KiroSettings,
  defaultConfig: () => decodeKiroSettings({}),
  disabledMessage: "Kiro is disabled in T3 Code settings.",
  load: () => import("@t3tools/provider-kiro/server").then((mod) => mod.KiroDriver),
});

export const LazyPiDriver = makeLazyProviderDriver<PiSettings, PiDriverEnv>({
  driverKind: ProviderDriverKind.make("pi"),
  metadata: { displayName: "Pi", supportsMultipleInstances: true },
  configSchema: PiSettings,
  defaultConfig: () => decodePiSettings({}),
  disabledMessage: "Pi is disabled in T3 Code settings.",
  load: () => import("@t3tools/provider-pi/server").then((mod) => mod.PiDriver),
});

export const LazyMuseDriver = makeLazyProviderDriver<MuseSettings, MuseDriverEnv>({
  driverKind: ProviderDriverKind.make("muse"),
  metadata: { displayName: "Muse Code", supportsMultipleInstances: true },
  configSchema: MuseSettings,
  defaultConfig: () => decodeMuseSettings({}),
  disabledMessage: "Muse Code is disabled in T3 Code settings.",
  load: () => import("@t3tools/provider-muse/server").then((mod) => mod.MuseDriver),
});

const LazyAcpRegistryDriver = makeLazyProviderDriver<AcpRegistrySettings, AcpRegistryDriverEnv>({
  driverKind: ProviderDriverKind.make("acpRegistry"),
  metadata: {
    displayName: "ACP Registry",
    snapshotOmitsDisplayName: true,
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: AcpRegistrySettings,
  defaultConfig: () => decodeAcpRegistrySettings({}),
  disabledMessage: "ACP Registry is disabled in T3 Code settings.",
  load: () => import("@t3tools/provider-acp-registry/server").then((mod) => mod.AcpRegistryDriver),
});

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | LazyCursorDriverEnv
  | FxDriverEnv
  | KiroDriverEnv
  | LazyOpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  LazyCodexDriver,
  ClaudeDriver,
  LazyCursorDriver,
  LazyFxDriver,
  LazyOpenCodeDriver,
  LazyAntigravityDriver,
  LazyKiroDriver,
  LazyPiDriver,
  LazyMuseDriver,
  LazyAcpRegistryDriver,
];
