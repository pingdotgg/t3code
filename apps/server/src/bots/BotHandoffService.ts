import {
  BotHandoffId,
  BotOperationError,
  ThreadId,
  type BotHandoff,
  type BotHandoffCancelInput,
  type BotHandoffCreateInput,
  type BotId,
  type MessageId,
  type RunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { checkAutonomousRunBudget } from "./BotFactoryPolicy.ts";
import { redactBotSummaryText } from "./BotMemoryService.ts";
import * as BotService from "./BotService.ts";
import { transitionBotHandoff, validateHandoffCreation } from "./BotStateMachines.ts";
import * as BotStore from "./BotStore.ts";

export interface BotHandoffTransitionResult {
  readonly handoff: BotHandoff;
  /** True when this transition leaves zero open handoffs in the root handoff chain. */
  readonly rootSettled: boolean;
}

export class BotHandoffService extends Context.Service<
  BotHandoffService,
  {
    readonly list: (input: {
      readonly botId?: BotId | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<BotHandoff>, BotOperationError>;
    readonly create: (input: BotHandoffCreateInput) => Effect.Effect<BotHandoff, BotOperationError>;
    readonly start: (input: {
      readonly handoffId: BotHandoffId;
      readonly targetThreadId: ThreadId;
      readonly targetMessageId?: MessageId | null | undefined;
      readonly targetRunId?: RunId | null | undefined;
    }) => Effect.Effect<BotHandoff, BotOperationError>;
    readonly complete: (input: {
      readonly handoffId: BotHandoffId;
      readonly summary?: string | null | undefined;
    }) => Effect.Effect<BotHandoffTransitionResult, BotOperationError>;
    readonly fail: (input: {
      readonly handoffId: BotHandoffId;
      readonly summary?: string | null | undefined;
    }) => Effect.Effect<BotHandoffTransitionResult, BotOperationError>;
    readonly cancel: (
      input: BotHandoffCancelInput,
    ) => Effect.Effect<BotHandoffTransitionResult, BotOperationError>;
  }
>()("t3/bots/BotHandoffService") {}

const mapStoreError = (cause: BotStore.BotStoreError) =>
  new BotOperationError({ code: "io_error", message: cause.message });

const make = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const botService = yield* BotService.BotService;
  const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);

  const list: BotHandoffService["Service"]["list"] = Effect.fn("BotHandoffService.list")(
    function* (input) {
      return yield* store.listHandoffs(input).pipe(Effect.mapError(mapStoreError));
    },
  );

  const create: BotHandoffService["Service"]["create"] = Effect.fn("BotHandoffService.create")(
    function* (input) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const fromBot = yield* store.getBot(input.fromBotId).pipe(Effect.mapError(mapStoreError));
          if (fromBot === null || fromBot.archivedAt !== null) {
            return yield* new BotOperationError({
              code: "not_found",
              message: "Source bot does not exist or is archived.",
            });
          }

          const rawTarget = input.toBotIdOrHandle.trim().replace(/^@/, "");
          const toBot =
            (yield* store.getBot(rawTarget as BotId).pipe(Effect.mapError(mapStoreError))) ??
            (yield* store.getBotByHandle(rawTarget).pipe(Effect.mapError(mapStoreError)));
          if (toBot === null || toBot.archivedAt !== null) {
            return yield* new BotOperationError({
              code: "not_found",
              message: `Target bot "${input.toBotIdOrHandle}" was not found.`,
            });
          }

          let depth = 1;
          let rootHandoffId: BotHandoffId | null = null;
          let resolvedParentId = input.parentHandoffId;
          if (resolvedParentId === undefined) {
            const activeParent = yield* store
              .findActiveHandoffByTargetThread(input.sourceThreadId)
              .pipe(Effect.mapError(mapStoreError));
            if (activeParent !== null) {
              resolvedParentId = activeParent.id;
            }
          }
          if (resolvedParentId !== undefined) {
            const parent = yield* store
              .getHandoff(resolvedParentId)
              .pipe(Effect.mapError(mapStoreError));
            if (parent === null) {
              return yield* new BotOperationError({
                code: "not_found",
                message: "Parent handoff does not exist.",
              });
            }
            depth = parent.depth + 1;
            rootHandoffId = parent.rootHandoffId ?? parent.id;
          }

          const activeHandoffs = yield* store
            .listAllActiveHandoffs()
            .pipe(Effect.mapError(mapStoreError));

          const graphCheck = validateHandoffCreation({
            fromBotId: fromBot.id,
            toBotId: toBot.id,
            depth,
            existingHandoffs: activeHandoffs,
          });
          if (Result.isFailure(graphCheck)) {
            const reason = graphCheck.failure;
            if (reason.reason === "self_handoff") {
              return yield* new BotOperationError({
                code: "invalid_request",
                message: "A bot cannot hand off work to itself.",
              });
            }
            if (reason.reason === "depth_exceeded") {
              return yield* new BotOperationError({
                code: "policy_denied",
                message: `Handoff depth ${reason.depth} exceeds maximum allowed depth (${reason.maxDepth}).`,
              });
            }
            return yield* new BotOperationError({
              code: "conflict",
              message: "That handoff would create an active bot handoff cycle.",
            });
          }

          const sourceShell = Option.isSome(orchestratorOpt)
            ? yield* orchestratorOpt.value
                .getThreadShell(input.sourceThreadId)
                .pipe(Effect.orElseSucceed(() => null))
            : null;
          const sourceProjectId = sourceShell?.projectId;
          const projectId =
            sourceProjectId !== undefined &&
            (toBot.assignedProjectIds.length === 0 ||
              toBot.assignedProjectIds.includes(sourceProjectId))
              ? sourceProjectId
              : (toBot.assignedProjectIds[0] ??
                (toBot.assignedProjectIds.length === 0
                  ? fromBot.assignedProjectIds[0]
                  : undefined));
          if (projectId === undefined) {
            return yield* new BotOperationError({
              code: "invalid_request",
              message: `Pick a project or assign one to bot "@${toBot.handle}" before creating a handoff.`,
            });
          }

          // Enforce per-bot hourly autonomous run cap.
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const sinceIso = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));
          const [settings, runsInPastHour] = yield* Effect.all([
            store.getGlobalSettings().pipe(Effect.mapError(mapStoreError)),
            store
              .countAutonomousRunsSince({ botId: toBot.id, sinceIso })
              .pipe(Effect.mapError(mapStoreError)),
          ]);
          yield* checkAutonomousRunBudget({
            botId: toBot.id,
            runsInPastHour,
            maxRunsPerHour: settings.maxAutonomousRunsPerHour,
          });

          const id = BotHandoffId.make(`bh_${yield* random.uuidV4()}`);
          const handoff: BotHandoff = {
            id,
            fromBotId: fromBot.id,
            toBotId: toBot.id,
            sourceThreadId: input.sourceThreadId,
            targetThreadId: null,
            rootHandoffId,
            status: "pending",
            depth,
            prompt: redactBotSummaryText(input.prompt),
            summary: null,
            targetMessageId: null,
            targetRunId: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            completedAt: null,
          };

          yield* store.upsertHandoff(handoff).pipe(Effect.mapError(mapStoreError));
          yield* store
            .recordAutonomousRun({
              id: `ar_${yield* random.uuidV4()}`,
              botId: toBot.id,
              source: "handoff",
              createdAt: nowIso,
            })
            .pipe(Effect.mapError(mapStoreError));

          const candidateTargetThreadId = ThreadId.make(`thread_${yield* random.uuidV4()}`);
          const workingStatus = transitionBotHandoff(handoff.status, { type: "start" });
          if (Result.isFailure(workingStatus)) {
            return yield* new BotOperationError({
              code: "conflict",
              message: `Cannot start handoff from status "${handoff.status}".`,
            });
          }
          const workingHandoff: BotHandoff = {
            ...handoff,
            status: workingStatus.success,
            targetThreadId: candidateTargetThreadId,
            updatedAt: nowIso,
          };
          yield* store.upsertHandoff(workingHandoff).pipe(Effect.mapError(mapStoreError));

          const launchedResult = yield* Effect.result(
            botService.launchThread(
              {
                botId: toBot.id,
                projectId,
                kind: "handoff",
                parentThreadId: input.sourceThreadId,
                title: `Handoff from @${fromBot.handle}`,
                prompt: input.prompt,
              },
              {
                skipRateLimit: true,
                threadId: candidateTargetThreadId,
              },
            ),
          );
          if (Result.isFailure(launchedResult)) {
            // If either bot was concurrently deleted while launchThread ran, CASCADE already
            // removed the handoff row; skip re-inserting a failed row that would fail FK checks.
            const [fromStillExists, toStillExists] = yield* Effect.all([
              store.getBot(fromBot.id).pipe(Effect.orElseSucceed(() => null)),
              store.getBot(toBot.id).pipe(Effect.orElseSucceed(() => null)),
            ]);
            if (fromStillExists !== null && toStillExists !== null) {
              const failNowIso = DateTime.formatIso(yield* DateTime.now);
              const failedStatus = transitionBotHandoff(workingHandoff.status, { type: "fail" });
              const failedHandoff: BotHandoff = {
                ...workingHandoff,
                status: Result.isSuccess(failedStatus) ? failedStatus.success : "failed",
                targetThreadId: null,
                summary: redactBotSummaryText(launchedResult.failure.message).slice(0, 400),
                updatedAt: failNowIso,
                completedAt: failNowIso,
              };
              yield* store.upsertHandoff(failedHandoff).pipe(Effect.mapError(mapStoreError));
            }
            return yield* launchedResult.failure;
          }

          if (launchedResult.success.threadId !== candidateTargetThreadId) {
            const finalHandoff: BotHandoff = {
              ...workingHandoff,
              targetThreadId: launchedResult.success.threadId,
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            };
            yield* store.upsertHandoff(finalHandoff).pipe(Effect.mapError(mapStoreError));
            return finalHandoff;
          }

          return workingHandoff;
        }),
      );
    },
  );

  const start: BotHandoffService["Service"]["start"] = Effect.fn("BotHandoffService.start")(
    function* (input) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* store
            .getHandoff(input.handoffId)
            .pipe(Effect.mapError(mapStoreError));
          if (existing === null) {
            return yield* new BotOperationError({
              code: "not_found",
              message: "Bot handoff not found.",
            });
          }
          const next = transitionBotHandoff(existing.status, { type: "start" });
          if (Result.isFailure(next)) {
            return yield* new BotOperationError({
              code: "conflict",
              message: `Cannot start handoff from status "${existing.status}".`,
            });
          }
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const updated: BotHandoff = {
            ...existing,
            status: next.success,
            targetThreadId: input.targetThreadId,
            targetMessageId: input.targetMessageId ?? existing.targetMessageId,
            targetRunId: input.targetRunId ?? existing.targetRunId,
            updatedAt: nowIso,
          };
          yield* store.upsertHandoff(updated).pipe(Effect.mapError(mapStoreError));
          return updated;
        }),
      );
    },
  );

  const settleHandoff = Effect.fn("BotHandoffService.settleHandoff")(function* (input: {
    readonly handoffId: BotHandoffId;
    readonly event: "complete" | "fail" | "cancel";
    readonly summary?: string | null | undefined;
  }) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* store
          .getHandoff(input.handoffId)
          .pipe(Effect.mapError(mapStoreError));
        if (existing === null) {
          return yield* new BotOperationError({
            code: "not_found",
            message: "Bot handoff not found.",
          });
        }
        const next = transitionBotHandoff(existing.status, { type: input.event });
        if (Result.isFailure(next)) {
          return yield* new BotOperationError({
            code: "conflict",
            message: `Cannot ${input.event} handoff from status "${existing.status}".`,
          });
        }
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const safeSummary =
          input.summary !== undefined && input.summary !== null
            ? redactBotSummaryText(input.summary)
            : existing.summary;
        const updated: BotHandoff = {
          ...existing,
          status: next.success,
          summary: safeSummary,
          updatedAt: nowIso,
          completedAt: nowIso,
        };
        yield* store.upsertHandoff(updated).pipe(Effect.mapError(mapStoreError));
        const rootId = updated.rootHandoffId ?? updated.id;
        const openCount = yield* store
          .countOpenHandoffsForRoot(rootId)
          .pipe(Effect.mapError(mapStoreError));
        return { handoff: updated, rootSettled: openCount === 0 };
      }),
    );
  });

  return BotHandoffService.of({
    list,
    create,
    start,
    complete: Effect.fn("BotHandoffService.complete")(function* (input) {
      return yield* settleHandoff({
        handoffId: input.handoffId,
        event: "complete",
        summary: input.summary,
      });
    }),
    fail: Effect.fn("BotHandoffService.fail")(function* (input) {
      return yield* settleHandoff({
        handoffId: input.handoffId,
        event: "fail",
        summary: input.summary,
      });
    }),
    cancel: Effect.fn("BotHandoffService.cancel")(function* (input) {
      return yield* settleHandoff({
        handoffId: input.handoffId,
        event: "cancel",
        summary: input.reason ?? null,
      });
    }),
  });
});

export const layer = Layer.effect(BotHandoffService, make);
