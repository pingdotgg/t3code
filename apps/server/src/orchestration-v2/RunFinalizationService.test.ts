import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeThread,
  makeTurnItem,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RunFinalization from "./RunFinalizationService.ts";

const threadId = ThreadId.make("thread:finalization");
const runId = RunId.make("run:finalization");
const scopeId = CheckpointScopeId.make("scope:finalization");

const captureEffect = {
  id: "effect:finalization:capture",
  commandId: CommandId.make("command:finalization:capture"),
  threadId,
  request: { type: "checkpoint.capture" as const, runId, scopeId },
};

const startEffect = {
  id: "effect:finalization:start",
  commandId: CommandId.make("command:finalization:start"),
  threadId,
  request: { type: "provider-turn.start" as const, runId: RunId.make("run:next") },
};

const rollbackEffect = (restoreFiles: boolean | undefined) => ({
  id: `effect:finalization:rollback:${String(restoreFiles)}`,
  commandId: CommandId.make("command:finalization:rollback"),
  threadId,
  request: {
    type: "provider-thread.rollback" as const,
    ...(restoreFiles === undefined ? {} : { restoreFiles }),
    providerThreadId: ProviderThreadId.make("provider-thread:finalization"),
    checkpointId: CheckpointId.make("checkpoint:finalization"),
    scopeId,
  },
});

const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

it.effect(
  "blocks next-turn starts and file-restoring rollbacks during capture, but not conversation-only rollbacks",
  () =>
    Effect.gen(function* () {
      const queue = yield* EffectOutbox.EffectOutboxV2;

      // Conversation-only rollback (restoreFiles: false) does not touch files, so it runs alongside capture.
      yield* queue.enqueue([captureEffect, rollbackEffect(false)]);
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        captureEffect.id,
      );
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-2" })).id,
        rollbackEffect(false).id,
      );
      yield* queue.succeed({ effectId: rollbackEffect(false).id, workerId: "slot-2" });

      // Next-turn start and file-restoring rollback stay blocked until capture succeeds.
      yield* queue.enqueue([startEffect, rollbackEffect(undefined)]);
      assert.isTrue(Option.isNone(yield* queue.claimNext({ workerId: "slot-3" })));

      yield* queue.succeed({ effectId: captureEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        startEffect.id,
      );
      yield* queue.succeed({ effectId: startEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        rollbackEffect(undefined).id,
      );
    }).pipe(Effect.provide(layerOutbox)),
);

const layerFinalize = (input: {
  readonly capture: Effect.Effect<void, CheckpointCapture.CheckpointCaptureExecutionError>;
  readonly refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"];
}) => {
  const db = SqlitePersistence.layerMemory;
  const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(Layer.merge(db, NodeCrypto.layer)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(Layer.merge(stores, db)));
  const finalization = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
        Layer.succeed(CheckpointCapture.CheckpointCaptureServiceV2, {
          execute: () => input.capture,
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh: input.refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: () => Effect.void,
        }),
      ),
    ),
  );
  return Layer.mergeAll(sink, finalization);
};

const seedCheckpointScope = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("evt:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId: ProjectId.make("project:finalization"),
          title: "Finalization",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/repo",
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
      {
        id: EventId.make("evt:scope"),
        type: "checkpoint-scope.created",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId,
          nodeId: NodeId.make("node:finalization"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo",
          createdAt: now,
        },
      },
    ],
  });
});

it.effect(
  "completes finalization without waiting for the display refresh and swallows refresh errors",
  () => {
    const release = Deferred.makeUnsafe<void>();
    const refreshed = Deferred.makeUnsafe<void>();
    const layer = layerFinalize({
      capture: Effect.void,
      refresh: () =>
        Deferred.await(release).pipe(
          Effect.andThen(Deferred.succeed(refreshed, undefined)),
          Effect.andThen(
            Effect.fail(
              new RunFinalization.RunFinalizationRefreshError({
                cwd: "/repo",
                cause: "VCS process timed out",
              }),
            ),
          ),
        ),
    });
    return Effect.gen(function* () {
      yield* seedCheckpointScope;
      const service = yield* RunFinalization.RunFinalizationService;
      const finalize = yield* service
        .finalize({ threadId, runId, scopeId })
        .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 minute");
      assert.isTrue(
        Option.isSome(yield* Fiber.join(finalize)),
        "finalization waited on the display refresh, blocking the thread's next turn",
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(refreshed);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  {
    label: "discovers a new PR for the completed run's branch",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: true,
  },
  {
    label: "leaves the default branch's PR cache alone",
    refName: "main",
    isDefaultRef: true,
    threadBranch: "main",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh another thread's checkout",
    refName: "other",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh during a newer active run",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: RunId.make("newer-run"),
    expected: false,
  },
] as const)("$label", (scenario) =>
  Effect.sync(() => {
    assert.equal(
      RunFinalization.shouldRefreshPullRequestStatus({
        refName: scenario.refName,
        isDefaultRef: scenario.isDefaultRef,
        threadBranch: scenario.threadBranch,
        activeRunId: scenario.activeRunId,
        completedRunId: runId,
      }),
      scenario.expected,
    );
  }),
);

const layerObserverOnBranch = (refName: string, isDefaultRef = false) => {
  const vcsStatus = Layer.effect(
    VcsStatusBroadcaster.VcsStatusBroadcaster,
    Effect.map(VcsStatusBroadcaster.make, (real) =>
      VcsStatusBroadcaster.VcsStatusBroadcaster.of({
        ...real,
        refreshLocalStatus: () =>
          Effect.succeed({
            isRepo: true,
            hasPrimaryRemote: true,
            isDefaultRef,
            refName,
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
          }),
      }),
    ),
  ).pipe(
    Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy),
    Layer.provide(
      BackgroundPolicy.layer.pipe(
        Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      ),
    ),
  );
  const pullRequests = Layer.unwrap(
    Effect.map(makePullRequestServiceHarness({ providers: [] }), (harness) => harness.layer),
  );
  return RunFinalization.layerObserver.pipe(
    Layer.provide(Layer.mergeAll(WorkspaceEntries.layer, vcsStatus, pullRequests)),
    Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ name: "run-finalization-branch" })),
  );
};

it.live("a project-folder thread follows the branch its agent checked out during the turn", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repo = yield* fs.makeTempDirectoryScoped();
    const git = yield* GitVcsDriver.GitVcsDriver;
    const run = (...args: ReadonlyArray<string>) =>
      git.execute({ operation: "test", cwd: repo, args });
    yield* run("init", "-b", "main");
    yield* run("config", "user.name", "Test");
    yield* run("config", "user.email", "test@example.invalid");
    yield* run("commit", "--allow-empty", "-m", "initial");
    yield* run("branch", "feature/b");
    yield* run("switch", "-c", "feature/a");

    const now = yield* DateTime.now;
    const occurredAt = DateTime.formatIso(now);
    const projectId = ProjectId.make("project:finalization-branch");
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make("evt:project"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Finalization",
        workspaceRoot: repo,
        defaultModelSelection: null,
        scripts: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    });

    const switched = yield* run("switch", "feature/b");
    const sink = yield* EventSink.EventSinkV2;
    const checkout = makeTurnItem(
      threadId,
      TurnItemId.make("item:checkout"),
      DateTime.add(now, { minutes: 1 }),
      {
        type: "command_execution",
        runId,
        input: "git switch feature/b",
        output: switched.stderr,
        startedAt: now,
      },
    );
    yield* sink.write({
      events: [
        threadCreatedEvent(
          "evt:project-folder-thread",
          makeThread(threadId, now, { projectId, branch: "feature/a", worktreePath: null }),
          now,
        ),
        turnItemUpdatedEvent("evt:checkout", checkout),
      ],
    });

    const observer = yield* RunFinalization.RunFinalizationObserver;
    yield* observer.refresh({ cwd: repo, threadId, runId });

    const projections = yield* ProjectionStore.ProjectionStoreV2;
    assert.equal((yield* projections.getThreadShell(threadId))?.branch, "feature/b");
  }).pipe(Effect.scoped, Effect.provide(layerObserverOnBranch("feature/b"))),
);

const switchedTo = (branch: string) => `Switched to branch '${branch}'\n`;

it.live.each([
  {
    label: "follows its own checkout after reading files that mention a switch",
    refName: "feature/b",
    commands: [
      { input: "git checkout feature/b", output: switchedTo("feature/b") },
      { input: "sed -n 1,80p src/components/ui/switch.tsx", output: "switch (action.type) {\n" },
      {
        input: 'git diff "$(git merge-base main HEAD)" HEAD -- src/checkout/cart.ts',
        output: "+  switch (action.type) {\n",
      },
    ],
    expected: "feature/b",
  },
  {
    label: "follows a checkout chained with shell the server cannot read",
    refName: "feature/b",
    commands: [
      {
        input: 'git checkout feature/b; echo "exit: $?"',
        output: `${switchedTo("feature/b")}exit: 0\n`,
      },
    ],
    expected: "feature/b",
  },
  {
    label: "follows a checkout whose command then failed",
    refName: "feature/b",
    commands: [
      {
        input: "git checkout feature/b && pnpm test",
        output: `${switchedTo("feature/b")}1 failed\n`,
        exitCode: 1,
        status: "failed" as const,
      },
    ],
    expected: "feature/b",
  },
  {
    label: "keeps its branch when its agent only read the other branch",
    refName: "feature/b",
    commands: [{ input: "git diff feature/b", output: "+Switched to branch 'feature/b'\n" }],
    expected: "feature/a",
  },
  {
    label: "keeps its branch when its agent went back to it",
    refName: "feature/b",
    commands: [
      { input: "git checkout feature/b", output: switchedTo("feature/b") },
      { input: "git checkout -", output: switchedTo("feature/a") },
    ],
    expected: "feature/a",
  },
  {
    label: "keeps its branch when its agent's checkout failed",
    refName: "feature/b",
    commands: [
      {
        input: "git switch feature/b",
        output: "error: Your local changes would be overwritten by checkout\n",
        exitCode: 1,
      },
    ],
    expected: "feature/a",
  },
  {
    label: "keeps its branch when its agent's checkout was declined",
    refName: "feature/b",
    commands: [
      {
        input: "/bin/bash -lc 'git checkout feature/b'",
        status: "cancelled" as const,
        toolNonExecutionKind: "declined",
      },
    ],
    expected: "feature/a",
  },
  {
    label: "keeps its branch when a fallback checkout did not run",
    refName: "feature/b",
    commands: [
      {
        input: "git show-ref --verify --quiet refs/heads/feature/b || git checkout -b feature/b",
        output: "",
      },
    ],
    expected: "feature/a",
  },
  {
    label: "keeps its branch when its agent wrote the checkout into a file",
    refName: "feature/b",
    commands: [{ input: "cat > README.md <<'EOF'\ngit checkout feature/b\nEOF", output: "" }],
    expected: "feature/a",
  },
  {
    label: "keeps its branch when its agent went back to the default branch",
    refName: "main",
    isDefaultRef: true,
    commands: [
      {
        input: "gh pr merge 2 --squash && git checkout main && git pull",
        output: `${switchedTo("main")}Already up to date.\n`,
      },
    ],
    expected: "feature/a",
  },
])("a project-folder thread $label", ({ commands, refName, isDefaultRef, expected }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const now = yield* DateTime.now;
    // Another thread in the same folder whose agent made the checkout.
    const switcher = ThreadId.make("thread:finalization-switcher");
    const switcherRun = RunId.make("run:finalization-switcher");
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [
        threadCreatedEvent(
          "evt:reader",
          makeThread(threadId, now, { branch: "feature/a", worktreePath: null }),
          now,
        ),
        threadCreatedEvent(
          "evt:switcher",
          makeThread(switcher, now, { branch: "feature/a", worktreePath: null }),
          now,
        ),
        turnItemUpdatedEvent(
          "evt:switcher-checkout",
          makeTurnItem(switcher, TurnItemId.make("item:switcher-checkout"), now, {
            type: "command_execution",
            runId: switcherRun,
            input: `git checkout ${refName}`,
            output: switchedTo(refName),
          }),
        ),
        ...commands.map((command, index) =>
          turnItemUpdatedEvent(
            `evt:reader-command:${index}`,
            makeTurnItem(threadId, TurnItemId.make(`item:reader-command:${index}`), now, {
              type: "command_execution",
              runId,
              ordinal: index + 1,
              ...command,
            }),
          ),
        ),
      ],
    });

    const observer = yield* RunFinalization.RunFinalizationObserver;
    yield* observer.refresh({ cwd, threadId: switcher, runId: switcherRun });
    yield* observer.refresh({ cwd, threadId, runId });

    const projections = yield* ProjectionStore.ProjectionStoreV2;
    assert.equal(
      (yield* projections.getThreadShell(switcher))?.branch,
      isDefaultRef ? "feature/a" : refName,
    );
    assert.equal((yield* projections.getThreadShell(threadId))?.branch, expected);
  }).pipe(Effect.scoped, Effect.provide(layerObserverOnBranch(refName, isDefaultRef))),
);

it.effect.each([
  [["Switched to branch 'feature/b'\n"], "feature/b"],
  [["Switched to a new branch 'feature/b'\n"], "feature/b"],
  [["Switched to and reset branch 'feature/b'\r\n"], "feature/b"],
  [["Already on 'feature/b'\nYour branch is up to date with 'origin/feature/b'.\n"], "feature/b"],
  [["M\tREADME.md\nSwitched to branch 'feature/b'"], "feature/b"],
  [[switchedTo("feature/b"), switchedTo("feature/a")], "feature/a"],
  [[`${switchedTo("feature/a")}${switchedTo("feature/b")}`], "feature/b"],
  [[switchedTo("feature/b"), "Note: switching to 'v1.0'.\n\nHEAD is now at 1a2b3c4 x\n"], null],
  [["+Switched to branch 'feature/b'\n"], null],
  [["it said: Switched to branch 'feature/b'\n"], null],
  [["Switched to branch 'feature/b' or so\n"], null],
  [[], null],
] as const)("reads the branch git last reported in %j", ([outputs, expected]) =>
  Effect.sync(() => {
    assert.equal(RunFinalization.lastSwitchedBranch(outputs), expected);
  }),
);
