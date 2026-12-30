/**
 * How a bubble gets its thread: an ordinary one in the scratch project, snoozed in the Tandem group,
 * as the pill launches its own. The only place that knows, so a bubble kind of thread can replace it.
 */
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TANDEM_DRAFT_MESSAGE_ID_PREFIX,
  TANDEM_MESSAGE_ID_PREFIX,
} from "@t3tools/contracts/desktopControl";
import type {
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { pillRules } from "./PillRules.ts";
import { TANDEM_BUBBLE_RULES } from "./TandemRules.ts";
import * as TandemTaskLedger from "./TandemTaskLedger.ts";

export class TandemBubbleError extends Schema.TaggedError<TandemBubbleError>()(
  "TandemBubbleError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.reason;
  }
}

export type BubbleEvent =
  | { readonly kind: "stepped"; readonly threadId: ThreadId }
  | {
      readonly kind: "run";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly status: OrchestrationV2RunStatus;
    };

/** A correction ends the run it replaces as interrupted while the next one waits or already works. */
export const wasReplaced = (
  event: Extract<BubbleEvent, { readonly kind: "run" }>,
  shell: Pick<OrchestrationV2ThreadShell, "latestRunId"> | null,
) => event.status === "interrupted" && shell !== null && shell.latestRunId !== event.runId;

/** What the user finished saying or typed may act outward; words still being said may not. */
const FINISHED =
  "[Finished request: you may send, delete, buy or change access where it asks for it.]";

export class TandemBubbles extends Context.Service<
  TandemBubbles,
  {
    readonly launch: (input: {
      readonly goal: string;
      readonly finished: boolean;
    }) => Effect.Effect<ThreadId, TandemBubbleError>;
    readonly send: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
      /** Cancels the running turn, which was working from words this replaces. */
      readonly restart: boolean;
      readonly finished: boolean;
    }) => Effect.Effect<void, TandemBubbleError>;
    readonly interrupt: (threadId: ThreadId, reason: string) => Effect.Effect<void>;
    /** Stops the bubble's work and puts its thread away. */
    readonly end: (threadId: ThreadId, reason: string) => Effect.Effect<void>;
    /** Every thread's steps and runs; the session keeps those of its own bubbles. */
    readonly events: Stream.Stream<BubbleEvent>;
  }
>()("t3/desktopControl/TandemBubbles") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const ledger = yield* TandemTaskLedger.TandemTaskLedger;
  const scope = yield* Effect.scope;

  const failed = (reason: string) => (cause: unknown) => new TandemBubbleError({ reason, cause });
  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const warn = (what: string, threadId: ThreadId) =>
    Effect.catchCause((cause) =>
      Effect.logWarning(`Tandem could not ${what} a bubble`, { threadId, cause }),
    );
  const messageIds = Effect.fn("TandemBubbles.messageIds")(function* (finished: boolean) {
    const id = `${finished ? TANDEM_MESSAGE_ID_PREFIX : TANDEM_DRAFT_MESSAGE_ID_PREFIX}${yield* random.uuidV4().pipe(Effect.orDie)}`;
    return { commandId: CommandId.make(id), messageId: MessageId.make(id) };
  });
  const snooze = Effect.fn("TandemBubbles.snooze")(function* (threadId: ThreadId) {
    yield* threads
      .dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`tandem-bubble:snooze:${yield* random.uuidV4()}`),
        threadId,
        snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
      })
      .pipe(warn("snooze", threadId));
  }, Effect.orDie);

  const interrupt: TandemBubbles["Service"]["interrupt"] = Effect.fn("TandemBubbles.interrupt")(
    function* (threadId, reason) {
      const shell = yield* shellOf(threadId);
      if (shell === null || shell.activeRunId === null) return;
      yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId: CommandId.make(
            `tandem-bubble:stop:${yield* random.uuidV4().pipe(Effect.orDie)}`,
          ),
          reason,
        })
        .pipe(warn("stop", threadId));
    },
  );

  return TandemBubbles.of({
    launch: Effect.fn("TandemBubbles.launch")(function* ({ goal, finished }) {
      const { projectId } = yield* folders.ensureScratchProject.pipe(
        Effect.mapError(failed("The Hub could not prepare a project for the bubble.")),
      );
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(failed("The Hub could not read its settings.")),
      );
      const latest = yield* threads.listProjectThreads({ includeSubagents: false }).pipe(
        Effect.map((all) => all[0]?.id),
        Effect.orElseSucceed(() => undefined),
      );
      const like = latest === undefined ? null : yield* shellOf(latest);
      const modelSelection =
        current.desktopControlPlannerModelSelection ??
        current.defaultModelSelection ??
        like?.modelSelection;
      if (modelSelection === undefined) {
        return yield* new TandemBubbleError({
          reason: "Start a thread in The Hub once so Tandem knows which model to use.",
        });
      }
      const rules = pillRules(
        false,
        current.tandemAnswerOnScreen,
        false,
        current.tandemTaskLedgerEnabled ? { summary: yield* ledger.summaryForPrompt } : undefined,
        current.tandemRoutinesEnabled,
      );
      const { commandId, messageId } = yield* messageIds(finished);
      const launched = yield* launches
        .launch({
          commandId,
          projectId,
          title: goal.slice(0, 80),
          generateTitle: false,
          modelSelection,
          runtimeMode: like?.runtimeMode ?? "full-access",
          interactionMode: "default",
          group: { id: "tandem", name: "Tandem" },
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId,
            text: goal,
            context: {
              version: 1,
              records: [],
              agentNote: [rules, TANDEM_BUBBLE_RULES, ...(finished ? [FINISHED] : [])].join("\n\n"),
            },
            attachments: [],
          },
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.mapError(failed("The Hub could not start the bubble's thread.")));
      yield* snooze(launched.threadId);
      return launched.threadId;
    }),
    send: Effect.fn("TandemBubbles.send")(function* ({ threadId, text, restart, finished }) {
      const shell = yield* shellOf(threadId);
      if (shell === null) {
        return yield* new TandemBubbleError({ reason: "The bubble's thread is gone." });
      }
      const dispatch = Effect.fn("TandemBubbles.dispatch")(function* (mode: "auto" | "restart") {
        yield* threads.sendToThread({
          projectId: shell.projectId,
          ...(yield* messageIds(finished)),
          threadId,
          text,
          ...(finished ? { context: { version: 1, records: [], agentNote: FINISHED } } : {}),
          attachments: [],
          mode,
          ...(mode === "restart" ? { keepProcess: true as const } : {}),
          createdBy: "user",
          creationSource: "server",
        });
      });
      const restarts = restart && shell.activeRunId !== null;
      // Its message wakes a snoozed thread, and one whose next run waits can't be snoozed again.
      if (restarts) {
        yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.threadId === threadId &&
              event.payload.status === "running" &&
              event.payload.id !== shell.activeRunId,
          ),
          Stream.runHead,
          Effect.andThen(snooze(threadId)),
          Effect.ignore,
          Effect.forkIn(scope, { startImmediately: true }),
        );
      }
      yield* (
        restarts ? dispatch("restart").pipe(Effect.catch(() => dispatch("auto"))) : dispatch("auto")
      ).pipe(Effect.mapError(failed("The Hub could not send to the bubble's thread.")));
      if (!restarts) yield* snooze(threadId);
    }),
    interrupt,
    end: Effect.fn("TandemBubbles.end")(function* (threadId, reason) {
      yield* interrupt(threadId, reason);
      yield* threads
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make(
            `tandem-bubble:archive:${yield* random.uuidV4().pipe(Effect.orDie)}`,
          ),
          threadId,
        })
        .pipe(warn("archive", threadId));
    }),
    events: orchestrator.streamDomainEvents.pipe(
      Stream.flatMap((event): Stream.Stream<BubbleEvent> => {
        if (event.type === "run.created" || event.type === "run.updated") {
          const { id: runId, threadId, status } = event.payload;
          return Stream.succeed({ kind: "run", threadId, runId, status });
        }
        if (
          event.type === "turn-item.updated" &&
          event.payload.type !== "user_message" &&
          event.payload.type !== "reasoning"
        ) {
          return Stream.succeed({ kind: "stepped", threadId: event.payload.threadId });
        }
        return Stream.empty;
      }),
      Stream.filterEffect((event) =>
        event.kind === "run" && event.status === "interrupted"
          ? Effect.map(shellOf(event.threadId), (shell) => !wasReplaced(event, shell))
          : Effect.succeed(true),
      ),
      Stream.catchCause(() => Stream.empty),
    ),
  });
});

export const layer = Layer.effect(TandemBubbles, make);
