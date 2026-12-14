import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadReadInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type Project,
  type RepositoryIdentity,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import * as HandoffTestkit from "./handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { runScopedThreadWait: true });
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
const olderBox = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceStrategy"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The thread of every launch request the box ran, a repeated request included. */
  readonly launches: Ref.Ref<ReadonlyArray<ThreadId>>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** The queued run started there; one wait on it then ends without it, as a timed-out wait does. */
  readonly queuedStarted: Deferred.Deferred<void>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    launches: yield* Ref.make<ReadonlyArray<ThreadId>>([]),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    queuedStarted: yield* Deferred.make<void>(),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
  } satisfies BoxThread;
});

/** The box's projects: more than a page, with this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

const serveBox = (thread: BoxThread) =>
  servePeer(box, boxToolkitLayer(thread)).pipe(
    // New threads there start in a worktree, as a user can choose for every project.
    Effect.tap((served) => served.settings.updateSettings({ defaultThreadEnvMode: "worktree" })),
  );

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (thread: BoxThread) => {
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      // The run at work there: the later one once a message was sent to the thread.
      const activeRunId = (yield* Ref.get(thread.sent)).length === 0 ? runId : boxLaterRunId;
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access", activeRunId }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (status: OrchestrationV2Run["status"]) =>
    ({
      id: runId,
      threadId: ThreadId.make("thread:box"),
      ordinal: 1,
      status,
      modelSelection,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return shell === null
        ? (null as never)
        : {
            ...idleThreadProjection(shell),
            runs: runless
              ? []
              : [
                  runOf(status),
                  ...(sent.length === 0
                    ? []
                    : [
                        {
                          ...runOf(laterEnded ? "completed" : "running"),
                          id: boxLaterRunId,
                          ordinal: 2,
                        },
                      ]),
                ],
            providerTurns: (model === null
              ? []
              : [{ runAttemptId: "attempt:box", ordinal: 1, model }]) as never,
          };
    });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  let queuedStartSeen = false;
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: (threadId) =>
      projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) {
          yield* Deferred.await(thread.queuedStarted);
          if (queuedStartSeen) return yield* Effect.never;
          queuedStartSeen = true;
          return {
            threadId: input.threadId,
            run: { id: boxQueuedRunId, status: "running" } as OrchestrationV2Run,
            timedOut: true,
          };
        }
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // As the box does, the run's own task holds the wait; a message queued behind does not.
          if (
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            yield* Deferred.await(thread.nestedSettled);
          }
          const woke =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nestedReply)) !== null;
          // A restarted run is reported as its continuation, as the box follows the chain.
          const restarted = (yield* Ref.get(thread.restart))?.of;
          const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
          return {
            threadId: input.threadId,
            run: {
              id: latest(boxLaterRunId),
              status: Option.isSome(laterDone) ? "completed" : "running",
            } as OrchestrationV2Run,
            timedOut: Option.isNone(laterDone),
            ...(woke
              ? {
                  resultRun: {
                    id: latest(yield* Ref.get(thread.nestedRunId)),
                    status: "completed",
                  } as OrchestrationV2Run,
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled)
              ? { resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run }
              : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: {
            id: later ? boxLaterRunId : runId,
            status: later ? "completed" : yield* Ref.get(thread.status),
          } as OrchestrationV2Run,
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        if (options.afterPosition === 299 && options.itemId === undefined) {
          yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
        }
        if (
          (yield* Ref.get(thread.holdRead)) ||
          (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
        ) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const wakeReply = yield* Ref.get(thread.nestedReply);
        const wakeRunId = yield* Ref.get(thread.nestedRunId);
        const error = yield* Ref.get(thread.error);
        const laterError = yield* Ref.get(thread.laterError);
        const restart = yield* Ref.get(thread.restart);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(laterError === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-error"),
                    runId: boxLaterRunId,
                    text: laterError,
                    type: "error",
                  },
                ]),
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
                    type: "assistant_message",
                  },
                ]),
            ...(restart === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:restarted-reply"),
                    runId: continuationOf(restart.of),
                    text: restart.reply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const matching = visible
          .filter((entry) => entry.position > (options.afterPosition ?? -1))
          .slice(0, yield* Ref.get(thread.pageSize));
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: threadId,
            sourceItemId: id,
            item: {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
              ...(type === "error"
                ? { type, failure: { message: text } }
                : {
                    type: "assistant_message" as const,
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  }),
            } as never,
          })),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier: false,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({ type: "interrupt_requested", run: runOf("running") } as never),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                yield* Deferred.succeed(thread.stopStarted, undefined);
                yield* Deferred.await(thread.releaseStop);
              }),
            ),
            Effect.as({ sequence: 0, storedEvents: [] } as never),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as(
          (input.mode === "queue"
            ? { run: { id: boxQueuedRunId, status: "queued" }, delivery: "queued" }
            : { run: { id: boxLaterRunId, status: "running" }, delivery: "started" }) as never,
        ),
      ),
  } satisfies Partial<Threads>;
  const layerBoxThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
    getProjectThreadRecords: ((...args: Parameters<Threads["getProjectThreadRecords"]>) =>
      there(mocked.getProjectThreadRecords(args[0]), (real) =>
        real.getProjectThreadRecords(...args),
      )) as never,
    getThreadRecords: ((...args: Parameters<Threads["getThreadRecords"]>) =>
      there(mocked.getThreadRecords(args[0]), (real) => real.getThreadRecords(...args))) as never,
    getRunCount: (threadId) =>
      there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
    waitForThread: (input) =>
      there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
    getTimelinePage: (threadId, options) =>
      there(mocked.getTimelinePage(threadId, options), (real) =>
        real.getTimelinePage(threadId, options),
      ),
    getMessagesById: (threadId, ids) =>
      there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
    interruptThread: (input) =>
      there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
    dispatch: (command) =>
      there(mocked.dispatch(command), (real) =>
        recordStop(command.commandId, "thread.stop").pipe(
          Effect.when(Effect.succeed(command.type === "thread.stop")),
          Effect.andThen(real.dispatch(command)),
        ),
      ),
    stopDelegatedTasks: (input) =>
      there(mocked.stopDelegatedTasks(input), (real) =>
        recordStop(input.commandId, "delegated-tasks").pipe(
          Effect.andThen(real.stopDelegatedTasks(input)),
        ),
      ),
    sendToThread: (input) => there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
  });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    checkWorktreeBase: () => Effect.void,
    launch: (input) =>
      Ref.get(thread.runless).pipe(
        Effect.flatMap((runless) =>
          Ref.set(thread.launched, input.threadId!).pipe(
            Effect.andThen(Ref.update(thread.launches, (seen) => [...seen, input.threadId!])),
            Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
            Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
            Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
            Effect.andThen(
              Ref.set(thread.launchedWith, {
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
                workspaceStrategy: input.workspaceStrategy,
              }),
            ),
            Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
            Effect.as({
              threadId: input.threadId,
              projection: {
                thread: {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection,
                },
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [
                        {
                          id: runId,
                          status: "running",
                          userMessageId: input.initialMessage.messageId,
                        },
                      ]
                    : [],
              },
              resumed: false,
            } as unknown as ThreadLaunch.ThreadLaunchResult),
          ),
        ),
      ),
  });
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(
      Layer.merge(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
    ),
    // A missing thread's read asks whether its id names a linked environment.
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({ get: () => Effect.succeedNone })),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
    ),
    // A new worktree without a base starts from the project's default remote branch. A launch
    // that names no workspace gets the box's worktree default, from its checkout on `main`.
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        resolvePrimaryRemoteName: () => Effect.succeed("origin"),
        resolveDefaultBranchName: () => Effect.succeed("main"),
        execute: ({ args }) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: args[0] === "symbolic-ref" ? "main\n" : "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
      }),
    ),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([boxClaude]),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([boxClaude.instanceId]),
      }),
    ),
    Layer.provide(
      Layer.merge(
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
      ),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(Option.fromNullishOr(boxProjects.find((project) => project.id === id))),
        // More than a page, so finding the project with this repository pages.
        listPage: ({ cursor, limit }) =>
          Effect.succeed({
            projects: boxProjects.slice(cursor, cursor + limit),
            nextCursor: cursor + limit < boxProjects.length ? cursor + limit : null,
          }),
      }),
    ),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(NodeServices.layer),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
              take: Effect.never,
            },
          ),
        },
      ),
    );
    const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(layerReceipts),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              // A cold enrichment cache: the project itself reports no identity yet.
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/home/me/app",
                  repositoryIdentity: null,
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: (cwd) =>
                Effect.succeed(
                  cwd === "/home/me/app"
                    ? ({ canonicalKey: "github.com/acme/app" } as RepositoryIdentity)
                    : null,
                ),
            }),
          ),
          Layer.provide(layerReceipts),
        ),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      /** How many launches are kept here: unanswered ones, and answered late ones whose key still names an open task. */
      unsettledLaunches: Context.get(linking, SqlClient.SqlClient)`
        SELECT task_id FROM peer_delegation_launches
      `.pipe(Effect.map((rows) => rows.length)),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      worker: Context.get(here, EffectWorker.OrchestrationEffectWorkerV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        if (dropRead?.(rpc.params.arguments)) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

/** The laptop's stops sent to the box. While `losing`, the box runs each one and its reply is lost. */
const captureStops = (nativeFetch: typeof globalThis.fetch) => {
  const state = { losing: false, sent: [] as Array<OrchestratorMcpThreadInterruptInput> };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    const rpc: {
      params?: { name?: string; arguments?: OrchestratorMcpThreadInterruptInput };
    } = body?.startsWith("{") ? JSON.parse(body) : {};
    if (rpc.params?.name !== "t3_thread_interrupt" || rpc.params.arguments === undefined) {
      return nativeFetch(input, init);
    }
    state.sent.push(rpc.params.arguments);
    const response = await nativeFetch(input, init);
    if (!state.losing) return response;
    await response.text();
    return new Response(null, { status: 503 });
  };
  return { state, fetch };
};

/** What an older box says with its bare error, which no task here may repeat. */
const BOX_ERROR_DETAIL = "The operation could not be completed: box-detail-7c2e";

/**
 * The laptop's launch requests to the box. While `losing`, the box runs each one and its reply
 * becomes an HTTP timeout or gateway error, or is cut short when `truncated`. While `arriving`
 * is off, only `late` delivers a request. `hang` holds the first reply until the laptop shuts
 * down or the request times out. A session's handshake waits for `setup`.
 */
const captureLaunches = (nativeFetch: typeof globalThis.fetch, hang = false) => {
  const state = {
    losing: !hang,
    truncated: false,
    /** Loses each reply as the JSON-RPC internal error a defect in the box answers with. */
    internalError: false,
    /**
     * Answers each launch as an older box answers one it once refused: with a bare tool error.
     * When "late" the box runs the launch first, as a launch that fails behind its thread does.
     */
    erroring: false as boolean | "late",
    arriving: true,
    keys: [] as Array<string>,
    /** The workspace each launch request asked for, in order. */
    workspaces: [] as Array<unknown>,
    /** The `T3-Mode-Limit` each launch request left under, in order. */
    limits: [] as Array<string | null>,
    late: [] as Array<() => Promise<unknown>>,
    setup: undefined as Promise<void> | undefined,
  };
  const reached = Promise.withResolvers<void>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    const rpc: {
      method?: string;
      params?: {
        name?: string;
        arguments?: { clientRequestId: string; workspaceStrategy?: unknown };
      };
    } = body?.startsWith("{") ? JSON.parse(body) : {};
    if (rpc.method === "initialize" && state.setup !== undefined) {
      reached.resolve();
      await state.setup;
    }
    if (rpc.method !== "tools/call" || rpc.params?.name !== "t3_thread_launch") {
      return nativeFetch(input, init);
    }
    const first = state.keys.length === 0;
    state.keys.push(rpc.params.arguments?.clientRequestId ?? "");
    state.workspaces.push(rpc.params.arguments?.workspaceStrategy);
    state.limits.push(new Headers(init?.headers).get(McpInvocationContext.MODE_LIMIT_HEADER));
    if (state.erroring) {
      if (state.erroring === "late") await (await nativeFetch(input, init)).text();
      const failure = { code: "orchestration_error", message: BOX_ERROR_DETAIL };
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: JSON.stringify(failure) }], isError: true },
      });
    }
    if (!state.arriving) {
      state.late.push(() =>
        nativeFetch(input, { ...init, signal: null }).then((response) => response.text()),
      );
      return new Response(null, { status: 503 });
    }
    const response = await nativeFetch(input, init);
    if (hang && first) {
      await response.text();
      reached.resolve();
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      );
    }
    if (!state.losing) return response;
    await response.text();
    if (state.internalError) {
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32603, message: "Internal error" },
      });
    }
    return state.truncated
      ? new Response("{", { status: 200, headers: { "content-type": "application/json" } })
      : new Response(null, { status: first ? 408 : 503 });
  };
  return { state, fetch, reached: reached.promise };
};

/** Waits until the task here, or the parent's first one, has the thread its launch started there. */
const attachedTask = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId?: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          (taskId === undefined || stored.event.payload.id === taskId) &&
          stored.event.payload.remoteChild !== undefined,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect.each(["supplied", "generated", "another session"] as const)(
  "a launch whose reply is lost attaches its task to the thread it started (key %s)",
  (key) =>
    Effect.gen(function* () {
      const launches = captureLaunches(yield* FetchHttpClient.Fetch);
      // A reply cut short on the way back says as little as one that never came.
      launches.state.truncated = key === "generated";
      // So does an internal error, which the box can answer with after it started the thread.
      launches.state.internalError = key === "another session";
      const anotherSession = {
        ...parentScope,
        requestNamespace: "provider-session:laptop-parent-2",
      };
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
          const retries = yield* steppedRetries;
          const sql = Context.get(database, SqlClient.SqlClient);
          const a = yield* makeLaptop(database, offers, linking).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const input = {
            task: "Run the full suite on the box.",
            target: { environmentId: box.environmentId },
            ...(key === "generated" ? {} : { clientRequestId: "suite-on-box" }),
          };
          // The key names this session's task in the box, so the same key for another
          // environment is refused, not answered with that task, and changes nothing here.
          const refusedElsewhere = Effect.gen(function* () {
            const sent = launches.state.keys.length;
            const elsewhere = yield* a.call("delegate_task", {
              ...input,
              target: { environmentId: "environment-other" },
            });
            expect(elsewhere.isError).toBe(true);
            expect(JSON.stringify(elsewhere.content)).toContain("for a task in Box");
            expect(launches.state.keys).toHaveLength(sent);
            expect(
              (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
            ).toHaveLength(1);
          });

          // The box starts the thread and its reply is lost. The caller still gets a task it
          // can check and cancel, not an error that invites a second launch. Asked at the same
          // time from another session, one of the two sends the launch and the other joins it.
          const [first, beside] = yield* Effect.all(
            [
              a.call("delegate_task", input),
              key === "another session"
                ? a.call("delegate_task", input, {
                    ...parentScope,
                    requestNamespace: "provider-session:laptop-parent-3",
                  })
                : Effect.void,
            ],
            { concurrency: "unbounded" },
          );
          expect(first.isError, JSON.stringify(first.content)).toBe(false);
          const task = first.structuredContent as { taskId: NodeId; remoteChild?: unknown };
          expect(task).toMatchObject({ status: "starting", childThreadId: null });
          if (beside !== undefined) {
            expect(beside.structuredContent).toMatchObject({ taskId: task.taskId });
          }
          expect(task.remoteChild).toBeUndefined();
          const index = yield* a.projections.listActiveShellIndex();
          expect(index.find((entry) => entry.id === parentThreadId)?.hasRemoteTasks).toBe(true);
          const started = yield* Ref.get(thread.launched);
          expect(started).not.toBeNull();

          // The follower asks again by itself; that reply is lost too.
          yield* Queue.take(retries.failed);
          if (key === "another session") {
            // An older build cannot decode a newer receipt. Its retry must leave the key
            // claimed so the build that understands the receipt can still attach the child.
            const store = Context.get(linking, SqlClient.SqlClient);
            const [row] = yield* store<{ payload_json: string }>`
              SELECT payload_json FROM peer_delegation_launches WHERE task_id = ${task.taskId}
            `;
            const sent = launches.state.keys.length;
            yield* store`UPDATE peer_delegation_launches SET payload_json = '{}'`;
            const retry = yield* a.call("delegate_task", input, anotherSession);
            expect(retry.isError).toBe(true);
            expect(launches.state.keys).toHaveLength(sent);
            expect(yield* a.unsettledLaunches).toBe(1);
            yield* store`UPDATE peer_delegation_launches SET payload_json = ${row!.payload_json}`;
          }
          if (key !== "generated") {
            // A caller that retries meanwhile joins the same launch, from a new session too.
            const retried = yield* a.call(
              "delegate_task",
              input,
              key === "supplied" ? parentScope : anotherSession,
            );
            expect(retried.structuredContent).toMatchObject({
              taskId: task.taskId,
              status: "starting",
            });
          }
          if (key === "supplied") yield* refusedElsewhere;

          launches.state.losing = false;
          if (key === "supplied") {
            // The answer comes, and the write that attaches its thread fails. The launch stays
            // kept and the thread there is left running, so the next look can attach it.
            yield* sql`
              CREATE TEMP TRIGGER fail_attach BEFORE INSERT ON orchestration_command_receipts
              WHEN NEW.command_type = 'delegated_task.remote.attach'
              BEGIN SELECT RAISE(ABORT, 'Failed to attach'); END
            `;
            yield* Queue.offer(retries.retry, undefined);
            yield* Queue.take(retries.failed);
            expect(yield* Ref.get(thread.stops)).toEqual([]);
            yield* sql`DROP TRIGGER fail_attach`;
          }
          yield* Queue.offer(retries.retry, undefined);
          const attached = yield* attachedTask(a, task.taskId);
          expect(attached?.remoteChild?.threadId).toBe(started);
          expect(attached).toMatchObject({ status: "running", result: null });
          expect(attached?.remoteLaunch).toBeUndefined();
          // Every send named the launch the same way, so the box started one thread.
          expect(launches.state.keys.length).toBeGreaterThan(1);
          expect(new Set(launches.state.keys).size).toBe(1);
          expect(new Set(yield* Ref.get(thread.launches))).toEqual(new Set([started]));
          if (key !== "generated") {
            // A retry that comes only now, with the task already running, still joins it.
            const sent = launches.state.keys.length;
            const late = yield* a.call(
              "delegate_task",
              input,
              key === "supplied" ? parentScope : anotherSession,
            );
            expect(late.structuredContent).toMatchObject({
              taskId: task.taskId,
              status: "running",
            });
            expect(launches.state.keys).toHaveLength(sent);
          }

          if (key === "another session") {
            yield* sql`
              CREATE TEMP TRIGGER fail_complete BEFORE INSERT ON orchestration_command_receipts
              WHEN NEW.command_type = 'delegated_task.remote.complete'
              BEGIN SELECT RAISE(ABORT, 'Failed to complete'); END
            `;
          }
          yield* Ref.set(thread.reply, "All green.");
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          if (key === "another session") {
            // A failed result write must keep the key until the result commits.
            yield* Queue.take(retries.failed);
            yield* sql`DROP TRIGGER fail_complete`;
            const retry = yield* a.call("delegate_task", input, anotherSession);
            expect(retry.structuredContent).toMatchObject({ taskId: task.taskId });
            yield* Queue.offer(retries.retry, undefined);
          }
          expect(yield* taskResult(a, task.taskId)).toMatchObject({
            status: "completed",
            result: "All green.",
          });
          expect(
            (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
          ).toHaveLength(1);
          // This session's task still owns its key after completion.
          if (key === "supplied") yield* refusedElsewhere;

          // Once the task ended, the same request is a launch of its own again.
          const again = yield* a.call(
            "delegate_task",
            key === "supplied" ? { ...input, clientRequestId: "suite-on-box-2" } : input,
            key === "another session" ? anotherSession : parentScope,
          );
          expect(again.isError, JSON.stringify(again.content)).toBe(false);
          expect(again.structuredContent).toMatchObject({
            remoteChild: { environmentId: box.environmentId },
          });
          expect((again.structuredContent as { taskId: NodeId }).taskId).not.toBe(task.taskId);
          expect(new Set(yield* Ref.get(thread.launches)).size).toBe(2);
          expect(yield* a.unsettledLaunches).toBe(0);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
      );
    }),
);

it.effect("a failed first task write recovers the accepted child without stopping it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const sql = Context.get(database, SqlClient.SqlClient);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* sql`
        CREATE TEMP TRIGGER fail_task BEFORE INSERT ON orchestration_command_receipts
        WHEN NEW.command_type = 'delegated_task.remote.request'
        BEGIN SELECT RAISE(ABORT, 'Failed to record task'); END
      `;
      const first = yield* a.call("delegate_task", {
        task: "Run the full suite on the box.",
        target: { environmentId: box.environmentId },
        clientRequestId: "suite-on-box",
      });
      expect(first.isError).toBe(true);
      expect(yield* a.unsettledLaunches).toBe(1);
      yield* Queue.take(retries.failed);
      yield* sql`DROP TRIGGER fail_task`;
      yield* Queue.offer(retries.retry, undefined);
      const attached = yield* attachedTask(a);
      expect(attached?.remoteChild?.threadId).toBe(yield* Ref.get(thread.launched));
      expect((yield* delegateToBox(a)).taskId).toBe(attached?.id);
      expect(yield* Ref.get(thread.stops)).toEqual([]);
      expect(yield* Ref.get(thread.launches)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a launch whose answer is held gives each caller its task when the wait runs out", () =>
  Effect.gen(function* () {
    const launches = captureLaunches(yield* FetchHttpClient.Fetch, true);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const input = {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        };

        // The box starts the thread and holds its answer. Neither the caller nor a retry of
        // it from another session may wait for as long as the box does.
        const first = yield* a.call("delegate_task", input).pipe(Effect.forkScoped);
        yield* Effect.promise(() => launches.reached);
        const retried = yield* a
          .call("delegate_task", input, {
            ...parentScope,
            requestNamespace: "provider-session:laptop-parent-2",
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("30 seconds");
        const task = (yield* Fiber.join(first)).structuredContent as { taskId: NodeId };
        expect(task).toMatchObject({ status: "starting", childThreadId: null });
        expect((yield* Fiber.join(retried)).structuredContent).toMatchObject({
          taskId: task.taskId,
        });

        // Asked again under the same key, the box answers with the thread that send started.
        const attached = yield* attachedTask(a, task.taskId);
        expect(attached?.remoteChild?.threadId).toBe(yield* Ref.get(thread.launched));
        expect(new Set(yield* Ref.get(thread.launches)).size).toBe(1);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
    );
  }),
);

it.effect("a launch the box accepted before a restart is attached and followed once", () =>
  Effect.gen(function* () {
    const launches = captureLaunches(yield* FetchHttpClient.Fetch, true);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        // The laptop goes down with the request in flight: the box has the thread, and the
        // laptop has only the launch it kept before sending.
        const before = yield* makeLaptop(database, offers, linking);
        yield* linkTo(before.links, b, "full-access");
        yield* seedParent(before);
        yield* before
          .call("delegate_task", {
            task: "Run the full suite on the box.",
            target: { environmentId: box.environmentId },
          })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => launches.reached);
        const started = yield* Ref.get(thread.launched);
        expect(started).not.toBeNull();
        expect((yield* before.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual(
          [],
        );
        expect(yield* before.unsettledLaunches).toBe(1);

        // It comes back with the parent's run over, as a restart leaves it.
        const retries = yield* steppedRetries;
        const after = yield* makeLaptop(database, offers, linking).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        const parentRun = (yield* after.orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        );
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        yield* after.sink.write({
          commandId: CommandId.make("command:end-parent-run-over-restart"),
          events: [
            {
              id: EventId.make("event:end-parent-run-over-restart"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...parentRun, status: "interrupted", completedAt: now },
            },
          ],
        });
        // A failed scan cannot leave the accepted launch waiting for another restart.
        const sql = Context.get(linking, SqlClient.SqlClient);
        yield* sql`CREATE TEMP VIEW peer_delegation_launches AS SELECT * FROM unavailable`;
        yield* after.remote.start();
        yield* Queue.take(retries.failed);
        yield* sql`DROP VIEW temp.peer_delegation_launches`;
        yield* Queue.offer(retries.retry, undefined);
        const attached = yield* attachedTask(after);
        if (attached === undefined) return yield* Effect.die("The launch was not recovered.");
        const task = attached.id;
        expect(attached.remoteChild?.threadId).toBe(started);
        expect(new Set(launches.state.keys).size).toBe(1);
        expect(new Set(yield* Ref.get(thread.launches))).toEqual(new Set([started]));

        yield* Ref.set(thread.reply, "Finished across the restart.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(after, task)).toMatchObject({
          status: "completed",
          result: "Finished across the restart.",
        });
        // Read once the task has its result: its launch is forgotten after the attach is
        // recorded, so the attach alone does not say it is gone yet.
        expect(yield* after.unsettledLaunches).toBe(0);
        expect(
          (yield* after.orchestrator.getThreadProjection(parentThreadId)).subagents,
        ).toHaveLength(1);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
    );
  }),
);

it.effect.each(["worktree", "shared"] as const)(
  "a %s launch that never arrived asks for the same checkout after a restart",
  (isolation) =>
    Effect.gen(function* () {
      const launches = captureLaunches(yield* FetchHttpClient.Fetch);
      launches.state.arriving = false;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
          // No send reaches the box before the laptop goes down with its task launching.
          const taskId = yield* Effect.scoped(
            Effect.gen(function* () {
              const retries = yield* steppedRetries;
              const before = yield* makeLaptop(database, offers, linking).pipe(
                Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
              );
              yield* linkTo(before.links, b, "full-access");
              yield* seedParent(before);
              const delegated = yield* before.call("delegate_task", {
                task: "Run the full suite on the box.",
                target: { environmentId: box.environmentId },
                isolation,
              });
              expect(delegated.structuredContent).toMatchObject({ status: "starting" });
              yield* Queue.take(retries.failed);
              return (delegated.structuredContent as { taskId: NodeId }).taskId;
            }),
          );
          expect(yield* Ref.get(thread.launched)).toBeNull();

          launches.state.arriving = true;
          launches.state.losing = false;
          const after = yield* makeLaptop(database, offers, linking);
          yield* after.remote.start();
          const attached = yield* attachedTask(after, taskId);
          expect(attached?.remoteChild?.threadId).toBe(yield* Ref.get(thread.launched));
          // Every send asked for the same launch and checkout, so neither a retry nor the
          // box's worktree default changes where the task runs.
          expect(launches.state.keys.length).toBeGreaterThan(2);
          expect(new Set(launches.state.keys).size).toBe(1);
          expect(launches.state.workspaces).toEqual(
            launches.state.keys.map(() =>
              isolation === "worktree"
                ? { type: "worktree", startFromOrigin: true }
                : { type: "root" },
            ),
          );
          expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual(
            isolation === "worktree"
              ? { type: "worktree", startFromOrigin: true, baseRef: "origin/main" }
              : { type: "root" },
          );
          expect(yield* Ref.get(thread.launches)).toHaveLength(1);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
      );
    }),
);

it.effect.each(["task_cancel", "row Stop", "parent Stop", "Stop commit"] as const)(
  "%s on a task whose launch reply was lost reaches the peer after a restart",
  (ending) =>
    Effect.gen(function* () {
      const launches = captureLaunches(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
          // The task ends here while nothing says what its launch started there.
          const launching = yield* Effect.scoped(
            Effect.gen(function* () {
              const retries = yield* steppedRetries;
              const before = yield* makeLaptop(database, offers, linking).pipe(
                Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
              );
              yield* linkTo(before.links, b, "full-access");
              yield* seedParent(before);
              const delegated = yield* before.call("delegate_task", {
                task: "Run the full suite on the box.",
                target: { environmentId: box.environmentId },
              });
              const task = delegated.structuredContent as { taskId: NodeId };
              yield* Queue.take(retries.failed);
              const pending = (yield* before.orchestrator.getThreadProjection(
                parentThreadId,
              )).subagents.find((candidate) => candidate.id === task.taskId)!;
              if (ending === "task_cancel") {
                const cancelled = yield* before.call("task_cancel", { taskId: task.taskId });
                expect(cancelled.structuredContent).toMatchObject({ status: "cancel_requested" });
              } else if (ending === "row Stop") {
                yield* before.orchestrator.dispatch({
                  type: "subagent.stop",
                  threadId: parentThreadId,
                  runId: parentRunId,
                  subagentId: task.taskId,
                  commandId: CommandId.make("command:stop:launching-task"),
                });
                expect(yield* taskResult(before, task.taskId)).toMatchObject({
                  remoteLaunch: { stopScope: "run" },
                  completionDelivery: { state: "disposed" },
                });
              } else if (ending === "parent Stop") {
                yield* before.threads.stopDelegatedTasks({
                  threadId: parentThreadId,
                  commandId: CommandId.make("command:stop:laptop-parent-launching"),
                });
              } else {
                // No effect worker runs here, so the effect that stops delegated tasks stays
                // queued. The task has ended all the same: left open until that effect ran,
                // its follower could ask the launch again and start the task after Stop.
                yield* before.orchestrator.dispatch({
                  type: "thread.stop",
                  commandId: CommandId.make("command:thread-stop:laptop-parent-launching"),
                  threadId: parentThreadId,
                });
                const parent = yield* before.orchestrator.getThreadProjection(parentThreadId);
                const ended = { status: "interrupted", result: "Stopped with its parent." };
                expect(
                  parent.subagents.find((stopped) => stopped.id === task.taskId),
                ).toMatchObject({
                  ...ended,
                  completionDelivery: { state: "disposed", observedByRunId: null },
                });
                expect(
                  parent.turnItems.find(
                    (item) => item.type === "subagent" && item.subagentId === task.taskId,
                  ),
                ).toMatchObject(ended);
              }
              expect(yield* taskResult(before, task.taskId)).toMatchObject({
                status: ending === "task_cancel" ? "cancelled" : "interrupted",
              });
              return pending;
            }),
          );
          const taskId = launching.id;
          expect(yield* Ref.get(thread.launched)).not.toBeNull();
          expect(yield* Ref.get(thread.interrupted)).toBe(0);

          launches.state.losing = false;
          const sent = launches.state.keys.length;
          const after = yield* makeLaptop(database, offers, linking);
          yield* after.remote.start();
          // Its thread there is found by the id its launch names, then stopped once. An ended
          // task is never launched again, which could start it there only to stop it.
          const stopped = yield* stoppedThere(after, taskId, null);
          expect(stopped?.remoteChild?.threadId).toBe(yield* Ref.get(thread.launched));
          expect(stopped?.status).toBe(ending === "task_cancel" ? "cancelled" : "interrupted");
          // A cancel that read the launch before Stop must not reopen the confirmed stop.
          const sequence = yield* after.threads.getThreadEventSequence(parentThreadId);
          yield* after.remote.cancel(parentScope, launching, { clientRequestId: "late-cancel" });
          expect(yield* after.threads.getThreadEventSequence(parentThreadId)).toBe(sequence);
          if (ending === "Stop commit") {
            // The queued effect of that Stop must not add a second stop after attachment.
            expect(yield* after.worker.drain()).toBeGreaterThan(0);
            const parent = yield* after.orchestrator.getThreadProjection(parentThreadId);
            expect(parent.subagents.find((task) => task.id === taskId)?.remoteChild).toEqual(
              stopped?.remoteChild,
            );
          }
          expect(yield* Ref.get(thread.stops)).toEqual(
            ending === "row Stop" ? ["interrupt"] : ["thread.stop", "delegated-tasks"],
          );
          expect(launches.state.keys).toHaveLength(sent);
          expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
          expect(yield* after.unsettledLaunches).toBe(0);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
      );
    }),
);

it.effect(
  "a task cancelled before its launch arrived starts nothing there, and stops what arrives late",
  () =>
    Effect.gen(function* () {
      const launches = captureLaunches(yield* FetchHttpClient.Fetch);
      launches.state.arriving = false;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const retries = yield* steppedRetries;
          const a = yield* makeLaptop(database, offers).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* a.call("delegate_task", {
            task: "Run the full suite on the box.",
            target: { environmentId: box.environmentId },
          });
          const { taskId } = delegated.structuredContent as { taskId: NodeId };
          yield* Queue.take(retries.failed);
          const cancelled = yield* a.call("task_cancel", { taskId });
          expect(cancelled.structuredContent).toMatchObject({ status: "cancel_requested" });
          const sent = launches.state.keys.length;
          launches.state.arriving = true;

          // The follower only looks for the thread the launch names there. Asking for the
          // launch again would start the task on the box after it was cancelled.
          yield* Queue.offer(retries.retry, undefined);
          yield* Queue.take(retries.failed);
          expect(yield* Ref.get(thread.launched)).toBeNull();
          expect(launches.state.keys).toHaveLength(sent);
          expect(yield* a.unsettledLaunches).toBe(1);

          // The first send gets through only now, and the box holds its answer to the next
          // look. A look with no answer is no miss, however long after the cancel: it runs
          // out, and the launch stays kept for another look.
          yield* Effect.promise(() => launches.state.late[0]!());
          yield* Ref.set(thread.holdRead, true);
          yield* Queue.offer(retries.retry, undefined);
          yield* Deferred.await(thread.readStarted);
          yield* TestClock.adjust("6 minutes");
          yield* Queue.take(retries.failed);
          expect(yield* a.unsettledLaunches).toBe(1);
          yield* Ref.set(thread.holdRead, false);
          yield* Deferred.succeed(thread.releaseRead, undefined);

          // Not there yet was not never: the look after that finds the thread and stops it. The
          // box holds that answer too. The stop runs out as the look did, is not recorded here,
          // and is sent again under the same key, which the box runs once.
          yield* Ref.set(thread.holdFirstStop, true);
          yield* Queue.offer(retries.retry, undefined);
          yield* Deferred.await(thread.stopStarted);
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(retries.failed);
          const unstopped = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents[0]
            ?.remoteChild;
          expect(unstopped?.threadId).toBe(yield* Ref.get(thread.launched));
          expect(unstopped?.stoppedThere).not.toBe(true);
          yield* Deferred.succeed(thread.releaseStop, undefined);
          yield* Queue.offer(retries.retry, undefined);
          const stopped = yield* stoppedThere(a, taskId, null);
          expect(stopped?.remoteChild?.threadId).toBe(yield* Ref.get(thread.launched));
          expect(stopped?.status).toBe("cancelled");
          expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
          expect(launches.state.keys).toHaveLength(sent);
          expect(yield* a.unsettledLaunches).toBe(0);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
      );
    }),
);

it.effect.each(["over a link made since", "above modes lowered since"] as const)(
  "a launch left without an answer is not launched again %s",
  (change) =>
    Effect.gen(function* () {
      const launches = captureLaunches(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const retries = yield* steppedRetries;
          const a = yield* makeLaptop(database, offers).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* a.call("delegate_task", {
            task: "Run the full suite on the box.",
            target: { environmentId: box.environmentId },
            runtimeMode: "full-access",
          });
          const { taskId } = delegated.structuredContent as { taskId: NodeId };
          yield* Queue.take(retries.failed);
          const sent = launches.state.keys.length;
          const started = yield* Ref.get(thread.launched);

          if (change === "over a link made since") {
            // Linking again is another session on the box, where the same key is a new launch:
            // sending it would start a second thread beside the one the first send started.
            yield* linkTo(a.links, b, "full-access");
          } else {
            // The box now refuses the launch's mode before it looks for the first send.
            yield* a.orchestrator.dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("command:lower-laptop-parent"),
              threadId: parentThreadId,
              runtimeMode: "approval-required",
            });
          }
          launches.state.losing = false;
          yield* Queue.offer(retries.retry, undefined);
          const ended = yield* Effect.raceFirst(taskResult(a, taskId), attachedTask(a, taskId));
          expect(new Set(yield* Ref.get(thread.launches))).toEqual(new Set([started]));

          if (change === "above modes lowered since") {
            // Refused, the thread the first send started is found by its id and followed.
            expect(ended).toMatchObject({ status: "running", remoteChild: { threadId: started } });
            return;
          }
          expect(ended).toMatchObject({ status: "failed" });
          expect(ended?.result).toContain("may still be running");
          expect(launches.state.keys).toHaveLength(sent);
          // It never had a thread there, and still reads as the task that failed.
          const status = yield* a.call("task_status", { taskId });
          expect(status.structuredContent).toMatchObject({ taskId, status: "failed" });
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
      );
    }),
);

it.effect.each([
  { refused: "for its mode", ending: "arrives late" },
  { refused: "with a bare error", ending: "never arrives" },
] as const)(
  "a launch refused $refused when asked again is only looked for after that, and its first send $ending",
  ({ refused, ending }) =>
    Effect.gen(function* () {
      const launches = captureLaunches(yield* FetchHttpClient.Fetch);
      launches.state.arriving = false;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
          const retries = yield* steppedRetries;
          const a = yield* makeLaptop(database, offers, linking).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const setParentMode = (runtimeMode: "approval-required" | "full-access") =>
            a.orchestrator.dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make(`command:parent-${runtimeMode}`),
              threadId: parentThreadId,
              runtimeMode,
            });
          const delegated = yield* a.call("delegate_task", {
            task: "Run the full suite on the box.",
            target: { environmentId: box.environmentId },
            runtimeMode: "full-access",
          });
          const { taskId } = delegated.structuredContent as { taskId: NodeId };
          yield* Queue.take(retries.failed);

          // The box refuses the launch now, while its first send is still on the way, so the
          // task stays open and its follower looks again later. An older box answers a launch
          // it once refused with a bare error on every send, which says nothing of that send.
          const sql = Context.get(linking, SqlClient.SqlClient);
          if (refused === "for its mode") {
            yield* setParentMode("approval-required");
            yield* sql`
              CREATE TEMP TRIGGER fail_refusal BEFORE UPDATE ON peer_delegation_launches
              WHEN json_type(NEW.payload_json, '$.refused') = 'object'
              BEGIN SELECT RAISE(ABORT, 'Failed to save refusal'); END
            `;
          } else launches.state.erroring = true;
          launches.state.arriving = true;
          launches.state.losing = false;
          yield* Queue.offer(retries.retry, undefined);
          expect(
            yield* Effect.raceFirst(Queue.take(retries.failed), taskResult(a, taskId)),
          ).toBeUndefined();
          const sent = launches.state.keys.length;
          if (refused === "for its mode") yield* sql`DROP TRIGGER fail_refusal`;
          // Refused no longer, it is still not sent: that could start a second thread there.
          // A send would attach that thread, or end the task, with no retry to wait for.
          yield* setParentMode("full-access");
          launches.state.erroring = false;
          yield* Queue.offer(retries.retry, undefined);
          const settled = yield* Effect.raceAllFirst([
            Queue.take(retries.failed),
            attachedTask(a, taskId),
            taskResult(a, taskId),
          ]);
          expect(launches.state.keys).toHaveLength(sent);
          expect(settled).toBeUndefined();
          expect(yield* Ref.get(thread.launched)).toBeNull();
          expect(yield* a.unsettledLaunches).toBe(1);

          if (ending === "arrives late") {
            yield* Effect.promise(() => launches.state.late[0]!());
            // A restart keeps the refusal, so the thread is found and nothing is sent.
            const after = yield* makeLaptop(database, offers, linking);
            yield* after.remote.start();
            expect(yield* attachedTask(after, taskId)).toMatchObject({
              status: "running",
              remoteChild: { threadId: yield* Ref.get(thread.launched) },
            });
          } else {
            yield* TestClock.adjust("5 minutes");
            yield* Queue.offer(retries.retry, undefined);
            const failed = yield* taskResult(a, taskId);
            expect(failed).toMatchObject({ status: "failed" });
            expect(failed?.result).toContain("may still be running");
            expect(failed?.result).not.toContain("box-detail");
          }
          expect(launches.state.keys).toHaveLength(sent);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
      );
    }),
);

it.effect.each(["found", "missing", "not answered"] as const)(
  "a first send answered with a bare error is not sent again, and its thread is looked for (%s)",
  (look) =>
    Effect.gen(function* () {
      let unanswered = look === "not answered";
      const launches = captureLaunches(yield* FetchHttpClient.Fetch);
      // The box can fail a launch behind the thread it started, with the bare error of a refusal.
      launches.state.erroring = look === "missing" ? true : "late";
      const { fetch } = captureThreadReads(launches.fetch, () => unanswered);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const retries = yield* steppedRetries;
          const a = yield* makeLaptop(database, offers).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* a.call("delegate_task", {
            task: "Run the full suite on the box.",
            target: { environmentId: box.environmentId },
          });
          if (look === "missing") {
            // Nothing started there, so the caller hears the refusal and nothing is kept.
            expect(delegated.isError).toBe(true);
            expect(
              (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents,
            ).toHaveLength(0);
            expect(yield* a.unsettledLaunches).toBe(0);
          } else {
            expect(delegated.isError, JSON.stringify(delegated.content)).toBe(false);
            const { taskId } = delegated.structuredContent as { taskId: NodeId };
            if (look === "not answered") {
              // The task stays open, and its launch is kept as one that is only looked for.
              yield* Queue.take(retries.failed);
              expect(yield* a.unsettledLaunches).toBe(1);
              unanswered = false;
              yield* Queue.offer(retries.retry, undefined);
            }
            expect(yield* attachedTask(a, taskId)).toMatchObject({
              result: null,
              remoteChild: { threadId: yield* Ref.get(thread.launched) },
            });
          }
          expect(launches.state.keys).toHaveLength(1);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect("a launch whose caller was lowered as it left is not sent again under more", () =>
  Effect.gen(function* () {
    const launches = captureLaunches(yield* FetchHttpClient.Fetch);
    launches.state.arriving = false;
    const setup = Promise.withResolvers<void>();
    launches.state.setup = setup.promise;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const setParentMode = (runtimeMode: "auto-accept-edits" | "full-access") =>
          a.orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`command:parent-${runtimeMode}`),
            threadId: parentThreadId,
            runtimeMode,
          });

        // The caller is lowered while the launch's session is set up, after its grant was read.
        const [delegated] = yield* Effect.all(
          [
            a.call("delegate_task", {
              task: "Run the full suite on the box.",
              target: { environmentId: box.environmentId, projectId: boxProject },
            }),
            Effect.promise(() => launches.reached).pipe(
              Effect.andThen(setParentMode("auto-accept-edits")),
              Effect.andThen(Effect.sync(() => setup.resolve())),
            ),
          ],
          { concurrency: "unbounded" },
        );
        const { taskId } = delegated.structuredContent as { taskId: NodeId };
        // Its first send left under the modes the caller had by then, not its grant's.
        expect(launches.state.limits[0]).toBe("auto-accept-edits/default");
        yield* Queue.take(retries.failed);

        // Raised again, the launch still leaves as its first send did.
        yield* setParentMode("full-access");
        launches.state.arriving = true;
        launches.state.losing = false;
        yield* Queue.offer(retries.retry, undefined);
        yield* attachedTask(a, taskId);
        expect((yield* Ref.get(thread.launchedWith))?.runtimeMode).toBe("auto-accept-edits");
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, launches.fetch),
    );
  }),
);

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
        latestTerminalSummary: null,
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["no active parent run"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      yield* seedParent(a, parentModelSelection);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
      // A refusal started nothing there, so no task and no launch is kept for it.
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
      expect(yield* a.unsettledLaunches).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, access);
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        yield* seedParent(a, { ...modelSelection, options: [effort, mode] });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there never runs its model on the parent's instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.instanceId).toBe(
        boxClaude.instanceId,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["Working before the provider failed."])(
  "reports the failed remote run's error instead of its earlier reply (%s)",
  (reply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, reply);
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: error,
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "failed",
          summary: error,
          latestTerminalStatus: "failed",
          latestTerminalSummary: null,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // A page moves on by however many items the response budget left it.
          const remaining = (read: OrchestratorMcpThreadReadInput) =>
            timeline.length - (read.afterPosition ?? 0);
          expect(pages[0]).toMatchObject({
            view: "activity",
            limit: 100,
            maxCharsPerItem: 20_000,
          });
          expect(pages.slice(1).some((read) => remaining(read) > 100)).toBe(true);
          for (const read of pages.slice(1))
            expect(read.maxCharsPerItem).toBe(remaining(read) > 100 ? 1 : 20_000);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          expect(new Set(forwards).size).toBe(forwards.length);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "cancelled",
  "interrupted",
] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
        // Starts after the prompt, a cursor every peer accepts.
        expect(pages.at(0)?.afterPosition).toBe(0);
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled" || scenario === "interrupted") {
          // A run that did not complete keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills).toHaveLength(scenario === "long" ? 4 : 0);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, 0)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
const followUpsBehindEachOther = Effect.fnUntraced(function* (
  queueBehind = true,
  realRuns = false,
) {
  const thread = yield* makeBoxThread;
  const b = yield* serveBox(thread);
  const offers = yield* SubscriptionRef.make<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >([]);
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const a = yield* makeLaptop(database, offers);
  yield* a.remote.start();
  yield* linkTo(a.links, b, "full-access");
  yield* seedParent(a);
  const delegated = yield* delegateToBox(a);
  yield* Ref.set(thread.reply, "All green.");
  yield* Ref.set(thread.status, "completed");
  yield* Deferred.succeed(thread.finished, undefined);
  yield* taskResult(a, delegated.taskId);
  const remoteThreadId = delegated.remoteChild.threadId;
  if (realRuns) {
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create:box-follow-ups"),
      createdBy: "user",
      creationSource: "web",
      threadId: remoteThreadId,
      projectId: boxProject,
      title: "Suite on the box",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* Ref.set(thread.real, a.threads);
  }
  const send = (message: string, mode?: "queue") =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
          return (sent.structuredContent as { taskId: NodeId }).taskId;
        }),
      );
  const started = yield* send("Now run the slow suite too.");
  const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
  return { thread, a, b, started, queued, remoteThreadId, send };
});

it.effect.each([
  { lost: "a failed read", stopsSent: 2 },
  { lost: "the lost answer to its own stop", stopsSent: 4 },
] as const)(
  "cancelling a queued remote task leaves the rest of the queue unheld after $lost",
  ({ lost, stopsSent }) =>
    Effect.gen(function* () {
      let statusUnavailable = false;
      const stops = captureStops(yield* FetchHttpClient.Fetch);
      const { fetch } = captureThreadReads(
        stops.fetch,
        (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const retries = yield* steppedRetries;
          const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          const localMessageId = MessageId.make("message:box-local");
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:send:box-local"),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            messageId: localMessageId,
            text: "Summarize the suite results afterward.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
            ?.runId;
          expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
          const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
          expect(localRun?.status).toBe("queued");
          expect(localRun?.queueHeld ?? false).toBe(false);
          // Either the cancel cannot read the run, so it sends no stop, or the box cancels the
          // run for it and the answer is lost. Both leave the stop to the follower.
          if (lost === "a failed read") statusUnavailable = true;
          else stops.state.losing = true;
          const request = { taskId: queued, clientRequestId: "cancel-queued" };
          const cancel = yield* a.call("task_cancel", request);
          expect(cancel.structuredContent).toEqual({ taskId: queued, status: "cancel_requested" });

          const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);

          // The follower owes the stop and names the queued run alone. The box cancels that run
          // and the answer is lost. Sent again, the stop still names only that run, though the
          // run now reads as ended: a stop of the thread would end the work beside it.
          yield* Queue.take(retries.failed);
          statusUnavailable = false;
          stops.state.losing = true;
          yield* Queue.offer(retries.retry, undefined);
          yield* Queue.take(retries.failed);
          stops.state.losing = false;
          yield* Queue.offer(retries.retry, undefined);
          yield* stoppedThere(a, queued!, null);
          const repeated = yield* a.call("task_cancel", request);
          expect(repeated.structuredContent).toMatchObject({ status: "cancelled" });
          expect(stops.state.sent.map((stop) => [stop.runId, stop.stop])).toEqual(
            Array.from({ length: stopsSent }, () => [targetRunId, undefined]),
          );
          const ended = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(ended.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
      for (let i = 0; i < 50; i++) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:newer:${i}`),
          messageId: MessageId.make(`message:newer:${i}`),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          text: "Newer work",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const target = before.runs.find((run) => run.id === targetId)!;
      const active = before.runs.find((run) => run.status === "starting")!;
      expect(target.status).toBe("queued");
      expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);

      yield* a.call("task_cancel", { taskId: queued });

      const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      expect({
        target: runs.find((run) => run.id === targetId)?.status,
        active: runs.find((run) => run.id === active.id)?.status,
        newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
      }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling an active remote follow-up beyond the recent runs page stops its thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const active = before.runs.find((run) => run.id === activeId)!;
        expect(active.status).toBe("starting");
        expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

        yield* a.call("task_cancel", { taskId: started });

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          active: runs.find((run) => run.id === activeId)?.status,
          newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
        }).toEqual({ active: "interrupted", newerHeld: 50 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there is pending here until its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued } = yield* followUpsBehindEachOther();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === queued)?.status).toBe("pending");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there runs here once its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, queued } = yield* followUpsBehindEachOther();
      yield* Deferred.succeed(thread.queuedStarted, undefined);
      const started = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect(Option.isSome(started)).toBe(true);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
      expect(
        projection.turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)
          ?.status,
      ).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up ends here when its own run ends there, with another queued behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
      // The follow-up's run there ends after delegating a review of its own.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "Started the review.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, started).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The next send queues while the thread there is answering the review's result.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedReply, "The review found nothing.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up keeps its own answer when an older box names another's restarted run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
      yield* Ref.set(b.descriptor, olderBox);
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* Deferred.await(thread.nestedWaiting);

      // The send queued behind it runs and restarts there, and the box names that as the answer.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
      yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["running", "completed"] as const)("retries offline cancel (%s)", (status) =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      if (status === "completed") {
        yield* Ref.set(thread.status, status);
        yield* Ref.set(thread.sent, ["New work from the user"]);
      }
      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(
        status === "completed" ? ["interrupt"] : ["thread.stop", "delegated-tasks"],
      );
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
