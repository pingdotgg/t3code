import {
  CommandId,
  type DispatchPairRole,
  type EnvironmentId,
  isDispatchPairSeatThreadId,
  MessageId,
  type OrchestrationV2Actor,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProviderDriverKind,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { cancelledBeforeStart } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { dispatchPairIds, type DpPairIntent } from "./dpPairCli.ts";

export type ExecutorStage = "queued" | "steering" | "accepted" | "failed";

export interface ExecutorOutcome {
  /** Null when there is nothing to report yet; the caller tries again on its next pass. */
  readonly stage: ExecutorStage | null;
  readonly threadId: string;
  readonly messageId: string;
  readonly providerSessionId: string;
  readonly delivery: "" | "started" | "queued" | "steered" | "restarted";
  /** Set when `stage` is "failed". */
  readonly reason: string;
}

export interface ExecutorPair {
  readonly initiative: string;
  readonly generation: number;
  readonly parentThreadId: string;
  readonly seats: Readonly<
    Record<
      DispatchPairRole,
      { readonly threadId: string; readonly sessionIds: ReadonlyArray<string> }
    >
  >;
}

/** Carries out one dp pair intent on this server's threads and reports how far it got. */
export class IntentExecutor extends Context.Service<
  IntentExecutor,
  {
    readonly execute: (
      environmentId: EnvironmentId,
      pair: ExecutorPair,
      intent: DpPairIntent,
    ) => Effect.Effect<ExecutorOutcome>;
    /** Re-reads RuCode's records for an intent already executed, to move its stage forward. */
    readonly observe: (
      environmentId: EnvironmentId,
      pair: ExecutorPair,
      intent: DpPairIntent,
      previous: ExecutorOutcome,
    ) => Effect.Effect<ExecutorOutcome>;
  }
>()("t3/dispatchPair/IntentExecutor") {}

type Intent<K extends DpPairIntent["kind"]> = Extract<DpPairIntent, { readonly kind: K }>;

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const BRIDGE_MESSAGE_PREFIX = "message:dp-pair:";

const RUNTIME_MODE_BY_PERMISSION = new Map<string, RuntimeMode>([
  ["bypassPermissions", "full-access"],
  ["acceptEdits", "auto-accept-edits"],
  ["default", "approval-required"],
  ["auto", "auto"],
]);

const outcome = (
  stage: ExecutorStage | null,
  fields: Partial<Omit<ExecutorOutcome, "stage">> = {},
): ExecutorOutcome => ({
  stage,
  threadId: "",
  messageId: "",
  providerSessionId: "",
  delivery: "",
  reason: "",
  ...fields,
});

const nothingYet = outcome(null);

const failed = (reason: string, fields: Partial<Omit<ExecutorOutcome, "stage">> = {}) =>
  outcome("failed", { ...fields, reason });

const sameDirectory = (left: string, right: string) =>
  left.replace(/\/+$/, "") === right.replace(/\/+$/, "");

const activeProviderThread = (
  records: Pick<OrchestrationV2ThreadProjection, "thread" | "providerThreads">,
) =>
  records.providerThreads.find(
    (providerThread) => providerThread.id === records.thread.activeProviderThreadId,
  );

const activeNativeSessionId = (
  records: Pick<OrchestrationV2ThreadProjection, "thread" | "providerThreads">,
): string => activeProviderThread(records)?.nativeThreadRef?.nativeId ?? "";

/** dp names seat threads; only a bridge-launched child of the pair's planner may be acted on. */
const belongsToPair = (pair: ExecutorPair, shell: OrchestrationV2ThreadShell) =>
  isDispatchPairSeatThreadId(shell.id) && shell.lineage.parentThreadId === pair.parentThreadId;

const deliveredStage = (
  delivery: ThreadManagement.ThreadManagementSendResult["delivery"],
): ExecutorStage => {
  switch (delivery) {
    case "started":
    case "restarted":
      return "accepted";
    case "queued":
      return "queued";
    case "steered":
      return "steering";
  }
};

interface SendFields {
  readonly text: string;
  readonly mode: ThreadManagement.ThreadManagementSendMode;
  readonly createdBy: OrchestrationV2Actor;
  readonly senderThreadId: string;
  readonly freshContext: boolean;
}

const sendFieldsOf = (pair: ExecutorPair, intent: Intent<"deliver" | "wake" | "reset">) => {
  switch (intent.kind) {
    case "deliver": {
      const from = intent.payload.from ?? "dp";
      const fromSeat = from === "driver" || from === "supervisor";
      return {
        text: intent.payload.text ?? "",
        mode: (intent.payload.mode ?? "queue") === "queue" ? "queue" : "auto",
        createdBy: fromSeat ? "agent" : from === "person" ? "user" : "system",
        senderThreadId: fromSeat ? pair.seats[from].threadId : "",
        freshContext: false,
      } satisfies SendFields;
    }
    case "wake":
      return {
        text: intent.payload.text,
        mode: "queue",
        createdBy: "system",
        senderThreadId: "",
        freshContext: false,
      } satisfies SendFields;
    case "reset":
      return {
        text: intent.payload.text,
        mode: "queue",
        createdBy: "system",
        senderThreadId: "",
        freshContext: true,
      } satisfies SendFields;
  }
};

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const fence = yield* LaunchFence.LaunchFence;
  const checkLaunchFence = LaunchFence.refuseLaunch.pipe(
    Effect.provideService(LaunchFence.LaunchFence, fence),
  );
  const warnedLaunchIntents = new Set<string>();

  const retryLater = (operation: string, intent: DpPairIntent) => (cause: unknown) =>
    Effect.as(
      Effect.logWarning("Could not carry out a dp pair intent; trying again on the next pass", {
        intent: intent.id,
        operation,
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
      nothingYet,
    );

  const liveShell = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(Effect.map((shell) => (shell === null || shell.deletedAt !== null ? null : shell)));

  const launch = Effect.fn("IntentExecutor.launch")(function* (
    environmentId: EnvironmentId,
    intent: Intent<"launch">,
  ) {
    const { payload } = intent;
    const ids = dispatchPairIds(environmentId, intent.id);
    // A launch whose receipt dp never got must report the seat it made, even if the planner,
    // model or provider has gone since.
    if ((yield* liveShell(ids.threadId)) !== null) {
      const seat = yield* threads.getThreadRecords(ids.threadId, ["messages", "providerThreads"], {
        messageIds: [ids.messageId],
      });
      if (seat.messages.some((message) => message.id === ids.messageId)) {
        return outcome("accepted", {
          threadId: ids.threadId,
          messageId: ids.messageId,
          delivery: "started",
          providerSessionId: activeNativeSessionId(seat),
        });
      }
    }
    yield* checkLaunchFence;
    if (payload.parent_thread_id.trim() === "") return failed("parent_missing");
    const parentThreadId = ThreadId.make(payload.parent_thread_id);
    const parent = yield* liveShell(parentThreadId);
    if (parent === null) return failed("parent_missing");
    const project = yield* projects.getById(parent.projectId);
    if (Option.isNone(project)) return failed("project_missing");
    const runtimeMode = RUNTIME_MODE_BY_PERMISSION.get(payload.permission_mode);
    if (runtimeMode === undefined) return failed("permission_mode_unknown");
    const claude = (yield* providers.getProviders).filter(
      (provider) => provider.driver === CLAUDE_DRIVER && provider.enabled,
    );
    const provider =
      claude.find((candidate) => candidate.instanceId === parent.modelSelection.instanceId) ??
      claude[0];
    if (provider === undefined) return failed("claude_unavailable");
    const model = resolveSelectableModel(CLAUDE_DRIVER, payload.model, provider.models);
    if (model === null) return failed("model_unknown");

    yield* checkLaunchFence;
    const launched = yield* launches.launch({
      commandId: ids.commandId,
      threadId: ids.threadId,
      parentThreadId,
      projectId: parent.projectId,
      title: payload.title,
      titleRenamed: true,
      modelSelection: { instanceId: provider.instanceId, model },
      runtimeMode,
      interactionMode: "default",
      workspaceStrategy: sameDirectory(payload.cwd, project.value.workspaceRoot)
        ? { type: "root" }
        : { type: "existing_worktree", worktreePath: payload.cwd },
      initialMessage: { messageId: ids.messageId, text: payload.prompt, attachments: [] },
      createdBy: "system",
      creationSource: "server",
    });
    return outcome("accepted", {
      threadId: launched.threadId,
      messageId: ids.messageId,
      delivery: "started",
      providerSessionId: activeNativeSessionId(launched.projection),
    });
  });

  const send = Effect.fn("IntentExecutor.send")(function* (
    environmentId: EnvironmentId,
    pair: ExecutorPair,
    intent: Intent<"deliver" | "wake" | "reset">,
  ) {
    const target = pair.seats[intent.role].threadId;
    if (target === "") return nothingYet;
    const fields = sendFieldsOf(pair, intent);
    if (fields.text === "") return failed("text_missing");
    const threadId = ThreadId.make(target);
    const shell = yield* liveShell(threadId);
    if (shell === null) return failed("thread_missing", { threadId: target });
    if (!belongsToPair(pair, shell)) return failed("thread_not_in_pair", { threadId: target });
    const ids = dispatchPairIds(environmentId, intent.id);
    return yield* threads
      .sendToThread({
        projectId: shell.projectId,
        commandId: ids.commandId,
        threadId,
        messageId: ids.messageId,
        text: fields.text,
        attachments: [],
        mode: fields.mode,
        ...(fields.freshContext ? { freshContext: true } : {}),
        ...(fields.senderThreadId === ""
          ? {}
          : { senderThreadId: ThreadId.make(fields.senderThreadId) }),
        createdBy: fields.createdBy,
        creationSource: "server",
      })
      .pipe(
        Effect.map((sent) =>
          outcome(
            // A reset counts as read only once its new session exists, which `observe` sees.
            intent.kind === "reset" ? "queued" : deliveredStage(sent.delivery),
            { threadId: target, messageId: ids.messageId, delivery: sent.delivery },
          ),
        ),
        Effect.catchTags({
          ThreadManagementThreadArchivedError: () =>
            Effect.succeed(
              failed("thread_archived", { threadId: target, messageId: ids.messageId }),
            ),
        }),
        Effect.catch(retryLater("send", intent)),
      );
  });

  const stop = Effect.fn("IntentExecutor.stop")(function* (
    environmentId: EnvironmentId,
    pair: ExecutorPair,
    intent: Intent<"stop">,
  ) {
    const target = pair.seats[intent.role].threadId;
    if (target === "") return outcome("accepted");
    const threadId = ThreadId.make(target);
    const shell = yield* liveShell(threadId);
    if (shell === null) return outcome("accepted", { threadId: target });
    if (!belongsToPair(pair, shell)) return failed("thread_not_in_pair", { threadId: target });
    const { commandId } = dispatchPairIds(environmentId, intent.id);
    // Cancelled before the interrupt, so the ending turn cannot hand its slot to a bridge message.
    const queued = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const run of queued.runs) {
      if (run.status !== "queued" || !run.userMessageId.startsWith(BRIDGE_MESSAGE_PREFIX)) continue;
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`${commandId}:cancel:${run.id}`),
        threadId,
        runId: run.id,
      });
    }
    yield* threads.interruptThread({ projectId: shell.projectId, threadId, commandId });
    return outcome("accepted", { threadId: target });
  });

  const settle = Effect.fn("IntentExecutor.settle")(function* (
    environmentId: EnvironmentId,
    pair: ExecutorPair,
    intent: Intent<"settle">,
  ) {
    const target = pair.seats[intent.role].threadId;
    if (target === "") return outcome("accepted");
    const threadId = ThreadId.make(target);
    const shell = yield* liveShell(threadId);
    if (shell === null) return outcome("accepted", { threadId: target });
    if (!belongsToPair(pair, shell)) return failed("thread_not_in_pair", { threadId: target });
    if (shell.archivedAt !== null) return outcome("accepted", { threadId: target });
    const { commandId } = dispatchPairIds(environmentId, intent.id);
    return yield* threads.dispatch({ type: "thread.archive", commandId, threadId }).pipe(
      Effect.as(outcome("accepted", { threadId: target })),
      // A failed settle is permanent in dp, so only an archive that is now in place answers.
      Effect.catch((refusal) =>
        liveShell(threadId).pipe(
          Effect.flatMap((after) =>
            after === null || after.archivedAt !== null
              ? Effect.succeed(outcome("accepted", { threadId: target }))
              : retryLater("settle", intent)(refusal),
          ),
        ),
      ),
    );
  });

  const runOfMessage = Effect.fn("IntentExecutor.runOfMessage")(function* (
    threadId: ThreadId,
    messageId: string,
  ) {
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageIds: [MessageId.make(messageId)],
    });
    const runId = messages.find((message) => message.id === messageId)?.runId ?? null;
    if (runId === null) return { run: undefined, records: undefined };
    const records = yield* threads.getThreadRecords(threadId, ["runs", "providerThreads"], {
      runIds: [runId],
    });
    return { run: records.runs.find((run) => run.id === runId), records };
  });

  const observeDelivery = Effect.fn("IntentExecutor.observeDelivery")(function* (
    pair: ExecutorPair,
    intent: Intent<"deliver" | "wake" | "reset">,
    previous: ExecutorOutcome,
  ) {
    if (previous.stage !== "queued" && previous.stage !== "steering") return nothingYet;
    if (previous.threadId === "" || previous.messageId === "") return nothingYet;
    const { run, records } = yield* runOfMessage(
      ThreadId.make(previous.threadId),
      previous.messageId,
    );
    if (run === undefined || records === undefined) return nothingYet;
    if (cancelledBeforeStart(run))
      return { ...previous, stage: "failed" as const, reason: "cancelled" };
    if (intent.kind === "reset") {
      if (run.status === "queued") return nothingYet;
      const active = activeProviderThread(records);
      const session = active?.nativeThreadRef?.nativeId ?? "";
      // dp may not hold the pre-reset session id, so the session must also be the reset run's own.
      const firstRun = active?.firstRunOrdinal ?? null;
      const startedByReset = firstRun !== null && firstRun >= run.ordinal;
      return session === "" ||
        !startedByReset ||
        pair.seats[intent.role].sessionIds.includes(session)
        ? nothingYet
        : { ...previous, stage: "accepted" as const, providerSessionId: session };
    }
    const read =
      previous.stage === "queued"
        ? run.status !== "queued"
        : ThreadManagement.isTerminalRunStatus(run.status);
    return read ? { ...previous, stage: "accepted" as const } : nothingYet;
  });

  const observeLaunch = Effect.fn("IntentExecutor.observeLaunch")(function* (
    previous: ExecutorOutcome,
  ) {
    if (previous.stage !== "accepted" || previous.providerSessionId !== "") return nothingYet;
    if (previous.threadId === "") return nothingYet;
    const records = yield* threads.getThreadRecords(ThreadId.make(previous.threadId), [
      "providerThreads",
    ]);
    const session = activeNativeSessionId(records);
    return session === "" ? nothingYet : { ...previous, providerSessionId: session };
  });

  return IntentExecutor.of({
    execute: Effect.fn("IntentExecutor.execute")(function* (environmentId, pair, intent) {
      // dp voids intents of an older generation itself; acting on one could launch or archive a seat
      // the current pair does not own.
      if (intent.initiative !== pair.initiative || intent.generation !== pair.generation) {
        return yield* retryLater(
          "fence",
          intent,
        )(
          `Intent is for ${intent.initiative} generation ${intent.generation}; the pair is ${pair.initiative} generation ${pair.generation}.`,
        );
      }
      switch (intent.kind) {
        case "launch":
          return yield* launch(environmentId, intent).pipe(
            Effect.catchTags({
              LaunchFenceHeldError: () => {
                if (warnedLaunchIntents.has(intent.id)) return Effect.succeed(nothingYet);
                warnedLaunchIntents.add(intent.id);
                return Effect.logWarning(
                  "Dispatch pair launch deferred while the launch fence is held",
                  { intent: intent.id },
                ).pipe(Effect.as(nothingYet));
              },
            }),
            Effect.catch(retryLater("launch", intent)),
          );
        case "deliver":
        case "wake":
        case "reset":
          return yield* send(environmentId, pair, intent).pipe(
            Effect.catch(retryLater("send", intent)),
          );
        case "stop":
          return yield* stop(environmentId, pair, intent).pipe(
            Effect.catch(retryLater("stop", intent)),
          );
        case "settle":
          return yield* settle(environmentId, pair, intent).pipe(
            Effect.catch(retryLater("settle", intent)),
          );
        default:
          return failed("unsupported_kind");
      }
    }),
    observe: Effect.fn("IntentExecutor.observe")(
      function* (_environmentId, pair, intent, previous) {
        switch (intent.kind) {
          case "launch":
            return yield* observeLaunch(previous).pipe(Effect.catch(retryLater("observe", intent)));
          case "deliver":
          case "wake":
          case "reset":
            return yield* observeDelivery(pair, intent, previous).pipe(
              Effect.catch(retryLater("observe", intent)),
            );
          default:
            return nothingYet;
        }
      },
    ),
  });
});

export const layer = Layer.effect(IntentExecutor, make);
