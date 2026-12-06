import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ProviderCapabilities,
  type ModelSelection,
  type ProviderSetupError,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityAppendsSystemPrompt,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySteersWithPrompt,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  legacyAntigravityFamily,
  type AntigravityAcpRuntimeInput,
  waitForAntigravityProfileMcpServers,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityExecutedModel,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import { antigravitySessionBelongsToOtherWorkspace } from "../../provider/acp/AntigravitySessionFiles.ts";
import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravityApprovalPresentation,
  antigravityChildToolSessionId,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolMayChangeOutlivingSubagents,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  createAntigravityPromptSteerBoundary,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  isAntigravityForwardedChildToolUpdate,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import {
  antigravityPromptFailure,
  diagnoseAntigravityExit,
} from "../../provider/acp/AntigravityPromptFailure.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");

/** Reopening `agy` after idle injects a misleading server-restart notice, kills daemon tasks, and drops prompt-cache stickiness. */
const ANTIGRAVITY_IDLE_TIMEOUT_MS = 30 * 60_000;

const AntigravityProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
    supportsBackgroundWait: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterV2RuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & {
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly profileMcpLogFile?: string;
};

// A child transcript can still encode the thinking level in the model ID.
function subagentModelSelection(
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): ModelSelection | undefined {
  const listed = models.map(({ slug }) => slug);
  if (listed.includes(model)) return;
  const family = legacyAntigravityFamily(listed, model);
  if (!family) return;
  const level = model.slice(family.length + 1);
  const thinking = models
    .find(({ slug }) => slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (option) =>
        option.type === "select" &&
        option.role === "reasoning" &&
        option.options.some(({ id }) => id === level),
    );
  if (!thinking) return;
  return { instanceId, model: family, options: [{ id: thinking.id, value: level }] };
}

export interface AntigravityAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly makeRuntime: (
    input: AntigravityAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterV2Flavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: antigravitySwarmAddModel(toolCall),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterV2Options & AntigravityFlavorServices,
): AcpAdapterV2Flavor {
  const { profileDirectory } = options;
  const antigravityClientFileRoots = (cwd: string | null, extraRoots: ReadonlyArray<string>) => [
    ...(cwd === null ? [] : [cwd]),
    ...extraRoots,
    options.host.paths.attachmentsDir,
  ];
  const makeRuntime = Effect.fn("AntigravityAdapterV2.makeRuntime")(
    function* (input: AcpAdapterV2RuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const profileMcpLogFile =
        profileDirectory === undefined
          ? undefined
          : options.path.join(
              profileDirectory,
              "antigravity-acp",
              "log",
              `acp-server-t3-${yield* options.random.uuidV4()}.log`,
            );
      let profileMcpChecked = false;
      let stopProfileMcpWait: Deferred.Deferred<void> | undefined;
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            ...(profileMcpLogFile === undefined ? {} : { profileMcpLogFile }),
            clientFileReads: true,
            sessionSystemPromptAppend: PULL_REQUEST_LINKING_INSTRUCTIONS,
            eagerMcpServers: ["t3-code"],
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      const prompt: typeof runtime.prompt = (...args) =>
        runtime.prompt(...args).pipe(
          Effect.catchTags({
            AcpProcessExitedError: (error) =>
              diagnoseAntigravityExit(error, profileMcpLogFile).pipe(
                Effect.provideService(FileSystem.FileSystem, options.fileSystem),
              ),
          }),
        );
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      return {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (
                  served === undefined ||
                  projectUpdate === undefined ||
                  antigravityChildToolSessionId(served.toolCallId, served.sessionId) !== undefined
                ) {
                  return Effect.void;
                }
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        prompt: Effect.fn("AntigravityAdapterV2.prompt")(function* (
          payload: Parameters<typeof runtime.prompt>[0],
          promptOptions?: Parameters<typeof runtime.prompt>[1],
        ) {
          if (
            !profileMcpChecked &&
            profileDirectory !== undefined &&
            profileMcpLogFile !== undefined
          ) {
            const stopped = yield* Deferred.make<void>();
            stopProfileMcpWait = stopped;
            const ready = yield* waitForAntigravityProfileMcpServers(
              profileDirectory,
              profileMcpLogFile,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, options.fileSystem),
              Effect.provideService(Path.Path, options.path),
              Effect.as(true),
              Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(false))),
              Effect.ensuring(Effect.sync(() => (stopProfileMcpWait = undefined))),
            );
            if (!ready) {
              // Stop came before the prompt reached agy, so its cancel had nothing to target.
              if (promptOptions?.dispatched) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              return { stopReason: "cancelled" as const };
            }
            profileMcpChecked = true;
          }
          reads.reset();
          return yield* prompt(payload, promptOptions);
        }),
        cancel: Effect.suspend(() =>
          stopProfileMcpWait === undefined
            ? Effect.void
            : Deferred.succeed(stopProfileMcpWait, undefined),
        ).pipe(Effect.andThen(runtime.cancel)),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            // Read repair still tracks child file reads so their fs/read_text_file RPCs stay paired.
            const repaired = reads.repair(notification);
            if (isAntigravityForwardedChildToolUpdate(repaired)) return Effect.void;
            const update = plans(repaired);
            return update === undefined ? Effect.void : updates.withPermit(handler(update));
          });
        },
        start: Effect.fn("AntigravityAdapter.start")(
          function* () {
            const { resumeSessionId } = input;
            if (
              resumeSessionId !== undefined &&
              profileDirectory !== undefined &&
              (yield* antigravitySessionBelongsToOtherWorkspace({
                profileDirectory,
                sessionId: resumeSessionId,
                cwd: input.cwd,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                Effect.provideService(Path.Path, options.path),
              ))
            ) {
              // A failed resume makes the adapter start a fresh session with the thread's history.
              return yield* new EffectAcpErrors.AcpRequestError({
                code: -32602,
                method: "session/resume",
                errorMessage: "The Antigravity session belongs to another workspace.",
              });
            }
            return yield* runtime.start();
          },
          Effect.tap(
            (started) =>
              options.onSessionStarted?.(started, input.cwd, {
                resumed:
                  input.resumeSessionId !== undefined &&
                  started.sessionId === input.resumeSessionId,
              }) ?? Effect.void,
          ),
        ),
      } satisfies typeof runtime;
    },
    Effect.provideService(SecureRandom.SecureRandom, options.random),
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilitiesV2,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    // Antigravity freezes its toolbox per turn, so optional T3 tools run through `tool_call`.
    deferMcpTools: "proxy",
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    preferResumeSession: true,
    idleTimeoutMs: ANTIGRAVITY_IDLE_TIMEOUT_MS,
    // agy auto-resumes interrupted sessions during startup before session/resume attaches T3 MCP;
    // cancelling before the restart continuation keeps MCP tools bound to the resumed turn.
    cancelResumedSessionBeforeRestartContinuation: true,
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    backgroundTasksEndWithProcess: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // Recycle agy on explicit Stop so an off-by-one/wedged prompt cannot poison later turns.
    restartRuntimeAfterInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    promptSteerBoundary: createAntigravityPromptSteerBoundary,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    applyModelSelection: Effect.fn("AntigravityAdapterV2.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      return yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
    }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, cwd, extraRoots) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          cwd,
          allowedRoots: antigravityClientFileRoots(cwd, extraRoots),
          request,
        }),
    },
    permissionDisposition: antigravityPermissionDisposition,
    approvalOptions: antigravityApprovalOptions,
    approvalPresentation: antigravityApprovalPresentation,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    promptFailure: antigravityPromptFailure,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    geminiPromptUsage: true,
    ...(profileDirectory === undefined
      ? {}
      : {
          // Verify silent prompts shortly after usage_update closes a reply instead of waiting 15m.
          unsettledReplyVerifyGrace: "10 seconds",
          watchPromptOutcome: (sessionId, turnStart) =>
            watchAntigravityPromptOutcome(profileDirectory, sessionId, turnStart),
          subagentsOutlivingPrompt: ({
            sessionId,
            nativeTaskIds,
            childSessionIds,
            parkedChildrenOnly,
            parkedTaskIds,
          }) =>
            readAntigravityChildrenAtWork({
              profileDirectory,
              rootSessionId: sessionId,
              toolCallIds: nativeTaskIds,
              ...(childSessionIds === undefined ? {} : { childSessionIds }),
              ...(parkedChildrenOnly === undefined ? {} : { parkedChildrenOnly }),
              ...(parkedTaskIds === undefined ? {} : { parkedTaskIds }),
            }),
          toolMayChangeOutlivingSubagents: antigravityToolMayChangeOutlivingSubagents,
          outlivingSubagentsAtWork: ({ sessionId }) =>
            readAntigravityDetachedChildrenAtWork({ profileDirectory, rootSessionId: sessionId }),
          readSubagentTranscript: Effect.fn("AntigravityAdapterV2.readSubagentTranscript")(
            function* ({ sessionId, ...input }) {
              const transcript = yield* readAntigravitySubagentTranscript({
                ...input,
                profileDirectory,
                rootSessionId: sessionId,
              });
              if (!transcript.model || !options.models) return transcript;
              return {
                ...transcript,
                modelSelection: subagentModelSelection(
                  options.instanceId,
                  yield* options.models,
                  transcript.model,
                ),
              };
            },
          ),
          hasPendingReply: (sessionId: string) =>
            readAntigravityPendingReply({
              profileDirectory,
              sessionId,
            }),
          readPromptBackgroundActivity: (sessionId: string, agentStartedAt: number) =>
            readAntigravityPromptBackgroundActivity({
              profileDirectory,
              rootSessionId: sessionId,
              agentStartedAt,
            }),
          executedModel: (sessionId: string) =>
            readAntigravityExecutedModel({ profileDirectory, sessionId }),
        }),
  };
}

export const makeAntigravityAdapterV2 = Effect.fn("makeAntigravityAdapterV2")(function* (
  options: AntigravityAdapterV2Options,
) {
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
  };
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
