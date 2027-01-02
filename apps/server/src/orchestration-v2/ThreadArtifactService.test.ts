import { CommandId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeDynamicToolItem,
  makeThread,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadArtifactService from "./ThreadArtifactService.ts";

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`);
const iso = (minute: number) => DateTime.formatIso(at(minute));
const url = (id: string) => `https://claude.ai/artifact/${id}`;

const row = (id: string, publishedMinute: number, title = id, updatedMinute = publishedMinute) => ({
  url: url(id),
  artifactId: id,
  title,
  publishedAt: iso(publishedMinute),
  updatedAt: iso(updatedMinute),
});

type ItemOverrides = Parameters<typeof makeDynamicToolItem>[3];

const toolItem = (thread: string, item: string, minute: number, overrides: ItemOverrides) =>
  makeDynamicToolItem(ThreadId.make(thread), TurnItemId.make(item), at(minute), overrides);

const publish = (
  thread: string,
  item: string,
  minute: number,
  artifact: string,
  overrides: ItemOverrides & { readonly title?: string } = {},
) => {
  const { title = artifact, ...rest } = overrides;
  return toolItem(thread, item, minute, {
    toolName: "Artifact",
    input: { file_path: "/tmp/page.html" },
    output: { url: url(artifact), artifact_id: artifact, title },
    ...rest,
  });
};

const deletion = (thread: string, item: string, minute: number, artifact: string) =>
  toolItem(thread, item, minute, {
    toolName: "mcp__claude-artifacts__delete_artifact",
    input: { slug: artifact },
    output: { content: [{ type: "text", text: "Deleted" }] },
  });

const makeHarness = Effect.fn("makeThreadArtifactHarness")(function* () {
  const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
  let cursor = 0;
  const historyReads: Array<string> = [];
  const layerRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-artifacts" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false },
  ).pipe(Layer.provideMerge(NodeCrypto.layer), Layer.provideMerge(SqlitePersistence.layerMemory));
  const layerOrchestrator = Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.map(Orchestrator.OrchestratorV2, (real) =>
      Orchestrator.OrchestratorV2.of({
        ...real,
        dispatch: (command) =>
          real.dispatch(command).pipe(Effect.tap(() => Queue.offer(commands, command))),
        streamReactorEvents: (reactor) =>
          Stream.suspend(() => real.streamReactorEvents(reactor, cursor)),
      }),
    ),
  );
  const layerProjections = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (real) =>
      ProjectionStore.ProjectionStoreV2.of({
        ...real,
        visitArtifactToolItems: (threadId, visit) =>
          Effect.suspend(() => {
            historyReads.push(threadId);
            return real.visitArtifactToolItems(threadId, visit);
          }),
      }),
    ),
  );
  const context = yield* Layer.build(
    ThreadArtifactService.layer.pipe(
      Layer.provide(Layer.merge(layerOrchestrator, layerProjections)),
      Layer.provideMerge(layerRuntime),
    ),
  );
  const { artifacts, sink, projections, orchestrator } = yield* Effect.all({
    artifacts: ThreadArtifactService.ThreadArtifactService,
    sink: EventSink.EventSinkV2,
    projections: ProjectionStore.ProjectionStoreV2,
    orchestrator: Orchestrator.OrchestratorV2,
  }).pipe(Effect.provideContext(context));
  let eventCount = 0;
  const write = (...events: ReadonlyArray<OrchestrationV2DomainEvent>) => sink.write({ events });
  const thread = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
    write(threadCreatedEvent(`thread:${id}`, makeThread(ThreadId.make(id), at(0), overrides)));
  return {
    artifacts,
    orchestrator,
    thread,
    child: (id: string, parent: string, relationshipToParent: "fork" | "subagent") =>
      thread(id, {
        createdAt: at(30),
        lineage: {
          parentThreadId: ThreadId.make(parent),
          relationshipToParent,
          rootThreadId: ThreadId.make("top"),
        },
      }),
    writeFromBuildWithoutArtifacts: (id: string) =>
      write({
        ...threadCreatedEvent(`dropped:${id}`, makeThread(ThreadId.make(id), at(0))),
        type: "thread.issue-synced",
      }),
    items: (...items: ReadonlyArray<ReturnType<typeof toolItem>>) =>
      write(...items.map((item) => turnItemUpdatedEvent(`item:${eventCount++}`, item))),
    listen: Effect.gen(function* () {
      cursor = yield* sink.latestSequence();
      yield* artifacts.start;
    }),
    commandIds: (count: number) =>
      Queue.takeN(commands, count).pipe(
        Effect.map((taken) =>
          taken.map(({ commandId }) =>
            commandId.replace(/^(server:artifact-scan:.+):[^:]+$/, "$1"),
          ),
        ),
      ),
    pendingCommands: Queue.size(commands),
    historyReads: Effect.sync(() => [...historyReads]),
    read: (id: string) => projections.getThread(ThreadId.make(id)),
  };
});

describe("ThreadArtifactService", () => {
  it.effect("keeps one row per link as a thread publishes, removes and deletes it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const threadId = ThreadId.make("top");
        yield* harness.thread("top");
        yield* harness.listen;

        yield* harness.items(
          publish("top", "running", 1, "A9", { status: "running" }),
          publish("top", "first", 2, "A1", { title: "Draft" }),
          publish("top", "second", 3, "A1", { title: "Final" }),
        );
        assert.deepEqual(yield* harness.commandIds(3), [
          "server:artifact-scan:top",
          "server:artifact:top:first",
          "server:artifact:top:second",
        ]);
        assert.deepEqual((yield* harness.read("top")).artifacts, [row("A1", 2, "Final", 3)]);

        const remove = harness.artifacts.remove({ threadId, artifactId: "A1" });
        assert.deepEqual(yield* remove, { wasListed: true });
        assert.deepEqual(yield* remove, { wasListed: false });
        yield* harness.commandIds(1);

        yield* harness.items(
          publish("top", "second", 3, "A1", { title: "Final" }),
          publish("top", "other", 4, "A2"),
        );
        assert.deepEqual(yield* harness.commandIds(2), [
          "server:artifact:top:second",
          "server:artifact:top:other",
        ]);
        assert.deepEqual((yield* harness.read("top")).artifacts, [row("A2", 4)]);

        yield* harness.items(
          publish("top", "third", 5, "A1"),
          deletion("top", "unlisted", 6, "A9"),
          deletion("top", "deleted", 7, "A2"),
        );
        assert.deepEqual(yield* harness.commandIds(3), [
          "server:artifact:top:third",
          "server:artifact-delete:top:unlisted",
          "server:artifact-delete:top:deleted",
        ]);
        assert.deepEqual((yield* harness.read("top")).artifacts, [row("A1", 5)]);
      }),
    ),
  );

  it.effect("records a nested subagent's publish up to the thread that is not a subagent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.thread("top");
        yield* harness.child("fork", "top", "fork");
        yield* harness.child("child", "fork", "subagent");
        yield* harness.child("grandchild", "child", "subagent");
        yield* harness.listen;

        yield* harness.items(publish("grandchild", "nested", 40, "A1"));
        yield* harness.commandIds(6);

        for (const id of ["grandchild", "child", "fork"]) {
          assert.deepEqual((yield* harness.read(id)).artifacts, [row("A1", 40)], id);
        }
        assert.isUndefined((yield* harness.read("top")).artifacts);
      }),
    ),
  );

  it.effect("scans an old thread and its subagents once, before a new publish is added", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const threadId = ThreadId.make("top");
        yield* harness.thread("top");
        yield* harness.child("child", "top", "subagent");
        yield* harness.child("side", "top", "fork");
        yield* harness.items(
          publish("top", "deleted-later", 1, "A1"),
          publish("child", "kept", 2, "A2"),
          deletion("top", "delete", 3, "A1"),
          publish("side", "elsewhere", 4, "A3"),
        );
        yield* harness.listen;

        yield* harness.items(publish("top", "new", 5, "A4"));
        assert.deepEqual(yield* harness.commandIds(2), [
          "server:artifact-scan:top",
          "server:artifact:top:new",
        ]);
        assert.deepEqual((yield* harness.read("top")).artifacts, [row("A2", 2), row("A4", 5)]);

        yield* harness.artifacts.scan(threadId);
        assert.equal(yield* harness.pendingCommands, 0);

        yield* harness.writeFromBuildWithoutArtifacts("top");
        assert.isUndefined((yield* harness.read("top")).artifacts);
        yield* harness.artifacts.scan(threadId);
        assert.deepEqual((yield* harness.read("top")).artifacts, [row("A2", 2), row("A4", 5)]);
      }),
    ),
  );

  it.effect("reads a thread without artifacts once and writes nothing until it publishes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const threadId = ThreadId.make("top");
        yield* harness.thread("top");
        yield* harness.items(toolItem("top", "search", 1, { toolName: "Grep" }));
        yield* harness.listen;

        yield* harness.artifacts.scan(ThreadId.make("missing"));
        for (const [fork, source] of [
          ["fork", "top"],
          ["fork-of-fork", "fork"],
          ["side-chat", "top"],
        ] as const) {
          yield* harness.child(fork, source, "fork");
          yield* harness.artifacts.scan(ThreadId.make(fork));
        }
        yield* harness.artifacts.scan(threadId);
        yield* harness.artifacts.scan(threadId);
        assert.equal(yield* harness.pendingCommands, 0);
        assert.deepEqual(yield* harness.historyReads, ["top", "fork", "fork-of-fork", "side-chat"]);

        yield* harness.items(
          publish("top", "short-lived", 2, "A1"),
          deletion("top", "deleted", 3, "A1"),
        );
        assert.deepEqual(yield* harness.commandIds(2), [
          "server:artifact:top:short-lived",
          "server:artifact-delete:top:deleted",
        ]);
        assert.deepEqual((yield* harness.read("top")).artifacts, []);

        yield* harness.items(publish("top", "kept", 4, "A2"));
        yield* harness.commandIds(1);
        const thread = yield* harness.read("top");
        assert.deepEqual(thread.artifacts, [row("A2", 4)]);
        assert.isDefined(thread.artifactsScannedAt);

        yield* harness.child("late-fork", "top", "fork");
        yield* harness.items(publish("late-fork", "own", 31, "A3"));
        yield* harness.commandIds(2);
        assert.deepEqual((yield* harness.read("late-fork")).artifacts, [
          row("A2", 4),
          row("A3", 31),
        ]);
      }),
    ),
  );

  it.effect("marks a thread scanned when a removal finds nothing listed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.thread("asked");
        yield* harness.thread("deleted");
        yield* harness.listen;

        const threadId = ThreadId.make("asked");
        const remove = harness.artifacts.remove({ threadId, artifactId: "A1" });
        yield* harness.artifacts.scan(threadId);
        assert.deepEqual(yield* remove, { wasListed: false });
        assert.deepEqual(yield* remove, { wasListed: false });
        yield* harness.items(deletion("deleted", "unlisted", 1, "A1"));
        assert.deepEqual(yield* harness.commandIds(3), [
          "server:artifact-scan:asked",
          "server:artifact-scan:deleted",
          "server:artifact-delete:deleted:unlisted",
        ]);
        assert.deepEqual(yield* harness.historyReads, ["asked", "asked", "deleted"]);
        for (const id of ["asked", "deleted"]) {
          const thread = yield* harness.read(id);
          assert.deepEqual(thread.artifacts, []);
          assert.isDefined(thread.artifactsScannedAt);
        }
      }),
    ),
  );

  it.effect("reconciles missed publishes and deletes without restoring a removed row", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const threadId = ThreadId.make("top");
        yield* harness.thread("top", {
          artifactsScannedAt: iso(3),
          artifacts: [row("A1", 1), row("A2", 2)],
        });
        yield* harness.items(
          publish("top", "old", 1, "A1"),
          deletion("top", "delete", 4, "A2"),
          publish("top", "missed", 5, "A3"),
        );
        yield* harness.orchestrator.dispatch({
          type: "thread.artifact.remove",
          commandId: CommandId.make("remove"),
          threadId,
          artifactId: "A1",
        });
        const repeated = yield* harness.orchestrator.dispatch({
          type: "thread.artifact.remove",
          commandId: CommandId.make("remove-again"),
          threadId,
          artifactId: "A1",
        });
        const late = yield* harness.orchestrator.dispatch({
          type: "thread.artifacts.record",
          commandId: CommandId.make("late-record"),
          threadId,
          artifacts: [row("A1", 1)],
        });
        assert.deepEqual(repeated.storedEvents, []);
        assert.deepEqual(late.storedEvents, []);
        yield* harness.artifacts.scan(threadId);
        assert.deepEqual((yield* harness.read("top")).artifacts, [row("A3", 5)]);
      }),
    ),
  );

  it.effect("keeps a scanned publish removed when its reactor event arrives late", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const threadId = ThreadId.make("top");
        yield* harness.thread("top");
        yield* TestClock.setTime(Date.parse(iso(3)));
        const first = publish("top", "first", 1, "A1");
        yield* harness.items(first);
        yield* harness.artifacts.scan(threadId);
        yield* harness.artifacts.remove({ threadId, artifactId: "A1" });
        yield* harness.commandIds(2);
        yield* harness.listen;
        yield* harness.items(first, publish("top", "delayed", 2, "A1"));
        yield* harness.commandIds(2);
        assert.deepEqual((yield* harness.read("top")).artifacts, []);
        yield* harness.items(publish("top", "republish", 4, "A1"));
        yield* harness.commandIds(1);
        assert.deepEqual((yield* harness.read("top")).artifacts, [row("A1", 4)]);
      }),
    ),
  );

  it.effect("restores the source history at fork time after later edits and removal", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.thread("top");
        yield* harness.items(publish("top", "before", 1, "A1"), publish("top", "after", 45, "A2"));
        yield* harness.items(publish("top", "rename", 42, "A1", { title: "Changed" }));
        yield* harness.child("fork", "top", "fork");
        yield* harness.thread("stale", {
          createdAt: at(30),
          artifactsScannedAt: iso(0),
          artifacts: [],
          lineage: {
            parentThreadId: ThreadId.make("top"),
            relationshipToParent: "fork",
            rootThreadId: ThreadId.make("top"),
          },
        });
        yield* harness.artifacts.remove({ threadId: ThreadId.make("top"), artifactId: "A1" });
        yield* harness.artifacts.scan(ThreadId.make("stale"));
        assert.deepEqual((yield* harness.read("stale")).artifacts, [row("A1", 1)]);
        yield* harness.artifacts.scan(ThreadId.make("fork"));

        assert.deepEqual((yield* harness.read("top")).artifacts, [row("A2", 45)]);
        assert.deepEqual((yield* harness.read("fork")).artifacts, [row("A1", 1)]);

        yield* harness.orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-source"),
          threadId: ThreadId.make("top"),
        });
        yield* harness.child("late-fork", "top", "fork");
        yield* harness.artifacts.scan(ThreadId.make("late-fork"));
        assert.deepEqual((yield* harness.read("late-fork")).artifacts, [row("A1", 1)]);
      }),
    ),
  );
});
