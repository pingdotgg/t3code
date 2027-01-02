import {
  ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH,
  ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH,
  type AcpRegistryListSessionsResult,
  AcpRegistryOperationError,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildServerProvider,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  nonEmptyTrimmed,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  type ProviderProbeResult,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { DshSettings } from "../settings.ts";
import {
  buildDshAcpArgs,
  DSH_ACP_CANCEL_BEHAVIOR,
  DSH_BASELINE_MODEL_CAPABILITIES,
  DSH_DEFAULT_MODEL_SLUG,
  DSH_DRIVER_KIND,
  DSH_MIN_NODE_VERSION,
  DSH_SUPPORTED_RUNTIME_MODES,
  type DshDiscoveredCatalog,
  extractDshCatalogFromConfigOptions,
  isDshNodeVersionSupported,
  parseNodeVersion,
  withDshIsolatedProbePatch,
} from "./acpSupport.ts";

const VERSION_PROBE_TIMEOUT_MS = AUTH_PROBE_TIMEOUT_MS;
const MODEL_REFRESH_TIMEOUT_MS = 30_000;
const SESSION_LIST_TIMEOUT = Duration.seconds(60);

const DSH_PRESENTATION = {
  displayName: "DeepSeek Harness",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  supportedRuntimeModes: DSH_SUPPORTED_RUNTIME_MODES,
} as const;

const DSH_NATIVE_SESSIONS = {
  canList: true,
  canLoad: false,
  canResume: true,
  canDelete: false,
} as const;

const DSH_BASELINE_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "deepseek-official/deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    subProvider: "DeepSeek API",
    isCustom: false,
    capabilities: DSH_BASELINE_MODEL_CAPABILITIES,
  },
  {
    slug: "deepseek-official/deepseek-flash",
    name: "DeepSeek Flash",
    subProvider: "DeepSeek API",
    isCustom: false,
    capabilities: DSH_BASELINE_MODEL_CAPABILITIES,
  },
];

function parseDshCliVersion(output: string): string | null {
  return output.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
}

function dshModels(
  settings: Pick<DshSettings, "customModels">,
  catalog?: DshDiscoveredCatalog,
): ReadonlyArray<ServerProviderModel> {
  const discovered = catalog && catalog.models.length > 0 ? catalog.models : DSH_BASELINE_MODELS;
  const defaultCapabilities = discovered[0]?.capabilities ?? DSH_BASELINE_MODEL_CAPABILITIES;
  const defaultName = catalog?.currentModelSlug
    ? `Default (${catalog.currentModelSlug})`
    : "Default";
  return providerModelsFromSettings(
    [
      {
        slug: DSH_DEFAULT_MODEL_SLUG,
        name: defaultName,
        isCustom: false,
        isDefault: true,
        capabilities: defaultCapabilities,
      },
      ...discovered,
    ],
    settings.customModels,
    defaultCapabilities,
  );
}

function buildDshSnapshot(input: {
  readonly settings: DshSettings;
  readonly checkedAt: string;
  readonly probe: ProviderProbeResult;
  readonly catalog?: DshDiscoveredCatalog;
}): ServerProviderDraft {
  return {
    ...buildServerProvider({
      driver: DSH_DRIVER_KIND,
      presentation: DSH_PRESENTATION,
      enabled: input.settings.enabled,
      checkedAt: input.checkedAt,
      models: dshModels(input.settings, input.catalog),
      probe: input.probe,
    }),
    ...(input.catalog && input.catalog.subProviders.length > 0
      ? { subProviders: input.catalog.subProviders }
      : {}),
    supportsTextGeneration: false,
    nativeSessions: DSH_NATIVE_SESSIONS,
  };
}

export const buildInitialDshProviderSnapshot = Effect.fn("DshStatus.buildInitialSnapshot")(
  function* (settings: DshSettings): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return buildDshSnapshot({
      settings,
      checkedAt,
      probe: {
        installed: settings.enabled,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: settings.enabled
          ? "Checking DeepSeek Harness CLI availability..."
          : "DeepSeek Harness is disabled in AgentVela settings.",
      },
    });
  },
);

const runCommand = Effect.fn("DshStatus.runCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const resolved = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(resolved.command, resolved.args, {
      env: environment,
      shell: resolved.shell,
    }),
  );
});

const hasNonEmptyFile = Effect.fn("DshStatus.hasNonEmptyFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  return info !== null && info.type === "File" && Number(info.size) > 0;
});

const inspectPassiveAuth = Effect.fn("DshStatus.inspectPassiveAuth")(function* (
  environment: NodeJS.ProcessEnv,
  dshHome: string,
): Effect.fn.Return<
  {
    readonly auth: ServerProviderAuth;
    readonly status: "ready" | "warning";
    readonly message?: string;
  },
  never,
  FileSystem.FileSystem | Path.Path
> {
  if (nonEmptyTrimmed(environment.DEEPSEEK_API_KEY) !== undefined) {
    return { auth: { status: "authenticated", label: "DeepSeek API key" }, status: "ready" };
  }
  const path = yield* Path.Path;
  const candidateFiles = [
    path.join(dshHome, ".credentials.yaml"),
    path.join(dshHome, ".env"),
    path.join(dshHome, "cordis.patch.yml"),
    path.join(dshHome, "profiles", "acp", "cordis.patch.yml"),
  ];
  for (const candidate of candidateFiles) {
    if (yield* hasNonEmptyFile(candidate)) {
      return { auth: { status: "authenticated", label: "DSH home" }, status: "ready" };
    }
  }
  return {
    auth: { status: "unauthenticated" },
    status: "warning",
    message:
      "Configure an API key or set DSH home (for example ~/.dsh) to reuse an existing DeepSeek Harness sign-in.",
  };
});

const probeNodeRuntimeVersion = Effect.fn("DshStatus.probeNodeRuntimeVersion")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const result = yield* runCommand("node", ["-v"], environment).pipe(
    Effect.timeoutOption(DEFAULT_TIMEOUT_MS),
    Effect.result,
  );
  if (
    Result.isFailure(result) ||
    Option.isNone(result.success) ||
    result.success.value.code !== 0
  ) {
    return null;
  }
  return parseNodeVersion(result.success.value.stdout);
});

export const checkDshProviderStatus = Effect.fn("DshStatus.checkProviderStatus")(function* (input: {
  readonly settings: DshSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly dshHome: string;
  readonly catalog?: DshDiscoveredCatalog;
}): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const { settings, dshHome, catalog } = input;
  if (!settings.enabled) {
    return buildDshSnapshot({
      settings,
      checkedAt,
      ...(catalog === undefined ? {} : { catalog }),
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "DeepSeek Harness is disabled in AgentVela settings.",
      },
    });
  }

  const probeEnv = providerProbeEnvironment(input.environment);
  const binary = settings.binaryPath || "dsh";
  const timeoutMs = resolveProviderProbeTimeoutMs("dsh", VERSION_PROBE_TIMEOUT_MS, probeEnv);
  const versionRun = yield* runCommand(binary, ["--version"], probeEnv).pipe(
    Effect.timeoutOption(timeoutMs),
    Effect.result,
  );

  if (Result.isFailure(versionRun)) {
    const missing = isCommandMissingCause(versionRun.failure);
    return buildDshSnapshot({
      settings,
      checkedAt,
      ...(catalog === undefined ? {} : { catalog }),
      probe: {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? "DeepSeek Harness CLI (`dsh`) was not found. Install `@deepseek-ai/dsh` or set Binary path."
          : `Failed to execute DeepSeek Harness CLI: ${versionRun.failure.message}`,
      },
    });
  }

  if (Option.isNone(versionRun.success)) {
    return buildDshSnapshot({
      settings,
      checkedAt,
      ...(catalog === undefined ? {} : { catalog }),
      probe: {
        installed: true,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Timed out while checking DeepSeek Harness CLI (`dsh --version`).",
      },
    });
  }

  const versionOutput = versionRun.success.value;
  const version = parseCliVersionResult(versionOutput, parseDshCliVersion);
  const nodeVersion = yield* probeNodeRuntimeVersion(probeEnv);
  if (nodeVersion !== null && !isDshNodeVersionSupported(nodeVersion)) {
    return buildDshSnapshot({
      settings,
      checkedAt,
      ...(catalog === undefined ? {} : { catalog }),
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: `DeepSeek Harness requires Node.js ${DSH_MIN_NODE_VERSION} or newer (found v${nodeVersion}).`,
      },
    });
  }

  if (versionOutput.code !== 0) {
    const detail =
      nonEmptyTrimmed(versionOutput.stderr) ??
      nonEmptyTrimmed(versionOutput.stdout) ??
      `dsh --version exited with code ${versionOutput.code}.`;
    return buildDshSnapshot({
      settings,
      checkedAt,
      ...(catalog === undefined ? {} : { catalog }),
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: detail.slice(0, 512),
      },
    });
  }

  const authCheck = yield* inspectPassiveAuth(input.environment, dshHome);
  return buildDshSnapshot({
    settings,
    checkedAt,
    ...(catalog === undefined ? {} : { catalog }),
    probe: {
      installed: true,
      version,
      status: authCheck.status,
      auth: authCheck.auth,
      ...(authCheck.message ? { message: authCheck.message } : {}),
    },
  });
});

const isAcpRegistryOperationError = Schema.is(AcpRegistryOperationError);

export const probeDshModels = Effect.fn("DshStatus.probeModels")(function* (input: {
  readonly settings: Pick<DshSettings, "binaryPath" | "launchArgs">;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const probeEnv = {
    ...providerProbeEnvironment(input.environment),
    DSH_PERMISSION_MODE: "workspace-write",
  };
  const isolated = yield* withDshIsolatedProbePatch(buildDshAcpArgs(input.settings.launchArgs));
  const runtimeContext = yield* Layer.build(
    AcpSessionRuntime.layer({
      spawn: {
        command: input.settings.binaryPath || "dsh",
        args: isolated.args,
        cwd: isolated.cwd,
        env: probeEnv,
      },
      cwd: isolated.cwd,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "t3-code-dsh-probe", version: "0.0.0" },
      cancelBehavior: DSH_ACP_CANCEL_BEHAVIOR,
    }),
  );
  const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
    Effect.provide(runtimeContext),
  );
  const timeoutMs = resolveProviderProbeTimeoutMs("dsh", MODEL_REFRESH_TIMEOUT_MS, probeEnv);
  const started = yield* runtime.start().pipe(Effect.timeout(timeoutMs));
  return extractDshCatalogFromConfigOptions(started.sessionSetupResult.configOptions ?? []);
}, Effect.scoped);

const boundedString = (value: string | null | undefined, maxLength: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : undefined;
};

const nextPageCursor = (cursor: string | null | undefined) => {
  if (!cursor) return { nextCursor: null };
  return cursor.length > ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH
    ? { nextCursor: null, longNextCursor: cursor }
    : { nextCursor: cursor };
};

export const listDshSessions = Effect.fn("DshStatus.listSessions")(
  function* (input: {
    readonly settings: Pick<DshSettings, "binaryPath" | "launchArgs">;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly cursor?: string;
  }) {
    const runtimeContext = yield* Layer.build(
      AcpSessionRuntime.layer({
        spawn: {
          command: input.settings.binaryPath || "dsh",
          args: buildDshAcpArgs(input.settings.launchArgs),
          cwd: input.cwd,
          env: { ...input.environment, DSH_PERMISSION_MODE: "workspace-write" },
        },
        cwd: input.cwd,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "t3-code-dsh-session-manager", version: "0.0.0" },
        cancelBehavior: DSH_ACP_CANCEL_BEHAVIOR,
      }),
    );
    const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
      Effect.provide(runtimeContext),
    );
    const initialized = yield* runtime.initialize();
    const listed = yield* runtime.listSessions(input.cursor);
    // Cursors are opaque, so one that does not fit is rejected rather than altered or dropped.
    if ((listed.nextCursor?.length ?? 0) > ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH) {
      return yield* new AcpRegistryOperationError({
        reason: "probe_failed",
        message: "DeepSeek Harness returned a session page cursor that is too long.",
      });
    }
    const sessions = listed.sessions.flatMap((session) => {
      const sessionId = boundedString(session.sessionId, 1_024);
      const cwd = boundedString(session.cwd, 4_096);
      if (sessionId === undefined || cwd === undefined) return [];
      return [
        {
          sessionId,
          cwd,
          additionalDirectories: [],
          title: boundedString(session.title, 1_024) ?? null,
          updatedAt: boundedString(session.updatedAt, 128) ?? null,
          importedThreadId: null,
        },
      ];
    });
    // Uncapped: the driver's session pages split a large agent page into list results.
    const result: AcpRegistryListSessionsResult = {
      sessions,
      ...nextPageCursor(listed.nextCursor),
      canLoad: initialized.agentCapabilities?.loadSession === true,
      canResume: initialized.agentCapabilities?.sessionCapabilities?.resume != null,
      canDelete: initialized.agentCapabilities?.sessionCapabilities?.delete != null,
    };
    return result;
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: SESSION_LIST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "Timed out listing DeepSeek Harness sessions.",
            }),
          ),
      }),
      Effect.mapError((cause) =>
        isAcpRegistryOperationError(cause)
          ? cause
          : new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "Could not list DeepSeek Harness sessions.",
              cause,
            }),
      ),
    ),
);
