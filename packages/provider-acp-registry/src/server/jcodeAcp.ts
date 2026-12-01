import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  AcpProviderCapabilitiesV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { BackgroundWork } from "@t3tools/provider-core/server/notification";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

// jcode's opt-in `_jcode/*` ACP extension: docs/acp-jcode-extension.md in the jcode repo.

const JCODE_EXTENSIONS = ["steer", "subagents", "background_tasks", "usage"] as const;
type JcodeExtension = (typeof JCODE_EXTENSIONS)[number];

export const JCODE_ACCOUNT_USAGE_METHOD = "_jcode/account_usage";
const JCODE_STEER_METHOD = "_jcode/steer";
// Tools that run a subagent (jcode's `subagent`, Claude Code's Task/Agent), by name or by the
// title jcode gives them ("Running subagent" since jcode's T3 integration).
const SUBAGENT_TOOLS = new Set(["subagent", "task", "agent", "running subagent"]);
// jcode retries a busy worker's transcript read for up to 30 seconds.
const JCODE_BACKFILL_TIMEOUT = "60 seconds";

const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const OptionalText = Schema.optionalKey(Schema.NullOr(Schema.String));

const decodeAnnouncement = Schema.decodeUnknownOption(
  Schema.Struct({ jcode: Schema.Struct({ extensions: Schema.Array(Schema.String) }) }),
);

/** Older jcode builds list no extensions, so they keep plain ACP behaviour. */
export const jcodeOffers = (
  initializeResult: AcpSchema.InitializeResponse,
  extension: JcodeExtension,
) =>
  initializeResult.agentInfo?.name === "jcode" &&
  Option.exists(decodeAnnouncement(initializeResult.agentCapabilities?._meta), (meta) =>
    meta.jcode.extensions.includes(extension),
  );

const jcodeAcpCapabilities = {
  ...AcpProviderCapabilitiesV2,
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    // Withdrawn per session when jcode does not list `steer`.
    supportsActiveSteering: true,
    activeSteeringAcceptsAttachments: true,
    activeSteeringInterruptsTools: false,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
  },
};

const decodeJcodeErrorData = Schema.decodeUnknownOption(
  Schema.Struct({
    jcode: Schema.Struct({
      kind: Schema.String,
      resetsAt: OptionalText,
      serverResumes: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    }),
  }),
);
const jcodeErrorData = (error: unknown) =>
  isAcpRequestError(error)
    ? Option.getOrUndefined(decodeJcodeErrorData(error.data))?.jcode
    : undefined;

/** A usage or rate limit jcode knows the end of; other failures are left to the caller. */
export function jcodePromptFailure(cause: unknown) {
  const data = jcodeErrorData(cause);
  if (!isAcpRequestError(cause) || data?.kind !== "usage_limit") return undefined;
  const resumes = data.serverResumes === true;
  return makeProviderFailure({
    cause,
    message: resumes
      ? `${cause.errorMessage} jcode resumes this turn automatically after the reset.`
      : cause.errorMessage,
    code: "usage_limit",
    class: "usage_limit",
    retryable: !resumes,
    resetAt: data.resetsAt ?? null,
  });
}

const decodeSteerResult = Schema.decodeUnknownOption(
  Schema.Struct({ queued: Schema.Literal(true), clientId: Schema.String }),
);

/** jcode queues a steer and delivers it at the next safe point, reported by `_jcode/steer_update`. */
export const jcodeSteering: NonNullable<AcpAdapterV2Flavor["steering"]> = {
  supported: (initializeResult) => jcodeOffers(initializeResult, "steer"),
  send: (runtime, sessionId, text, images) =>
    runtime
      .request(JCODE_STEER_METHOD, {
        sessionId,
        prompt: [...(text.length === 0 ? [] : [{ type: "text", text }]), ...images],
      })
      .pipe(
        Effect.flatMap((result) =>
          Option.match(decodeSteerResult(result), {
            onSome: ({ clientId }) => Effect.succeed(clientId),
            onNone: () =>
              Effect.fail(
                new AcpErrors.AcpRequestError({
                  code: -32603,
                  errorMessage: "jcode did not queue the steering message.",
                  method: JCODE_STEER_METHOD,
                  data: result,
                }),
              ),
          }),
        ),
      ),
  declined: (error) => jcodeErrorData(error)?.kind === "no_active_turn",
};

const JcodeSteerUpdate = Schema.Struct({
  sessionId: Schema.String,
  clientId: Schema.String,
  status: Schema.String,
});

const JcodeSubagent = Schema.Struct({
  sessionId: Schema.String,
  subagentId: Schema.String,
  source: Schema.String,
  status: Schema.Literals(["running", "idle", "completed", "failed", "cancelled"]),
  title: OptionalText,
  prompt: OptionalText,
  model: OptionalText,
  result: OptionalText,
  error: OptionalText,
  toolName: OptionalText,
  childSessionId: OptionalText,
  parentToolCallId: OptionalText,
  progress: OptionalText,
  todoProgress: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ completed: Schema.Number, total: Schema.Number })),
  ),
});

function jcodeSubagentUpdate(
  notice: typeof JcodeSubagent.Type,
  previous?: AcpAdapterV2SubagentUpdate,
): AcpAdapterV2SubagentUpdate {
  const title = notice.title ?? previous?.title ?? notice.toolName ?? null;
  const detail = notice.progress?.trim();
  const todos = notice.todoProgress
    ? `${notice.todoProgress.completed}/${notice.todoProgress.total} todos`
    : undefined;
  const progress = detail && todos ? `${detail} (${todos})` : detail || todos;
  return {
    nativeTaskId: notice.subagentId,
    // A swarm worker reports no prompt; its task label is what it was asked to do.
    prompt: notice.prompt ?? previous?.prompt ?? (notice.source === "swarm" ? (title ?? "") : ""),
    title,
    model: notice.model ?? previous?.model ?? null,
    status: notice.status,
    childSessionId: notice.childSessionId ?? null,
    result: (notice.status === "failed" ? notice.error : undefined) ?? notice.result ?? null,
    ...(progress ? { progress } : {}),
  };
}

const JcodeBackgroundTask = Schema.Struct({
  sessionId: Schema.String,
  taskId: Schema.String,
  status: Schema.Literals(["running", "completed", "failed"]),
  kind: OptionalText,
  label: OptionalText,
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  failureSummary: OptionalText,
  outputPreview: OptionalText,
});

function jcodeBackgroundTaskMutation(task: typeof JcodeBackgroundTask.Type) {
  const label = task.label ?? undefined;
  const report: BackgroundWork =
    task.kind === "command"
      ? { kind: "command", label, ...(task.exitCode == null ? {} : { exitCode: task.exitCode }) }
      : task.kind === "monitor" || task.kind === "subagent"
        ? { kind: task.kind, label }
        : { kind: "background_task", label };
  const output = task.outputPreview ?? task.failureSummary ?? undefined;
  return {
    sessionId: task.sessionId,
    taskId: task.taskId,
    status: task.status,
    ...(output === undefined ? {} : { output }),
    report,
  };
}

const JcodeAccountUsage = Schema.Struct({
  checkedAt: Schema.String,
  accounts: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      label: OptionalText,
      error: OptionalText,
      windows: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          kind: Schema.String,
          label: Schema.String,
          usedPercent: Schema.Number,
          resetsAt: OptionalText,
          windowDurationMins: Schema.optionalKey(Schema.NullOr(Schema.Number)),
        }),
      ),
    }),
  ),
});
type JcodeAccountUsage = typeof JcodeAccountUsage.Type;
export const decodeJcodeAccountUsage = Schema.decodeUnknownOption(JcodeAccountUsage);

const isoTime = (value: string | null | undefined) =>
  value == null
    ? undefined
    : Option.getOrUndefined(Option.map(DateTime.make(value), DateTime.formatIso));

/** Each account's windows; with several accounts, ids and labels name the account. */
function jcodeUsageWindows(usage: JcodeAccountUsage): Array<ServerProviderUsageWindow> {
  const several = usage.accounts.length > 1;
  return usage.accounts.flatMap((account, index) => {
    const name = account.label?.trim() || account.provider;
    return account.windows.flatMap((window): Array<ServerProviderUsageWindow> => {
      const id = window.id.trim();
      const label = window.label.trim();
      if (id.length === 0 || label.length === 0) return [];
      const resetsAt = isoTime(window.resetsAt);
      const minutes = window.windowDurationMins;
      return [
        {
          id: several ? `${account.provider}:${account.label ?? index}:${id}` : id,
          kind:
            window.kind === "session" || window.kind === "weekly" || window.kind === "monthly"
              ? window.kind
              : "other",
          label: several ? `${name} ${label}` : label,
          usedPercent: clampPercent(window.usedPercent),
          ...(resetsAt === undefined ? {} : { resetsAt }),
          ...(minutes != null && Number.isFinite(minutes) && minutes >= 0
            ? { windowDurationMins: Math.round(minutes) }
            : {}),
        },
      ];
    });
  });
}

/** The usage panel for one `_jcode/account_usage` reading; no windows leaves it unavailable. */
export function jcodeUsageLimits(usage: JcodeAccountUsage): ServerProviderUsageLimits {
  const checkedAt = isoTime(usage.checkedAt) ?? DateTime.formatIso(DateTime.nowUnsafe());
  const windows = jcodeUsageWindows(usage);
  if (windows.length > 0) return makeUsageLimits({ checkedAt, windows });
  const error = usage.accounts.find((account) => account.error?.trim())?.error?.trim();
  return makeUnavailableUsageLimits({
    checkedAt,
    ...(usage.accounts.length === 0
      ? { reason: "unsupported", message: "jcode has no signed-in account with usage limits." }
      : { reason: "probeFailed", ...(error ? { message: error } : {}) }),
  });
}

const decodeToolName = Schema.decodeUnknownOption(Schema.Struct({ toolName: Schema.String }));
const isSubagentTool = (tool: AcpToolCallState) =>
  SUBAGENT_TOOLS.has(
    (
      Option.getOrUndefined(decodeToolName(tool.data.meta))?.toolName ??
      tool.title ??
      ""
    ).toLowerCase(),
  );

export function makeJcodeAcpFlavor(options: {
  readonly onUsageLimits?: ((report: ProviderUsageLimitsReport) => Effect.Effect<void>) | undefined;
}) {
  // Keyed by the tool call that runs the subagent, so its tool row shows as the subagent.
  // shortcut: entries live as long as the adapter, fine for the few subagent calls a thread makes.
  const toolSubagents = new Map<string, AcpAdapterV2SubagentUpdate>();
  const backfilledChildren = new Set<string>();

  // A worker's transcript, replayed under its session once it waits or ends. jcode replays the
  // whole transcript on each load, so one load per worker keeps the child thread from doubling.
  const backfillTranscript = (context: AcpAdapterV2ExtensionContext, childSessionId: string) =>
    context.runtime
      .request("session/load", { sessionId: childSessionId, cwd: context.cwd, mcpServers: [] })
      .pipe(
        Effect.timeout(JCODE_BACKFILL_TIMEOUT),
        Effect.ignore,
        Effect.forkDetach,
        Effect.asVoid,
      );

  const registerExtensions = (context: AcpAdapterV2ExtensionContext) =>
    Effect.all(
      [
        context.runtime.handleExtNotification("_jcode/steer_update", JcodeSteerUpdate, (update) =>
          // A cancelled steer was never read; it stays pending and the orchestrator resends it.
          update.status === "injected" || update.status === "followup_turn"
            ? context.reportSteerInjected(update.clientId)
            : Effect.void,
        ),
        context.runtime.handleExtNotification("_jcode/subagent", JcodeSubagent, (notice) => {
          const toolCallId = notice.source === "tool" ? notice.parentToolCallId : undefined;
          const update = jcodeSubagentUpdate(
            notice,
            toolCallId ? toolSubagents.get(toolCallId) : undefined,
          );
          if (toolCallId) toolSubagents.set(toolCallId, update);
          const child = notice.source === "swarm" ? notice.childSessionId : undefined;
          const loadTranscript =
            child && notice.status !== "running" && !backfilledChildren.has(child);
          if (loadTranscript) backfilledChildren.add(child);
          return context
            .emitSubagent({ sessionId: notice.sessionId, update })
            .pipe(
              Effect.andThen(loadTranscript ? backfillTranscript(context, child) : Effect.void),
            );
        }),
        context.runtime.handleExtNotification(
          "_jcode/background_task",
          JcodeBackgroundTask,
          (task) => context.applyBackgroundTaskMutation(jcodeBackgroundTaskMutation(task)),
        ),
        context.runtime.handleExtNotification(
          JCODE_ACCOUNT_USAGE_METHOD,
          JcodeAccountUsage,
          (usage) => {
            const windows = jcodeUsageWindows(usage);
            const checkedAt = isoTime(usage.checkedAt);
            return windows.length === 0 || checkedAt === undefined || !options.onUsageLimits
              ? Effect.void
              : options.onUsageLimits({ checkedAt, windows, complete: true });
          },
        ),
      ],
      { discard: true },
    );

  // jcode reports a subagent tool once its input is complete; until then its row is held back.
  const extractSubagentUpdate = (tool: AcpToolCallState) =>
    toolSubagents.get(tool.toolCallId) ??
    (tool.status === "pending" && isSubagentTool(tool)
      ? {
          nativeTaskId: tool.toolCallId,
          prompt: "",
          title: null,
          model: null,
          status: "pending" as const,
          childSessionId: null,
          result: null,
        }
      : undefined);

  return {
    capabilities: jcodeAcpCapabilities,
    clientCapabilitiesMeta: { jcode: { extensions: [...JCODE_EXTENSIONS] } },
    steering: jcodeSteering,
    // jcode reports background tasks and subagents between prompts too. A finished task wakes
    // jcode, and its reply arrives as a turn of its own that ends when the reply goes quiet.
    deferFinalizeForBackgroundWork: (initializeResult: AcpSchema.InitializeResponse) =>
      jcodeOffers(initializeResult, "background_tasks"),
    enablePostSettleContinuation: (initializeResult: AcpSchema.InitializeResponse) =>
      jcodeOffers(initializeResult, "background_tasks"),
    subagentsReportAfterPrompt: true,
    registerExtensions,
    extractSubagentUpdate,
  } satisfies Partial<AcpAdapterV2Flavor>;
}
