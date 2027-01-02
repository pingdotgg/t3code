import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CaptainClaims from "./CaptainClaims.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

// Both machines are real: each has its own orchestrator and database, and the captain's reaches
// the other through a real link to its real /mcp.

const laptop = descriptorOf("environment-laptop", "Laptop", { captainClaims: true });
const box = descriptorOf("environment-box", "Box", {
  captainClaims: true,
  runScopedThreadWait: true,
});
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const captainId = ThreadId.make("thread:captain");
const loginId = ThreadId.make("thread:login");

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

/** Built again on the same database and links, a machine has restarted. */
const makeMachine = Effect.fn(function* (
  descriptor: ExecutionEnvironmentDescriptor,
  kept?: {
    readonly database: Context.Context<SqlClient.SqlClient>;
    readonly linking: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>;
  },
) {
  const database = kept?.database ?? (yield* SqlitePersistence.layerMemory.pipe(Layer.build));
  const linking = kept?.linking ?? (yield* layerLinkingEnvironment(descriptor).pipe(Layer.build));
  const layerDatabase = Layer.succeedContext(database);
  const layerThreads = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: `captain-claims-${descriptor.label}` },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          {
            databaseLayer: layerDatabase,
            runEffectWorker: false,
            settings: { captainsEnabled: true },
            continuationRequests: Layer.succeed(
              ProviderContinuationRequests.ProviderContinuationRequests,
              { offer: () => Effect.void, take: Effect.never },
            ),
          },
        ),
        ServerSettings.layerTest({ captainsEnabled: true }),
      ),
    ),
  );
  const context = yield* McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(DocumentText.layer),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(Layer.succeedContext(linking)),
    Layer.provideMerge(layerThreads),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-captain-claims-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
    Layer.build,
  );
  const threads = Context.get(context, ThreadManagement.ThreadManagementService);
  const read = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, []).pipe(Effect.map(({ thread }) => thread));
  const addThread = Effect.fn(function* (threadId: ThreadId, captain?: true) {
    yield* threads.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${threadId}`),
      threadId,
      projectId: ProjectId.make(`project:${descriptor.label}`),
      title: threadId.replace("thread:", ""),
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(captain ? { captain } : {}),
    });
  });
  /** Writes the state a provider's turn leaves, since nothing runs here. */
  const setRun = Effect.fn(function* (
    threadId: ThreadId,
    status: OrchestrationV2Run["status"],
    turn = "",
  ) {
    const now = yield* DateTime.now;
    const runId = RunId.make(`run:${threadId}`);
    const nodeId = NodeId.make(`node:${threadId}`);
    const done = status === "completed";
    const scope = { threadId, runId, nodeId, providerInstanceId: instanceId, occurredAt: now };
    yield* Context.get(context, EventSink.EventSinkV2).write({
      commandId: CommandId.make(`command:run:${threadId}:${status}${turn}`),
      events: [
        {
          ...scope,
          id: EventId.make(`event:node:${threadId}:${status}${turn}`),
          type: "node.updated",
          driver,
          payload: {
            id: nodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "root_turn",
            status: done ? "completed" : "running",
            countsForRun: true,
            providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: done ? now : null,
          },
        },
        {
          ...scope,
          id: EventId.make(`event:run:${threadId}:${status}${turn}`),
          type: "run.updated",
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`message:${threadId}`),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status,
            requestedAt: now,
            startedAt: now,
            completedAt: done ? now : null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return runId;
  });
  return {
    context,
    kept: { database, linking },
    threads,
    read,
    addThread,
    setRun,
    links: Context.get(linking, PeerLinks.PeerLinks),
    orchestrator: Context.get(context, Orchestrator.OrchestratorV2),
    claims: Context.get(context, CaptainClaims.CaptainClaims),
    remote: Context.get(context, RemoteDelegation.RemoteDelegation),
  };
});
type Machine = Effect.Success<ReturnType<typeof makeMachine>>;

const setup = Effect.fn(function* (options?: {
  readonly access?: "auto" | "full-access" | null;
  readonly box?: ExecutionEnvironmentDescriptor;
}) {
  const here = yield* makeMachine(laptop);
  const there = yield* makeMachine(box);
  const served = yield* servePeer(
    options?.box ?? box,
    Layer.mergeAll(McpHttpServer.layerOrchestratorToolkit, McpHttpServer.layerThreadToolkit).pipe(
      Layer.provide(Layer.succeedContext(there.context)),
    ),
  );
  if (options?.access !== null) yield* linkTo(here.links, served, options?.access ?? "full-access");
  yield* here.addThread(captainId, true);
  yield* there.addThread(loginId);
  return { here, there, served };
});

const move = (here: Machine, direction: "take" | "give_back", byCaptain?: true) =>
  here.claims.move({
    ...(byCaptain ? { byCaptain } : {}),
    captainThreadId: captainId,
    environmentId: box.environmentId,
    threadId: loginId,
    move: direction,
  });

/** The moves the captain's chat shows, oldest first. */
const notices = (here: Machine) =>
  here.threads
    .getThreadRecords(captainId, ["turnItems"])
    .pipe(
      Effect.map(({ turnItems }) =>
        turnItems.flatMap((item) =>
          item.type === "system_notice" && item.captainThread && item.status === "completed"
            ? [{ taken: item.captainThread.taken, told: item.captainThread.told }]
            : [],
        ),
      ),
    );

const tasks = (here: Machine) =>
  here.threads
    .getThreadRecords(captainId, ["subagents"])
    .pipe(Effect.map(({ subagents }) => subagents));

/** Waits for a state another fiber brings about in this thread. */
const until = <A, E>(
  machine: Machine,
  threadId: ThreadId,
  read: Effect.Effect<A, E>,
  done: (value: A) => boolean,
) =>
  machine.orchestrator.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
    Stream.mapEffect(() => read),
    Stream.filter(done),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

/** Drops the reply of each matching call after the other machine handled it. */
const losingReplies = Effect.map(
  FetchHttpClient.Fetch,
  (real) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, FetchHttpClient.Fetch, async (input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        const response = await real(input, init);
        if (!body.includes('"t3_thread_captain_claim"')) return response;
        await response.text();
        throw new TypeError("socket hang up");
      }),
);

const live = <E>(
  name: string,
  test: Effect.Effect<void, E, Layer.Success<typeof NodeHttpServer.layerTest> | Scope.Scope>,
) => it.live(name, () => Effect.scoped(test).pipe(Effect.provide(NodeHttpServer.layerTest)));

live(
  "a captain takes over an idle thread on another machine and gives it back",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const before = yield* there.read(loginId);

    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    assert.include(claim, { threadId: loginId, title: "login" });
    const taken = yield* there.read(loginId);
    assert.deepEqual(taken.delegatedFrom, {
      environmentId: laptop.environmentId,
      threadId: captainId,
      title: "captain",
      claimId: claim!.claimId,
    });
    // Nothing ran, so there is nothing to follow or to wake for.
    assert.deepEqual(yield* tasks(here), []);
    // Its agent hears which machine the thread is on.
    const { turnItems } = yield* here.threads.getThreadRecords(captainId, ["turnItems"]);
    assert.isTrue(
      turnItems.some(
        (item) =>
          item.type === "system_notice" &&
          item.captainThread?.environmentId === box.environmentId &&
          item.captainThread.taken,
      ),
    );

    assert.deepEqual(yield* move(here, "give_back"), { settled: true });
    const after = yield* there.read(loginId);
    assert.isUndefined(after.delegatedFrom);
    assert.deepEqual(after.lineage, before.lineage);
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
  }),
);

live(
  "a thread on another machine is news again only when it worked while it was away",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* there.setRun(loginId, "completed");
    // As its captain took it, the captain knows of it.
    yield* move(here, "take", true);
    yield* move(here, "give_back");
    yield* move(here, "take");
    assert.deepEqual(yield* notices(here), [{ taken: true, told: true }]);

    yield* move(here, "give_back");
    yield* there.setRun(loginId, "running", "again");
    yield* there.setRun(loginId, "completed", "again");
    yield* move(here, "take");
    assert.deepEqual(yield* notices(here), [
      { taken: true, told: true },
      { taken: false, told: false },
      { taken: true, told: false },
    ]);
  }),
);

live(
  "work under way there wakes a captain that has not run yet",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    const runId = yield* there.setRun(loginId, "running");
    yield* move(here, "take");
    const [task] = yield* tasks(here);
    assert.include(task, { status: "running", runId: null });
    assert.strictEqual(task?.remoteChild?.runId, runId);
    // The run it has since owns the wake.
    const captainRun = yield* here.setRun(captainId, "running");
    yield* there.setRun(loginId, "completed");
    const [ended] = yield* until(
      here,
      captainId,
      tasks(here),
      ([current]) => current?.result != null,
    );
    assert.include(ended, { status: "completed", runId: captainRun });
    assert.notStrictEqual(ended?.completionDelivery?.state, "disposed");
  }),
);

live(
  "a thread given back keeps working, and neither reports to the captain nor stops with it",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* here.setRun(captainId, "running");
    yield* there.setRun(loginId, "running");
    yield* move(here, "take");
    yield* move(here, "give_back");
    const [task] = yield* tasks(here);
    assert.include(task, { status: "cancelled" });
    assert.strictEqual(task?.completionDelivery?.state, "disposed");
    yield* here.threads.stopDelegatedTasks({
      threadId: captainId,
      commandId: CommandId.make("command:stop-captain"),
      reason: undefined,
      stoppedBy: undefined,
    });
    assert.isUndefined((yield* tasks(here))[0]?.remoteChild?.stopCount);
    const { runs } = yield* there.threads.getThreadRecords(loginId, ["runs"]);
    assert.strictEqual(runs[0]?.status, "running");
  }),
);

live(
  "what the captain sends to a taken thread reports back, until the user has it again",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.setRun(captainId, "running");
    yield* move(here, "take");
    const [claim] = (yield* here.read(captainId)).linkedThreads!;
    const runId = yield* there.setRun(loginId, "running");
    const send = (captainClaimId: string | null) =>
      here.remote.followUp(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "captain",
          thread: {
            threadId: captainId,
            providerSessionId: "captain",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        box.environmentId,
        { message: "Fix the failing test." },
        {
          threadId: loginId,
          messageId: MessageId.make(`message:send:${captainClaimId}`),
          runId,
          status: "running",
          delivery: "started",
          captainClaimId,
        },
      );
    assert.isDefined((yield* send(claim!.claimId)).taskId);
    const [task] = yield* tasks(here);
    assert.include(task, { prompt: "Fix the failing test.", title: "login" });
    assert.strictEqual(task?.remoteChild?.claimId, claim!.claimId);

    assert.isUndefined((yield* send(null)).taskId);
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
    assert.lengthOf(yield* tasks(here), 1);
  }),
);

live(
  "a user who takes the thread back on its own machine ends the takeover here too",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    yield* here.setRun(captainId, "running");
    yield* there.setRun(loginId, "running");
    yield* move(here, "take");
    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:take-back-there"),
      threadId: loginId,
      captainThreadId: null,
    });
    yield* there.setRun(loginId, "completed");
    yield* until(
      here,
      captainId,
      here.read(captainId),
      (captain) => captain.linkedThreads?.length === 0,
    );
    const [task] = yield* tasks(here);
    assert.include(task, { status: "cancelled" });
    assert.strictEqual(task?.completionDelivery?.state, "disposed");
  }),
);

live(
  "moving a thread back to the captain works when the user freed it unseen",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    yield* there.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:take-back-there"),
      threadId: loginId,
      captainThreadId: null,
    });
    assert.deepEqual(yield* move(here, "take"), { settled: true });
    const claims = (yield* here.read(captainId)).linkedThreads!;
    assert.lengthOf(claims, 1);
    assert.strictEqual((yield* there.read(loginId)).delegatedFrom?.claimId, claims[0]!.claimId);
  }),
);

live(
  "a release meant for another captain, or from a link that may not, frees nothing",
  Effect.gen(function* () {
    const { here, there, served } = yield* setup();
    yield* move(here, "take");
    const stale = yield* there.threads
      .dispatch({
        type: "thread.captain.assign",
        commandId: CommandId.make("command:stale-local-removal"),
        threadId: loginId,
        captainThreadId: null,
        expectedCaptainThreadId: ThreadId.make("thread:local-captain"),
      })
      .pipe(Effect.flip);
    assert.include(String(stale.cause), "Another captain");
    // The claim id is no secret: whoever can read the thread can read it.
    yield* linkTo(here.links, served, "auto");
    assert.deepEqual(yield* move(here, "give_back"), { settled: false });
    assert.isDefined((yield* there.read(loginId)).delegatedFrom);
  }),
);

live(
  "ending the role drops the results of its threads here and there from one wake",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.remote.start();
    const docsId = ThreadId.make("thread:docs");
    yield* here.addThread(docsId);
    const captainRun = yield* here.setRun(captainId, "completed");
    yield* here.setRun(docsId, "running");
    yield* there.setRun(loginId, "running");
    yield* here.threads.dispatch({
      type: "thread.captain.assign",
      commandId: CommandId.make("command:take-docs"),
      threadId: docsId,
      captainThreadId: captainId,
    });
    yield* move(here, "take");
    yield* here.setRun(docsId, "completed");
    yield* there.setRun(loginId, "completed");
    yield* until(here, captainId, tasks(here), (all) =>
      all.every((task) => task.completionDelivery?.state === "claimed"),
    );
    yield* here.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:end-role"),
      threadId: captainId,
      captain: false,
    });
    assert.deepEqual(
      (yield* tasks(here)).map((task) => task.completionDelivery?.state),
      ["disposed", "disposed"],
    );
    const { runs } = yield* here.threads.getThreadRecords(captainId, ["runs"]);
    const owner = runs.find((run) => run.id === captainRun);
    assert.isNull(owner?.delegatedCompletion?.delivery ?? null);
  }),
);

live(
  "a lost reply is an error and leaves the thread with the user",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    const failed = yield* move(here, "take").pipe(yield* losingReplies, Effect.flip);
    assert.strictEqual(failed.reason, "unreachable");
    assert.isUndefined((yield* there.read(loginId)).delegatedFrom);
    assert.isUndefined((yield* here.read(captainId)).linkedThreads);
  }),
);

live(
  "a machine that is asleep keeps its thread listed under the captain, to give back later",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* move(here, "take");
    const asleep = yield* move(here, "give_back").pipe(
      Effect.provideService(FetchHttpClient.Fetch, () =>
        Promise.reject(new TypeError("fetch failed")),
      ),
      Effect.flip,
    );
    assert.strictEqual(asleep.reason, "unreachable");
    assert.lengthOf((yield* here.read(captainId)).linkedThreads!, 1);
    assert.deepEqual(yield* move(here, "give_back"), { settled: true });
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
    assert.isUndefined((yield* there.read(loginId)).delegatedFrom);
  }),
);

live(
  "without a link, a captain keeps a thread it cannot give back, and its user can remove it",
  Effect.gen(function* () {
    const { here } = yield* setup();
    yield* move(here, "take");
    yield* here.links.unlink(box.environmentId);
    assert.strictEqual((yield* move(here, "give_back", true).pipe(Effect.flip)).reason, "refused");
    assert.lengthOf((yield* here.read(captainId)).linkedThreads!, 1);
    // The user's client then asks the thread's machine itself.
    assert.deepEqual(yield* move(here, "give_back"), { settled: false });
    assert.deepEqual((yield* here.read(captainId)).linkedThreads, []);
  }),
);

live(
  "a thread freed without a link is news again only when it worked while it was away",
  Effect.gen(function* () {
    const { here, there, served } = yield* setup();
    const freeWithoutLink = Effect.fn(function* (turn: string) {
      yield* here.links.unlink(box.environmentId);
      assert.deepEqual(yield* move(here, "give_back"), { settled: false });
      yield* there.threads.dispatch({
        type: "thread.captain.assign",
        commandId: CommandId.make(`command:take-back-there:${turn}`),
        threadId: loginId,
        captainThreadId: null,
      });
      yield* linkTo(here.links, served, "full-access");
    });
    yield* there.setRun(loginId, "completed");
    yield* move(here, "take", true);
    yield* freeWithoutLink("undone");
    yield* move(here, "take");
    assert.deepEqual(yield* notices(here), [{ taken: true, told: true }]);

    yield* freeWithoutLink("worked");
    yield* there.setRun(loginId, "running", "again");
    yield* there.setRun(loginId, "completed", "again");
    yield* move(here, "take");
    assert.deepEqual(yield* notices(here), [
      { taken: true, told: true },
      { taken: false, told: false },
      { taken: true, told: false },
    ]);
  }),
);

live(
  "ending the role gives its linked threads back",
  Effect.gen(function* () {
    const { here, there } = yield* setup();
    yield* here.claims.start();
    yield* move(here, "take");
    yield* here.threads.dispatch({
      type: "thread.captain.set",
      commandId: CommandId.make("command:end-role"),
      threadId: captainId,
      captain: false,
    });
    yield* until(there, loginId, there.read(loginId), (thread) => !thread.delegatedFrom);
  }),
);

live(
  "a missing link is named as the reason, and nothing is written",
  Effect.gen(function* () {
    const { here, there } = yield* setup({ access: null });
    assert.strictEqual((yield* move(here, "take").pipe(Effect.flip)).reason, "link_missing");
    assert.isUndefined((yield* here.read(captainId)).linkedThreads);
    assert.isUndefined((yield* there.read(loginId)).delegatedFrom);
  }),
);

live(
  "a link below full access is named as the reason",
  Effect.gen(function* () {
    const { here } = yield* setup({ access: "auto" });
    assert.strictEqual((yield* move(here, "take").pipe(Effect.flip)).reason, "link_access");
  }),
);

live(
  "a machine on an older version is named as the reason",
  Effect.gen(function* () {
    const { here } = yield* setup({ box: descriptorOf("environment-box", "Box") });
    assert.strictEqual((yield* move(here, "take").pipe(Effect.flip)).reason, "incompatible");
  }),
);
