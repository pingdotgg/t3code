// Cross-review: other agents review a thread's changes, its own agent weighs their findings, and
// the loop repeats until reviewers find nothing new or a stop condition holds.
import {
  CommandId,
  CROSS_REVIEW_MAX_REVIEWERS,
  crossReviewApplyMessageId,
  CrossReviewError,
  type CrossReviewEndReason,
  type CrossReviewLoop,
  CrossReviewLoopId,
  CrossReviewReport,
  type CrossReviewRespondInput,
  CrossReviewResponse,
  type CrossReviewReview,
  type CrossReviewRound,
  type CrossReviewStartInput,
  type CrossReviewStepStatus,
  type CrossReviewStopInput,
  type CrossReviewThreadEvent,
  type CrossReviewThreadInput,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  PROVIDER_DISPLAY_NAMES,
  type ProjectId,
  type RunId,
  crossReviewChoices,
  crossReviewersFor,
  isCrossReviewProviderReady,
  isListedThreadLineage,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { jsonSchemaOf } from "../workflows/workflow.ts";
import * as CrossReviewStore from "./CrossReviewStore.ts";
import {
  afterApply,
  afterReviews,
  assignFindingIds,
  clip,
  findingPrefixes,
  MAX_FINDINGS_PER_REVIEW,
  normalizeDecisions,
  reviewerKeys,
  sentFindings,
} from "./crossReviewLogic.ts";
import {
  applyPrompt,
  firstAuditPrompt,
  firstReviewPrompt,
  followUpReviewPrompt,
  missingReportPrompt,
  missingResponsePrompt,
  reviewFileMarkdown,
  type ReviewScope,
  taskContextOf,
} from "./crossReviewPrompts.ts";
import * as CrossReviewWorkspace from "./crossReviewWorkspace.ts";

// A turn can run for hours. Each look is bounded so a wait that lost its event is asked again.
const WAIT_SLICE_MS = Duration.toMillis(Duration.minutes(10));
// Times a turn that ended without its result as data is asked for it again.
const CORRECTIONS = 2;
// Clients get a thread's newest loops; older ones stay stored but are not sent.
const LOOPS_SENT_PER_THREAD = 10;

const REPORT_SCHEMA = jsonSchemaOf(CrossReviewReport, true);
const RESPONSE_SCHEMA = jsonSchemaOf(CrossReviewResponse, true);
const decodeReport = Schema.decodeUnknownEffect(CrossReviewReport);
const decodeResponse = Schema.decodeUnknownEffect(CrossReviewResponse);

const failed = (problem: string) => (cause: unknown) =>
  new CrossReviewError({
    problem: `${problem}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

const isCrossReviewError = Schema.is(CrossReviewError);

const problemOf = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return isCrossReviewError(error)
    ? error.problem
    : error instanceof Error
      ? error.message
      : String(error);
};

const reviewerThreadId = (loopId: string, index: number) =>
  ThreadId.make(`crossreview:${loopId}:reviewer:${index}`);
const reviewMessageId = (loopId: string, round: number, index: number, correction?: number) =>
  MessageId.make(
    `crossreview:${loopId}:round:${round}:reviewer:${index}${correction === undefined ? "" : `:fix:${correction + 1}`}`,
  );

const currentRound = (loop: CrossReviewLoop): CrossReviewRound | undefined => loop.rounds.at(-1);

const withRound = (
  loop: CrossReviewLoop,
  change: (round: CrossReviewRound) => CrossReviewRound,
): CrossReviewLoop => ({
  ...loop,
  rounds: loop.rounds.map((round, index) =>
    index === loop.rounds.length - 1 ? change(round) : round,
  ),
});

const withReview = (
  loop: CrossReviewLoop,
  index: number,
  change: (review: CrossReviewReview) => CrossReviewReview,
) =>
  withRound(loop, (round) => ({
    ...round,
    reviews: round.reviews.map((review, at) => (at === index ? change(review) : review)),
  }));

const isRunning = (status: CrossReviewStepStatus) => status === "starting" || status === "running";

/** Ends whatever step was still under way, as the loop's ending says. */
const settleSteps = (loop: CrossReviewLoop, status: "stopped" | "failed") =>
  withRound(loop, (round) => ({
    ...round,
    reviews: round.reviews.map((review) =>
      isRunning(review.status) ? { ...review, status } : review,
    ),
    ...(round.apply === undefined
      ? {}
      : {
          apply: isRunning(round.apply.status) ? { ...round.apply, status } : round.apply,
        }),
  }));

const providerLabel = (providers: ReadonlyArray<ServerProvider>, selection: ModelSelection) => {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return (
    provider?.displayName ??
    (provider === undefined ? undefined : PROVIDER_DISPLAY_NAMES[provider.driver]) ??
    selection.instanceId
  );
};

const modelLabel = (providers: ReadonlyArray<ServerProvider>, selection: ModelSelection) => {
  const model = providers
    .find((candidate) => candidate.instanceId === selection.instanceId)
    ?.models.find((candidate) => candidate.slug === selection.model);
  return model?.shortName ?? model?.name ?? selection.model;
};

/** Labels that tell reviewers apart: the provider's name, with the model when two share it. */
const reviewerLabels = (
  providers: ReadonlyArray<ServerProvider>,
  selections: ReadonlyArray<ModelSelection>,
) => {
  const bases = selections.map((selection) => providerLabel(providers, selection));
  return selections.map((selection, index) =>
    bases.filter((base) => base === bases[index]).length > 1
      ? `${bases[index]} (${modelLabel(providers, selection)})`
      : bases[index]!,
  );
};

const sameSelection = (left: ModelSelection, right: ModelSelection) =>
  left.instanceId === right.instanceId && left.model === right.model;

export interface CrossReviewServiceShape {
  readonly start: (
    input: CrossReviewStartInput,
  ) => Effect.Effect<CrossReviewLoop, CrossReviewError>;
  readonly stop: (input: CrossReviewStopInput) => Effect.Effect<CrossReviewLoop, CrossReviewError>;
  readonly respond: (
    input: CrossReviewRespondInput,
  ) => Effect.Effect<CrossReviewLoop, CrossReviewError>;
  readonly listThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<CrossReviewLoop>, CrossReviewError>;
  readonly subscribeThread: (
    input: CrossReviewThreadInput,
  ) => Stream.Stream<CrossReviewThreadEvent, CrossReviewError>;
}

export class CrossReviewService extends Context.Service<
  CrossReviewService,
  CrossReviewServiceShape
>()("t3/crossReview/CrossReviewService") {}

const make = Effect.gen(function* () {
  const store = yield* CrossReviewStore.CrossReviewStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const workspace = yield* CrossReviewWorkspace.make;
  const changes = yield* PubSub.unbounded<CrossReviewLoop>();
  const writes = yield* Semaphore.make(1);
  const runners = yield* FiberMap.make<CrossReviewLoopId>();

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const load = Effect.fn("CrossReviewService.load")(function* (loopId: CrossReviewLoopId) {
    const loop = yield* store.get(loopId);
    if (loop === null) {
      return yield* new CrossReviewError({ problem: "This cross-review no longer exists." });
    }
    return loop;
  });

  const save = (loop: CrossReviewLoop) =>
    store.put(loop).pipe(Effect.andThen(PubSub.publish(changes, loop)), Effect.as(loop));

  /** The one way a stored loop changes. A finished loop stays as it ended. */
  const mutate = (
    loopId: CrossReviewLoopId,
    change: (loop: CrossReviewLoop) => Effect.Effect<CrossReviewLoop, CrossReviewError>,
  ) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const loop = yield* load(loopId);
        if (loop.phase === "finished") return loop;
        const next = yield* change(loop);
        if (next === loop) return loop;
        return yield* save({ ...next, updatedAt: yield* nowIso });
      }),
    );
  const update = (loopId: CrossReviewLoopId, change: (loop: CrossReviewLoop) => CrossReviewLoop) =>
    mutate(loopId, (loop) => Effect.succeed(change(loop)));

  const liveShell = Effect.fn("CrossReviewService.liveShell")(function* (threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failed("Could not read the thread")));
    if (shell === null || shell.deletedAt !== null) {
      return yield* new CrossReviewError({ problem: "The thread was deleted." });
    }
    return shell;
  });

  const checkoutOf = (loop: CrossReviewLoop, shell: OrchestrationV2ThreadShell) =>
    workspace.checkout({
      threadId: loop.threadId,
      projectId: loop.projectId,
      worktreePath: shell.worktreePath,
    });

  const reviewFolder = (loop: CrossReviewLoop) =>
    loop.config.files === "off" ? null : loop.config.folder;

  const removeSnapshots = (loop: CrossReviewLoop) =>
    threads.getThreadShell(loop.threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null
          ? Effect.void
          : checkoutOf(loop, shell).pipe(
              Effect.flatMap((checkout) =>
                workspace.deleteLoopRefs({ cwd: checkout.cwd, loopId: loop.id }),
              ),
            ),
      ),
      Effect.ignore,
    );

  const finish = Effect.fn("CrossReviewService.finish")(function* (
    loopId: CrossReviewLoopId,
    endReason: CrossReviewEndReason,
    endDetail?: string,
  ) {
    const loop = yield* update(loopId, (current) => ({
      ...settleSteps(current, endReason === "failed" ? "failed" : "stopped"),
      phase: "finished",
      endReason,
      ...(endDetail === undefined || endDetail.trim() === ""
        ? {}
        : { endDetail: clip(endDetail, 2_000) }),
    }));
    yield* removeSnapshots(loop);
    return loop;
  });

  const waitForRun = Effect.fn("CrossReviewService.waitForRun")(function* (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) {
    while (true) {
      const waited = yield* threads
        .waitForThread({ ...input, timeoutMs: WAIT_SLICE_MS })
        .pipe(Effect.mapError(failed("Could not wait for the turn")));
      if (waited.timedOut) continue;
      if (waited.run === null) {
        return yield* new CrossReviewError({ problem: "The turn could not be found." });
      }
      return waited.run;
    }
  });

  /** Waits until the thread has no turn running or queued, such as the one the user started. */
  const waitUntilIdle = Effect.fn("CrossReviewService.waitUntilIdle")(function* (
    shell: OrchestrationV2ThreadShell,
  ) {
    while (true) {
      const waited = yield* threads
        .waitForThread({ projectId: shell.projectId, threadId: shell.id, timeoutMs: WAIT_SLICE_MS })
        .pipe(Effect.mapError(failed("Could not wait for the thread")));
      if (!waited.timedOut) return;
    }
  });

  const existingRun = Effect.fn("CrossReviewService.existingRun")(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    const { messages } = yield* threads
      .getThreadRecords(threadId, ["messages"], { messageIds: [messageId] })
      .pipe(Effect.mapError(failed("Could not read the thread")));
    return messages[0]?.runId ?? null;
  });

  // Ids derive from the loop, round and step, so a send repeated after a restart finds its turn.
  const send = Effect.fn("CrossReviewService.send")(function* (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly text: string;
    readonly outputSchema: Readonly<Record<string, Schema.Json>>;
  }) {
    const existing = yield* existingRun(input.threadId, input.messageId);
    if (existing !== null) return existing;
    const sent = yield* threads
      .sendToThread({
        projectId: input.projectId,
        commandId: CommandId.make(input.messageId),
        threadId: input.threadId,
        messageId: input.messageId,
        text: input.text,
        attachments: [],
        mode: "queue",
        outputSchema: input.outputSchema,
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("Could not send to the thread")));
    return sent.run.id;
  });

  const replyOf = Effect.fn("CrossReviewService.replyOf")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const records = yield* threads
      .getThreadRecords(threadId, ["messages", "turnItems", "providerTurns"], {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunId: run.id,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
        providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      })
      .pipe(Effect.mapError(failed("Could not read the turn's reply")));
    return subagentResultForRun(records, run).text;
  });

  const turnFailure = Effect.fn("CrossReviewService.turnFailure")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    if (run.status === "interrupted" || run.status === "cancelled") return "Its turn was stopped.";
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    return shell?.lastError ?? `Its turn ended as ${run.status}.`;
  });

  /** Asks a turn that ended without its result for it again, a bounded number of times. */
  const resultOf = Effect.fn("CrossReviewService.resultOf")(function* <A>(input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly decode: (value: unknown) => Effect.Effect<A, Schema.SchemaError>;
    readonly correctionId: (correction: number) => MessageId;
    readonly correctionText: string;
    readonly outputSchema: Readonly<Record<string, Schema.Json>>;
  }) {
    let run = yield* waitForRun(input);
    const first = run;
    for (let correction = 0; ; correction += 1) {
      if (run.status !== "completed") {
        return { first, value: null, failure: yield* turnFailure(input.threadId, run) } as const;
      }
      const decoded =
        run.output === undefined
          ? null
          : yield* input.decode(run.output.value).pipe(Effect.orElseSucceed(() => null));
      if (decoded !== null) return { first, value: decoded, failure: null } as const;
      if (correction >= CORRECTIONS) {
        return { first, value: null, failure: "It did not return its result as data." } as const;
      }
      const runId = yield* send({
        projectId: input.projectId,
        threadId: input.threadId,
        messageId: input.correctionId(correction),
        text: input.correctionText,
        outputSchema: input.outputSchema,
      });
      run = yield* waitForRun({ ...input, runId });
    }
  });

  const canSubmitOutput = (provider: ServerProvider) =>
    adapters.getMetadata === undefined
      ? Effect.succeed(true)
      : adapters.getMetadata(provider.instanceId).pipe(
          Effect.map(
            (metadata) => metadata.enabled && metadata.capabilities.tools.supportsMcpTools,
          ),
          Effect.orElseSucceed(() => false),
        );

  const defaultReviewers = Effect.fn("CrossReviewService.defaultReviewers")(function* (
    available: ReadonlyArray<ServerProvider>,
    implementer: ModelSelection,
    saved: ReadonlyArray<ModelSelection>,
  ) {
    const reviewable = yield* Effect.filter(available, canSubmitOutput);
    return crossReviewersFor(reviewable, implementer, saved);
  });

  const taskContext = Effect.fn("CrossReviewService.taskContext")(function* (threadId: ThreadId) {
    const { messages } = yield* threads
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(Effect.mapError(failed("Could not read the thread's messages")));
    return taskContextOf(
      messages
        .filter((message) => !message.id.startsWith("crossreview:"))
        .map((message) => message.text),
    );
  });

  const beginRound = Effect.fn("CrossReviewService.beginRound")(function* (loop: CrossReviewLoop) {
    // A full audit launched from a worktree draft waits for that worktree before snapshotting.
    yield* setupTracker.awaitWorkspaceRelease(loop.threadId);
    const shell = yield* liveShell(loop.threadId);
    if (shell.worktreePath === null) {
      const setup = yield* setupTracker.get(loop.threadId);
      if (setup?.phase === "cancelled") return yield* finish(loop.id, "stopped");
      if (setup?.phase === "failed") {
        return yield* new CrossReviewError({
          problem: setup.error ?? "Worktree setup failed.",
        });
      }
    }
    yield* waitUntilIdle(shell);
    const checkout = yield* checkoutOf(loop, shell);
    const folder = reviewFolder(loop);
    if (loop.config.files === "local") {
      yield* workspace
        .excludeFromGit({ cwd: checkout.cwd, folder: loop.config.folder })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not keep cross-review files out of Git", { cause }),
          ),
        );
    }
    const number = loop.rounds.length + 1;
    const current = yield* workspace.snapshot({
      cwd: checkout.cwd,
      loopId: loop.id,
      name: `round-${number}`,
      folder,
    });
    // A full audit's first round reads the project as it is, so it needs no change to start.
    if (number > 1 || loop.config.scope === "changes") {
      const changed = yield* workspace.changedPaths({
        cwd: checkout.cwd,
        from:
          number === 1
            ? workspace.startOf(checkout)
            : workspace.loopRef(loop.id, `round-${number - 1}`),
        to: current,
        folder,
      });
      if (changed.length === 0) return yield* finish(loop.id, "nothing_to_review");
    }
    const previous = currentRound(loop);
    const labels =
      previous === undefined
        ? reviewerLabels(yield* providers.getProviders, loop.config.reviewers)
        : previous.reviews.map((review) => review.label);
    const prefixes =
      previous === undefined
        ? findingPrefixes(labels)
        : previous.reviews.map((review) => review.findingPrefix);
    const keys = reviewerKeys(loop.config.reviewers);
    const startedAt = yield* nowIso;
    yield* update(loop.id, (current) => ({
      ...current,
      phase: "reviewing",
      rounds: [
        ...current.rounds,
        {
          number,
          startedAt,
          reviews: current.config.reviewers.map((modelSelection, index) => ({
            reviewerKey: keys[index]!,
            label: labels[index]!,
            findingPrefix: prefixes[index]!,
            modelSelection,
            threadId: previous?.reviews[index]?.threadId ?? null,
            runId: null,
            status: "starting",
            findings: [],
          })),
        },
      ],
    }));
  });

  const startReview = Effect.fn("CrossReviewService.startReview")(function* (input: {
    readonly loop: CrossReviewLoop;
    readonly round: CrossReviewRound;
    readonly index: number;
    readonly implementer: OrchestrationV2ThreadShell;
    /** Null in a full audit's first round, which reads the whole project rather than a change. */
    readonly scope: ReviewScope | null;
    readonly taskContext: Effect.Effect<string, CrossReviewError>;
  }) {
    const { loop, round, index, implementer, scope } = input;
    const review = round.reviews[index]!;
    const threadId = reviewerThreadId(loop.id, index);
    const messageId = reviewMessageId(loop.id, round.number, index);
    const folder = reviewFolder(loop);
    const firstPrompt =
      scope === null
        ? Effect.succeed(
            firstAuditPrompt({
              implementerLabel: loop.implementer.label,
              reviewerCount: loop.config.reviewers.length,
              focus: loop.config.focus,
              reviewFolder: folder,
              maxFindings: MAX_FINDINGS_PER_REVIEW,
            }),
          )
        : Effect.map(input.taskContext, (context) =>
            firstReviewPrompt({
              implementerLabel: loop.implementer.label,
              reviewerCount: loop.config.reviewers.length,
              taskContext: context,
              scope,
              reviewFolder: folder,
            }),
          );
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failed("Could not read the reviewer's thread")));
    if (shell === null) {
      // Reviewer side chats of every loop sit under the same thread; the loop's number tells them apart.
      const ordinal =
        (yield* store.listThread(loop.threadId)).findIndex((entry) => entry.id === loop.id) + 1;
      const launched = yield* launches
        .launch({
          commandId: CommandId.make(messageId),
          threadId,
          projectId: loop.projectId,
          title: `${loop.config.scope === "project" ? "Full audit" : "Cross-review"}${ordinal > 1 ? ` ${ordinal}` : ""}: ${review.label}`,
          titleRenamed: true,
          modelSelection: review.modelSelection,
          runtimeMode: implementer.runtimeMode,
          interactionMode: "default",
          workspaceStrategy:
            implementer.worktreePath === null
              ? { type: "root" }
              : { type: "existing_worktree", worktreePath: implementer.worktreePath },
          initialMessage: {
            messageId,
            text: yield* firstPrompt,
            attachments: [],
            outputSchema: REPORT_SCHEMA,
          },
          createdBy: "system",
          creationSource: "server",
          sideChatOf: loop.threadId,
        })
        .pipe(Effect.mapError(failed("Could not start the reviewer")));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new CrossReviewError({ problem: "The reviewer started without a turn." });
      }
      return { threadId, runId: run.id };
    }
    if (shell.deletedAt !== null) {
      return yield* new CrossReviewError({ problem: "The reviewer's thread was deleted." });
    }
    const existing = yield* existingRun(threadId, messageId);
    if (existing !== null) return { threadId, runId: existing };
    const last = loop.rounds.find((candidate) => candidate.number === round.number - 1);
    const lastReview = last?.reviews[index];
    const text =
      last === undefined || lastReview?.status !== "completed" || scope === null
        ? yield* firstPrompt
        : followUpReviewPrompt({
            round: round.number,
            implementerLabel: loop.implementer.label,
            ownFindings: lastReview.findings.map((finding) => {
              const decision = last.apply?.decisions.find(
                (candidate) => candidate.findingId === finding.id,
              );
              return {
                finding,
                ...(decision === undefined ? {} : { decision }),
                ...(last.apply?.excludedFindingIds.includes(finding.id) === true
                  ? { heldBack: true }
                  : {}),
              };
            }),
            otherFindingsApplied:
              last.apply?.decisions.some(
                (decision) =>
                  decision.decision === "accepted" &&
                  !lastReview.findings.some((finding) => finding.id === decision.findingId),
              ) === true,
            scope,
            reviewFolder: folder,
          });
    const runId = yield* send({
      projectId: loop.projectId,
      threadId,
      messageId,
      text,
      outputSchema: REPORT_SCHEMA,
    });
    return { threadId, runId };
  });

  const runReview = Effect.fn("CrossReviewService.runReview")(function* (input: {
    readonly loop: CrossReviewLoop;
    readonly round: CrossReviewRound;
    readonly index: number;
    readonly implementer: OrchestrationV2ThreadShell;
    readonly checkout: CrossReviewWorkspace.ThreadCheckout;
    readonly scope: ReviewScope | null;
    readonly taskContext: Effect.Effect<string, CrossReviewError>;
  }) {
    const { loop, round, index } = input;
    const review = round.reviews[index]!;
    if (!isRunning(review.status)) return;
    const started =
      review.runId !== null && review.threadId !== null
        ? { threadId: review.threadId, runId: review.runId }
        : yield* startReview(input);
    yield* update(loop.id, (current) =>
      withReview(current, index, (entry) => ({
        ...entry,
        threadId: started.threadId,
        runId: started.runId,
        status: "running",
      })),
    );
    const result = yield* resultOf({
      projectId: loop.projectId,
      threadId: started.threadId,
      runId: started.runId,
      decode: decodeReport,
      correctionId: (correction) => reviewMessageId(loop.id, round.number, index, correction),
      correctionText: missingReportPrompt,
      outputSchema: REPORT_SCHEMA,
    });
    if (result.value === null) {
      yield* update(loop.id, (current) =>
        withReview(current, index, (entry) => ({
          ...entry,
          status: "failed",
          failure: result.failure,
        })),
      );
      return;
    }
    const report = result.value;
    const folder = reviewFolder(loop);
    const changedWorkspace = yield* workspace
      .snapshot({ cwd: input.checkout.cwd, loopId: loop.id, name: `check-${index}`, folder })
      .pipe(
        Effect.flatMap((check) =>
          workspace.changedPaths({
            cwd: input.checkout.cwd,
            from: workspace.loopRef(loop.id, `round-${round.number}`),
            to: check,
            folder,
          }),
        ),
        Effect.map((paths) => paths.length > 0),
        Effect.orElseSucceed(() => false),
      );
    const reply =
      result.first.status === "completed"
        ? yield* replyOf(started.threadId, result.first).pipe(Effect.orElseSucceed(() => ""))
        : "";
    yield* mutate(loop.id, (current) =>
      Effect.gen(function* () {
        const findings = assignFindingIds(current, review, report);
        const file =
          folder === null
            ? undefined
            : yield* workspace
                .writeReviewFile({
                  cwd: input.checkout.cwd,
                  folder,
                  relativePath: CrossReviewWorkspace.reviewFileName({
                    loop: current,
                    threadTitle: input.implementer.title,
                    round: round.number,
                    review,
                  }),
                  contents: reviewFileMarkdown({
                    audit: current.config.scope === "project",
                    threadTitle: input.implementer.title,
                    round: round.number,
                    review: { ...review, verdict: report.verdict, summary: report.summary },
                    findings,
                    reply,
                    reviewedAt: yield* nowIso,
                  }),
                })
                .pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Could not save a cross-review file", { cause }),
                  ),
                  Effect.orElseSucceed(() => undefined),
                );
        return withReview(current, index, (entry) => ({
          ...entry,
          status: "completed",
          verdict: report.verdict,
          summary: clip(report.summary, 2_000),
          findings,
          ...(file === undefined ? {} : { file }),
          ...(changedWorkspace ? { changedWorkspace: true } : {}),
        }));
      }),
    );
  });

  const runReviews = Effect.fn("CrossReviewService.runReviews")(function* (loop: CrossReviewLoop) {
    const round = currentRound(loop);
    if (round === undefined)
      return yield* update(loop.id, (current) => ({ ...current, phase: "waiting_for_thread" }));
    const implementer = yield* liveShell(loop.threadId);
    const checkout = yield* checkoutOf(loop, implementer);
    const audit = loop.config.scope === "project";
    const scope =
      audit && round.number === 1
        ? null
        : yield* workspace.scope({
            checkout,
            current: workspace.loopRef(loop.id, `round-${round.number}`),
            // An audit's round 2 starts from round 1's snapshot, so only later rounds have a "since".
            previous:
              round.number > (audit ? 2 : 1)
                ? workspace.loopRef(loop.id, `round-${round.number - 1}`)
                : null,
            folder: reviewFolder(loop),
            // Later rounds of an audit review its fixes: what changed since the project it read.
            ...(audit
              ? {
                  base: {
                    ref: workspace.loopRef(loop.id, "round-1"),
                    label: "the project as the audit found it",
                  },
                }
              : {}),
          });
    const context = yield* Effect.cached(taskContext(loop.threadId));
    yield* Effect.forEach(
      round.reviews,
      (_, index) =>
        runReview({ loop, round, index, implementer, checkout, scope, taskContext: context }).pipe(
          Effect.catch((error) =>
            update(loop.id, (current) =>
              withReview(current, index, (entry) => ({
                ...entry,
                status: "failed",
                failure: error.problem,
              })),
            ),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    const reviewed = yield* load(loop.id);
    const done = currentRound(reviewed);
    if (reviewed.phase !== "reviewing" || done === undefined) return;
    const { end } = afterReviews(done);
    if (end !== null) {
      const failures = done.reviews.flatMap((review) =>
        review.failure === undefined ? [] : [`${review.label}: ${review.failure}`],
      );
      return yield* finish(
        loop.id,
        end,
        end === "reviewers_failed" ? failures.join("\n") : undefined,
      );
    }
    yield* update(loop.id, (current) =>
      current.config.askEachStep
        ? { ...current, phase: "awaiting_send" }
        : withRound({ ...current, phase: "applying" }, (entry) => ({
            ...entry,
            apply: {
              messageId: crossReviewApplyMessageId(current.id, entry.number),
              runId: null,
              status: "starting",
              excludedFindingIds: [],
              decisions: [],
            },
          })),
    );
  });

  const runApply = Effect.fn("CrossReviewService.runApply")(function* (loop: CrossReviewLoop) {
    const round = currentRound(loop);
    const apply = round?.apply;
    if (round === undefined || apply === undefined) {
      return yield* finish(loop.id, "failed", "The round had nothing to send.");
    }
    const sent = sentFindings(round);
    if (sent.length === 0) return yield* finish(loop.id, "finished_by_user");
    const shell = yield* liveShell(loop.threadId);
    const checkout = yield* checkoutOf(loop, shell);
    const folder = reviewFolder(loop);
    let runId = apply.runId;
    if (runId === null) {
      runId = yield* existingRun(loop.threadId, apply.messageId);
      if (runId === null) {
        yield* workspace.snapshot({
          cwd: checkout.cwd,
          loopId: loop.id,
          name: `apply-${round.number}`,
          folder,
        });
        runId = yield* send({
          projectId: loop.projectId,
          threadId: loop.threadId,
          messageId: apply.messageId,
          text: applyPrompt({
            round: round.number,
            audit: loop.config.scope === "project",
            reviewerLabels: round.reviews
              .filter((review) => review.status === "completed")
              .map((review) => review.label),
            findings: sent,
            note: apply.note,
          }),
          outputSchema: RESPONSE_SCHEMA,
        });
      }
      const started = runId;
      yield* update(loop.id, (current) =>
        withRound(current, (entry) =>
          entry.apply === undefined
            ? entry
            : { ...entry, apply: { ...entry.apply, runId: started, status: "running" } },
        ),
      );
    }
    const result = yield* resultOf({
      projectId: loop.projectId,
      threadId: loop.threadId,
      runId,
      decode: decodeResponse,
      correctionId: (correction) => crossReviewApplyMessageId(loop.id, round.number, correction),
      correctionText: missingResponsePrompt,
      outputSchema: RESPONSE_SCHEMA,
    });
    if (result.value === null) {
      const stopped = result.first.status === "interrupted" || result.first.status === "cancelled";
      return yield* finish(
        loop.id,
        stopped ? "stopped" : "failed",
        `${loop.implementer.label} did not answer the findings. ${result.failure}`,
      );
    }
    const response = result.value;
    const changed = yield* workspace
      .snapshot({ cwd: checkout.cwd, loopId: loop.id, name: `applied-${round.number}`, folder })
      .pipe(
        Effect.flatMap((after) =>
          workspace.changedPaths({
            cwd: checkout.cwd,
            from: workspace.loopRef(loop.id, `apply-${round.number}`),
            to: after,
            folder,
          }),
        ),
        Effect.map((paths) => paths.length > 0),
        Effect.orElseSucceed(() => true),
      );
    const answered = {
      ...apply,
      runId,
      status: "completed" as const,
      decisions: normalizeDecisions(
        sent.map((entry) => entry.finding),
        response,
      ),
      summary: clip(response.summary, 2_000),
      ...(changed ? {} : { unchanged: true }),
    };
    const end = afterApply(loop, round, answered);
    if (end !== null) {
      yield* update(loop.id, (current) =>
        withRound(current, (entry) => ({ ...entry, apply: answered })),
      );
      return yield* finish(loop.id, end);
    }
    yield* update(loop.id, (current) => ({
      ...withRound(current, (entry) => ({ ...entry, apply: answered })),
      phase: current.config.askEachStep ? "awaiting_next_round" : "waiting_for_thread",
    }));
  });

  /** Carries a loop on from wherever it stands; it stops at a step that waits for the user. */
  const drive = Effect.fn("CrossReviewService.drive")(
    function* (loopId: CrossReviewLoopId) {
      while (true) {
        const loop = yield* load(loopId);
        switch (loop.phase) {
          case "finished":
            return yield* removeSnapshots(loop);
          case "awaiting_send":
          case "awaiting_next_round":
            return;
          case "waiting_for_thread":
            yield* beginRound(loop);
            break;
          case "reviewing":
            yield* runReviews(loop);
            break;
          case "applying":
            yield* runApply(loop);
            break;
        }
      }
    },
    (effect, loopId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("A cross-review stopped on an error", { loopId, cause }).pipe(
                Effect.andThen(finish(loopId, "failed", problemOf(cause))),
                Effect.ignore,
              ),
        ),
      ),
  );

  const run = (loopId: CrossReviewLoopId) => FiberMap.run(runners, loopId, drive(loopId));

  const interruptTurns = (loop: CrossReviewLoop) => {
    const round = currentRound(loop);
    if (round === undefined) return Effect.void;
    const turns = [
      ...round.reviews.flatMap((review) =>
        isRunning(review.status) && review.threadId !== null && review.runId !== null
          ? [{ threadId: review.threadId, runId: review.runId }]
          : [],
      ),
      ...(round.apply !== undefined && isRunning(round.apply.status) && round.apply.runId !== null
        ? [{ threadId: loop.threadId, runId: round.apply.runId }]
        : []),
    ];
    return Effect.forEach(
      turns,
      (turn) =>
        threads
          .interruptThread({
            projectId: loop.projectId,
            threadId: turn.threadId,
            commandId: CommandId.make(`crossreview:${loop.id}:stop:${turn.runId}`),
            reason: "Its cross-review was stopped",
            runId: turn.runId,
            followRestart: true,
          })
          .pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    );
  };

  const start: CrossReviewServiceShape["start"] = Effect.fn("CrossReviewService.start")(
    function* (input) {
      const shell = yield* liveShell(input.threadId);
      if (!isListedThreadLineage(shell.lineage)) {
        return yield* new CrossReviewError({
          problem:
            "Cross-review runs in a main thread, not in a side chat, subagent or workflow step.",
        });
      }
      const current = (yield* settings.getSettings.pipe(
        Effect.mapError(failed("Could not read settings")),
      )).crossReview;
      const scope = input.scope ?? "changes";
      const saved = crossReviewChoices(current, scope);
      const available = yield* providers.getProviders;
      const implementer = shell.modelSelection;
      const chosen =
        input.reviewers ?? (yield* defaultReviewers(available, implementer, saved.reviewers));
      const includeImplementer = input.includeImplementer ?? saved.includeImplementer;
      const own = input.implementerSelection ?? implementer;
      if (own.instanceId !== implementer.instanceId) {
        return yield* new CrossReviewError({
          problem: "The thread's own review runs on the thread's provider.",
        });
      }
      const reviewers = [...chosen, ...(includeImplementer ? [own] : [])]
        .filter(
          (selection, index, all) =>
            all.findIndex((other) => sameSelection(other, selection)) === index,
        )
        .slice(0, CROSS_REVIEW_MAX_REVIEWERS);
      if (reviewers.length === 0) {
        return yield* new CrossReviewError({
          problem:
            "No other provider is ready to review. Turn one on in Settings, or let this thread's model review too.",
        });
      }
      for (const selection of reviewers) {
        const provider = available.find(
          (candidate) => candidate.instanceId === selection.instanceId,
        );
        const label = providerLabel(available, selection);
        if (provider === undefined || !isCrossReviewProviderReady(provider)) {
          return yield* new CrossReviewError({ problem: `${label} is not ready to review.` });
        }
        if (!(yield* canSubmitOutput(provider))) {
          return yield* new CrossReviewError({
            problem: `${label} cannot hand back a review K2 Code can read. Pick another reviewer.`,
          });
        }
      }
      yield* workspace.checkout({
        threadId: shell.id,
        projectId: shell.projectId,
        worktreePath: shell.worktreePath,
      });
      const loop = yield* writes.withPermits(1)(
        Effect.gen(function* () {
          const loops = yield* store.listThread(shell.id);
          if (loops.some((candidate) => candidate.phase !== "finished")) {
            return yield* new CrossReviewError({
              problem: "A cross-review is already running in this thread.",
            });
          }
          const now = yield* nowIso;
          return yield* save({
            id: CrossReviewLoopId.make(yield* random.uuidV4()),
            threadId: shell.id,
            projectId: shell.projectId,
            implementer: {
              modelSelection: implementer,
              label: providerLabel(available, implementer),
            },
            config: {
              reviewers,
              maxRounds: input.maxRounds ?? saved.maxRounds,
              askEachStep: input.askEachStep ?? saved.askEachStep,
              files: current.files,
              folder: current.folder,
              scope,
              ...(scope === "project" && input.focus !== undefined ? { focus: input.focus } : {}),
            },
            phase: "waiting_for_thread",
            rounds: [],
            createdAt: now,
            updatedAt: now,
          });
        }),
      );
      yield* run(loop.id);
      return loop;
    },
  );

  const stop: CrossReviewServiceShape["stop"] = Effect.fn("CrossReviewService.stop")(
    function* (input) {
      const before = yield* load(input.loopId);
      if (before.phase === "finished") return before;
      yield* FiberMap.remove(runners, input.loopId);
      const latest = yield* load(input.loopId);
      const stopped = yield* finish(input.loopId, "stopped");
      yield* interruptTurns(latest);
      return stopped;
    },
  );

  const respond: CrossReviewServiceShape["respond"] = Effect.fn("CrossReviewService.respond")(
    function* (input) {
      const answered = yield* mutate(input.loopId, (loop) =>
        Effect.gen(function* () {
          const round = currentRound(loop);
          const waiting =
            (input.action === "send" && loop.phase === "awaiting_send") ||
            (input.action === "next_round" && loop.phase === "awaiting_next_round") ||
            (input.action === "finish" &&
              (loop.phase === "awaiting_send" || loop.phase === "awaiting_next_round"));
          if (!waiting || round === undefined || round.number !== input.round) {
            return yield* new CrossReviewError({ problem: "This step was already answered." });
          }
          if (input.action === "finish") {
            const finished: CrossReviewLoop = {
              ...loop,
              phase: "finished",
              endReason: "finished_by_user",
            };
            return finished;
          }
          if (input.action === "next_round") {
            const next: CrossReviewLoop = { ...loop, phase: "waiting_for_thread" };
            return next;
          }
          const ids = new Set(
            round.reviews.flatMap((review) => review.findings.map((finding) => finding.id)),
          );
          const excluded = (input.excludedFindingIds ?? []).filter((id) => ids.has(id));
          if (excluded.length >= ids.size) {
            return yield* new CrossReviewError({
              problem: "Send at least one finding, or finish the cross-review.",
            });
          }
          const note = input.note?.trim() ?? "";
          return withRound({ ...loop, phase: "applying" }, (entry) => ({
            ...entry,
            apply: {
              messageId: crossReviewApplyMessageId(loop.id, entry.number),
              runId: null,
              status: "starting",
              excludedFindingIds: excluded,
              ...(note === "" ? {} : { note }),
              decisions: [],
            },
          }));
        }),
      );
      if (answered.phase === "finished") yield* removeSnapshots(answered);
      else yield* run(answered.id);
      return answered;
    },
  );

  const listThread: CrossReviewServiceShape["listThread"] = (threadId) =>
    store.listThread(threadId).pipe(Effect.map((loops) => loops.slice(-LOOPS_SENT_PER_THREAD)));

  const subscribeThread: CrossReviewServiceShape["subscribeThread"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before the read, so a change in between still arrives.
        const subscription = yield* PubSub.subscribe(changes);
        const loops = yield* listThread(input.threadId);
        return Stream.concat(
          Stream.make({ type: "snapshot", loops } as const),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((loop) => loop.threadId === input.threadId),
            Stream.map((loop) => ({ type: "upsert", loop }) as const),
          ),
        );
      }),
    );

  // A restart picks up every loop that was under way; one waiting for the user stays waiting.
  yield* store.listActive().pipe(
    Effect.flatMap((loops) =>
      Effect.forEach(
        loops.filter(
          (loop) => loop.phase !== "awaiting_send" && loop.phase !== "awaiting_next_round",
        ),
        (loop) => run(loop.id),
        { discard: true },
      ),
    ),
    Effect.catch((cause) => Effect.logWarning("Could not resume cross-reviews", { cause })),
    Effect.forkScoped,
  );

  return CrossReviewService.of({ start, stop, respond, listThread, subscribeThread });
});

export const layer = Layer.effect(CrossReviewService, make).pipe(
  Layer.provide(CrossReviewStore.layer),
);
