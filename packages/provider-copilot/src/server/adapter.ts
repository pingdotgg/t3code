import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { ProviderDriverKind, type ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { acpPermissionDisposition, unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
import {
  copilotClientCapabilitiesMeta,
  extractCopilotSubagentUpdate,
  isCopilotLostSessionError,
  makeCopilotSubagentRouting,
} from "@t3tools/provider-acp-registry/server/copilotAcp";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";

import { GitHubCopilotSettings } from "../settings.ts";
import { copilotLaunchCommand, makeCopilotSdkClient } from "./copilotSdkClient.ts";
import {
  COPILOT_META_KEY,
  copilotSdkApprovalPresentation,
  copilotSdkCarriesSystemInstructions,
  copilotSdkClosesAssistantMessage,
  copilotSdkForkFromTurn,
  copilotSdkMcpAppDocument,
  copilotSdkMcpSignInServer,
  copilotSdkProposedPlan,
  copilotSkillCommandNames,
  copilotSkillCommandText,
  copilotSlashCommand,
  t3OwnedCopilotCommand,
} from "./copilotSdkEvents.ts";
import {
  compactCopilotSdkSession,
  copilotSdkMcpAppControls,
  copilotSdkSteering,
  isCopilotSdkDisconnected,
  makeCopilotSdkRuntime,
  type CopilotSdkRuntimeOptions,
  rollbackCopilotSdkSession,
  stopCopilotSdkTask,
} from "./copilotSdkRuntime.ts";
import { makeCopilotMcpSignIn } from "./mcpSignIn.ts";

export const GITHUB_COPILOT_PROVIDER = ProviderDriverKind.make("githubCopilot");

const DEFAULT_SETTINGS = Schema.decodeSync(GitHubCopilotSettings)({});
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);

const GitHubCopilotProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: { ...AcpProviderCapabilitiesV2.sessions, supportsModelSwitchInSession: true },
  planning: { ...AcpProviderCapabilitiesV2.planning, emitsProposedPlan: true },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
  tools: { ...AcpProviderCapabilitiesV2.tools, supportsMcpTools: true },
  // An interrupt ends the main turn's running tool but leaves its background agents alive.
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    supportsActiveSteering: true,
    activeSteeringAcceptsAttachments: true,
    activeSteeringInterruptsTools: true,
    supportsSteeringByInterruptRestart: false,
  },
};

function makeCopilotSdkMcpApps(
  runtime: () => AcpSessionRuntime.AcpSessionRuntime["Service"],
): ProviderAdapter.ProviderAdapterV2McpApps {
  const run = <A>(
    operation: string,
    call: (
      mcpApps: Effect.Success<ReturnType<typeof copilotSdkMcpAppControls>>,
    ) => Effect.Effect<A, AcpErrors.AcpError>,
  ) =>
    copilotSdkMcpAppControls(runtime()).pipe(
      Effect.flatMap(call),
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: GITHUB_COPILOT_PROVIDER,
            detail: `Copilot MCP App ${operation} request failed`,
            cause,
          }),
      ),
    );
  return {
    listTools: ({ server }) => run("listTools", (mcpApps) => mcpApps.listTools(server)),
    callTool: ({ server, tool, arguments: toolArguments }) =>
      run("callTool", (mcpApps) => mcpApps.callTool({ server, tool, arguments: toolArguments })),
    readResource: ({ server, uri }) =>
      run("readResource", (mcpApps) => mcpApps.readResource({ server, uri })),
  };
}

/** Offers "Always allow" only where the runtime attached a rule, under the scope it stands for. */
const gitHubCopilotApprovalOptions: NonNullable<AcpAdapterV2Flavor["approvalOptions"]> = ({
  options,
}) => {
  const always = options.find((option) => option.kind === "allow_always");
  return [
    { decision: "cancel", label: "Cancel" },
    { decision: "decline", label: "Decline" },
    ...(always === undefined
      ? []
      : [{ decision: "acceptForSession" as const, label: always.name }]),
    { decision: "accept", label: "Approve" },
  ];
};

/**
 * Copilot reports a used-up quota as `quota`, or as an ordinary `query` error with HTTP 402, and a
 * credit cap the user set as `session_limits`.
 */
function isCopilotUsageLimit(cause: unknown) {
  const error = isAcpRequestError(cause) ? unknownRecord(cause.data) : undefined;
  return (
    error?.errorType === "quota" ||
    error?.errorType === "rate_limit" ||
    error?.errorType === "session_limits" ||
    error?.statusCode === 402 ||
    error?.statusCode === 429
  );
}

function gitHubCopilotPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: isCopilotUsageLimit(cause) ? "usage_limit" : "provider_error",
  });
}

export interface GitHubCopilotAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: GitHubCopilotSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly selfInvocation: SelfInvocation;
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly makeRuntime?: (
    input: CopilotRuntimeInput,
  ) => ReturnType<AcpAdapterV2Flavor["makeRuntime"]>;
}

type CopilotRuntimeInput = AcpAdapterV2RuntimeInput &
  Pick<
    CopilotSdkRuntimeOptions,
    "onCommands" | "customModels" | "disabledMcpServers" | "mcpSignInDismissed"
  >;

const makeMcpPreferences = Effect.gen(function* () {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const { settings } = yield* ProviderHost.ProviderHost;
  return {
    disabledServers: (threadId: string) =>
      mcpSessions
        .read(ThreadId.make(threadId))
        .pipe(Effect.map((session) => session?.tools?.disabledAgentMcpServers ?? [])),
    signInDismissed: (server: string) =>
      settings.get.pipe(
        Effect.map(
          (current) =>
            current.dismissedMcpSignIns.includes(server) || isAgentMcpServerOff(current, server),
        ),
        Effect.orElseSucceed(() => false),
      ),
  };
});

function makeFlavor(
  options: GitHubCopilotAdapterV2Options,
  mcp: Effect.Success<typeof makeMcpPreferences>,
): AcpAdapterV2Flavor {
  const routing = makeCopilotSubagentRouting();
  const sessionSkills = new Map<string, ReadonlySet<string>>();
  const skillCommandText = (sessionId: string, text: string) =>
    copilotSkillCommandText(text, (name) => sessionSkills.get(sessionId)?.has(name) === true);
  const customModels = readCustomModelEntries(options.settings.customModels).map(
    (entry) => entry.slug,
  );
  const makeRuntime = options.makeRuntime ?? makeDefaultRuntime(options);
  return {
    driver: GITHUB_COPILOT_PROVIDER,
    runtimeHarness: "GitHub Copilot",
    capabilities: GitHubCopilotProviderCapabilitiesV2,
    customModels,
    clientCapabilitiesMeta: copilotClientCapabilitiesMeta,
    mcpOverHttp: true,
    promptFailure: gitHubCopilotPromptFailure,
    registerExtensions: routing.registerExtensions,
    normalizeSessionUpdate: routing.normalizeSessionUpdate,
    extractSubagentUpdate: extractCopilotSubagentUpdate,
    restartRuntimeAfterPromptError: isCopilotLostSessionError,
    reportsPerTurnPromptUsage: true,
    isRuntimeDisconnected: isCopilotSdkDisconnected,
    steering: {
      ...copilotSdkSteering,
      // Copilot runs skills only between turns and ignores one sent as a steer.
      declines: (sessionId, text) => {
        const command = copilotSlashCommand(skillCommandText(sessionId, text));
        return (
          command !== undefined &&
          (sessionSkills.get(sessionId)?.has(command.name) === true ||
            t3OwnedCopilotCommand(command.name) !== undefined)
        );
      },
    },
    closesAssistantMessage: copilotSdkClosesAssistantMessage,
    compactSession: {
      supported: () => true,
      compact: compactCopilotSdkSession,
    },
    forkFromTurn: copilotSdkForkFromTurn,
    proposedPlanMarkdown: copilotSdkProposedPlan,
    stopBackgroundTask: stopCopilotSdkTask,
    approvalFeedback: true,
    cancelledApprovalStopsTurn: true,
    ownedModelOptionIds: ["permission_mode"],
    sessionConfigForPolicy: ({ runtimeMode }) => [
      { id: "permission_mode", value: runtimeMode === "auto" ? "assisted" : "manual" },
    ],
    permissionDisposition: (policy, request) => {
      const disposition = acpPermissionDisposition(policy, request);
      if (disposition !== "allow") return disposition;
      const review = unknownRecord(request._meta?.[COPILOT_META_KEY]);
      if (review?.requiresApproval === true) return "ask";
      if (policy.runtimeMode === "auto" && review?.assistedApproval !== true) return "ask";
      return "allow";
    },
    approvalOptions: gitHubCopilotApprovalOptions,
    approvalPresentation: copilotSdkApprovalPresentation,
    mcpAppDocument: (toolCall) =>
      copilotSdkMcpAppDocument(toolCall.data.meta, toolCall.data.rawOutput),
    mcpApps: makeCopilotSdkMcpApps,
    mcpSignIn: { make: makeCopilotMcpSignIn, noticeServer: copilotSdkMcpSignInServer },
    rollbackSession: rollbackCopilotSdkSession,
    sessionCarriesPullRequestLinking: copilotSdkCarriesSystemInstructions,
    sessionCarriesT3Instructions: copilotSdkCarriesSystemInstructions,
    rewriteUserText: (text, turnInput) =>
      Effect.sync(() => {
        const id = turnInput.providerThread.nativeThreadRef?.nativeId;
        return id == null ? text : skillCommandText(id, text);
      }),
    makeRuntime: Effect.fnUntraced(function* (input) {
      const threadId = yield* AgentScopeThreadId;
      return yield* makeRuntime({
        ...input,
        customModels,
        ...(threadId === undefined ? {} : { disabledMcpServers: mcp.disabledServers(threadId) }),
        mcpSignInDismissed: mcp.signInDismissed,
        onCommands: (id, commands) => {
          if (commands.length === 0) sessionSkills.delete(id);
          else sessionSkills.set(id, copilotSkillCommandNames(commands));
        },
      });
    }),
  };
}

function makeDefaultRuntime(options: GitHubCopilotAdapterV2Options) {
  return Effect.fnUntraced(function* (input: CopilotRuntimeInput) {
    const { processEnvironment, ...runtimeInput } = input;
    const env = { ...options.environment, ...processEnvironment };
    const binary = options.settings.binaryPath || "copilot";
    // The SDK only checks that the file exists, so it never searches PATH itself.
    const command = yield* resolveCommandPath(binary, { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, options.fileSystem),
      Effect.provideService(Path.Path, options.path),
    );
    if (command === null) {
      return yield* new AcpErrors.AcpSpawnError({ command: binary, cause: undefined });
    }
    return yield* makeCopilotSdkRuntime({
      ...runtimeInput,
      deferMcpTools: options.settings.deferMcpTools,
      client: makeCopilotSdkClient({
        command: yield* copilotLaunchCommand(command),
        args: [],
        env,
      }),
    });
  });
}

export const makeGitHubCopilotAdapterV2 = Effect.fn("makeGitHubCopilotAdapterV2")(function* (
  options: GitHubCopilotAdapterV2Options,
) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeFlavor(options, yield* makeMcpPreferences),
    selfInvocation: options.selfInvocation,
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
  });
});

export type GitHubCopilotAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const GitHubCopilotAdapterV2Driver: ProviderAdapterDriver<
  GitHubCopilotSettings,
  GitHubCopilotAdapterV2DriverEnv
> = {
  driverKind: GITHUB_COPILOT_PROVIDER,
  configSchema: GitHubCopilotSettings,
  defaultConfig: (): GitHubCopilotSettings => DEFAULT_SETTINGS,
  create: Effect.fn("GitHubCopilotAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<GitHubCopilotSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeGitHubCopilotAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        selfInvocation,
        continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: GITHUB_COPILOT_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: GITHUB_COPILOT_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create the GitHub Copilot adapter.",
              cause,
            }),
        ),
      ),
  ),
};
