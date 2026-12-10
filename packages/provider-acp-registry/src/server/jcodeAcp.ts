import {
  ProviderDriverKind,
  type ServerProviderUsageAccount,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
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
  // uncached_prompt_usage is announced by jcode but is a marker, not an opt-in.
  extension: JcodeExtension | "uncached_prompt_usage",
) =>
  initializeResult.agentInfo?.name === "jcode" &&
  Option.exists(decodeAnnouncement(initializeResult.agentCapabilities?._meta), (meta) =>
    meta.jcode.extensions.includes(extension),
  );

// Off: supportsNativeResume (its 2-minute idle release loses completions jcode reports after
// session/close), providerCanRollbackConversation (jcode cannot truncate a session over ACP),
// and canForkFromTurn (session/fork copies the whole session, and T3 always forks from a turn).
const jcodeAcpCapabilities = {
  ...AcpProviderCapabilitiesV2,
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    // Withdrawn per session when jcode does not list `steer`.
    supportsActiveSteering: true,
    activeSteeringAcceptsAttachments: true,
    activeSteeringInterruptsTools: false,
  },
  // `t3_background_wait` marks tasks jcode reports through `_jcode/background_task`.
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsBackgroundWait: true,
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
      email: OptionalText,
      // Set on a provider CLI's own login (Claude Code), which reports at its own time.
      instanceId: OptionalText,
      checkedAt: OptionalText,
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

const ACCOUNT_DRIVERS: Record<string, ProviderDriverKind> = {
  anthropic: ProviderDriverKind.make("claudeAgent"),
  openai: ProviderDriverKind.make("codex"),
};
const KIND_LABELS = { session: "Session", weekly: "Weekly", monthly: "Monthly" } as const;

/** The id and label the driver's own probe gives a window, so both readings share a usage pool. */
function nativeWindow(
  driver: string,
  window: ServerProviderUsageWindow,
): ServerProviderUsageWindow {
  if (driver === "codex") {
    return window.kind === "other" ? window : { ...window, label: KIND_LABELS[window.kind] };
  }
  if (window.id === "primary" || window.id === "five_hour") {
    return { ...window, id: "five_hour", label: "Session" };
  }
  if (window.id === "secondary" || window.id === "seven_day") {
    return { ...window, id: "seven_day", label: "Weekly" };
  }
  // jcode names a model's weekly allowance "Fable 7d"; Claude Code's probe calls it "Weekly · Fable".
  const model = /^(.+?)\s*(?:\/\s*)?\b(?:7d|week(?:ly)?)$/i.exec(window.label)?.[1];
  return model
    ? {
        ...window,
        id: `seven_day_${model.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
        kind: "weekly",
        label: `Weekly · ${model}`,
      }
    : window;
}

function readWindow(
  window: JcodeAccountUsage["accounts"][number]["windows"][number],
): ServerProviderUsageWindow | undefined {
  const id = window.id.trim();
  const label = window.label.trim();
  if (id.length === 0 || label.length === 0) return undefined;
  const resetsAt = isoTime(window.resetsAt);
  const minutes = window.windowDurationMins;
  return {
    id,
    kind:
      window.kind === "session" || window.kind === "weekly" || window.kind === "monthly"
        ? window.kind
        : "other",
    label,
    usedPercent: clampPercent(window.usedPercent),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(minutes != null && Number.isFinite(minutes) && minutes >= 0
      ? { windowDurationMins: Math.round(minutes) }
      : {}),
  };
}

/** Each account's windows; with several accounts, ids and labels name the account. */
function jcodeUsageWindows(usage: JcodeAccountUsage): Array<ServerProviderUsageWindow> {
  const several = usage.accounts.length > 1;
  return usage.accounts.flatMap((account, index) => {
    const name = account.label?.trim() || account.provider;
    return account.windows.flatMap((raw): Array<ServerProviderUsageWindow> => {
      const window = readWindow(raw);
      if (!window) return [];
      return [
        several
          ? {
              ...window,
              id: `${account.provider}:${account.label ?? index}:${window.id}`,
              label: `${name} ${window.label}`,
            }
          : window,
      ];
    });
  });
}

/**
 * Each Claude or OpenAI login as its own account, for the usage page to pool with the
 * Claude Code and Codex logins T3 reads itself.
 */
function jcodeUsageAccounts(usage: JcodeAccountUsage): {
  readonly accounts?: Array<ServerProviderUsageAccount>;
} {
  const labels = new Set(usage.accounts.flatMap((account) => account.label?.trim() || []));
  const accounts = usage.accounts.flatMap((account, index): Array<ServerProviderUsageAccount> => {
    const driver = ACCOUNT_DRIVERS[account.provider];
    const instance = account.instanceId?.trim();
    // A CLI instance named after a saved login runs on that login, which is already listed.
    if (!driver || (instance && labels.has(instance))) return [];
    const windows = account.windows.flatMap((raw) => {
      const window = readWindow(raw);
      return window ? [nativeWindow(driver, window)] : [];
    });
    if (windows.length === 0) return [];
    const email = account.email?.trim();
    const checkedAt = isoTime(account.checkedAt) ?? isoTime(usage.checkedAt);
    return [
      {
        id: account.label?.trim() || `${account.provider}-${index + 1}`,
        driver,
        ...(email ? { email } : {}),
        usageLimits: makeUsageLimits({
          checkedAt: checkedAt ?? DateTime.formatIso(DateTime.nowUnsafe()),
          windows,
        }),
      },
    ];
  });
  // Without any, the usage page keeps showing the provider's own labelled windows.
  return accounts.length === 0 ? {} : { accounts };
}

/** The usage panel for one `_jcode/account_usage` reading; no windows leaves it unavailable. */
export function jcodeUsageLimits(usage: JcodeAccountUsage): ServerProviderUsageLimits {
  const checkedAt = isoTime(usage.checkedAt) ?? DateTime.formatIso(DateTime.nowUnsafe());
  const windows = jcodeUsageWindows(usage);
  if (windows.length > 0) {
    return makeUsageLimits({ checkedAt, windows, ...jcodeUsageAccounts(usage) });
  }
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
              : options.onUsageLimits({
                  checkedAt,
                  windows,
                  complete: true,
                  ...jcodeUsageAccounts(usage),
                });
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
    // A build or test suite can run for a long time; the limit only ends a wait whose end
    // report was lost, for example when the jcode daemon reloads under it.
    awaitsReportedBackgroundTasks: { holdLimit: "2 hours" },
    // A permission request after the prompt settles opens a run, so the user is asked.
    wakeOnDetachedRequest: true,
    // PromptResponse.usage covers this prompt's model calls; totalTokens = input + output +
    // cachedRead + cachedWrite, so inputTokens leaves the cache out (jcode src/cli/acp/turn_state.rs).
    // Older jcode passes OpenAI-family input through with the cache already in it, so only
    // builds that announce the uncached_prompt_usage marker get the cache added back.
    reportsPerTurnPromptUsage: true,
    promptUsageInputExcludesCache: (initializeResult: AcpSchema.InitializeResponse) =>
      jcodeOffers(initializeResult, "uncached_prompt_usage"),
    registerExtensions,
    extractSubagentUpdate,
  } satisfies Partial<AcpAdapterV2Flavor>;
}
