import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createEnvironmentCatalogAtoms } from "../src/state/connections.ts";
import {
  v2Now,
  v2ShellSnapshot,
  v2ThreadId,
  v2ThreadShell,
} from "../src/state/orchestrationV2TestFixtures.ts";
import { createServerEnvironmentAtoms } from "../src/state/server.ts";
import { createEnvironmentSessionAtoms } from "../src/state/session.ts";
import { makeEnvironmentShellState } from "../src/state/environmentShells.ts";
import { createEnvironmentShellAtoms } from "../src/state/shell.ts";
import { createEnvironmentThreadDetailAtoms } from "../src/state/threadDetail.ts";
import { createEnvironmentThreadStateAtoms } from "../src/state/threads.ts";
import { createEnvironmentThreadShellAtoms } from "../src/state/threadShell.ts";
import { awaitAtom, awaitRef, makeAtomRuntime, recordRpcStream } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

interface ClientEfficiencyMetric {
  readonly id: string;
  readonly label: string;
  readonly unit: "count";
  readonly observed: number;
  readonly ceiling: number;
}

const CLIENT_EFFICIENCY_CEILINGS = {
  "quiet-thread-notifications-per-50-text-deltas": 0,
  "timeline-notifications-per-50-text-deltas": 0,
  "thread-cache-writes-per-60s-stream": 0,
  "quiet-shell-notifications-per-20-streaming-ticks": 0,
  "shell-state-emissions-per-50-live-deltas": 4,
  "shell-cache-writes-per-20-cursor-and-enrichment-updates": 0,
  "config-cache-writes-per-20-check-stamps-in-4m": 0,
} as const;

const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const encodeThreadStreamItem = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
);

const countAtomNotifications = <A>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<A>) => {
  // Read once so the atom's baseline is materialized before subscribing to future emissions.
  registry.get(atom);
  let notifications = 0;
  const dispose = registry.subscribe(atom, () => {
    notifications += 1;
  });
  return {
    count: () => notifications,
    dispose,
  };
};

function renderMarkdownReport(metrics: ReadonlyArray<ClientEfficiencyMetric>): string {
  const lines = [
    "### Client reactivity & cache-write efficiency",
    "",
    "| Metric | Observed | Ceiling | Headroom | Status |",
    "| --- | ---: | ---: | ---: | --- |",
  ];
  for (const m of metrics) {
    const headroom = m.ceiling - m.observed;
    const headroomText = headroom >= 0 ? `+${headroom}` : `${headroom}`;
    const status = m.observed <= m.ceiling ? "PASS" : "FAIL";
    lines.push(`| ${m.label} | ${m.observed} | ${m.ceiling} | ${headroomText} | ${status} |`);
  }
  lines.push("");
  return lines.join("\n");
}

const measureStreamingThreadReactivityAndCacheWrites = Effect.fn(
  "reactivityBenchmark.streamingThread",
)(function* () {
  const host = Story.Host.define("bench-streaming-thread", {
    label: "Streaming Thread Bench",
    httpBaseUrl: "https://bench-thread.example.test",
  });

  const itemId = TurnItemId.make("item-assistant-bench");
  const messageId = MessageId.make("msg-assistant-bench");
  const runId = RunId.make("run-bench-1");
  const assistantItem: OrchestrationV2TurnItem = {
    id: itemId,
    threadId: v2ThreadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: null,
    startedAt: v2Now,
    completedAt: null,
    updatedAt: v2Now,
    type: "assistant_message",
    messageId,
    text: "Start:",
    streaming: true,
  };
  const assistantMessage: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: messageId,
    threadId: v2ThreadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "Start:",
    attachments: [],
    streaming: true,
    createdAt: v2Now,
    updatedAt: v2Now,
  };
  const initialProjection: OrchestrationV2ThreadProjection = {
    ...Story.Thread.projection({
      activeRunId: runId,
      messages: [assistantMessage],
      turnItems: [assistantItem],
    }),
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: v2ThreadId,
        sourceItemId: itemId,
        item: assistantItem,
      },
    ],
  };

  let quietNotifications = 0;
  let timelineNotifications = 0;
  let threadCacheWritesDuringStream = 0;

  yield* Story.make({ name: "bench-streaming-thread", hosts: [host] })(
    Story.Client.registerBearer(host),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do(
      "stream 50 assistant text deltas over 60s and measure notifications + saves",
      (state) =>
        Effect.gen(function* () {
          const subRecorder = yield* recordRpcStream(
            state.host(host),
            ORCHESTRATION_V2_WS_METHODS.subscribeThread,
            { encode: encodeThreadStreamItem },
          );
          const atomRuntime = yield* makeAtomRuntime(state);
          const threads = createEnvironmentThreadStateAtoms(atomRuntime);
          const details = createEnvironmentThreadDetailAtoms(threads.stateAtom);
          const ref = { environmentId: host.environmentId, threadId: v2ThreadId };
          const stateAtom = threads.stateAtom(host.environmentId, v2ThreadId);
          const quietAtom = details.quietThreadAtom(ref);
          const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
          const textAtom = details.assistantMessageTextAtom(ref, itemId);

          const unmounts = [
            state.atomRegistry.mount(stateAtom),
            state.atomRegistry.mount(quietAtom),
            state.atomRegistry.mount(timelineAtom),
            state.atomRegistry.mount(textAtom),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const unmount of unmounts) unmount();
            }),
          );

          const sub = yield* subRecorder.take();
          sub.send(
            { kind: "snapshot", snapshotSequence: 1, projection: initialProjection },
            { kind: "synchronized" },
          );
          yield* awaitAtom(
            state.atomRegistry,
            stateAtom,
            (r) =>
              AsyncResult.isSuccess(r) && r.value.status === "live" && Option.isSome(r.value.data),
          );

          const quietBaseline = state.atomRegistry.get(quietAtom);
          const timelineBaseline = state.atomRegistry.get(timelineAtom);
          expect(quietBaseline).not.toBeNull();
          expect(timelineBaseline).toHaveLength(1);

          const quietWatch = countAtomNotifications(state.atomRegistry, quietAtom);
          const timelineWatch = countAtomNotifications(state.atomRegistry, timelineAtom);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              quietWatch.dispose();
              timelineWatch.dispose();
            }),
          );

          const savesBefore = state.storage.counters.threadSaves;
          let offset = assistantItem.text.length;
          for (let i = 1; i <= 50; i += 1) {
            const chunk = ` tok${i}`;
            const occurredAt = DateTime.makeUnsafe(DateTime.toEpochMillis(v2Now) + i * 1_200);
            sub.send({
              kind: "text-delta",
              sequence: 1 + i,
              target: "message",
              id: messageId,
              mirrorItemId: itemId,
              offset,
              chunk,
              occurredAt,
              updatedAt: occurredAt,
              mirrorUpdatedAt: occurredAt,
            });
            offset += chunk.length;
            yield* TestClock.adjust("1200 millis");
          }

          yield* awaitAtom(
            state.atomRegistry,
            stateAtom,
            (r) =>
              AsyncResult.isSuccess(r) &&
              Option.exists(r.value.data, (d) => d.messages[0]?.text.includes("tok50") === true),
          );

          // Sanity check: the live text atom genuinely received all 50 streamed tokens.
          expect(state.atomRegistry.get(textAtom)).toContain("tok50");
          expect(state.atomRegistry.get(quietAtom)).toBe(quietBaseline);
          expect(state.atomRegistry.get(timelineAtom)).toBe(timelineBaseline);

          quietNotifications = quietWatch.count();
          timelineNotifications = timelineWatch.count();
          threadCacheWritesDuringStream = state.storage.counters.threadSaves - savesBefore;
        }),
    ),
  );

  return {
    quietNotifications,
    timelineNotifications,
    threadCacheWritesDuringStream,
  };
});

const measureShellReactivityAndCacheWrites = Effect.fn("reactivityBenchmark.shell")(function* () {
  const host = Story.Host.define("bench-shell-reactivity", {
    label: "Shell Reactivity Bench",
    httpBaseUrl: "https://bench-shell.example.test",
  });

  let quietShellNotifications = 0;
  let shellEmissionsFor50Deltas = 0;
  let shellWritesForCursorAndEnrichment = 0;

  yield* Story.make({ name: "bench-shell-reactivity", hosts: [host] })(
    Story.Client.registerBearer(host),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Story.do(
      "measure quiet shell isolation, 50-delta chunking, and cursor/enrichment cache writes",
      (state) =>
        Effect.gen(function* () {
          const subRecorder = yield* recordRpcStream(
            state.host(host),
            ORCHESTRATION_V2_WS_METHODS.subscribeShell,
            { encode: encodeShellStreamItem },
          );

          // 1. Quiet shell selector isolation on 20 streaming ticks over real WS -> AtomRegistry.
          const atomRuntime = yield* makeAtomRuntime(state);
          const catalogAtoms = createEnvironmentCatalogAtoms(atomRuntime);
          const shellAtoms = createEnvironmentShellAtoms(atomRuntime);
          const phaseAtom = Atom.family(() => Atom.make("connected" as const));
          const snapshotAtom = Atom.family((envId: EnvironmentId) =>
            Atom.make((get) => Option.getOrNull(get(shellAtoms.stateValueAtom(envId)).snapshot)),
          );
          const familyAtom = Atom.family(() => Atom.make(AsyncResult.initial()));
          const hiddenTagsAtom = Atom.family(() => Atom.make<ReadonlyArray<string> | null>(null));
          const groupsEnabledAtom = Atom.family(() => Atom.make(false));

          const threadShells = createEnvironmentThreadShellAtoms({
            catalogValueAtom: catalogAtoms.catalogValueAtom,
            connectionPhaseAtom: phaseAtom,
            snapshotAtom,
            shellStateAtom: shellAtoms.stateValueAtom,
            threadFamilyAtom: familyAtom,
            hiddenThreadTagsAtom: hiddenTagsAtom,
            threadGroupsEnabledAtom: groupsEnabledAtom,
          });

          const ref = { environmentId: host.environmentId, threadId: v2ThreadId };
          const shellValueAtom = shellAtoms.stateValueAtom(host.environmentId);
          const quietShellAtom = threadShells.quietThreadShellAtom(ref);
          const workspaceAtom = threadShells.threadWorkspaceAtom(ref);
          const navAtom = threadShells.navigationThreadShellsAtom;

          const unmounts = [
            state.atomRegistry.mount(shellValueAtom),
            state.atomRegistry.mount(quietShellAtom),
            state.atomRegistry.mount(workspaceAtom),
            state.atomRegistry.mount(navAtom),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const unmount of unmounts) unmount();
            }),
          );

          const sub = yield* subRecorder.take();
          const runningThread: OrchestrationV2ThreadShell = {
            ...v2ThreadShell,
            activeRunId: RunId.make("run-shell-bench"),
            latestRunId: RunId.make("run-shell-bench"),
            status: "running",
            itemCount: 1,
            visibleItemCount: 1,
          };
          sub.send(
            {
              kind: "snapshot",
              snapshot: { ...v2ShellSnapshot, snapshotSequence: 1, threads: [runningThread] },
            },
            { kind: "synchronized" },
          );

          yield* awaitAtom(
            state.atomRegistry,
            shellValueAtom,
            (s) =>
              s.status === "live" &&
              Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 1),
          );
          yield* awaitAtom(state.atomRegistry, navAtom, (rows) => rows.length === 1);

          const quietShellBaseline = state.atomRegistry.get(quietShellAtom);
          const workspaceBaseline = state.atomRegistry.get(workspaceAtom);
          const navBaseline = state.atomRegistry.get(navAtom);
          expect(quietShellBaseline).not.toBeNull();
          expect(workspaceBaseline).not.toBeNull();

          const quietWatch = countAtomNotifications(state.atomRegistry, quietShellAtom);
          const workspaceWatch = countAtomNotifications(state.atomRegistry, workspaceAtom);
          const navWatch = countAtomNotifications(state.atomRegistry, navAtom);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              quietWatch.dispose();
              workspaceWatch.dispose();
              navWatch.dispose();
            }),
          );

          for (let i = 1; i <= 20; i += 1) {
            const updatedAt = DateTime.makeUnsafe(DateTime.toEpochMillis(v2Now) + i * 1_000);
            sub.send({
              kind: "thread.updated",
              sequence: 1 + i,
              location: "active",
              thread: {
                ...runningThread,
                itemCount: 1 + i,
                visibleItemCount: 1 + i,
                updatedAt,
              },
            });
          }

          yield* awaitAtom(state.atomRegistry, shellValueAtom, (s) =>
            Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 21),
          );
          expect(state.atomRegistry.get(quietShellAtom)).toBe(quietShellBaseline);
          expect(state.atomRegistry.get(workspaceAtom)).toBe(workspaceBaseline);
          expect(state.atomRegistry.get(navAtom)).toBe(navBaseline);
          quietShellNotifications = quietWatch.count() + workspaceWatch.count() + navWatch.count();

          // 2. 50 live thread.updated deltas coalesce into 16-item WS chunks, and cursor/enrichment skips disk writes.
          const shellState = yield* state
            .registry()
            .run(host.environmentId, makeEnvironmentShellState())
            .pipe(Effect.provide(state.runtimeContext()));

          const sub2 = yield* subRecorder.take();
          const fiftyRows: ReadonlyArray<OrchestrationV2ThreadShell> = Array.from(
            { length: 50 },
            (_, index) => ({ ...v2ThreadShell, id: ThreadId.make(`bench-thread-${index}`) }),
          );
          sub2.send(
            {
              kind: "snapshot",
              snapshot: { ...v2ShellSnapshot, snapshotSequence: 1, threads: fiftyRows },
            },
            { kind: "synchronized" },
          );
          yield* awaitRef(
            shellState,
            (s) =>
              s.status === "live" &&
              Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 1),
          );
          yield* TestClock.adjust("500 millis");

          const emissionsFiber = yield* SubscriptionRef.changes(shellState).pipe(
            Stream.drop(1),
            Stream.takeUntil((s) =>
              Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 51),
            ),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );

          const deltaItems = Array.from({ length: 50 }, (_, index) => ({
            kind: "thread.updated" as const,
            sequence: 2 + index,
            location: "active" as const,
            thread: {
              ...v2ThreadShell,
              id: ThreadId.make(`bench-thread-${index}`),
              title: "Updated",
            },
          }));
          for (let offset = 0; offset < deltaItems.length; offset += 16) {
            sub2.send(...deltaItems.slice(offset, offset + 16));
          }
          const emissions = yield* Fiber.join(emissionsFiber);
          shellEmissionsFor50Deltas = Array.from(emissions).length;

          // Flush the real edit save first so we measure ONLY cursor-only + enrichment saves next.
          yield* TestClock.adjust("10 seconds");
          const savesBeforeNoise = state.storage.counters.shellSaves;
          const currentSnap = Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot);

          for (let i = 1; i <= 10; i += 1) {
            sub2.send(
              {
                kind: "thread.updated",
                sequence: 51 + i * 2 - 1,
                location: "active",
                thread: { ...v2ThreadShell, id: ThreadId.make("bench-thread-0"), title: "Updated" },
              },
              {
                kind: "snapshot",
                snapshot: {
                  ...currentSnap,
                  snapshotSequence: 51 + i * 2,
                  projects: currentSnap.projects.map((p) => ({ ...p })),
                  threads: [],
                  archivedThreads: [],
                } satisfies OrchestrationV2ShellSnapshot,
                resolvedRepositoryIdentityRoots: currentSnap.projects.map((p) => p.workspaceRoot),
              },
            );
            yield* TestClock.adjust("2 seconds");
          }
          yield* TestClock.adjust("10 seconds");
          shellWritesForCursorAndEnrichment = state.storage.counters.shellSaves - savesBeforeNoise;
        }),
    ),
  );

  return {
    quietShellNotifications,
    shellEmissionsFor50Deltas,
    shellWritesForCursorAndEnrichment,
  };
});

const measureConfigCheckStampCacheWrites = Effect.fn("reactivityBenchmark.configCheckStamps")(
  function* () {
    const host = Story.Host.define("bench-config-cache", {
      label: "Config Cache Bench",
      httpBaseUrl: "https://bench-config.example.test",
      serverConfig: {
        providers: [
          Story.Server.provider("codex", "codex", { checkedAt: "2026-01-01T00:00:00.000Z" }),
        ],
      },
    });

    let extraConfigSaves = 0;

    yield* Story.make({ name: "bench-config-cache", hosts: [host] })(
      Story.Client.registerBearer(host),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
      Story.do("push 20 provider checkStampsUpdated events over 4m and count disk saves", (state) =>
        Effect.gen(function* () {
          const atomRuntime = yield* makeAtomRuntime(state);
          const sessions = createEnvironmentSessionAtoms(atomRuntime);
          const serverAtoms = createServerEnvironmentAtoms(atomRuntime, {
            initialConfigValueAtom: sessions.initialConfigValueAtom,
          });
          const configAtom = serverAtoms.configProjection({
            environmentId: host.environmentId,
            input: { checkStampDeltas: true },
          });
          const unmount = state.atomRegistry.mount(configAtom);
          yield* Effect.addFinalizer(() => Effect.sync(unmount));

          yield* awaitAtom(state.atomRegistry, configAtom, (r) => AsyncResult.isSuccess(r));
          // The first save after connecting, which is not part of the count.
          yield* TestClock.adjust("4 seconds");
          const savesBefore = state.storage.counters.serverConfigSaves;
          const providerInstanceId = state.host(host).serverConfig.providers[0]!.instanceId;

          let lastCheckedAt = "";
          for (let i = 1; i <= 20; i += 1) {
            const nowMs = yield* Clock.currentTimeMillis;
            lastCheckedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + i * 1_000));
            const event: ServerConfigStreamEvent = {
              version: 1,
              type: "checkStampsUpdated",
              payload: {
                providers: [
                  {
                    instanceId: providerInstanceId,
                    checkedAt: lastCheckedAt,
                  },
                ],
              },
            };
            state.host(host).pushServerConfig(event);
            yield* TestClock.adjust("12 seconds");
          }
          yield* awaitAtom(
            state.atomRegistry,
            configAtom,
            (r) =>
              AsyncResult.isSuccess(r) &&
              r.value.config?.providers.some(
                (provider) =>
                  provider.instanceId === providerInstanceId &&
                  provider.checkedAt === lastCheckedAt,
              ) === true,
          );
          extraConfigSaves = state.storage.counters.serverConfigSaves - savesBefore;
        }),
      ),
    );

    return extraConfigSaves;
  },
);

describe("client reactivity & cache-write efficiency benchmark", () => {
  it.effect("measures client reactivity and cache-write budgets within ceilings", () =>
    Effect.gen(function* () {
      const thread = yield* measureStreamingThreadReactivityAndCacheWrites();
      const shell = yield* measureShellReactivityAndCacheWrites();
      const configSaves = yield* measureConfigCheckStampCacheWrites();

      const metrics: ReadonlyArray<ClientEfficiencyMetric> = [
        {
          id: "quiet-thread-notifications-per-50-text-deltas",
          label: "Quiet thread notifications across 50 streamed text deltas",
          unit: "count",
          observed: thread.quietNotifications,
          ceiling: CLIENT_EFFICIENCY_CEILINGS["quiet-thread-notifications-per-50-text-deltas"],
        },
        {
          id: "timeline-notifications-per-50-text-deltas",
          label: "Timeline item-list notifications across 50 streamed text deltas",
          unit: "count",
          observed: thread.timelineNotifications,
          ceiling: CLIENT_EFFICIENCY_CEILINGS["timeline-notifications-per-50-text-deltas"],
        },
        {
          id: "thread-cache-writes-per-60s-stream",
          label: "Thread disk cache saves during 60s streaming turn",
          unit: "count",
          observed: thread.threadCacheWritesDuringStream,
          ceiling: CLIENT_EFFICIENCY_CEILINGS["thread-cache-writes-per-60s-stream"],
        },
        {
          id: "quiet-shell-notifications-per-20-streaming-ticks",
          label: "Quiet shell/workspace/nav notifications across 20 streaming ticks",
          unit: "count",
          observed: shell.quietShellNotifications,
          ceiling: CLIENT_EFFICIENCY_CEILINGS["quiet-shell-notifications-per-20-streaming-ticks"],
        },
        {
          id: "shell-state-emissions-per-50-live-deltas",
          label: "Shell state emissions across 50 live thread.updated deltas",
          unit: "count",
          observed: shell.shellEmissionsFor50Deltas,
          ceiling: CLIENT_EFFICIENCY_CEILINGS["shell-state-emissions-per-50-live-deltas"],
        },
        {
          id: "shell-cache-writes-per-20-cursor-and-enrichment-updates",
          label: "Shell disk cache saves on 20 cursor-only & enrichment updates",
          unit: "count",
          observed: shell.shellWritesForCursorAndEnrichment,
          ceiling:
            CLIENT_EFFICIENCY_CEILINGS["shell-cache-writes-per-20-cursor-and-enrichment-updates"],
        },
        {
          id: "config-cache-writes-per-20-check-stamps-in-4m",
          label: "Config disk cache saves across 20 provider checkStamps over 4m",
          unit: "count",
          observed: configSaves,
          ceiling: CLIENT_EFFICIENCY_CEILINGS["config-cache-writes-per-20-check-stamps-in-4m"],
        },
      ];

      process.stdout.write(`${renderMarkdownReport(metrics)}\n`);

      const violations = metrics
        .filter((m) => m.observed > m.ceiling)
        .map((m) => `${m.id}: observed ${m.observed} > ceiling ${m.ceiling}`);
      expect(violations).toEqual([]);
    }),
  );
});
