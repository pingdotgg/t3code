import {
  CommandId,
  MessageId,
  type ThreadId,
  type RunId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FiberMap from "effect/FiberMap";
import * as Semaphore from "effect/Semaphore";
import * as Cause from "effect/Cause";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  AUTOMATIC_CONTINUATION_PREFIX,
  canAutomaticallyContinue,
} from "./automaticContinuation.ts";

export class AutomaticContinuationService extends Context.Service<
  AutomaticContinuationService,
  {
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/AutomaticContinuationService") {}

const encodeContext = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const events = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const generation = yield* TextGeneration.TextGeneration;
  const slots = yield* Semaphore.make(2);

  const handle = Effect.fn("AutomaticContinuationService.handle")(
    function* (event: OrchestrationV2DomainEvent) {
      if (
        event.type !== "run.updated" ||
        event.payload.status !== "completed" ||
        generation.assessTurnCompletion === undefined
      )
        return;
      const runId = event.payload.id;
      const shell = yield* projections.getThreadShell(event.threadId);
      if (shell === null || !canAutomaticallyContinue(shell, runId)) return;
      if (yield* projections.hasRunInterruptRequest(event.threadId, runId)) return;
      const found = yield* projects.get(shell.projectId);
      if (Option.isNone(found)) return;
      const project = found.value;
      const { settings } = resolveProjectSettings(
        yield* settingsService.getSettings,
        shell.projectId,
        project,
      );
      if (!settings.automaticContinuationEnabled || settings.automaticContinuationMaxRetries === 0)
        return;
      const records = yield* projections.getThreadRecords(event.threadId, ["runs", "messages"], {
        latestRunLimit: 1,
        recentMessageLimit: 16,
      });
      const runs = [...records.runs].sort((a, b) => b.ordinal - a.ordinal);
      const consecutiveRetries = yield* projections.getAutomaticContinuationCount(event.threadId);
      if (runs[0]?.id !== runId || consecutiveRetries >= settings.automaticContinuationMaxRetries)
        return;
      if (
        records.thread.lineage.sideChat ||
        records.thread.lineage.relationshipToParent === "subagent" ||
        records.thread.workflowRun !== undefined
      )
        return;
      const final = records.messages.findLast(
        (message) => message.runId === runId && message.role === "assistant" && !message.streaming,
      );
      if (!final?.text.trim()) return;
      const activity = yield* projections.getRecentRunActivity(event.threadId, runId);
      const context = yield* encodeContext({
        messages: records.messages.map((message) => ({
          role: message.role,
          text: message.text.slice(-4000),
        })),
        activity: activity.map((item) => ({ ...item, title: item.title?.slice(0, 300) ?? null })),
        finalAnswer: final.text.slice(-8000),
      });
      const assessed = yield* slots.withPermit(
        generation
          .assessTurnCompletion({
            cwd: records.thread.worktreePath ?? project.workspaceRoot,
            projectId: project.projectId,
            modelSelection: settings.textGenerationModelSelection,
            context,
          })
          .pipe(Effect.timeoutOption("45 seconds")),
      );
      if (Option.isNone(assessed) || !assessed.value.continue) return;
      const { settings: currentSettings } = resolveProjectSettings(
        yield* settingsService.getSettings,
        shell.projectId,
      );
      if (
        !currentSettings.automaticContinuationEnabled ||
        consecutiveRetries >= currentSettings.automaticContinuationMaxRetries
      )
        return;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`automatic-continuation:${runId}`),
        threadId: event.threadId,
        messageId: MessageId.make(`${AUTOMATIC_CONTINUATION_PREFIX}${runId}`),
        automaticContinuationOfRunId: runId,
        text: "Continue the unfinished work from the user's request. Take the next concrete step using existing access and authorization. Respect all user constraints. If you are actually blocked or finished, explain that clearly and stop.",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Automatically continuing unfinished work",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logWarning("automatic continuation assessment failed", { cause }),
        ),
      ),
  );

  const start = Effect.fn("AutomaticContinuationService.start")(function* () {
    const pending = yield* FiberMap.make<ThreadId, void, never>();
    const checked = new Map<ThreadId, RunId>();
    const afterSequence = yield* events.latestSequence().pipe(Effect.orDie);
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEventsFrom(afterSequence), (event) =>
        Effect.gen(function* () {
          if (event.type === "run.updated" && event.payload.status === "completed") {
            if (checked.get(event.threadId) === event.payload.id) return;
            checked.delete(event.threadId);
            checked.set(event.threadId, event.payload.id);
            if (checked.size > 512) checked.delete(checked.keys().next().value!);
            yield* FiberMap.run(pending, event.threadId, handle(event));
            return;
          }
          if (
            event.type === "run.created" ||
            event.type === "run.updated" ||
            (event.type === "message.updated" && event.payload.role === "user") ||
            (event.type === "runtime-request.updated" && event.payload.status === "pending") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request") ||
            event.type === "thread.archived" ||
            event.type === "thread.deleted" ||
            event.type === "thread.settled" ||
            event.type === "thread.snoozed" ||
            event.type === "thread.model-selection-updated" ||
            event.type === "thread.interaction-mode-updated" ||
            event.type === "thread.runtime-mode-updated" ||
            event.type === "thread.provider-switched" ||
            event.type === "thread.event-wait.registered" ||
            event.type === "provider-thread.updated" ||
            event.type === "thread.metadata-updated"
          ) {
            const sourceRun = checked.get(event.threadId);
            if (sourceRun === undefined || !FiberMap.hasUnsafe(pending, event.threadId)) return;
            const current = yield* projections.getThreadShell(event.threadId).pipe(Effect.orDie);
            if (
              current === null ||
              !canAutomaticallyContinue(current, sourceRun) ||
              (yield* projections
                .hasRunInterruptRequest(event.threadId, sourceRun)
                .pipe(Effect.orDie))
            ) {
              yield* FiberMap.remove(pending, event.threadId);
            }
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("automatic continuation event failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("automatic continuation stream failed", { cause }),
        ),
      ),
    );
  });
  return AutomaticContinuationService.of({ handle, start });
});
export const layer = Layer.effect(AutomaticContinuationService, make);
