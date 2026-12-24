import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { AuthOrchestrationReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  ProjectId,
  NodeId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  ProjectMemoryFile,
  ProjectWorker,
  ProjectMemoryWrite,
  ProjectWriteFileInput,
} from "@t3tools/contracts/project";
import type { ReviewDiffPreviewInput } from "@t3tools/contracts/review";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcHttp from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createPeerLinkEnvironmentAtoms } from "./peerLinks.ts";
import { createProjectEnvironmentAtoms } from "./projectCommands.ts";
import { presentThreadShell } from "./models.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  createProjectOverview,
  createProjectWorkers,
  projectWorkerTarget,
  readProjectWorkerTarget,
  workerIdentity,
} from "./projectOverview.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("project-commands"),
  label: "Project commands",
  httpBaseUrl: "https://project-commands.example.test",
  wsBaseUrl: "wss://project-commands.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://project-commands.example.test",
  socketUrl: "wss://project-commands.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target: TARGET,
};

const SESSION: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "t3_session",
  },
  scopes: [AuthOrchestrationReadScope],
};

const projectRuntime = Effect.fn("test.projectRuntime")(function* (
  rpcSession: RpcSession.RpcSession,
) {
  const state: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(state),
    session: yield* SubscriptionRef.make(Option.some(rpcSession)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  return Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
          stateChanges: () => SubscriptionRef.changes(supervisor.state),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      RpcHttp.layerRemoteHttpClient(async () => Response.json(SESSION)),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  );
});

it.effect("saving a file refreshes uncommitted diffs of the repositories that contain it", () =>
  Effect.gen(function* () {
    const reads = new Map<string, number>();
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.sync(() => {
            const key = `${input.cwd}@${input.commitSha ?? "working-tree"}`;
            reads.set(key, (reads.get(key) ?? 0) + 1);
            return { cwd: input.cwd, generatedAt: DateTime.makeUnsafe(0), sources: [] };
          }),
        [WS_METHODS.projectsWriteFile]: (input: ProjectWriteFileInput) =>
          Effect.succeed({ relativePath: input.relativePath }),
      },
    } as unknown as RpcSession.RpcSession;
    const runtime = yield* projectRuntime(rpcSession);
    const projects = createProjectEnvironmentAtoms(runtime, { projectAtom: () => Atom.make(null) });
    const review = createReviewEnvironmentAtoms(runtime);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const previews = [
      { cwd: "/workspace/nested" },
      { cwd: "/workspace/nested", commitSha: "abc123" },
      { cwd: "/elsewhere" },
    ].map((input) => review.diffPreview({ environmentId: TARGET.environmentId, input }));
    const settle = Effect.forEach(previews, (preview) =>
      // getResult resumes inside the query's listener and only unsubscribes once this yields.
      AtomRegistry.getResult(registry, preview, { suspendOnWaiting: true }).pipe(
        Effect.tap(() => Effect.yieldNow),
      ),
    );
    for (const preview of previews) registry.mount(preview);
    yield* settle;

    yield* projects.writeFile.run(registry, {
      environmentId: TARGET.environmentId,
      input: { cwd: "/workspace", relativePath: "nested/src/a.ts", contents: "saved" },
    });
    yield* settle;

    expect(Object.fromEntries(reads)).toEqual({
      "/workspace/nested@working-tree": 2,
      "/workspace/nested@abc123": 1,
      "/elsewhere@working-tree": 1,
    });
  }),
);

it("rebases newer memory drafts on acknowledgements from a previous mount", async () => {
  const registry = AtomRegistry.make();
  const ref = { environmentId: TARGET.environmentId, projectId: ProjectId.make("project") };
  const file = { name: "MEMORY.md", content: "disk", revision: "1", truncated: false, topics: [] };
  const started = Promise.withResolvers<void>();
  const first = Promise.withResolvers<ProjectMemoryFile>();
  const writes: Array<typeof ProjectMemoryWrite.Type> = [];
  const commands = {
    update: { label: "update", run: () => Effect.die("Unexpected configuration change") },
    readMemory: { label: "read", run: () => Effect.succeed(file) },
    writeMemory: {
      label: "write",
      run: (_registry, { input }) =>
        Effect.promise(async () => {
          writes.push(input);
          started.resolve();
          return writes.length === 1
            ? first.promise
            : { ...file, content: input.content, revision: "3" };
        }),
    },
  } satisfies Parameters<typeof createProjectOverview>[1];
  function mount() {
    const controller = createProjectOverview(registry, commands, ref);
    return { ...controller, unmount: registry.mount(controller.state) };
  }
  const original = mount();
  await original.open(file.name);
  original.edit("saving");
  const pending = original.save();
  await started.promise;
  original.unmount();
  const returned = mount();
  returned.edit("newer");
  first.resolve({ ...file, content: "saving", revision: "2" });
  await pending;
  expect(registry.get(returned.state)).toMatchObject({ draft: "newer", file: { revision: "2" } });
  returned.unmount();
  const again = mount();
  expect(registry.get(again.state).draft).toBe("newer");
  await again.save();
  expect(writes[1]).toMatchObject({ revision: "2", content: "newer" });
  expect(registry.get(again.state).file?.revision).toBe("3");
  again.unmount();
  registry.dispose();
});

it("ignores a late MEMORY.md read after navigating back and opening instructions", async () => {
  const registry = AtomRegistry.make();
  const ref = { environmentId: TARGET.environmentId, projectId: v2Project.id };
  const file = {
    name: "INSTRUCTIONS.md",
    content: "rules",
    revision: "1",
    truncated: false,
    topics: [],
  };
  const late = Promise.withResolvers<ProjectMemoryFile>();
  const commands = {
    update: { label: "update", run: () => Effect.die("Unexpected update") },
    readMemory: {
      label: "read",
      run: (_registry, { input }) =>
        input.name === "MEMORY.md" ? Effect.promise(() => late.promise) : Effect.succeed(file),
    },
    writeMemory: { label: "write", run: () => Effect.die("Unexpected save") },
  } satisfies Parameters<typeof createProjectOverview>[1];
  const first = createProjectOverview(registry, commands, ref);
  const leave = registry.mount(first.state);
  const pending = first.open("MEMORY.md");
  leave();
  const returned = createProjectOverview(registry, commands, ref);
  registry.mount(returned.state);
  await returned.open(file.name);
  expect(registry.get(returned.state).file).toEqual(file);
  late.resolve({ ...file, name: "MEMORY.md", content: "index", revision: "2" });
  await pending;
  expect(registry.get(returned.state)).toMatchObject({ file, draft: "rules", busy: false });
  registry.dispose();
});

const memberFor = (name: string) => ({
  ...v2Project,
  environmentId: TARGET.environmentId,
  coordinator: {
    threadId: ThreadId.make(name),
    tokenThreshold: 1000,
    rolloverOnCacheExpiry: false,
  },
});
const workerFor = (name: string): ProjectWorker => ({
  threadId: ThreadId.make(name),
  title: name,
  summary: "",
  state: "working",
});

it.live.each(["coordinator", "membership"] as const)(
  "does not share an in-flight workers RPC across %s changes",
  (change) =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<void>();
      const first = Promise.withResolvers<{ workers: ProjectWorker[]; nextCursor: null }>();
      const calls: string[] = [];
      const runtime = yield* projectRuntime({
        initialConfig: Effect.succeed({
          environment: { capabilities: { projectCoordinator: true } },
        }),
        client: {
          [WS_METHODS.projectsWorkers]: ({ coordinatorId }: { coordinatorId: string }) =>
            Effect.promise(async () => {
              calls.push(coordinatorId);
              if (calls.length === 1) {
                started.resolve();
                return first.promise;
              }
              return { workers: [workerFor("worker-B")], nextCursor: null };
            }),
        },
      } as unknown as RpcSession.RpcSession);
      const projects = createProjectEnvironmentAtoms(runtime, {
        projectAtom: () => Atom.make(null),
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const make = (member: ReturnType<typeof memberFor>) =>
        createProjectWorkers(registry, projects.workers, Atom.make([]), member);
      yield* Effect.promise(async () => {
        const a = make(memberFor("A"));
        const leave = registry.mount(a.state);
        const stale = a.refresh();
        await started.promise;
        leave();
        const next =
          change === "coordinator"
            ? memberFor("B")
            : {
                ...memberFor("A"),
                updatedAt: "2026-12-24T01:00:00.000Z",
              };
        const b = make(next);
        registry.mount(b.state);
        const fresh = b.refresh();
        first.resolve({
          workers: change === "membership" ? [] : [workerFor("worker-A")],
          nextCursor: null,
        });
        await Promise.all([fresh, stale]);
        expect(calls).toEqual(["A", next.coordinator.threadId]);
        expect(registry.get(b.state).workers).toEqual([workerFor("worker-B")]);
      });
    }),
);

it("refreshes the overview for a grandchild’s pending request, PR link and dismissal", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const registry = AtomRegistry.make();
  try {
    const member = memberFor("A");
    const shell = presentThreadShell(member.environmentId, v2ThreadShell);
    const grandchild = {
      ...shell,
      id: ThreadId.make("C"),
      lineage: {
        rootThreadId: member.coordinator.threadId,
        parentThreadId: ThreadId.make("B"),
        relationshipToParent: "subagent" as const,
      },
    };
    const link = {
      host: "github.com",
      repository: "example/repo",
      number: 42,
      url: "https://github.com/example/repo/pull/42",
      source: "manual" as const,
      linkedAt: "2026-02-01T00:00:00Z",
      snapshot: null,
      stack: null,
    };
    const shells = Atom.make([grandchild]);
    const replies = [
      workerFor("C"),
      { ...workerFor("C"), state: "waiting" as const, summary: "Approve?" },
      { ...workerFor("C"), state: "waiting" as const, summary: "Approve?", pullRequest: link.url },
      { ...workerFor("C"), state: "waiting" as const, summary: "Approve?" },
    ];
    let reads = 0;
    const controller = createProjectWorkers(
      registry,
      {
        label: "workers",
        run: () => Effect.succeed({ workers: [replies[reads++]!], nextCursor: null }),
      },
      shells,
      member,
    );
    registry.mount(controller.state);
    const stop = controller.watch();
    await vi.advanceTimersByTimeAsync(500);
    expect(registry.get(controller.state).workers?.[0]?.state).toBe("working");
    const waiting = { ...grandchild, hasPendingUserInput: true };
    registry.set(shells, [waiting]);
    await vi.advanceTimersByTimeAsync(500);
    expect(registry.get(controller.state).workers?.[0]).toMatchObject({
      state: "waiting",
      summary: "Approve?",
    });
    registry.set(shells, [{ ...waiting, pullRequests: [link] }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(registry.get(controller.state).workers?.[0]?.pullRequest).toBe(link.url);
    registry.set(shells, [{ ...waiting, pullRequests: [{ ...link, source: "stack-dismissed" }] }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(registry.get(controller.state).workers?.[0]).toEqual(replies[3]);
    stop?.();
  } finally {
    registry.dispose();
    vi.useRealTimers();
  }
});

it("refreshes a nested remote sign-in on a delegator timestamp alone and coalesces bursts", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const registry = AtomRegistry.make();
  try {
    const member = memberFor("lead");
    const local = workerFor("delegator");
    const remote = { ...workerFor("review"), environmentId: EnvironmentId.make("box") };
    const shell = presentThreadShell(member.environmentId, {
      ...v2ThreadShell,
      id: local.threadId,
      lineage: {
        rootThreadId: member.coordinator.threadId,
        parentThreadId: member.coordinator.threadId,
        relationshipToParent: "subagent",
      },
      activityRunStatus: "running",
      status: "running",
      runningSubagentCount: 1,
    });
    const unrelated = presentThreadShell(member.environmentId, v2ThreadShell);
    const shells = Atom.make([shell, unrelated]);
    let reads = 0;
    let waiting = false;
    const controller = createProjectWorkers(
      registry,
      {
        label: "workers",
        run: () => {
          reads++;
          const row = waiting
            ? { ...remote, state: "waiting" as const, summary: "Sign in on the box" }
            : remote;
          return Effect.succeed({ workers: [local, row], nextCursor: null });
        },
      },
      shells,
      member,
    );
    registry.mount(controller.state);
    const stop = controller.watch();
    await vi.advanceTimersByTimeAsync(1000);
    expect(registry.get(controller.state).workers?.[1]?.state).toBe("working");
    const initial = reads;
    registry.set(shells, [shell, { ...unrelated, updatedAt: "2026-06-21T00:00:00Z" }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toBe(initial);
    waiting = true;
    for (const second of ["01", "02", "03"]) {
      registry.set(shells, [
        { ...shell, updatedAt: "2026-06-21T00:00:" + second + "Z" },
        unrelated,
      ]);
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toBe(initial + 1);
    expect(registry.get(controller.state).workers?.[1]).toMatchObject({
      state: "waiting",
      summary: "Sign in on the box",
    });
    waiting = false;
    const running = { ...shell, remoteTaskRevision: "resumed" };
    registry.set(shells, [running, unrelated]);
    await vi.advanceTimersByTimeAsync(500);
    expect(registry.get(controller.state).workers?.[1]?.state).toBe("working");
    const resumed = reads;
    registry.set(shells, [{ ...running, updatedAt: "2026-06-22T00:00:00Z" }, unrelated]);
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toBe(resumed);
    waiting = true;
    registry.set(shells, [{ ...running, remoteTaskRevision: "sign-in" }, unrelated]);
    await vi.advanceTimersByTimeAsync(500);
    expect(registry.get(controller.state).workers?.[1]?.state).toBe("waiting");
    stop?.();
  } finally {
    registry.dispose();
    vi.useRealTimers();
  }
});

it("refreshes a paged overview when an independently linked worker starts and stops waiting", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const registry = AtomRegistry.make();
  try {
    const member = memberFor("lead");
    const visible = Array.from({ length: 20 }, (_, i) => workerFor(`worker-${i}`));
    const id = ThreadId.make("independent");
    const hidden = presentThreadShell(member.environmentId, {
      ...v2ThreadShell,
      id,
      lineage: { ...v2ThreadShell.lineage, rootThreadId: id },
    });
    const shells = Atom.make([hidden]);
    let reads = 0;
    const controller = createProjectWorkers(
      registry,
      {
        label: "workers",
        run: () => {
          reads++;
          const waiting = registry.get(shells)[0]?.hasPendingApprovals;
          return Effect.succeed({
            workers: waiting
              ? [
                  { ...workerFor(id), state: "waiting" as const, summary: "Approve?" },
                  ...visible.slice(0, 19),
                ]
              : visible,
            nextCursor: {
              active: true,
              updatedAt: member.updatedAt,
              taskId: NodeId.make("page-end"),
            },
          });
        },
      },
      shells,
      member,
    );
    registry.mount(controller.state);
    const stop = controller.watch();
    await vi.advanceTimersByTimeAsync(1000);
    expect(registry.get(controller.state).workers).toEqual(visible);
    const initial = reads;
    registry.set(shells, [{ ...hidden, hasPendingApprovals: true }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toBeGreaterThan(initial);
    expect(registry.get(controller.state).workers?.[0]).toMatchObject({
      threadId: id,
      state: "waiting",
      summary: "Approve?",
    });
    registry.set(shells, [hidden]);
    await vi.advanceTimersByTimeAsync(500);
    expect(registry.get(controller.state).workers).toEqual(visible);
    stop?.();
  } finally {
    registry.dispose();
    vi.useRealTimers();
  }
});

it("opens directly connected remote workers interactively and falls back to the host when disconnected", () => {
  const host = TARGET.environmentId;
  const remote = EnvironmentId.make("remote");
  const worker = { ...workerFor("review"), environmentId: remote };
  const connections = new Map([[remote, { connection: { phase: "connected" } }]]);
  expect(projectWorkerTarget(host, worker, connections)).toEqual({
    kind: "thread",
    environmentId: remote,
    threadId: worker.threadId,
  });
  const pendingDecision = {
    threadId: ThreadId.make("nested"),
    requestId: RuntimeRequestId.make("request"),
    preview: "Approve?",
  };
  expect(projectWorkerTarget(host, { ...worker, pendingDecision }, connections)).toEqual({
    kind: "thread",
    environmentId: remote,
    threadId: pendingDecision.threadId,
  });
  const third = EnvironmentId.make("third");
  const forwarded = { ...worker, pendingDecision: { ...pendingDecision, environmentId: third } };
  expect(workerIdentity(forwarded, memberFor("A"))).toBe("remote / review → third / nested");
  expect(projectWorkerTarget(host, forwarded, connections)).toMatchObject({
    kind: "linked",
    viaEnvironmentId: remote,
    environmentId: third,
    threadId: pendingDecision.threadId,
  });
  connections.set(remote, { connection: { phase: "disconnected" } });
  expect(
    projectWorkerTarget(
      host,
      {
        ...worker,
        pendingUserActionOwner: { threadId: pendingDecision.threadId },
      },
      connections,
    ),
  ).toMatchObject({
    kind: "linked",
    viaEnvironmentId: host,
    environmentId: remote,
    threadId: pendingDecision.threadId,
  });
  expect(projectWorkerTarget(host, worker, connections)).toEqual({
    kind: "linked",
    viaEnvironmentId: host,
    environmentId: remote,
    threadId: worker.threadId,
    label: remote,
    title: worker.title,
  });
  expect(projectWorkerTarget(host, workerFor("local"), connections)).toEqual({
    kind: "thread",
    environmentId: host,
    threadId: "local",
  });
});

it.effect(
  "uses only a direct link for a third host's decision and falls back to its parent when unlinked",
  () =>
    Effect.gen(function* () {
      const host = TARGET.environmentId;
      const parent = EnvironmentId.make("B");
      const child = EnvironmentId.make("C");
      const worker = {
        ...workerFor("worker-b"),
        environmentId: parent,
        pendingDecision: {
          requestId: RuntimeRequestId.make("question"),
          environmentId: child,
          threadId: ThreadId.make("worker-c"),
          preview: "Approve?",
        },
      };
      let linked = [parent, child];
      const runtime = yield* projectRuntime({
        client: {
          [WS_METHODS.peerLinksNames]: () =>
            Effect.sync(() => ({
              links: linked.map((environmentId) => ({ environmentId, label: environmentId })),
            })),
        },
      } as unknown as RpcSession.RpcSession);
      const peers = createPeerLinkEnvironmentAtoms(runtime);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const open = Effect.promise(() =>
        readProjectWorkerTarget(host, worker, new Map(), registry, peers),
      );
      expect(yield* open).toMatchObject({
        kind: "linked",
        viaEnvironmentId: host,
        environmentId: child,
        threadId: worker.pendingDecision.threadId,
      });
      linked = [parent];
      expect(yield* open).toMatchObject({
        kind: "linked",
        viaEnvironmentId: host,
        environmentId: parent,
        threadId: worker.threadId,
      });
    }),
);
