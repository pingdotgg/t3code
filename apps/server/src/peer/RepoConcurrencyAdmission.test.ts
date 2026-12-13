import { assert, describe, it } from "@effect/vitest";
import { countWaitForTurn } from "@t3tools/shared/landingMetrics";
import { EnvironmentId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError, type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  type ActiveTurnWorkspace,
  type ProjectionOpenCommandTask,
  ProjectionStoreThreadNotFoundError,
  type ProjectionTurnCommandCheckout,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as MachinePlacement from "./MachinePlacement.ts";
import { withIsolatedMachineChecks } from "./MachinePlacement.testkit.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as RepoCapTuner from "./RepoCapTuner.ts";
import * as RepoCapTuning from "./RepoCapTuning.ts";
import * as RepoConcurrencyAdmission from "./RepoConcurrencyAdmission.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
import * as AdmissionJournal from "./AdmissionJournal.ts";

const GIB = 1024 ** 3;
const LOCAL_ENV_ID = EnvironmentId.make("env:local");
const PEER_A_ID = EnvironmentId.make("env:peer-a");
const PEER_B_ID = EnvironmentId.make("env:peer-b");
const TARGET_PROJECT_ID = ProjectId.make("project:codeship");
const OTHER_PROJECT_ID = ProjectId.make("project:other");
const NONGIT_PROJECT_ID = ProjectId.make("project:scratch");

const REPO_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/pingdotgg/t3code",
  locator: {
    source: "git-remote",
    remoteName: "upstream",
    remoteUrl: "https://github.com/pingdotgg/t3code.git",
  },
  origin: {
    canonicalKey: "github.com/gigazoro/codeship",
    displayName: "GigaZoro/CodeShip",
  },
};

// A clone of the fork with no upstream remote: the same group as REPO_IDENTITY, fewer keys.
const FORK_ONLY_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/gigazoro/codeship",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/gigazoro/codeship.git",
  },
};

// A clone of upstream with no fork remote: the same group again, the other key only.
const UPSTREAM_ONLY_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/pingdotgg/t3code",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/pingdotgg/t3code.git",
  },
};

const OTHER_REPO_IDENTITY: RepositoryIdentity = {
  canonicalKey: "github.com/gigazoro/other-repo",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/gigazoro/other-repo.git",
  },
};

function makeProject(id: ProjectId, repositoryIdentity: RepositoryIdentity | null): Project {
  return {
    id,
    title: id,
    workspaceRoot: `/workspace/${id}`,
    repositoryIdentity,
    faviconPath: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-11-28T00:00:00Z",
    updatedAt: "2026-11-28T00:00:00Z",
    deletedAt: null,
  };
}

function makeLink(
  environmentId: EnvironmentId,
  overrides: Partial<PeerLinkSummary> = {},
): PeerLinkSummary {
  return {
    environmentId,
    label: overrides.label ?? environmentId,
    urls: ["https://peer.example.test"],
    access: "full-access",
    status: "reachable",
    lastReachedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
    lastError: null,
    linkedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
    expiresAt: DateTime.makeUnsafe("2027-11-28T00:00:00Z"),
    ...overrides,
  };
}

const HOST_SNAPSHOT: HostResourcesSnapshot = {
  sampledAt: 1_000,
  cpuUtilization: 0.2,
  cpuCount: 8,
  availableMemoryBytes: 24 * GIB,
  totalMemoryBytes: 32 * GIB,
  loadAverage: [1, 1, 1],
};

function makeAdmissionDependencies(input: {
  readonly activeWorkspaces?: ReadonlyArray<ActiveTurnWorkspace>;
  readonly afterActiveTurnWorkspaces?: Effect.Effect<void>;
  readonly openCommands?: ReadonlyArray<ProjectionOpenCommandTask>;
  readonly turnCommands?: ReadonlyArray<ProjectionTurnCommandCheckout>;
  readonly worktrees?: Effect.Success<
    ReturnType<ProjectionStoreV2["Service"]["getRepoCapacityWorktrees"]>
  >;
  readonly threads?: ReadonlyMap<ThreadId, OrchestrationV2AppThread>;
  readonly awaitingLanding?: ReadonlyArray<ThreadId>;
  /** Changes under way that are not ready to land: sent back, or with checks still red. */
  readonly inFlight?: ReadonlyArray<ThreadId>;
  /** Threads whose turn only waits on another thread. */
  readonly blocked?: ReadonlySet<ThreadId>;
  readonly drainSenders?: ReadonlyArray<ThreadId>;
  readonly peerLinks?: ReadonlyArray<PeerLinkSummary>;
  readonly onPeerList?: () => PeerLinks.PeerLinks["Service"]["list"];
  readonly onStoredList?: () => PeerLinks.PeerLinks["Service"]["listStored"];
  readonly peerLinksEnabled?: () => boolean;
  readonly onPeerCall?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
  readonly onPeerCallIfAvailable?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<Option.Option<unknown>, OrchestratorMcpFailure>;
}) {
  const projectsMap = new Map<ProjectId, Project>([
    [TARGET_PROJECT_ID, makeProject(TARGET_PROJECT_ID, REPO_IDENTITY)],
    [OTHER_PROJECT_ID, makeProject(OTHER_PROJECT_ID, OTHER_REPO_IDENTITY)],
    [NONGIT_PROJECT_ID, makeProject(NONGIT_PROJECT_ID, null)],
  ]);
  const threads = input.threads ?? new Map<ThreadId, OrchestrationV2AppThread>();
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
    MemoryAdmission.layerTest(),
    Layer.succeed(HostResources.HostResources, {
      read: Effect.succeed(HOST_SNAPSHOT),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(LOCAL_ENV_ID),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getWithRepositoryIdentity: (projectId) =>
        Effect.succeed(Option.fromUndefinedOr(projectsMap.get(projectId))),
    }),
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      readRepositoryIdentity: (path) =>
        Effect.succeed(
          path.startsWith("/wt/other")
            ? OTHER_REPO_IDENTITY
            : path.startsWith("/wt/fork-only")
              ? FORK_ONLY_IDENTITY
              : path.startsWith("/wt/upstream-only")
                ? UPSTREAM_ONLY_IDENTITY
                : path.startsWith("/wt/codeship") || path === `/workspace/${TARGET_PROJECT_ID}`
                  ? REPO_IDENTITY
                  : path === `/workspace/${OTHER_PROJECT_ID}`
                    ? OTHER_REPO_IDENTITY
                    : null,
        ),
    }),
    Layer.mock(ProjectionStoreV2)({
      getActiveTurnWorkspaces: () =>
        Effect.suspend(() => {
          const snapshot = [...(input.activeWorkspaces ?? [])];
          return (input.afterActiveTurnWorkspaces ?? Effect.void).pipe(Effect.as(snapshot));
        }),
      getOpenCommandTasks: Effect.succeed(input.openCommands ?? []),
      getThreadOpenCommandTasks: (threadId) =>
        Effect.succeed(
          (input.openCommands ?? []).filter((task) => task.parentThreadId === threadId),
        ),
      getTurnCommandCheckouts: (threadId) =>
        Effect.succeed(
          (input.turnCommands ?? []).filter(
            (checkout) => threadId === undefined || checkout.threadId === threadId,
          ),
        ),
      getRepoCapacityWorktrees: () => Effect.succeed(input.worktrees ?? []),
      getThreadsAwaitingLanding: Effect.succeed(input.awaitingLanding ?? []),
      hasChangeInFlight: (threadId) =>
        Effect.succeed(
          [...(input.awaitingLanding ?? []), ...(input.inFlight ?? [])].includes(threadId),
        ),
      hasDrainSender: (threadIds) =>
        Effect.succeed(threadIds.some((id) => input.drainSenders?.includes(id) === true)),
      getThread: (threadId) => {
        const found = threads.get(threadId);
        return found === undefined
          ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
          : Effect.succeed(found);
      },
      getThreadShell: (threadId) =>
        Effect.succeed({
          blockedOnThreadWait: input.blocked?.has(threadId) === true,
        } as OrchestrationV2ThreadShell),
    }),
    Layer.mock(PeerLinks.PeerLinks)({
      enabled: Effect.sync(() => input.peerLinksEnabled?.() ?? true),
      list: Effect.suspend(() => input.onPeerList?.() ?? Effect.succeed(input.peerLinks ?? [])),
      listStored: Effect.suspend(
        () => input.onStoredList?.() ?? Effect.succeed(input.peerLinks ?? []),
      ),
    }),
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      callIfAvailable: (callInput) =>
        (input.onPeerCallIfAvailable?.(callInput.environmentId) ??
          (input.onPeerCall !== undefined
            ? input.onPeerCall(callInput.environmentId).pipe(Effect.asSome)
            : Effect.succeedSome({
                capacity: { activeImplementationThreadsByRepo: {} },
              }))) as never,
    }),
  );
}

function makeAdmissionLayer(
  input: Parameters<typeof makeAdmissionDependencies>[0] & {
    readonly options?: RepoConcurrencyAdmission.RepoConcurrencyAdmissionOptions;
  },
) {
  return RepoConcurrencyAdmission.layerLive(input.options).pipe(
    Layer.provide(makeAdmissionDependencies(input)),
  );
}

describe("RepoConcurrencyAdmission helpers", () => {
  it("takes per-machine max across alias keys without double-counting", () => {
    assert.equal(
      RepoConcurrencyAdmission.maxRepoCountForKeys(
        {
          "github.com/pingdotgg/t3code": 2,
          "github.com/gigazoro/codeship": 2,
          "github.com/gigazoro/other-repo": 9,
        },
        ["github.com/pingdotgg/t3code", "github.com/gigazoro/codeship"],
      ),
      2,
    );
    assert.equal(RepoConcurrencyAdmission.maxRepoCountForKeys(undefined, ["a"]), 0);
    assert.equal(RepoConcurrencyAdmission.maxRepoCountForKeys({ a: Number.NaN }, ["a"]), 0);
  });

  it("formats repo_capacity_full failures with counts, machine breakdown, batch size, and exemption guidance", () => {
    const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure({
      allowed: false,
      activeCount: 3,
      requestedCount: 2,
      limit: 4,
      repoKey: "github.com/pingdotgg/t3code",
      breakdown: [
        { environmentId: "local", label: "local", count: 2 },
        { environmentId: PEER_A_ID, label: "Mac", count: 1 },
        { environmentId: PEER_B_ID, label: "Idle", count: 0 },
      ],
    });
    assert.equal(failure.code, "repo_capacity_full");
    assert.include(failure.message, "github.com/pingdotgg/t3code");
    assert.include(failure.message, "3/4");
    assert.include(failure.message, "local: 2, Mac: 1");
    assert.notInclude(failure.message, "Idle");
    assert.include(failure.message, "while requesting 2 more");
    assert.include(failure.message, 'capExemption: "broken_main" or "incident"');
  });

  it.each(["machine_full", "main_red"] as const)(
    "names the %s gate on the refusal so callers can tell the gates apart",
    (gateFailure) => {
      const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure({
        allowed: false,
        activeCount: 2,
        requestedCount: 1,
        limit: 2,
        repoKey: "github.com/pingdotgg/t3code",
        breakdown: [{ environmentId: "local", label: "local", count: 2 }],
        gateFailure,
      });
      assert.deepEqual([failure.code, failure.gateFailure], ["repo_capacity_full", gateFailure]);
    },
  );

  it("refuses a start short of memory as memory_short, not as a full repository", () => {
    const failure = RepoConcurrencyAdmission.formatRepoConcurrencyFailure({
      allowed: false,
      activeCount: 0,
      requestedCount: 1,
      limit: 2,
      repoKey: null,
      breakdown: [],
      memoryShortage: {
        kind: "available",
        totalBytes: 32 * GIB,
        availableBytes: 1024,
        reserveBytes: 2 * GIB,
      },
    });
    assert.equal(failure.code, "memory_short");
    assert.notInclude(failure.message, "Repository concurrency limit");
  });

  it("describes the cap in a queued reason without refusing or telling the sender to resend", () => {
    const reason = RepoConcurrencyAdmission.formatRepoCapQueuedReason({
      allowed: false,
      activeCount: 4,
      requestedCount: 1,
      limit: 4,
      repoKey: "github.com/pingdotgg/t3code",
      breakdown: [{ environmentId: LOCAL_ENV_ID, label: "local", count: 4 }],
    });
    assert.include(reason, "github.com/pingdotgg/t3code");
    assert.include(reason, "4/4");
    assert.include(reason, "do not resend");
    assert.notInclude(reason, "Wait for an active");
  });
});

describe("repoCapQueuedReason", () => {
  const held = { queueHeldByRepoCap: true as const };
  const decision = {
    allowed: false,
    activeCount: 4,
    requestedCount: 1,
    limit: 4,
    repoKey: "github.com/gigazoro/codeship",
    breakdown: [],
  };

  it("gives a send held at the cap the cap's reason", () => {
    const reason = RepoConcurrencyAdmission.formatRepoCapQueuedReason(decision);
    assert.equal(
      RepoConcurrencyAdmission.repoCapQueuedReason(held, { queued: true, value: 1, reason }),
      reason,
    );
  });

  it("explains a send that joined the line, or was retried, from its run alone", () => {
    const reason = RepoConcurrencyAdmission.repoCapQueuedReason(held, { queued: false, value: 1 });
    assert.include(reason, "do not resend or resume it");
  });

  it("says nothing for a send that is not waiting for a slot", () => {
    assert.isUndefined(
      RepoConcurrencyAdmission.repoCapQueuedReason({}, { queued: false, value: 1 }),
    );
  });

  it("says nothing when a race steered or started the run despite a full probe", () => {
    const reason = RepoConcurrencyAdmission.formatRepoCapQueuedReason(decision);
    assert.isUndefined(
      RepoConcurrencyAdmission.repoCapQueuedReason({}, { queued: true, value: 1, reason }),
    );
  });
});

describe("withRepoSlotOrHold", () => {
  const full: RepoConcurrencyAdmission.RepoConcurrencyDecision = {
    allowed: false,
    activeCount: 4,
    requestedCount: 1,
    limit: 4,
    repoKey: "github.com/pingdotgg/t3code",
    breakdown: [{ environmentId: LOCAL_ENV_ID, label: "local", count: 4 }],
  };
  const projectId = ProjectId.make("project:cap");
  const threadId = ThreadId.make("thread:idle");
  const run = (
    admission: Option.Option<RepoConcurrencyAdmission.RepoConcurrencyAdmission["Service"]>,
    wakesIdleThread = true,
  ) => {
    const uses: Array<boolean> = [];
    return {
      uses,
      outcome: RepoConcurrencyAdmission.withRepoSlotOrHold({
        admission,
        wakesIdleThread,
        projectId,
        wakeThreadId: threadId,
        use: (hold) => Effect.sync(() => (uses.push(hold), hold ? "held" : "started")),
      }),
    };
  };

  it.effect("holds the send at a full cap instead of failing, and says why", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const { uses, outcome } = run(Option.some(admission));
      const result = yield* outcome;
      assert.deepEqual(uses, [true]);
      assert.equal(result.value, "held");
      assert.isTrue(result.queued);
      if (!result.queued) return;
      assert.include(result.reason, "4/4 active or landing implementation threads");
      assert.include(result.reason, "starts by itself");
      assert.notInclude(result.reason, "repo_capacity_full");
    }).pipe(Effect.provide(RepoConcurrencyAdmission.layerTest(() => Effect.succeed(full)))),
  );

  it.effect("starts the send in a free slot, checking for the woken thread", () => {
    const checks: Array<RepoConcurrencyAdmission.RepoConcurrencyCheckInput> = [];
    return Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const { uses, outcome } = run(Option.some(admission));
      const result = yield* outcome;
      assert.deepEqual(uses, [false]);
      assert.deepEqual(result, { queued: false, value: "started" });
      assert.deepEqual(checks, [{ projectId, wakeThreadId: threadId }]);
    }).pipe(
      Effect.provide(
        RepoConcurrencyAdmission.layerTest((input) =>
          Effect.sync(() => {
            checks.push(input);
            return { ...full, allowed: true, activeCount: 1 };
          }),
        ),
      ),
    );
  });

  it.effect("runs a send that wakes no idle thread without asking the cap", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const { uses, outcome } = run(Option.some(admission), false);
      assert.deepEqual(yield* outcome, { queued: false, value: "started" });
      assert.deepEqual(uses, [false]);
    }).pipe(
      Effect.provide(
        RepoConcurrencyAdmission.layerTest(() =>
          Effect.die("a send that wakes nothing must not be checked against the cap"),
        ),
      ),
    ),
  );

  it.effect("starts the send when no admission service is present", () =>
    Effect.gen(function* () {
      const { uses, outcome } = run(Option.none());
      assert.deepEqual(yield* outcome, { queued: false, value: "started" });
      assert.deepEqual(uses, [false]);
    }),
  );

  it.effect(
    "re-enters admission once when an unreserved active-thread send refuses because the thread became idle",
    () => {
      const calls: Array<{ readonly hold: boolean; readonly requireActive: boolean | undefined }> =
        [];
      const checks: Array<RepoConcurrencyAdmission.RepoConcurrencyCheckInput> = [];
      return Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const result = yield* RepoConcurrencyAdmission.withRepoSlotOrHold({
          admission: Option.some(admission),
          wakesIdleThread: false,
          retryAdmissionIfBecameIdle: true,
          projectId,
          wakeThreadId: threadId,
          use: (hold, options) => {
            calls.push({ hold, requireActive: options?.requireActive });
            if (options?.requireActive === true) return Effect.fail("admission_required" as const);
            return Effect.succeed(hold ? "held" : "started");
          },
          isAdmissionRequiredError: (error) => error === "admission_required",
        });
        assert.deepEqual(calls, [
          { hold: false, requireActive: true },
          { hold: true, requireActive: undefined },
        ]);
        assert.deepEqual(checks, [{ projectId, wakeThreadId: threadId }]);
        assert.isTrue(result.queued);
        assert.equal(result.value, "held");
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerTest((input) =>
            Effect.sync(() => {
              checks.push(input);
              return full;
            }),
          ),
        ),
      );
    },
  );
});

describe("wakesIdleImplementationThread", () => {
  type WakeInput = Parameters<typeof RepoConcurrencyAdmission.wakesIdleImplementationThread>[0];
  const idle = {
    thread: {
      id: ThreadId.make("thread:idle"),
      archivedAt: null,
      interactionMode: "default",
    },
  } as unknown as WakeInput["target"];
  const wakes = (overrides: Partial<WakeInput>) =>
    RepoConcurrencyAdmission.wakesIdleImplementationThread({
      target: idle,
      senderThreadId: ThreadId.make("thread:sender"),
      linkedCaller: false,
      mode: "auto",
      ...overrides,
    });
  const target = (
    thread: Partial<WakeInput["target"]["thread"]>,
    runs?: ReadonlyArray<{ readonly status: string }>,
  ) =>
    ({
      thread: { ...idle.thread, ...thread },
      ...(runs === undefined ? {} : { runs }),
    }) as unknown as WakeInput["target"];

  it("gates an agent's or a linked environment's send to an idle implementation thread", () => {
    assert.deepEqual(
      [
        wakes({}),
        wakes({ mode: "queue" }),
        wakes({ senderThreadId: undefined, linkedCaller: true }),
        wakes({ target: target({}, [{ status: "completed" }, { status: "queued" }]) }),
      ],
      [true, true, true, true],
    );
  });

  it("leaves people, self-sends, steering, archived, busy, and read-only threads ungated", () => {
    assert.deepEqual(
      [
        wakes({ senderThreadId: undefined }),
        wakes({ senderThreadId: idle.thread.id }),
        wakes({ mode: "steer" }),
        wakes({ mode: "restart" }),
        wakes({ target: target({ archivedAt: "2026-11-29T00:00:00.000Z" as never }) }),
        wakes({ target: target({}, [{ status: "waiting" }]) }),
        wakes({ target: target({ interactionMode: "plan" }) }),
        wakes({ target: target({ tags: ["review"] }) }),
      ],
      [false, false, false, false, false, false, false, false],
    );
  });
});

const gateSettings = (mode: "enforce" | "shadow", seats: number) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        T3CODE_IMPLEMENTATION_ADMISSION: mode,
        T3CODE_MACHINE_IMPLEMENTATION_SLOTS: String(seats),
      },
    }),
  );

describe("RepoConcurrencyAdmission.check", () => {
  it.effect("admits the same local batch with zero or three reachable peers", () =>
    Effect.gen(function* () {
      for (const reachable of [0, 3]) {
        const links = Array.from({ length: reachable }, (_, i) =>
          makeLink(EnvironmentId.make(`env:busy-${i}`)),
        );
        const layer = makeAdmissionLayer({
          peerLinks: links,
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: { "github.com/gigazoro/codeship": 100 },
                finishedChangesByRepo: {},
              },
            }),
        }).pipe(Layer.provide(gateSettings("enforce", 2)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          assert.isTrue(
            (yield* admission.check({ projectId: TARGET_PROJECT_ID, requestedCount: 2 })).allowed,
          );
          assert.isFalse(
            (yield* admission.check({ projectId: TARGET_PROJECT_ID, requestedCount: 3 })).allowed,
          );
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("admits new work while changes wait to land, in shadow and enforced admission", () =>
    Effect.gen(function* () {
      for (const mode of ["shadow", "enforce"] as const) {
        const layer = makeAdmissionLayer({
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: {},
                finishedChangesByRepo: { "github.com/gigazoro/codeship": 2 },
              },
            }),
        }).pipe(Layer.provide(gateSettings(mode, 8)));
        const result = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((service) =>
          service.check({ projectId: TARGET_PROJECT_ID }),
        ).pipe(Effect.provide(layer));
        assert.isTrue(result.allowed, mode);
      }
    }),
  );

  const gateThread = {
    projectId: TARGET_PROJECT_ID,
    interactionMode: "default",
    archivedAt: null,
  } as unknown as OrchestrationV2AppThread;
  const turnIn = (threadId: ThreadId) => ({
    threadId,
    projectId: TARGET_PROJECT_ID,
    worktreePath: `/worktrees/${threadId}`,
  });

  it.effect(
    "hands a one-seat host from a parent to its reviewer and back without overbooking",
    () =>
      Effect.gen(function* () {
        const parent = ThreadId.make("thread:parent");
        const reviewer = ThreadId.make("thread:reviewer");
        const activeWorkspaces = [turnIn(parent)];
        const worktrees = [
          {
            threadId: parent,
            projectId: TARGET_PROJECT_ID,
            revision: "initial",
            wakeReason: "active delegate" as const,
          },
        ];
        const layer = makeAdmissionLayer({
          activeWorkspaces,
          worktrees,
          threads: new Map([
            [parent, gateThread],
            [reviewer, { ...gateThread, tags: ["review"] }],
          ]),
        }).pipe(Layer.provide(gateSettings("enforce", 1)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const competing = admission.check({ projectId: TARGET_PROJECT_ID });
          // The parent waits on its reviewer, which runs beside it on no seat.
          activeWorkspaces.push(turnIn(reviewer));
          const during = yield* competing;
          assert.equal(during.gateFailure, "machine_full");
          assert.equal(during.activeCount, 1);
          // The parent's turn ends; it keeps the seat it will be woken in.
          activeWorkspaces.splice(0, 1);
          assert.equal((yield* competing).activeCount, 1);
          activeWorkspaces.splice(0, 1);
          assert.isFalse((yield* competing).allowed);
          const resumed = yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: parent,
          });
          assert.isTrue(resumed.allowed);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("starts exempt work on a full host and holds its seats while it starts", () =>
    Effect.gen(function* () {
      for (const [seats, requestedCount] of [
        [0, 1],
        [2, 2],
      ] as const) {
        const layer = makeAdmissionLayer({}).pipe(Layer.provide(gateSettings("enforce", seats)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const ordinary = admission.check({ projectId: TARGET_PROJECT_ID });
          const exempt = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, requestedCount, exempt: true },
            () => ordinary,
          );
          assert.isTrue(exempt.admitted);
          if (exempt.admitted) assert.equal(exempt.value.gateFailure, "machine_full");
          assert.equal((yield* ordinary).allowed, seats > 0);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("lets exempt work skip every probe in shadow mode", () =>
    Effect.gen(function* () {
      let peerLists = 0;
      const layer = makeAdmissionLayer({
        onPeerList: () => Effect.sync(() => (peerLists++, [])),
      }).pipe(Layer.provide(gateSettings("shadow", 0)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: TARGET_PROJECT_ID, exempt: true } as const;
        assert.isTrue((yield* admission.check(input)).allowed);
        assert.isTrue((yield* admission.withReservation(input, () => Effect.void)).admitted);
        assert.equal(peerLists, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  const recordingJournal = (records: Array<Record<string, unknown>>) =>
    Layer.succeed(AdmissionJournal.AdmissionJournal, {
      recent: Effect.succeed([]),
      record: (decision) =>
        Effect.sync(() => void records.push(decision as Record<string, unknown>)),
    });
  // No T3CODE_IMPLEMENTATION_ADMISSION: the default, shadow mode.
  const defaultModeSettings = (seats: number) =>
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { T3CODE_MACHINE_IMPLEMENTATION_SLOTS: String(seats) } }),
    );
  const overAdmittedPeer = {
    capacity: {
      activeImplementationThreadsByRepo: { "github.com/gigazoro/codeship": 18 },
      finishedChangesByRepo: {},
    },
  };

  it.effect("admits a drain in default shadow mode without probing peers at 18/3", () =>
    Effect.gen(function* () {
      let probes = 0;
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({
        peerLinks: [makeLink(PEER_A_ID)],
        onPeerCall: () => Effect.sync(() => (probes++, overAdmittedPeer)),
        options: { limit: 3 },
      }).pipe(Layer.provide(defaultModeSettings(8)), Layer.provide(recordingJournal(records)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const drain = { projectId: TARGET_PROJECT_ID, scheduledPurpose: "drain" } as const;
        const precheck = yield* admission.check(drain);
        const reserved = yield* admission.withReservation(drain, () => Effect.void);
        assert.deepEqual([precheck.allowed, reserved.admitted, probes], [true, true, 0]);
        assert.deepEqual(
          records.map((record) => [record.mode, record.purpose, record.wouldAdmit]),
          [
            ["shadow", "drain", true],
            ["shadow", "drain", true],
          ],
        );
        const ordinary = yield* admission.check({ projectId: TARGET_PROJECT_ID });
        assert.isFalse(ordinary.allowed);
        assert.equal(probes, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("bounds concurrent shadow-mode drains by this machine's seats", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const drain = { projectId: TARGET_PROJECT_ID, scheduledPurpose: "drain" } as const;
      const outer = yield* admission.withReservation(drain, () =>
        admission.withReservation(drain, () => Effect.void),
      );
      assert.isTrue(outer.admitted);
      if (outer.admitted) {
        assert.isFalse(outer.value.admitted);
        assert.equal(outer.value.decision.gateFailure, "machine_full");
      }
    }).pipe(
      Effect.provide(
        makeAdmissionLayer({ options: { limit: 3 } }).pipe(Layer.provide(defaultModeSettings(1))),
      ),
    ),
  );

  it.effect("starts exempt work while an ordinary admission waits on a peer probe", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const stalled = yield* Deferred.make<never>();
      const layer = makeAdmissionLayer({
        peerLinks: [makeLink(PEER_A_ID)],
        onPeerCall: () =>
          Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Deferred.await(stalled))),
        options: { probeTimeout: Duration.hours(1) },
      }).pipe(Layer.provide(gateSettings("enforce", 8)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const ordinary = yield* admission
          .withReservation({ projectId: TARGET_PROJECT_ID }, () => Effect.void)
          .pipe(Effect.forkChild);
        yield* Deferred.await(probeStarted);
        const exempt = yield* admission
          .withReservation({ projectId: TARGET_PROJECT_ID, exempt: true }, () =>
            Effect.succeed("started" as const),
          )
          .pipe(
            Effect.map((result) => (result.admitted ? result.value : "refused")),
            Effect.raceFirst(Effect.sleep(Duration.seconds(1)).pipe(Effect.as("blocked" as const))),
            Effect.forkChild,
          );
        yield* TestClock.adjust(Duration.seconds(1));
        assert.equal(yield* Fiber.join(exempt), "started");
        yield* Fiber.interrupt(ordinary);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("holds exempt seats in shadow mode so a drain behind them sees a full machine", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const exempt = yield* admission.withReservation(
        { projectId: TARGET_PROJECT_ID, exempt: true },
        () => admission.check({ projectId: TARGET_PROJECT_ID, scheduledPurpose: "drain" }),
      );
      assert.isTrue(exempt.admitted);
      if (exempt.admitted) assert.equal(exempt.value.gateFailure, "machine_full");
    }).pipe(
      Effect.provide(
        makeAdmissionLayer({ options: { limit: 3 } }).pipe(Layer.provide(defaultModeSettings(1))),
      ),
    ),
  );

  it.effect(
    "refuses an over-seated start with a machine_full failure, not a repository count",
    () =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const failure = yield* Effect.flip(
          RepoConcurrencyAdmission.withRepoConcurrencySlot({
            admission: Option.some(admission),
            projectId: TARGET_PROJECT_ID,
            use: () => Effect.void,
          }),
        );
        assert.deepEqual(
          [failure.code, failure.gateFailure],
          ["repo_capacity_full", "machine_full"],
        );
      }).pipe(
        Effect.provide(makeAdmissionLayer({}).pipe(Layer.provide(gateSettings("enforce", 0)))),
      ),
  );

  it.effect("journals exempt and repository-less starts too, so every start has a record", () =>
    Effect.gen(function* () {
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({}).pipe(
        Layer.provide(gateSettings("shadow", 0)),
        Layer.provide(
          Layer.succeed(AdmissionJournal.AdmissionJournal, {
            recent: Effect.succeed([]),
            record: (decision) =>
              Effect.sync(() => void records.push(decision as Record<string, unknown>)),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: TARGET_PROJECT_ID, exempt: true } as const;
        yield* admission.check(input);
        yield* admission.withReservation(input, () => Effect.void);
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        records.map((record) => record.admittedWithout),
        ["exempt", "exempt"],
      );
    }),
  );

  it.effect("refuses no wake for changes waiting to land; only the machine's seats do", () =>
    Effect.gen(function* () {
      const first = ThreadId.make("thread:finished-1");
      const second = ThreadId.make("thread:finished-2");
      const peer = ThreadId.make("thread:unrelated");
      const reviewer = ThreadId.make("thread:reviewer");
      for (const seats of [1, 0]) {
        const layer = makeAdmissionLayer({
          threads: new Map([
            [first, gateThread],
            [second, gateThread],
          ]),
          awaitingLanding: [first, second],
          drainSenders: [reviewer],
        }).pipe(Layer.provide(gateSettings("enforce", seats)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const wake = (senderThreadIds: ReadonlyArray<ThreadId>) =>
            admission.check({
              projectId: TARGET_PROJECT_ID,
              wakeThreadId: first,
              senderThreadIds,
            });
          assert.equal((yield* wake([peer])).gateFailure, seats === 0 ? "machine_full" : undefined);
          assert.equal((yield* wake([])).allowed, seats > 0);
          // Rework still occupies a machine seat.
          assert.equal((yield* wake([peer, reviewer])).allowed, seats > 0);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect(
    "lets a reviewer send a change back past red checks on main, though it is not ready to land",
    () =>
      Effect.gen(function* () {
        const sentBack = ThreadId.make("thread:sent-back");
        const idle = ThreadId.make("thread:no-change");
        const reviewer = ThreadId.make("thread:reviewer");
        const person = ThreadId.make("thread:person");
        const redMain = Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
          string: () => Effect.succeed("FAILURE"),
        });
        const layer = makeAdmissionLayer({
          threads: new Map([
            [sentBack, gateThread],
            [idle, gateThread],
          ]),
          inFlight: [sentBack],
          drainSenders: [reviewer],
        }).pipe(Layer.provide(Layer.merge(gateSettings("enforce", 4), redMain)));
        const failures = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const wake = (wakeThreadId: ThreadId, senderThreadIds: ReadonlyArray<ThreadId>) =>
            admission
              .check({ projectId: TARGET_PROJECT_ID, wakeThreadId, senderThreadIds })
              .pipe(Effect.map((decision) => decision.gateFailure ?? "admitted"));
          return [
            yield* wake(sentBack, [reviewer]),
            yield* wake(sentBack, [person]),
            yield* wake(idle, [reviewer]),
          ];
        }).pipe(Effect.provide(layer));
        assert.deepEqual(failures, ["admitted", "main_red", "main_red"]);
      }),
  );

  it.effect("admits a linked environment's wake whether or not its sender drains", () =>
    Effect.gen(function* () {
      const finished = ThreadId.make("thread:finished-1");
      const other = ThreadId.make("thread:finished-2");
      const layer = makeAdmissionLayer({
        threads: new Map([
          [finished, gateThread],
          [other, gateThread],
        ]),
        awaitingLanding: [finished, other],
      }).pipe(Layer.provide(gateSettings("enforce", 1)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const wake = (linkedSenderDrains: boolean) =>
          admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: finished,
            linkedSenderDrains,
          });
        assert.isTrue((yield* wake(false)).allowed);
        assert.isTrue((yield* wake(true)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("journals each decision with the evidence the shadow comparison reads", () =>
    Effect.gen(function* () {
      for (const mode of ["shadow", "enforce"] as const) {
        const records: Array<Record<string, unknown>> = [];
        const layer = makeAdmissionLayer({}).pipe(
          Layer.provide(gateSettings(mode, 0)),
          Layer.provide(
            Layer.succeed(AdmissionJournal.AdmissionJournal, {
              recent: Effect.succeed([]),
              record: (decision) =>
                Effect.sync(() => void records.push(decision as Record<string, unknown>)),
            }),
          ),
        );
        yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((service) =>
          service.check({ projectId: TARGET_PROJECT_ID }),
        ).pipe(Effect.provide(layer));
        assert.equal(records.length, 1);
        const record = records[0]!;
        assert.equal(record.mode, mode);
        assert.equal(record.repoKey, "github.com/gigazoro/codeship");
        assert.equal(record.gateFailure, "machine_full");
        assert.equal(record.availableMemoryBytes, 24 * GIB);
        assert.equal(record.memoryShort, false);
        assert.isNumber(record.freeCheckSlots);
        assert.isNumber(record.evaluationMs);
      }
    }),
  );

  it.effect("reserves machine seats across repositories and releases them on completion", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const first = yield* admission.withReservation({ projectId: TARGET_PROJECT_ID }, () =>
        admission.withReservation({ projectId: OTHER_PROJECT_ID }, () => Effect.die("overbooked")),
      );
      assert.isTrue(first.admitted);
      if (first.admitted) assert.isFalse(first.value.admitted);
      assert.isTrue((yield* admission.check({ projectId: OTHER_PROJECT_ID })).allowed);
    }).pipe(Effect.provide(makeAdmissionLayer({}).pipe(Layer.provide(gateSettings("enforce", 1))))),
  );

  it.effect("reserves a machine seat for a drain without a repository identity", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const drain = { projectId: NONGIT_PROJECT_ID, scheduledPurpose: "drain" } as const;
      const first = yield* admission.withReservation(drain, () =>
        Effect.all([
          admission.check(drain),
          admission.withReservation(drain, () => Effect.void),
          admission.withReservation({ projectId: TARGET_PROJECT_ID }, () => Effect.void),
        ]),
      );
      assert.isTrue(first.admitted);
      if (first.admitted) {
        const [precheck, drainReservation, implementation] = first.value;
        assert.deepEqual(
          [precheck.allowed, drainReservation.admitted, implementation.admitted],
          [false, false, false],
        );
      }
      assert.isTrue((yield* admission.check(drain)).allowed);
    }).pipe(Effect.provide(makeAdmissionLayer({}).pipe(Layer.provide(gateSettings("enforce", 1))))),
  );

  const shortage = {
    kind: "available",
    totalBytes: 32 * GIB,
    availableBytes: 1024,
    reserveBytes: 2 * GIB,
  } as const;

  it.effect.each(["shadow", "enforce"] as const)(
    "checks live memory for a drain without repository keys (%s)",
    (mode) =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const drain = { projectId: NONGIT_PROJECT_ID, scheduledPurpose: "drain" } as const;
        const precheck = yield* admission.check(drain);
        const reservation = yield* admission.withReservation(drain, () => Effect.void);
        assert.deepEqual(
          [precheck.memoryShortage, reservation.decision.memoryShortage],
          [shortage, shortage],
        );
        assert.isFalse(precheck.allowed);
        assert.isFalse(reservation.admitted);
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerLive().pipe(
            Layer.provide(
              Layer.mergeAll(
                makeAdmissionDependencies({}),
                MemoryAdmission.layerTest(shortage),
                gateSettings(mode, 1),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "counts local + peer implementation/landing threads across alias keys without double-counting and ignores read-only, archived, or other-repo threads",
    () =>
      Effect.gen(function* () {
        const implActive1 = ThreadId.make("thread:impl-1");
        const implActive2 = ThreadId.make("thread:impl-2");
        const implLandingOnly = ThreadId.make("thread:impl-landing");
        const planThread = ThreadId.make("thread:plan");
        const reviewAssignedThread = ThreadId.make("thread:review-assigned");
        const reviewTaggedThread = ThreadId.make("thread:review-tag");
        const researchTaggedThread = ThreadId.make("thread:research-tag");
        const designTaggedThread = ThreadId.make("thread:design-tag");
        const archivedThread = ThreadId.make("thread:archived");
        const otherRepoThread = ThreadId.make("thread:other-repo");

        const baseThreads = new Map<ThreadId, OrchestrationV2AppThread>([
          [
            implActive1,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            implActive2,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            implLandingOnly,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            planThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "plan",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            reviewAssignedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              reviewAssignment: { handle: "rev:1" },
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            reviewTaggedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              tags: ["review"],
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            researchTaggedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              tags: ["Research"],
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            designTaggedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              tags: ["design"],
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            archivedThread,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            otherRepoThread,
            {
              projectId: OTHER_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
        ]);

        const activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace> = [
          { threadId: implActive1, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: implActive2, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: planThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: reviewAssignedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: reviewTaggedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: researchTaggedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: designTaggedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: archivedThread, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: otherRepoThread, projectId: OTHER_PROJECT_ID, worktreePath: null },
        ];

        // Duplicate command on implActive1 must not double-count implActive1.
        const openCommandsWithDuplicate: ReadonlyArray<ProjectionOpenCommandTask> = [
          {
            parentThreadId: implActive1,
            taskId: NodeId.make("node:check-1"),
            threadTitle: "Impl 1",
            threadClosed: null,
            label: "check",
            command: "vp run check:changed",
            cwd: `/workspace/${TARGET_PROJECT_ID}`,
          },
        ];

        // 2 local + 1 peer (reporting both alias keys at 1) = 3 active -> allows 4th.
        const underCapLayer = makeAdmissionLayer({
          activeWorkspaces,
          openCommands: openCommandsWithDuplicate,
          threads: baseThreads,
          peerLinks: [makeLink(PEER_A_ID, { label: "Zoro-VPS" })],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: {
                  "github.com/pingdotgg/t3code": 1,
                  "github.com/gigazoro/codeship": 1,
                  "github.com/gigazoro/other-repo": 3,
                },
              },
            }),
        });

        const underDecision = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(Effect.provide(underCapLayer));

        assert.equal(underDecision.allowed, true);
        assert.equal(underDecision.activeCount, 3);
        assert.equal(underDecision.limit, 4);
        assert.deepEqual(
          underDecision.breakdown.map(({ environmentId, label, count }) => ({
            environmentId,
            label,
            count,
          })),
          [
            { environmentId: "local", label: "local", count: 2 },
            { environmentId: PEER_A_ID, label: "Zoro-VPS", count: 1 },
          ],
        );

        // Adding a landing-only command thread locally brings local to 3 + peer 1 = 4 -> blocks 5th.
        const atCapLayer = makeAdmissionLayer({
          activeWorkspaces,
          openCommands: [
            ...openCommandsWithDuplicate,
            {
              parentThreadId: implLandingOnly,
              taskId: NodeId.make("node:land-1"),
              threadTitle: "Landing",
              threadClosed: null,
              label: "land",
              command: "node .github/scripts/landing-turn.cjs land",
              cwd: `/workspace/${TARGET_PROJECT_ID}`,
            },
          ],
          threads: baseThreads,
          peerLinks: [makeLink(PEER_A_ID, { label: "Zoro-VPS" })],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: {
                  "github.com/pingdotgg/t3code": 1,
                  "github.com/gigazoro/codeship": 1,
                },
              },
            }),
        });

        const atCapDecision = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(Effect.provide(atCapLayer));

        assert.equal(atCapDecision.allowed, false);
        assert.equal(atCapDecision.activeCount, 4);
        assert.equal(atCapDecision.limit, 4);

        // Batch check at 2 active: requesting 2 fits (2 + 2 <= 4); requesting 3 is blocked (2 + 3 > 4).
        const batchLayer = makeAdmissionLayer({
          activeWorkspaces: [
            { threadId: implActive1, projectId: TARGET_PROJECT_ID, worktreePath: null },
            { threadId: implActive2, projectId: TARGET_PROJECT_ID, worktreePath: null },
          ],
          threads: baseThreads,
        });
        const [batchFits, batchOver] = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return [
            yield* admission.check({ projectId: TARGET_PROJECT_ID, requestedCount: 2 }),
            yield* admission.check({ projectId: TARGET_PROJECT_ID, requestedCount: 3 }),
          ] as const;
        }).pipe(Effect.provide(batchLayer));

        assert.equal(batchFits.allowed, true);
        assert.equal(batchFits.activeCount, 2);
        assert.equal(batchOver.allowed, false);
        assert.equal(batchOver.requestedCount, 3);
      }),
  );

  it.effect(
    "counts 0 for unreachable, self, and never-answered older, missing-tool, failing, and timed-out peers while still counting healthy peers",
    () =>
      Effect.gen(function* () {
        const envOffline = EnvironmentId.make("env:offline");
        const envOld = EnvironmentId.make("env:old");
        const envMissingTool = EnvironmentId.make("env:missing-tool");
        const envFailing = EnvironmentId.make("env:failing");
        const envTimedOut = EnvironmentId.make("env:timed-out");
        const stalled = yield* Deferred.make<never>();
        const probed: Array<EnvironmentId> = [];

        const layer = makeAdmissionLayer({
          peerLinks: [
            makeLink(LOCAL_ENV_ID, { label: "Self" }),
            makeLink(envOffline, { label: "Offline", status: "unreachable" }),
            makeLink(envOld, { label: "Older" }),
            makeLink(envMissingTool, { label: "MissingTool" }),
            makeLink(envFailing, { label: "Failing" }),
            makeLink(envTimedOut, { label: "TimedOut" }),
            makeLink(PEER_B_ID, { label: "HealthyPeer" }),
          ],
          onPeerCallIfAvailable: (environmentId) => {
            probed.push(environmentId);
            if (environmentId === envTimedOut) return Deferred.await(stalled);
            if (environmentId === envMissingTool) return Effect.succeedNone;
            if (environmentId === envOld) return Effect.succeedSome({ providers: [] });
            if (environmentId === envFailing) {
              return Effect.fail(
                new OrchestratorMcpFailure({ code: "unreachable", message: "peer error" }),
              );
            }
            return Effect.succeedSome({
              capacity: {
                activeImplementationThreadsByRepo: {
                  "github.com/gigazoro/codeship": 2,
                },
              },
            });
          },
        });

        const fiber = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(Effect.provide(layer), Effect.forkChild);

        yield* TestClock.adjust(Duration.millis(1500));
        const decision = yield* Fiber.join(fiber);

        assert.isFalse(probed.includes(LOCAL_ENV_ID));
        assert.isFalse(probed.includes(envOffline));
        assert.isTrue(probed.includes(envMissingTool));
        assert.equal(decision.allowed, true);
        assert.equal(decision.activeCount, 2);
        assert.equal(
          decision.breakdown.find((entry) => entry.environmentId === PEER_B_ID)?.count,
          2,
        );
        assert.equal(
          decision.breakdown.find((entry) => entry.environmentId === envMissingTool)?.count,
          0,
        );
        assert.equal(
          decision.breakdown.find((entry) => entry.environmentId === envTimedOut)?.count,
          0,
        );
      }),
  );

  it.effect.each(["unlink", "expire", "reject", "disable", "replace"] as const)(
    "removes parked details on %s directly from status without probing",
    (change) =>
      Effect.gen(function* () {
        const link = makeLink(PEER_A_ID);
        const offline = { ...link, status: "unreachable" as const };
        let enabled = true;
        let stored: PeerLinkSummary[] = [offline];
        let lists = 0;
        const layer = makeAdmissionLayer({
          peerLinksEnabled: () => enabled,
          onPeerList: () => Effect.succeed([++lists === 1 ? link : offline]),
          onStoredList: () => Effect.succeed(stored),
          onPeerCall: () =>
            Effect.succeed({
              capacity: { activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 1 } },
            }),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const status = admission.parkedImplementationSlots!;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal((yield* check).activeCount, 1);
          // The first miss after an idle interval can park immediately.
          yield* TestClock.adjust(Duration.minutes(10));
          assert.equal((yield* check).activeCount, 0);
          assert.equal((yield* status)[0]?.lastAnswerAgeMs, 600_000);
          switch (change) {
            case "unlink":
              stored = [];
              break;
            case "expire":
              stored = [{ ...offline, expiresAt: yield* DateTime.now }];
              break;
            case "reject":
              stored = [{ ...offline, rejectedAt: yield* DateTime.now }];
              break;
            case "disable":
              enabled = false;
              break;
            case "replace":
              stored = [{ ...offline, linkedAt: DateTime.add(link.linkedAt, { seconds: 1 }) }];
              break;
          }
          assert.deepEqual(yield* status, []);
          enabled = true;
          stored = [offline];
          assert.deepEqual(yield* status, []);
          assert.equal(lists, 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["list", "probe"] as const)(
    "a delayed %s cannot restore a peer cleared by a newer disabled status read",
    (delay) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const hold = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const link = makeLink(PEER_A_ID);
        let enabled = true;
        let delayed = false;
        let offline = false;
        const layer = makeAdmissionLayer({
          peerLinksEnabled: () => enabled,
          onStoredList: () => Effect.succeed([link]),
          onPeerList: () =>
            (delayed && delay === "list" ? hold : Effect.void).pipe(
              Effect.as([offline ? makeLink(PEER_A_ID, { status: "unreachable" }) : link]),
            ),
          onPeerCall: () =>
            (delayed && delay === "probe" ? hold : Effect.void).pipe(
              Effect.as({
                capacity: {
                  activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 1 },
                },
              }),
            ),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          yield* check;
          delayed = true;
          const older = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          enabled = false;
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(older)).activeCount, 0);
          enabled = true;
          offline = true;
          assert.equal((yield* check).activeCount, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("failed link reads hide details without clearing or extending a cached answer", () =>
    Effect.gen(function* () {
      const link = makeLink(PEER_A_ID);
      const offline = makeLink(PEER_A_ID, { status: "unreachable" });
      const failed = Effect.fail(new PeerLinkError({ reason: "storage", message: "read failed" }));
      let links = [link];
      let listFails = false;
      const layer = makeAdmissionLayer({
        onPeerList: () => (listFails ? failed : Effect.succeed(links)),
        onStoredList: () => (listFails ? failed : Effect.succeed([offline])),
        onPeerCall: () =>
          Effect.succeed({
            capacity: { activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 1 } },
          }),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        const status = admission.parkedImplementationSlots!;
        yield* check;
        yield* TestClock.adjust(Duration.minutes(9));
        listFails = true;
        const unverified = yield* check;
        assert.equal(unverified.activeCount, 1);
        assert.deepEqual(
          unverified.breakdown.map((entry) => entry.environmentId),
          ["local"],
        );
        listFails = false;
        links = [offline];
        assert.equal((yield* check).activeCount, 1);
        yield* TestClock.adjust(Duration.minutes(1));
        assert.equal((yield* check).activeCount, 0);
        listFails = true;
        assert.deepEqual(yield* status, []);
        listFails = false;
        assert.equal((yield* status)[0]?.lastAnswerAgeMs, 600_000);
        links = [];
        yield* check;
        assert.deepEqual(yield* status, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  const peerCapacity = {
    bootId: "b1",
    activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 4 },
    finishedChangesByRepo: { [FORK_ONLY_IDENTITY.canonicalKey]: 2 },
    implementationBudget: { limit: 5 },
    freeCheckSlots: 4,
  };

  it.effect.each(["b1", undefined])(
    "a late first capacity answer from boot %s cannot revive work after a restart",
    (bootId) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const links = [makeLink(PEER_B_ID)];
        const layer = makeAdmissionLayer({
          peerLinks: links,
          onPeerCall: () =>
            links[0]?.bootId
              ? Effect.fail(
                  new OrchestratorMcpFailure({ code: "no_answer", message: "no capacity" }),
                )
              : Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ capacity: { ...peerCapacity, bootId } }),
                ),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const before = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          links[0] = makeLink(PEER_B_ID, { bootId: "b2" });
          assert.equal((yield* check).activeCount, 0);
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(before)).activeCount, 0);
          assert.equal((yield* check).activeCount, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { descriptor: undefined, bootId: "b1" },
    { descriptor: undefined, bootId: undefined },
    { descriptor: "b1", bootId: "b1" },
    { descriptor: "b1", bootId: undefined },
    { descriptor: "b1", bootId: "b2" },
  ])(
    "checks a response from boot $bootId with descriptor $descriptor when an earlier probe learned of the restart",
    ({ descriptor, bootId }) =>
      Effect.gen(function* () {
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let calls = 0;
        const layer = makeAdmissionLayer({
          onPeerList: () => {
            const id = calls >= 2 ? "b2" : descriptor;
            return Effect.succeed([makeLink(PEER_B_ID, id ? { bootId: id } : {})]);
          },
          onPeerCall: () => {
            calls++;
            if (calls === 1)
              return Deferred.succeed(first, undefined).pipe(
                Effect.andThen(Deferred.await(second)),
                Effect.as({ capacity: { bootId: "b2", activeImplementationThreadsByRepo: {} } }),
              );
            if (calls === 2)
              return Deferred.succeed(second, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({ capacity: { ...peerCapacity, bootId } }),
              );
            return Effect.succeed({});
          },
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const discovery = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(first);
          const later = yield* check.pipe(Effect.forkChild);
          assert.equal((yield* Fiber.join(discovery)).activeCount, 0);
          yield* Deferred.succeed(release, undefined);
          const expected = bootId === "b2" ? 4 : 0;
          assert.equal((yield* Fiber.join(later)).activeCount, expected);
          assert.equal((yield* check).activeCount, expected);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["descriptor", "stored read", "unreachable", "failed"])(
    "a slow pre-restart listing cannot erase or park new work (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const probing = yield* Deferred.make<void>();
        const listing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const old = makeLink(PEER_B_ID, { bootId: "b1" });
        let lists = 0;
        let calls = 0;
        const missed = scenario === "unreachable" || scenario === "failed";
        const delayedList: PeerLinks.PeerLinks["Service"]["list"] =
          scenario === "failed"
            ? Effect.fail(new PeerLinkError({ reason: "storage", message: "read failed" }))
            : Effect.succeed([missed ? makeLink(PEER_B_ID, { status: "unreachable" }) : old]);
        const warnings: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "repo-capacity.peer-return-overshoot")
            warnings.push(message[1]);
        });
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          onPeerList: () => {
            lists++;
            if (lists === 1) return Effect.succeed([old]);
            if (lists === 2)
              return Deferred.succeed(listing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(delayedList),
              );
            return Effect.succeed([makeLink(PEER_B_ID, { bootId: "b2" })]);
          },
          onStoredList: () => Effect.succeed([makeLink(PEER_B_ID)]),
          onPeerCall: () =>
            ++calls === 1
              ? Deferred.succeed(probing, undefined).pipe(
                  Effect.andThen(Deferred.await(listing)),
                  Effect.as({ capacity: { ...peerCapacity, bootId: "b2" } }),
                )
              : Effect.succeed(missed ? { capacity: { ...peerCapacity, bootId: "b2" } } : {}),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const discovery = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(probing);
          const delayed = yield* (
            missed
              ? Effect.map(check, (decision) => assert.equal(decision.activeCount, 4))
              : Effect.asVoid(admission.seatShares!)
          ).pipe(Effect.forkChild);
          assert.equal((yield* Fiber.join(discovery)).activeCount, 4);
          if (scenario === "stored read") yield* admission.parkedImplementationSlots!;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(delayed);
          if (missed) yield* TestClock.adjust(Duration.minutes(10));
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
          assert.equal((yield* check).activeCount, 4);
          assert.deepEqual(warnings, []);
        }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
      }),
  );

  it.effect.each(["miss", "restart", "restart after a full check"])(
    "a concurrent same-boot read preserves a %s",
    (result) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let calls = 0;
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          peerLinks: [makeLink(PEER_B_ID, { bootId: "b1" })],
          onPeerCall: () =>
            ++calls === 2
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(
                    result === "miss"
                      ? {}
                      : { capacity: { bootId: "b2", activeImplementationThreadsByRepo: {} } },
                  ),
                )
              : Effect.succeed({ capacity: peerCapacity }),
        });
        const warnings: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "repo-capacity.peer-return-overshoot")
            warnings.push(message[1]);
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal((yield* check).activeCount, 4);
          if (result === "miss") yield* TestClock.adjust(Duration.minutes(10));
          const missed = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          if (result === "restart after a full check") assert.equal((yield* check).activeCount, 4);
          else yield* admission.seatShares!;
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(missed)).activeCount, 0);
          if (result === "miss") {
            assert.equal((yield* admission.parkedImplementationSlots!)[0]?.count, 4);
            assert.equal((yield* check).activeCount, 4);
            assert.deepEqual(warnings, [{ activeCount: 4, limit: 3, overshoot: 1 }]);
          } else {
            assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
            assert.deepEqual(warnings, []);
          }
        }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
      }),
  );

  it.effect(
    "keeps all peer totals through incomplete probes without sampling a partial fleet",
    () =>
      Effect.gen(function* () {
        const records: Array<Record<string, unknown>> = [];
        const samples: number[] = [];
        const link = makeLink(PEER_B_ID);
        let listing: PeerLinks.PeerLinks["Service"]["list"] = Effect.succeed([link]);
        let reply: Effect.Effect<
          Option.Option<unknown>,
          OrchestratorMcpFailure
        > = Effect.succeedSome({ capacity: peerCapacity });
        const layer = makeAdmissionLayer({
          onPeerList: () => listing,
          onPeerCallIfAvailable: () => reply,
        }).pipe(
          Layer.provide(defaultModeSettings(3)),
          Layer.provide(recordingJournal(records)),
          Layer.provide(
            Layer.succeed(RepoCapTuner.RepoCapTuner, {
              capFor: () => Effect.succeed(4),
              stepIfDue: ({ fleetFreeCheckSlots }) =>
                Effect.sync(() => {
                  samples.push(fleetFreeCheckSlots);
                  return 4;
                }),
              published: Effect.die("not read by admission"),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const verify = Effect.gen(function* () {
            const decision = yield* check;
            assert.equal(decision.activeCount, 4);
            assert.isFalse(decision.allowed);
            assert.equal(records.at(-1)?.finishedChanges, 2);
            assert.equal(yield* admission.lastObservedFleetSeats!, 8);
            assert.deepEqual(samples, [6]);
          });
          yield* verify;
          for (const partial of [
            { unavailableLandingWaitRepos: [FORK_ONLY_IDENTITY.canonicalKey] },
            { repoCapDecisionByRepo: { repo: { cap: "automatic" } } },
            { freeCheckSlots: "unknown" },
          ]) {
            reply = Effect.succeedSome({ capacity: { ...peerCapacity, ...partial } });
            yield* verify;
          }
          for (const code of [
            "no_answer",
            "peer_framing_error",
            "version_mismatch",
            "orchestration_error",
            "invalid_request",
          ] as const) {
            reply = Effect.fail(new OrchestratorMcpFailure({ code, message: "no capacity" }));
            yield* verify;
          }
          reply = Effect.die("probe defect");
          yield* verify;
          reply = Effect.succeedNone;
          yield* verify;
          reply = Effect.succeedSome({
            capacity: { ...peerCapacity, finishedChangesByRepo: "bad" },
          });
          yield* verify;
          listing = Effect.succeed([{ ...link, status: "unreachable" }]);
          yield* verify;
          listing = Effect.fail(new PeerLinkError({ reason: "storage", message: "read failed" }));
          yield* verify;
          yield* TestClock.adjust(Duration.minutes(10));
          assert.equal((yield* check).activeCount, 0);
          assert.equal(records.at(-1)?.finishedChanges, 0);
          assert.equal(yield* admission.lastObservedFleetSeats!, 3);
          assert.deepEqual(samples, [6]);
          listing = Effect.succeed([link]);
          reply = Effect.succeedSome({
            capacity: { bootId: "b2", activeImplementationThreadsByRepo: {}, freeCheckSlots: 1 },
          });
          assert.equal((yield* check).activeCount, 0);
          assert.deepEqual(samples, [6, 3]);
        }).pipe(Effect.provide(layer));
      }).pipe(withIsolatedMachineChecks),
  );

  it.effect.each(["descriptor", "capacity", "upgrade"] as const)(
    "discards pre-restart counts when the %s reports a new boot before a clean answer",
    (source) =>
      Effect.gen(function* () {
        const links = [makeLink(PEER_B_ID)];
        const records: Array<Record<string, unknown>> = [];
        let reply: unknown = {
          capacity: source === "upgrade" ? { ...peerCapacity, bootId: undefined } : peerCapacity,
        };
        const layer = makeAdmissionLayer({
          peerLinks: links,
          onPeerCall: () => Effect.succeed(reply),
        }).pipe(Layer.provide(recordingJournal(records)), Layer.provide(defaultModeSettings(3)));
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal((yield* check).activeCount, 4);
          reply = source === "upgrade" ? {} : { capacity: { bootId: "b1" } };
          assert.equal((yield* check).activeCount, 4);
          assert.equal(records.at(-1)?.finishedChanges, 2);
          assert.equal(yield* admission.lastObservedFleetSeats!, 8);
          if (source !== "capacity") {
            links[0] = makeLink(PEER_B_ID, { bootId: "b2" });
            reply = {};
          } else {
            reply = { capacity: { bootId: "b2" } };
          }
          assert.equal((yield* check).activeCount, 0);
          assert.equal(records.at(-1)?.finishedChanges, 0);
          assert.equal(yield* admission.lastObservedFleetSeats!, 3);
          links[0] = makeLink(PEER_B_ID, { status: "unreachable" });
          yield* TestClock.adjust(Duration.minutes(10));
          yield* check;
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("decodes peer counts independently of malformed optional telemetry", () =>
    Effect.gen(function* () {
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({
        peerLinks: [makeLink(PEER_B_ID)],
        onPeerCall: () =>
          Effect.succeed({
            capacity: {
              ...peerCapacity,
              occupiedImplementationSeats: "unknown",
              implementationSlotHoldersByRepo: { repo: [{ reason: "future" }] },
              landingWaitForTurnByRepo: { repo: { count: "many" } },
              repoCapDecisionByRepo: { repo: { cap: "automatic" } },
            },
          }),
      }).pipe(Layer.provide(recordingJournal(records)), Layer.provide(defaultModeSettings(3)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        assert.equal((yield* admission.check({ projectId: TARGET_PROJECT_ID })).activeCount, 4);
        assert.equal(records.at(-1)?.finishedChanges, 2);
        assert.equal(yield* admission.lastObservedFleetSeats!, 8);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "warns once for a returned repository across aliases and separately for another repository",
    () =>
      Effect.gen(function* () {
        const links = [makeLink(PEER_A_ID)];
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let delay = false;
        const counts = {
          [FORK_ONLY_IDENTITY.canonicalKey]: 2,
          [UPSTREAM_ONLY_IDENTITY.canonicalKey]: 2,
          [OTHER_REPO_IDENTITY.canonicalKey]: 3,
        };
        const layer = makeAdmissionLayer({
          options: { limit: 1 },
          peerLinks: links,
          onPeerCall: () =>
            (delay
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void
            ).pipe(Effect.as({ capacity: { activeImplementationThreadsByRepo: counts } })),
        });
        const warnings: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "repo-capacity.peer-return-overshoot")
            warnings.push(message[1]);
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          yield* check;
          links[0] = makeLink(PEER_A_ID, { status: "unreachable" });
          yield* TestClock.adjust(Duration.minutes(10));
          yield* check;
          links[0] = makeLink(PEER_A_ID);
          delay = true;
          const older = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          delay = false;
          yield* admission.check({ projectId: OTHER_PROJECT_ID });
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(older)).activeCount, 2);
          assert.deepEqual(warnings, [{ activeCount: 3, limit: 1, overshoot: 2 }]);
          for (const checkoutPath of ["/wt/fork-only", "/wt/upstream-only"]) {
            const result = yield* admission.check({ projectId: TARGET_PROJECT_ID, checkoutPath });
            assert.equal(result.activeCount, 2);
          }
          yield* admission.check({ projectId: OTHER_PROJECT_ID });
          assert.deepEqual(warnings, [
            { activeCount: 3, limit: 1, overshoot: 2 },
            { activeCount: 2, limit: 1, overshoot: 1 },
          ]);
        }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
      }),
  );

  it.effect("admits a replacement when an unreachable peer's grace period expires", () =>
    Effect.gen(function* () {
      const repoKey = REPO_IDENTITY.canonicalKey;
      const holder = {
        threadId: ThreadId.make("thread:away"),
        title: "Private work",
        reason: "active",
        createdAt: "1969-12-30T09:16:00Z",
        worktreePath: null,
      };
      const links = [makeLink(PEER_A_ID, { label: "Laptop" })];
      let online = true;
      const layer = makeAdmissionLayer({
        options: { limit: 1 },
        peerLinks: links,
        onPeerCall: () =>
          online
            ? Effect.succeed({
                capacity: {
                  activeImplementationThreadsByRepo: { [repoKey]: 1 },
                  implementationSlotHoldersByRepo: { [repoKey]: [holder] },
                },
              })
            : Effect.fail(new OrchestratorMcpFailure({ code: "unreachable", message: "offline" })),
      });
      const warnings: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "repo-capacity.peer-return-overshoot") {
          warnings.push(message[1]);
        }
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const input = { projectId: TARGET_PROJECT_ID };
        const check = admission.check(input);
        assert.isFalse((yield* check).allowed);
        online = false;
        yield* TestClock.adjust(Duration.minutes(9));
        assert.isFalse((yield* check).allowed);
        yield* TestClock.adjust(Duration.minutes(1));
        const replacement = yield* admission.withReservation(input, () => Effect.void);
        assert.isTrue(replacement.admitted);

        links[0] = makeLink(PEER_A_ID, { label: "Laptop", status: "unreachable" });
        yield* TestClock.adjust(Duration.hours(38));
        const start = yield* admission.withReservation(input, () =>
          Effect.gen(function* () {
            const full = yield* check;
            assert.isFalse(full.allowed);
            assert.equal(full.activeCount, 1);
            const { message } = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(full);
            assert.include(message, "Laptop (parked, last answer 2290m ago)");
            assert.include(message, holder.threadId);
            assert.deepEqual(yield* admission.parkedImplementationSlots!, [
              {
                environmentId: PEER_A_ID,
                label: "Laptop",
                repoKey,
                count: 1,
                threadIds: [holder.threadId],
                lastAnswerAgeMs: 2290 * 60_000,
              },
            ]);
            online = true;
            links[0] = makeLink(PEER_A_ID, { label: "Laptop" });
            // A probe for a different repository can learn of the return first.
            yield* admission.check({ projectId: OTHER_PROJECT_ID });
            const returned = yield* check;
            assert.equal(returned.activeCount, 2);
            assert.isFalse(returned.allowed);
            assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
            yield* check;
            assert.deepEqual(warnings, [{ activeCount: 2, limit: 1, overshoot: 1 }]);
          }),
        );
        assert.isTrue(start.admitted);
        assert.equal((yield* check).activeCount, 1);
      }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
    }),
  );

  it.effect(
    "keeps a peer's last answered count when its probe later times out, until the reuse window passes or the peer refuses",
    () =>
      Effect.gen(function* () {
        const stalled = yield* Deferred.make<never>();
        let peer: "answering" | "stalled" | "refusing" = "answering";
        const links = [makeLink(PEER_A_ID, { label: "Zoro-PC" })];
        const layer = makeAdmissionLayer({
          peerLinks: links,
          options: { limit: 4 },
          onPeerCallIfAvailable: () =>
            peer === "answering"
              ? Effect.succeedSome({
                  capacity: {
                    activeImplementationThreadsByRepo: { "github.com/gigazoro/codeship": 3 },
                  },
                })
              : peer === "stalled"
                ? Deferred.await(stalled)
                : Effect.fail(
                    new OrchestratorMcpFailure({ code: "capability_denied", message: "revoked" }),
                  ),
        });

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const checkWithProbeTimeout = Effect.gen(function* () {
            const fiber = yield* admission
              .check({ projectId: TARGET_PROJECT_ID, requestedCount: 2 })
              .pipe(Effect.forkChild);
            yield* TestClock.adjust(Duration.millis(1500));
            return yield* Fiber.join(fiber);
          });

          const answered = yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            requestedCount: 2,
          });
          assert.equal(answered.activeCount, 3);
          assert.isFalse(answered.allowed);

          peer = "stalled";
          const missed = yield* checkWithProbeTimeout;
          assert.equal(missed.activeCount, 3);
          assert.isFalse(missed.allowed);
          assert.equal(missed.breakdown[1]?.label, "Zoro-PC (last answer)");

          yield* TestClock.adjust(Duration.minutes(11));
          const expired = yield* checkWithProbeTimeout;
          assert.equal(expired.activeCount, 0);
          assert.isTrue(expired.allowed);

          peer = "answering";
          yield* admission.check({ projectId: TARGET_PROJECT_ID });
          peer = "refusing";
          const refused = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(refused.activeCount, 0);
          peer = "stalled";
          const afterRefusal = yield* checkWithProbeTimeout;
          assert.equal(afterRefusal.activeCount, 0);

          peer = "answering";
          yield* admission.check({ projectId: TARGET_PROJECT_ID });
          links[0] = makeLink(PEER_A_ID, { label: "Zoro-PC", status: "unreachable" });
          const offline = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(offline.activeCount, 3);
          links[0] = makeLink(PEER_A_ID, { label: "Zoro-PC" });
          peer = "stalled";
          const afterRestart = yield* checkWithProbeTimeout;
          assert.equal(afterRestart.activeCount, 3);
          yield* TestClock.adjust(Duration.minutes(10));
          assert.isTrue((yield* checkWithProbeTimeout).allowed);
          assert.equal((yield* admission.parkedImplementationSlots!)[0]?.count, 3);
          links[0] = makeLink(PEER_A_ID, { status: "rejected" });
          yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
        }).pipe(Effect.provide(layer));
      }),
  );

  const firstContactAnswer = (holder: string, count = 3) => ({
    capacity: {
      activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: count },
      implementationSlotHoldersByRepo: {
        [REPO_IDENTITY.canonicalKey]: [
          {
            threadId: ThreadId.make(holder),
            title: holder,
            reason: "active",
            createdAt: "",
            worktreePath: null,
          },
        ],
      },
      implementationBudget: { limit: 9 },
      occupiedImplementationSeats: count,
    },
  });

  it.effect.each([
    "status read",
    "seat share",
    "pending probe",
    "overlapping probe",
    "overlapping miss",
  ] as const)(
    "counts a reachable first contact when a newer %s has no repository answer",
    (newer) =>
      Effect.gen(function* () {
        const overlapping = newer === "overlapping probe" || newer === "overlapping miss";
        const delayed = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holdFirst = Deferred.succeed(delayed, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const probing = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const peer = makeLink(PEER_B_ID);
        let lists = 0;
        let calls = 0;
        let offline = false;
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          onPeerList: () => {
            // Seed a different peer so the local status read checks stored links.
            lists += 1;
            if (lists === 1) return Effect.succeed([makeLink(PEER_A_ID)]);
            if (lists === 2 && !overlapping) return holdFirst.pipe(Effect.as([peer]));
            return Effect.succeed(
              offline ? [makeLink(PEER_B_ID, { status: "unreachable" })] : [peer],
            );
          },
          onStoredList: () => Effect.succeed([peer]),
          onPeerCall: (id) => {
            if (id === PEER_A_ID)
              return Effect.succeed({ capacity: { activeImplementationThreadsByRepo: {} } });
            calls += 1;
            if (calls === 1 && overlapping) {
              return holdFirst.pipe(Effect.as(firstContactAnswer("thread:direct")));
            }
            if (overlapping || (newer === "pending probe" && calls === 1)) {
              return Deferred.succeed(probing, undefined).pipe(
                Effect.andThen(Deferred.await(releaseProbe)),
                Effect.andThen(
                  newer === "overlapping miss"
                    ? Effect.fail(
                        new OrchestratorMcpFailure({ code: "unreachable", message: "offline" }),
                      )
                    : Effect.succeed(firstContactAnswer("thread:newer")),
                ),
              );
            }
            return Effect.succeed(firstContactAnswer("thread:direct"));
          },
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          yield* check;
          const localSeats = yield* admission.lastObservedFleetSeats!;
          const first = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(delayed);
          const second =
            newer === "pending probe" || overlapping
              ? yield* check.pipe(Effect.forkChild)
              : undefined;
          if (second) yield* Deferred.await(probing);
          if (newer === "status read")
            assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
          if (newer === "seat share")
            assert.equal((yield* admission.seatShares!).peers.get(PEER_B_ID), 3 / 9);
          yield* Deferred.succeed(release, undefined);
          const direct = yield* Fiber.join(first);
          const directSeats = yield* admission.lastObservedFleetSeats!;
          yield* Deferred.succeed(releaseProbe, undefined);
          const winner = second ? yield* Fiber.join(second) : direct;
          offline = true;
          const cached = yield* check;
          const latestHolder =
            second && newer !== "overlapping miss" ? "thread:newer" : "thread:direct";
          for (const [decision, holder] of [
            [direct, "thread:direct"],
            [winner, latestHolder],
            [cached, latestHolder],
          ] as const) {
            assert.deepEqual([decision.activeCount, decision.allowed], [3, false]);
            assert.equal(decision.breakdown[1]?.holders?.[0]?.threadId, ThreadId.make(holder));
          }
          // A pending probe withholds tuning, but the last known machine limit still counts.
          assert.equal(directSeats, localSeats! + 9);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { miss: "offline listing", ageMs: 1 },
    { miss: "offline listing", ageMs: 600_000 },
    { miss: "transient probe failure", ageMs: 1 },
    { miss: "transient probe failure", ageMs: 600_000 },
  ] as const)(
    "counts a fresh answer after a newer $miss with a $ageMs ms old answer",
    ({ miss, ageMs }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const peer = makeLink(PEER_A_ID);
        const links = [peer];
        const parked = ageMs === 600_000;
        let calls = 0;
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          peerLinks: links,
          onPeerCall: () => {
            calls += 1;
            if (calls === 1)
              return Effect.succeed(firstContactAnswer("thread:seed", parked ? 3 : 1));
            if (calls === 2) {
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(firstContactAnswer("thread:fresh")),
              );
            }
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "unreachable", message: "offline" }),
            );
          },
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          yield* check;
          yield* TestClock.adjust(Duration.millis(ageMs));
          const first = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const offline = { ...peer, status: "unreachable" as const };
          if (miss === "offline listing") links[0] = offline;
          const newer = yield* check;
          assert.deepEqual([newer.activeCount, newer.allowed], [parked ? 0 : 1, true]);
          yield* TestClock.adjust(Duration.millis(1));
          yield* Deferred.succeed(release, undefined);
          const late = yield* Fiber.join(first);
          links[0] = offline;
          yield* TestClock.adjust(Duration.millis(599_998));
          const cached = yield* check;
          for (const decision of [late, cached]) {
            assert.deepEqual([decision.activeCount, decision.allowed], [3, false]);
            assert.equal(
              decision.breakdown[1]?.holders?.[0]?.threadId,
              ThreadId.make("thread:fresh"),
            );
          }
          yield* TestClock.adjust(Duration.millis(1));
          assert.equal((yield* check).activeCount, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["removal", "replacement"] as const)(
    "discards a first answer after %s while another peer is still responding",
    (change) =>
      Effect.gen(function* () {
        const busy = makeLink(PEER_A_ID);
        const slow = makeLink(PEER_B_ID);
        const current =
          change === "removal"
            ? []
            : [makeLink(PEER_A_ID, { linkedAt: DateTime.add(busy.linkedAt, { seconds: 1 }) })];
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let links = [busy, slow];
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          onPeerList: () => Effect.succeed(links),
          onStoredList: () => Effect.succeed([...current, slow]),
          onPeerCall: (id) =>
            id === PEER_B_ID
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ capacity: { activeImplementationThreadsByRepo: {} } }),
                )
              : Effect.succeed(firstContactAnswer("thread:busy")),
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const first = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* TestClock.adjust(Duration.millis(1));
          assert.deepEqual(yield* admission.parkedImplementationSlots!, []);
          yield* Deferred.succeed(release, undefined);
          const delayed = yield* Fiber.join(first);
          const seats = yield* admission.lastObservedFleetSeats!;
          links = current.map((peer) => ({ ...peer, status: "unreachable" as const }));
          const offline = yield* check;
          for (const decision of [delayed, offline]) {
            assert.equal(decision.activeCount, 0);
            assert.deepEqual(
              decision.breakdown.flatMap((entry) => entry.holders ?? []),
              [],
            );
          }
          assert.equal(seats, yield* admission.lastObservedFleetSeats!);
          links = current;
          assert.equal((yield* check).activeCount, change === "replacement" ? 3 : 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { older: "full", newer: "full", gap: 1 },
    { older: "lower", newer: "full", gap: 1 },
    { older: "full", newer: "lower", gap: 1 },
    { older: "definitive", newer: "full", gap: 1 },
    { older: "transient", newer: "full", gap: 1 },
    { older: "offline list", newer: "full", gap: 1 },
    { older: "reachable list", newer: "full", gap: 1 },
    { older: "empty list", newer: "full", gap: 1 },
    { older: "lower", newer: "full", gap: 0 },
    { older: "definitive", newer: "full", gap: 0 },
    { older: "full", newer: "revoked", gap: 0 },
    { older: "full", newer: "removed", gap: 0 },
    { older: "full", newer: "replaced", gap: 0 },
    { older: "reachable list", newer: "removed", gap: 0 },
  ] as const)(
    "a late $older decision respects the newer $newer observation ($gap ms apart)",
    ({ older, newer, gap }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const hold = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const original = makeLink(PEER_A_ID);
        const current =
          newer === "replaced"
            ? makeLink(PEER_A_ID, { linkedAt: DateTime.add(original.linkedAt, { seconds: 1 }) })
            : original;
        const answer = (count: number, id: string) =>
          Effect.succeed({
            capacity: {
              activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: count },
              implementationSlotHoldersByRepo: {
                [REPO_IDENTITY.canonicalKey]: [
                  {
                    threadId: ThreadId.make(id),
                    title: id,
                    reason: "active",
                    createdAt: "",
                    worktreePath: null,
                  },
                ],
              },
            },
          });
        const revoked = Effect.fail(
          new OrchestratorMcpFailure({ code: "capability_denied", message: "revoked" }),
        );
        const offline = Effect.fail(
          new OrchestratorMcpFailure({ code: "unreachable", message: "offline" }),
        );
        const stale =
          older === "definitive"
            ? revoked
            : older === "transient"
              ? offline
              : answer(older === "full" ? 3 : 1, "thread:stale");
        const count = newer === "removed" || newer === "revoked" ? 0 : newer === "lower" ? 2 : 3;
        let phase: "older" | "newer" | "final" = "older";
        const layer = makeAdmissionLayer({
          options: { limit: 3 },
          onPeerList: () => {
            if (phase === "final")
              return Effect.succeed([{ ...current, status: "unreachable" as const }]);
            if (phase === "newer") return Effect.succeed(newer === "removed" ? [] : [current]);
            if (older === "empty list") return hold.pipe(Effect.as([]));
            if (older === "offline list" || older === "reachable list") {
              return hold.pipe(
                Effect.as([
                  makeLink(PEER_A_ID, {
                    status: older === "offline list" ? "unreachable" : "reachable",
                  }),
                ]),
              );
            }
            return Effect.succeed([original]);
          },
          onPeerCall: () =>
            phase === "older"
              ? hold.pipe(Effect.andThen(stale))
              : phase === "newer"
                ? newer === "revoked"
                  ? revoked
                  : answer(count, "thread:winner")
                : stale,
        });
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const check = admission.check({ projectId: TARGET_PROJECT_ID });
          const first = yield* check.pipe(Effect.forkChild);
          yield* Deferred.await(started);
          if (gap) yield* TestClock.adjust(Duration.millis(gap));
          phase = "newer";
          const winner = yield* check;
          phase = "final";
          yield* Deferred.succeed(release, undefined);
          const late = yield* Fiber.join(first);
          const final = yield* check;
          for (const [name, decision, expected] of [
            ["newer", winner, count],
            ["late", late, newer === "replaced" ? 0 : count],
            ["final", final, count],
          ] as const) {
            assert.deepEqual(
              [decision.activeCount, decision.allowed],
              [expected, expected < 3],
              name,
            );
            assert.deepEqual(
              decision.breakdown[1]?.holders?.map((holder) => holder.threadId) ?? [],
              expected ? ["thread:winner"] : [],
              name,
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("a late success cannot refresh or count a parked winning answer", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const links = [makeLink(PEER_A_ID)];
      let delay = true;
      const layer = makeAdmissionLayer({
        options: { limit: 3, probeTimeout: Duration.minutes(11) },
        peerLinks: links,
        onPeerCall: () =>
          (delay
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void
          ).pipe(
            Effect.as({
              capacity: {
                activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: delay ? 1 : 3 },
              },
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        const first = yield* check.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        delay = false;
        assert.isFalse((yield* check).allowed);
        links[0] = makeLink(PEER_A_ID, { status: "unreachable" });
        yield* TestClock.adjust(Duration.millis(599_999));
        assert.isFalse((yield* check).allowed);
        yield* TestClock.adjust(Duration.millis(1));
        yield* Deferred.succeed(release, undefined);
        const late = yield* Fiber.join(first);
        assert.deepEqual(
          [late.activeCount, late.allowed, late.breakdown[1]?.parkedCount],
          [0, true, 3],
        );
        const [parked] = yield* admission.parkedImplementationSlots!;
        assert.deepEqual([parked?.count, parked?.lastAnswerAgeMs], [3, 600_000]);
        assert.isTrue((yield* check).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a late stored listing cannot clear a newer capacity answer", () =>
    Effect.gen(function* () {
      const releaseStored = yield* Deferred.make<void>();
      const links = [makeLink(PEER_A_ID)];
      let count = 1;
      const layer = makeAdmissionLayer({
        peerLinks: links,
        onStoredList: () => Deferred.await(releaseStored).pipe(Effect.as([])),
        onPeerCall: () =>
          Effect.succeed({
            capacity: {
              activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: count },
            },
          }),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        yield* check;
        const staleStatus = yield* admission.parkedImplementationSlots!.pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.millis(1));
        count = 2;
        yield* check;
        yield* Deferred.succeed(releaseStored, undefined);
        assert.deepEqual(yield* Fiber.join(staleStatus), []);
        links[0] = makeLink(PEER_A_ID, { status: "unreachable" });
        assert.equal((yield* check).activeCount, 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("releases landed worktrees and names the remaining local and peer slot holders", () =>
    Effect.gen(function* () {
      const landed = ThreadId.make("thread:landed");
      const merged = ThreadId.make("thread:merged-pr");
      const dirty = ThreadId.make("thread:dirty");
      const busy = ThreadId.make("thread:busy");
      const unlanded = ThreadId.make("thread:unlanded");
      const peerHolder = ThreadId.make("thread:peer-holder");
      const thread = (id: ThreadId, title: string) =>
        ({
          id,
          title,
          projectId: TARGET_PROJECT_ID,
          worktreePath: `/worktrees/${id}`,
          interactionMode: "default",
          archivedAt: null,
          createdAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
        }) as OrchestrationV2AppThread;
      const deps = makeAdmissionDependencies({
        worktrees: [landed, merged, dirty, busy, unlanded].map((threadId) => ({
          threadId,
          projectId: TARGET_PROJECT_ID,
          revision: "initial",
          wakeReason: null,
        })),
        openCommands: [
          {
            parentThreadId: landed,
            taskId: NodeId.make("node:finished-command"),
            threadTitle: "Already landed",
            threadClosed: null,
            label: null,
            command: "node .github/scripts/landing-turn.cjs land",
            cwd: `/workspace/${TARGET_PROJECT_ID}`,
            processFinished: true,
          },
          {
            parentThreadId: busy,
            taskId: NodeId.make("node:running-command"),
            threadTitle: "Running tests",
            threadClosed: null,
            label: null,
            command: "node script.cjs",
            cwd: `/workspace/${TARGET_PROJECT_ID}`,
          },
        ],
        threads: new Map([
          [landed, thread(landed, "Already landed")],
          [
            merged,
            {
              ...thread(merged, "Squash merged"),
              pullRequests: [
                {
                  host: "github.com",
                  repository: "GigaZoro/CodeShip",
                  number: 1,
                  url: "https://github.com/GigaZoro/CodeShip/pull/1",
                  source: "agent",
                  linkedAt: "2026-11-28T00:00:00Z",
                  snapshot: {
                    state: "merged",
                    title: "Squash merged",
                    headBranch: "topic",
                    baseBranch: "main",
                    isDraft: false,
                    updatedAt: null,
                    syncedAt: "2026-11-28T00:00:00Z",
                  },
                  stack: null,
                  endedWatch: {
                    startedAt: "2026-11-28T00:00:00Z",
                    headSha: "b".repeat(40),
                    failedChecks: [],
                    passedChecks: [],
                    passed: false,
                    remarksThrough: "2026-11-28T00:00:00Z",
                    remarkIds: [],
                    conflicting: false,
                    wakes: 0,
                  },
                },
              ],
            },
          ],
          [dirty, thread(dirty, "Local edits")],
          [busy, thread(busy, "Running tests")],
          [unlanded, thread(unlanded, "Still shipping")],
        ]),
        peerLinks: [makeLink(PEER_A_ID)],
        onPeerCall: () =>
          Effect.succeed({
            capacity: {
              activeImplementationThreadsByRepo: { [REPO_IDENTITY.canonicalKey]: 1 },
              implementationSlotHoldersByRepo: {
                [REPO_IDENTITY.canonicalKey]: [
                  {
                    threadId: peerHolder,
                    title: "Peer implementation",
                    worktreePath: null,
                    reason: "active turn",
                    createdAt: "2026-11-28T00:00:00Z",
                  },
                ],
              },
            },
          }),
      });
      const worktreeCapacity = RepoWorktreeCapacity.layer.pipe(
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            unmergedWork: ({ cwd, remoteDefault }) =>
              Effect.succeed({
                refName: "topic",
                changedFileCount: cwd === `/worktrees/${dirty}` ? 1 : 0,
                unmergedCommitCount:
                  cwd === `/worktrees/${unlanded}` ||
                  (cwd === `/worktrees/${merged}` &&
                    remoteDefault?.mergedPullRequestRepositoryKey !==
                      "github.com/gigazoro/codeship")
                    ? 1
                    : 0,
              }).pipe(Effect.delay("100 millis")),
          }),
        ),
      );
      const decision = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const check = yield* admission
          .check({ projectId: TARGET_PROJECT_ID })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        return yield* Fiber.join(check);
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerLive({ limit: 4 }).pipe(
            Layer.provide(Layer.merge(deps, worktreeCapacity)),
          ),
        ),
      );
      assert.equal(decision.activeCount, 4);
      assert.isFalse(decision.allowed);
      const message = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(decision).message;
      assert.include(message, unlanded);
      assert.include(message, "Still shipping");
      assert.include(message, "Local edits");
      assert.include(message, "uncommitted work");
      assert.include(message, "Running tests");
      assert.include(message, "running command");
      assert.include(message, peerHolder);
      assert.include(message, "Peer implementation");
      assert.notInclude(message, landed);
      assert.notInclude(message, merged);
    }),
  );

  it.effect("answers admission while an idle worktree check is still running", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:slow-worktree");
      const initial = {
        threadId,
        projectId: TARGET_PROJECT_ID,
        revision: "first",
        wakeReason: null,
      };
      const worktrees = [initial];
      const firstCheck = yield* Deferred.make<void>();
      const secondCheck = yield* Deferred.make<void>();
      const deps = makeAdmissionDependencies({
        worktrees,
        threads: new Map([
          [
            threadId,
            {
              id: threadId,
              title: "Slow worktree",
              projectId: TARGET_PROJECT_ID,
              worktreePath: "/worktrees/slow",
              interactionMode: "default",
              archivedAt: null,
            } as OrchestrationV2AppThread,
          ],
        ]),
      });
      const worktreeCapacity = RepoWorktreeCapacity.layer.pipe(
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            unmergedWork: () => {
              const clean = { refName: "topic", changedFileCount: 0, unmergedCommitCount: 0 };
              switch (worktrees[0]?.revision) {
                case "first":
                  return Deferred.await(firstCheck).pipe(Effect.as(clean));
                case "after another turn":
                  return Deferred.await(secondCheck).pipe(
                    Effect.as({ ...clean, changedFileCount: 1 }),
                  );
                default:
                  return Effect.succeed(clean).pipe(Effect.delay("100 millis"));
              }
            },
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const fiber = yield* admission
          .check({ projectId: TARGET_PROJECT_ID })
          .pipe(Effect.timeoutOption("500 millis"), Effect.forkChild);
        yield* TestClock.adjust("500 millis");
        const decision = yield* Fiber.join(fiber);
        assert.isTrue(Option.isSome(decision));
        if (Option.isSome(decision)) {
          assert.equal(decision.value.activeCount, 1);
          assert.equal(decision.value.breakdown[0]?.holders?.[0]?.reason, "worktree check pending");
        }

        yield* Deferred.succeed(firstCheck, undefined);
        yield* TestClock.adjust("1 millis");
        const check = admission.check({ projectId: TARGET_PROJECT_ID });
        assert.equal((yield* check).activeCount, 0);

        worktrees[0] = { ...initial, revision: "after another turn" };
        const pending = yield* check.pipe(Effect.forkChild);
        yield* TestClock.adjust("250 millis");
        const revised = yield* Fiber.join(pending);
        assert.equal(revised.activeCount, 1);
        assert.equal(revised.breakdown[0]?.holders?.[0]?.reason, "worktree check pending");
        yield* Deferred.succeed(secondCheck, undefined);
        yield* TestClock.adjust("1 millis");
        assert.equal((yield* check).breakdown[0]?.holders?.[0]?.reason, "uncommitted work");

        worktrees[0] = { ...initial, revision: "landed in a later turn" };
        const promptCheck = yield* check.pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        assert.equal((yield* Fiber.join(promptCheck)).activeCount, 0);
      }).pipe(
        Effect.provide(
          RepoConcurrencyAdmission.layerLive({ limit: 1 }).pipe(
            Layer.provide(Layer.merge(deps, worktreeCapacity)),
          ),
        ),
      );
    }),
  );

  it.effect(
    "counts an idle implementation thread waiting on its own work, except the one being woken",
    () =>
      Effect.gen(function* () {
        const running = ThreadId.make("thread:running");
        const idleAwaiting = ThreadId.make("thread:idle-awaiting");
        const idleReview = ThreadId.make("thread:idle-review");
        const implementation = {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread;
        const layer = makeAdmissionLayer({
          activeWorkspaces: [
            { threadId: running, projectId: TARGET_PROJECT_ID, worktreePath: "/worktrees/run" },
          ],
          worktrees: [
            {
              threadId: idleAwaiting,
              projectId: TARGET_PROJECT_ID,
              revision: "initial",
              wakeReason: "active delegate",
            },
            {
              threadId: idleReview,
              projectId: TARGET_PROJECT_ID,
              revision: "initial",
              wakeReason: "active delegate",
            },
          ],
          threads: new Map([
            [running, implementation],
            [idleAwaiting, implementation],
            [idleReview, { ...implementation, tags: ["review"] }],
          ]),
          options: { limit: 2 },
        });

        const [launch, wake] = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return [
            yield* admission.check({ projectId: TARGET_PROJECT_ID }),
            yield* admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: idleAwaiting }),
          ] as const;
        }).pipe(Effect.provide(layer));

        assert.equal(launch.activeCount, 2);
        assert.isFalse(launch.allowed);
        assert.equal(wake.activeCount, 1);
        assert.isTrue(wake.allowed);
      }),
  );

  it.effect(
    "allows scratch/non-git/missing projects and respects option and env cap overrides",
    () =>
      Effect.gen(function* () {
        const impl1 = ThreadId.make("thread:override-1");
        const impl2 = ThreadId.make("thread:override-2");
        const threads = new Map<ThreadId, OrchestrationV2AppThread>([
          [
            impl1,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
          [
            impl2,
            {
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
        ]);
        const activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace> = [
          { threadId: impl1, projectId: TARGET_PROJECT_ID, worktreePath: null },
          { threadId: impl2, projectId: TARGET_PROJECT_ID, worktreePath: null },
        ];

        const nonGitDecision = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return [
            yield* admission.check({ projectId: NONGIT_PROJECT_ID }),
            yield* admission.check({ projectId: ProjectId.make("project:missing") }),
          ] as const;
        }).pipe(Effect.provide(makeAdmissionLayer({ activeWorkspaces, threads })));

        assert.equal(nonGitDecision[0].allowed, true);
        assert.equal(nonGitDecision[0].repoKey, null);
        assert.equal(nonGitDecision[1].allowed, true);
        assert.equal(nonGitDecision[1].repoKey, null);

        // Option override limit=2 blocks at 2 active threads.
        const optionBlocked = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(
          Effect.provide(makeAdmissionLayer({ activeWorkspaces, threads, options: { limit: 2 } })),
        );
        assert.equal(optionBlocked.limit, 2);
        assert.equal(optionBlocked.allowed, false);

        // Env override T3CODE_REPO_IMPLEMENTATION_CAP=2 blocks at 2 active threads.
        const envBlocked = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(
          Effect.provide(
            makeAdmissionLayer({ activeWorkspaces, threads }).pipe(
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: { [RepoCapTuning.REPO_IMPLEMENTATION_CAP_ENV]: "2" },
                  }),
                ),
              ),
            ),
          ),
        );
        assert.equal(envBlocked.limit, 2);
        assert.equal(envBlocked.allowed, false);
      }),
  );

  it.effect(
    "takes the tuned cap but samples free check slots only when every linked peer answers with a valid reading",
    () =>
      Effect.gen(function* () {
        const implementation = {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread;
        const threadIds = [1, 2, 3, 4].map((index) => ThreadId.make(`thread:tuned-${index}`));
        const yesterday = { date: "2026-11-29", ...countWaitForTurn([120_000, 120_000]) };
        const decision = { cap: 5, decidedDate: "2026-11-29" };
        const stepInputs: Array<RepoCapTuner.RepoCapStepInput> = [];
        const tuner = (cap: number) =>
          Layer.succeed(RepoCapTuner.RepoCapTuner, {
            capFor: () => Effect.succeed(cap),
            stepIfDue: (input) => Effect.sync(() => (stepInputs.push(input), cap)),
            published: Effect.die("not read by admission"),
          });
        const admissionWith = (cap: number, secondPeerOnline: boolean) =>
          RepoConcurrencyAdmission.layerLive().pipe(
            Layer.provide(tuner(cap)),
            Layer.provide(
              makeAdmissionDependencies({
                activeWorkspaces: threadIds.map((threadId) => ({
                  threadId,
                  projectId: TARGET_PROJECT_ID,
                  worktreePath: null,
                })),
                threads: new Map(threadIds.map((threadId) => [threadId, implementation])),
                peerLinks: [makeLink(PEER_A_ID), makeLink(PEER_B_ID)],
                onPeerCallIfAvailable: (environmentId) =>
                  environmentId === PEER_A_ID
                    ? Effect.succeedSome({
                        capacity: {
                          activeImplementationThreadsByRepo: {},
                          freeCheckSlots: 3,
                          landingWaitForTurnByRepo: { [REPO_IDENTITY.canonicalKey]: yesterday },
                          repoCapDecisionByRepo: { [REPO_IDENTITY.canonicalKey]: decision },
                        },
                      })
                    : secondPeerOnline
                      ? Effect.succeedSome({
                          capacity: { activeImplementationThreadsByRepo: {}, freeCheckSlots: 0 },
                        })
                      : Effect.fail(
                          new OrchestratorMcpFailure({ code: "unreachable", message: "offline" }),
                        ),
              }),
            ),
          );
        const checkTarget = Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({ projectId: TARGET_PROJECT_ID });
        }).pipe(withIsolatedMachineChecks);

        const atDefault = yield* checkTarget.pipe(Effect.provide(admissionWith(4, true)));
        const tuned = yield* checkTarget.pipe(Effect.provide(admissionWith(5, false)));

        assert.isFalse(atDefault.allowed);
        assert.isTrue(tuned.allowed);
        assert.equal(tuned.limit, 5);
        // Two local landing slots and three slots on the answering peer.
        assert.deepStrictEqual(
          stepInputs.map((input) => input.fleetFreeCheckSlots),
          [5],
        );
        assert.deepStrictEqual(stepInputs[0]?.peerDays, [yesterday]);
        assert.deepStrictEqual(stepInputs[0]?.peerDecisions, [decision]);
        assert.equal(stepInputs[0]?.workspaceRoot, `/workspace/${TARGET_PROJECT_ID}`);
      }),
  );
});

describe("RepoConcurrencyAdmission.withReservation", () => {
  const makeThreeActiveFixture = () => {
    const t1 = ThreadId.make("thread:res-1");
    const t2 = ThreadId.make("thread:res-2");
    const t3 = ThreadId.make("thread:res-3");
    const threads = new Map<ThreadId, OrchestrationV2AppThread>([
      [
        t1,
        {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread,
      ],
      [
        t2,
        {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread,
      ],
      [
        t3,
        {
          projectId: TARGET_PROJECT_ID,
          interactionMode: "default",
          archivedAt: null,
        } as unknown as OrchestrationV2AppThread,
      ],
    ]);
    const activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace> = [
      { threadId: t1, projectId: TARGET_PROJECT_ID, worktreePath: null },
      { threadId: t2, projectId: TARGET_PROJECT_ID, worktreePath: null },
      { threadId: t3, projectId: TARGET_PROJECT_ID, worktreePath: null },
    ];
    return { threads, activeWorkspaces };
  };

  it.effect("leaves the last slot available while deciding whether to yield a reservation", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const input = { projectId: TARGET_PROJECT_ID, scheduledPurpose: "implementation" } as const;
      const result = yield* admission.withReservation(
        input,
        () => Effect.die("a yielding task must not launch"),
        () =>
          Effect.gen(function* () {
            const concurrent = yield* admission.check(input);
            assert.isTrue(concurrent.allowed);
            assert.strictEqual(concurrent.activeCount, 3);
            return true;
          }),
      );
      assert.isFalse(result.admitted);
      assert.isTrue(result.decision.allowed);
      assert.isTrue((yield* admission.withReservation(input, () => Effect.void)).admitted);
    }).pipe(
      Effect.provide(
        RepoConcurrencyAdmission.layerLive().pipe(
          Layer.provide(makeAdmissionDependencies(makeThreeActiveFixture())),
        ),
      ),
    ),
  );

  it.effect(
    "serializes concurrent reservations on the same repo at 3/4, keeps local capacity unpolluted for peers, and releases slots after completion, failure, or interruption",
    () =>
      Effect.gen(function* () {
        const { threads, activeWorkspaces } = makeThreeActiveFixture();
        const deps = makeAdmissionDependencies({ activeWorkspaces, threads });
        const fullLayer = Layer.merge(
          deps,
          RepoConcurrencyAdmission.layerLive().pipe(Layer.provide(deps)),
        );

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const hostResources = yield* HostResources.HostResources;
          const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
          const projections = yield* ProjectionStoreV2;
          const projects = yield* ProjectService.ProjectService;

          // 1. Two concurrent reservations at 3/4: first enters `use`, second sees 4/4 and is rejected.
          const firstEntered = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();

          const firstFiber = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID }, () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(firstEntered, undefined);
                yield* Deferred.await(releaseFirst);
                return "first-done";
              }),
            )
            .pipe(Effect.forkChild);

          yield* Deferred.await(firstEntered);

          // While first holds its local in-flight slot, readLocalCapacity still reports 3 (never 4),
          // so a remote peer probing this host will not self-block the parent's remote delegation.
          const localCapacity = yield* MachinePlacement.readLocalCapacity({
            hostResources: Option.some(hostResources),
            memoryAdmission,
            projections: Option.some(projections),
            projects,
          }).pipe(withIsolatedMachineChecks);
          assert.equal(
            RepoConcurrencyAdmission.maxRepoCountForKeys(
              localCapacity.activeImplementationThreadsByRepo,
              ["github.com/pingdotgg/t3code", "github.com/gigazoro/codeship"],
            ),
            3,
          );

          // Meanwhile, a concurrent local admission for the same repo sees 4/4 and is rejected.
          const secondOutcome = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID },
            () => Effect.succeed("should-not-run"),
          );
          assert.equal(secondOutcome.admitted, false);
          assert.equal(secondOutcome.decision.activeCount, 4);
          assert.equal(secondOutcome.decision.limit, 4);

          // Concurrent reservation on a DIFFERENT repo succeeds while first is still paused.
          const otherRepoOutcome = yield* admission.withReservation(
            { projectId: OTHER_PROJECT_ID },
            () => Effect.succeed("other-repo-ok"),
          );
          assert.equal(otherRepoOutcome.admitted, true);
          if (otherRepoOutcome.admitted) {
            assert.equal(otherRepoOutcome.value, "other-repo-ok");
          }

          yield* Deferred.succeed(releaseFirst, undefined);
          const firstOutcome = yield* Fiber.join(firstFiber);
          assert.equal(firstOutcome.admitted, true);
          if (firstOutcome.admitted) {
            assert.equal(firstOutcome.value, "first-done");
          }

          // After first releases, slot count returns to 3.
          const afterRelease = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(afterRelease.allowed, true);
          assert.equal(afterRelease.activeCount, 3);

          // 2. Failure inside `use` releases the reserved slot.
          const failedExit = yield* Effect.exit(
            admission.withReservation({ projectId: TARGET_PROJECT_ID }, () =>
              Effect.fail("boom" as const),
            ),
          );
          assert.isTrue(Exit.isFailure(failedExit));
          const afterFailure = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(afterFailure.allowed, true);
          assert.equal(afterFailure.activeCount, 3);

          // 3. Interruption inside `use` releases the reserved slot.
          const interruptEntered = yield* Deferred.make<void>();
          const neverFinishes = yield* Deferred.make<never>();
          const interruptedFiber = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID }, () =>
              Deferred.succeed(interruptEntered, undefined).pipe(
                Effect.andThen(Deferred.await(neverFinishes)),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(interruptEntered);
          yield* Fiber.interrupt(interruptedFiber);

          const afterInterrupt = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(afterInterrupt.allowed, true);
          assert.equal(afterInterrupt.activeCount, 3);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "serializes overlapping check phases on the same repo so two simultaneous calls at 3/4 admit at most one",
    () =>
      Effect.gen(function* () {
        const { threads, activeWorkspaces } = makeThreeActiveFixture();
        const firstProbeStarted = yield* Deferred.make<void>();
        const releaseFirstProbe = yield* Deferred.make<void>();
        let probeCalls = 0;

        const layer = makeAdmissionLayer({
          activeWorkspaces,
          threads,
          peerLinks: [makeLink(PEER_A_ID, { label: "Peer" })],
          onPeerCall: () =>
            Effect.gen(function* () {
              probeCalls += 1;
              if (probeCalls === 1) {
                yield* Deferred.succeed(firstProbeStarted, undefined);
                yield* Deferred.await(releaseFirstProbe);
              }
              return { capacity: { activeImplementationThreadsByRepo: {} } };
            }),
        });

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const releaseFirstUse = yield* Deferred.make<void>();
          const firstUseEntered = yield* Deferred.make<void>();

          const f1 = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID }, () =>
              Deferred.succeed(firstUseEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirstUse)),
                Effect.as("winner"),
              ),
            )
            .pipe(Effect.forkChild);

          // Wait until f1 is inside its peer probe (holding the per-repo check lock).
          yield* Deferred.await(firstProbeStarted);

          // Start f2 for the same repo while f1 is still probing.
          const f2 = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID }, () => Effect.succeed("loser"))
            .pipe(Effect.forkChild);

          // Release f1's probe; f1 reserves slot 4/4 before f2 can run its check.
          yield* Deferred.succeed(releaseFirstProbe, undefined);
          yield* Deferred.await(firstUseEntered);

          // f2 now acquires the check lock, sees f1's in-flight reservation (4/4), and is rejected.
          const r2 = yield* Fiber.join(f2);
          assert.equal(r2.admitted, false);
          assert.equal(r2.decision.activeCount, 4);

          yield* Deferred.succeed(releaseFirstUse, undefined);
          const r1 = yield* Fiber.join(f1);
          assert.equal(r1.admitted, true);
        }).pipe(Effect.provide(layer));
      }),
  );
});

/** Every thread works in its project's repository, as without checkout identities. */
const TARGET_ROOT = "/workspace/target";
const projectSlotRepositories = MachinePlacement.makeSlotRepositoryResolver(
  {
    projects: {
      getWithRepositoryIdentity: (projectId) =>
        Effect.succeedSome(
          makeProject(
            projectId,
            projectId === OTHER_PROJECT_ID ? OTHER_REPO_IDENTITY : REPO_IDENTITY,
          ),
        ),
    },
  },
  [],
);

describe("RepoConcurrencyAdmission landing units", () => {
  const LAND = "node .github/scripts/landing-turn.cjs land";

  const makeUnitFixture = () => {
    const threads = new Map<ThreadId, OrchestrationV2AppThread>();
    const activeWorkspaces: Array<ActiveTurnWorkspace> = [];
    const addThread = (
      name: string,
      parent?: { readonly id: ThreadId; readonly relationship: "subagent" | "fork" },
    ): ThreadId => {
      const id = ThreadId.make(`thread:${name}`);
      threads.set(id, {
        id,
        projectId: TARGET_PROJECT_ID,
        interactionMode: "default",
        archivedAt: null,
        lineage: {
          rootThreadId: id,
          parentThreadId: parent?.id ?? null,
          relationshipToParent: parent?.relationship ?? null,
        },
      } as unknown as OrchestrationV2AppThread);
      return id;
    };
    const startTurn = (threadId: ThreadId) =>
      activeWorkspaces.push({ threadId, projectId: TARGET_PROJECT_ID, worktreePath: null });
    const getThread = (threadId: ThreadId) => Effect.succeed(threads.get(threadId) ?? null);
    return { threads, activeWorkspaces, addThread, startTurn, getThread };
  };

  it.effect(
    "admits 4 landing units of 12 chats, refuses a 5th unit, lets children join their unit's slot, and refuses a child's land",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const deps = makeAdmissionDependencies(fixture);
        const fullLayer = Layer.merge(
          deps,
          RepoConcurrencyAdmission.layerLive().pipe(Layer.provide(deps)),
        );

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const launch = (name: string, delegatingThreadId?: ThreadId) =>
            Effect.gen(function* () {
              const outcome = yield* admission.withReservation(
                {
                  projectId: TARGET_PROJECT_ID,
                  ...(delegatingThreadId === undefined ? {} : { delegatingThreadId }),
                },
                (decision) =>
                  Effect.sync(() => {
                    const id = fixture.addThread(
                      name,
                      delegatingThreadId === undefined
                        ? undefined
                        : { id: delegatingThreadId, relationship: "subagent" },
                    );
                    fixture.startTurn(id);
                    return {
                      id,
                      sharesSlotOf: decision.sharesSlotOf,
                      joinsUnitOf: decision.joinsUnitOf,
                    };
                  }),
              );
              return outcome;
            });
          const admitted = (
            outcome: RepoConcurrencyAdmission.RepoConcurrencyReservationResult<{
              readonly id: ThreadId;
              readonly sharesSlotOf: ThreadId | undefined;
              readonly joinsUnitOf: ThreadId | undefined;
            }>,
          ) => {
            assert.isTrue(outcome.admitted);
            if (!outcome.admitted) throw new Error("unreachable");
            return outcome.value;
          };

          const heads = [];
          for (const name of ["a", "b", "c", "d"]) {
            heads.push(admitted(yield* launch(name)).id);
          }
          const [a, b, c, d] = heads as [ThreadId, ThreadId, ThreadId, ThreadId];
          const children: Array<ThreadId> = [];
          for (const [head, count] of [
            [a, 3],
            [b, 3],
            [c, 1],
            [d, 1],
          ] as const) {
            for (let index = 0; index < count; index++) {
              const child = admitted(yield* launch(`${head}-child-${index}`, head));
              // A running landing chat lends no seat: each child takes its own.
              assert.deepEqual([child.sharesSlotOf, child.joinsUnitOf], [undefined, head]);
              children.push(child.id);
            }
          }
          assert.equal(fixture.activeWorkspaces.length, 12);

          const occupancy = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(occupancy.activeCount, 4);

          const fifthUnit = yield* launch("e");
          assert.isFalse(fifthUnit.admitted);
          assert.equal(fifthUnit.decision.activeCount, 4);

          // Repository slots count units, so more children add no slot; their seats are gated in
          // enforce mode.
          assert.equal(admitted(yield* launch("a-child-3", a)).joinsUnitOf, a);
          // A grandchild joins its landing chat's unit.
          assert.equal(admitted(yield* launch("b-grandchild", children[3])).joinsUnitOf, b);
          assert.equal((yield* admission.check({ projectId: TARGET_PROJECT_ID })).activeCount, 4);

          const childOfAChild = children[0] as ThreadId;
          assert.isString(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              LAND,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          assert.isString(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              `node .github/scripts/landing-turn.cjs push ${"f".repeat(40)}`,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          assert.isString(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              `node ".github/scripts/landing-turn.cjs" "land-rebased" --base ${"a".repeat(40)} --head ${"b".repeat(40)}`,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          assert.isString(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              `${LAND}&&echo landed`,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          for (const split of [
            "node .github/scripts/landing-turn.cjs 'la''nd'",
            "node .github/scripts/landing-turn.cjs \\land",
            "node .github/scripts/landing-turn.cjs \\\n  land",
          ]) {
            assert.isString(
              yield* MachinePlacement.landingTurnRefusal(
                fixture.threads.get(childOfAChild)!,
                split,
                TARGET_ROOT,
                fixture.getThread,
                projectSlotRepositories,
              ),
            );
          }
          assert.isUndefined(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(a)!,
              LAND,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          assert.isUndefined(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(childOfAChild)!,
              "git commit -m done",
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
          const fork = fixture.addThread("a-fork", { id: a, relationship: "fork" });
          assert.isUndefined(
            yield* MachinePlacement.landingTurnRefusal(
              fixture.threads.get(fork)!,
              LAND,
              TARGET_ROOT,
              fixture.getThread,
              projectSlotRepositories,
            ),
          );
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "wakes a landing chat or its child within the unit's slot, and an unrelated idle chat only with room",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        const running = fixture.addThread("head-child-running", {
          id: head,
          relationship: "subagent",
        });
        const idleChild = fixture.addThread("head-child-idle", {
          id: head,
          relationship: "subagent",
        });
        const other = fixture.addThread("other");
        const idleOther = fixture.addThread("idle-other");
        fixture.startTurn(running);
        fixture.startTurn(other);
        const layer = RepoConcurrencyAdmission.layerLive({ limit: 2 }).pipe(
          Layer.provide(
            makeAdmissionDependencies({
              ...fixture,
              // `idleOther` waits on nothing, so it holds no slot until it is woken.
              worktrees: [head, idleChild].map((threadId) => ({
                threadId,
                projectId: TARGET_PROJECT_ID,
                revision: "initial",
                wakeReason: "active delegate",
              })),
            }),
          ),
        );

        const [wakeHead, wakeChild, wakeOther] = yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const wake = (wakeThreadId: ThreadId) =>
            admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId });
          return [yield* wake(head), yield* wake(idleChild), yield* wake(idleOther)] as const;
        }).pipe(Effect.provide(layer));

        assert.deepEqual(
          [wakeHead.allowed, wakeChild.allowed, wakeOther.allowed],
          [true, true, false],
        );
      }),
  );

  // Idle chats that each keep unlanded work, so each holds a slot.
  const idleHolders = (
    fixture: ReturnType<typeof makeUnitFixture>,
    names: ReadonlyArray<string>,
    wakeReason: "watched pull request" | "usage limit" | null = null,
  ) =>
    names.map((name) => {
      const threadId = fixture.addThread(name);
      const thread = fixture.threads.get(threadId)!;
      fixture.threads.set(threadId, { ...thread, worktreePath: `/worktrees/${name}` });
      return { threadId, projectId: TARGET_PROJECT_ID, revision: "initial", wakeReason };
    });
  const layerUnlandedWork = (landed: ReadonlySet<ThreadId> = new Set()) =>
    Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
      read: ({ threadId }) => Effect.succeed(landed.has(threadId) ? null : "unmerged commits"),
    });

  it.effect.each(["shadow", "enforce"] as const)(
    "every set of idle slot holders drains within the limit (%s)",
    (mode) =>
      Effect.gen(function* () {
        const limit = 2;
        for (const held of [1, 2, 3, 7]) {
          const fixture = makeUnitFixture();
          const landed = new Set<ThreadId>();
          const waiting = idleHolders(
            fixture,
            Array.from({ length: held }, (_, index) => `waiting-${index}`),
          );
          const worktrees = [
            ...waiting,
            ...idleHolders(fixture, ["no-message-1", "no-message-2", "no-message-3"]),
            ...idleHolders(fixture, ["pr-1", "pr-2"], "watched pull request"),
            ...idleHolders(fixture, ["limited-1", "limited-2"], "usage limit"),
          ];
          // A turn its provider holds until a usage reset works on nothing.
          fixture.startTurn(worktrees.at(-1)!.threadId);
          const blocked = fixture.activeWorkspaces.length;
          const layer = makeAdmissionLayer({
            ...fixture,
            worktrees,
            options: { limit },
          }).pipe(
            Layer.provide(gateSettings(mode, limit)),
            Layer.provide(layerUnlandedWork(landed)),
          );

          yield* Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            const started: Array<ThreadId> = [];
            let queue = waiting.map(({ threadId }) => threadId);
            while (queue.length > 0) {
              const before = queue.length;
              for (const wakeThreadId of queue) {
                const result = yield* admission.withReservation(
                  { projectId: TARGET_PROJECT_ID, wakeThreadId },
                  () => Effect.sync(() => void fixture.startTurn(wakeThreadId)),
                );
                if (!result.admitted) break;
                started.push(wakeThreadId);
              }
              queue = queue.filter((threadId) => !started.includes(threadId));
              assert.isBelow(queue.length, before);
              assert.isAtMost(fixture.activeWorkspaces.length - blocked, limit);
              assert.isFalse((yield* admission.check({ projectId: TARGET_PROJECT_ID })).allowed);
              const [finished] = fixture.activeWorkspaces.splice(blocked, 1);
              landed.add(finished!.threadId);
            }
            assert.deepEqual(
              started,
              waiting.map(({ threadId }) => threadId),
            );
          }).pipe(Effect.provide(layer));
        }
      }),
  );

  it.effect.each(["shadow", "enforce"] as const)(
    "children waking together share their landing chat's slot and each take a seat (%s)",
    (mode) =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        const child = (name: string) =>
          fixture.addThread(name, { id: head, relationship: "subagent" });
        fixture.startTurn(child("running"));
        const worktrees = ["idle-1", "idle-2", "idle-3"].map((name) => {
          const threadId = child(name);
          const thread = fixture.threads.get(threadId)!;
          fixture.threads.set(threadId, { ...thread, worktreePath: `/worktrees/${name}` });
          return {
            threadId,
            projectId: TARGET_PROJECT_ID,
            revision: "initial",
            wakeReason: null,
          };
        });
        // The running landing chat and its running child take 2 of 4 seats.
        const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit: 1 } }).pipe(
          Layer.provide(gateSettings(mode, 4)),
          Layer.provide(layerUnlandedWork()),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const wake = (index: number) => ({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: worktrees[index]!.threadId,
          });
          // Each wake is judged while the ones before it are still starting.
          const outcomes: Array<boolean> = [];
          yield* admission.withReservation(wake(0), () =>
            admission.withReservation(wake(1), () =>
              Effect.gen(function* () {
                outcomes.push(true);
                const third = yield* admission.withReservation(wake(2), () => Effect.void);
                outcomes.push(third.admitted);
                const delegated = yield* admission.check({
                  projectId: TARGET_PROJECT_ID,
                  delegatingThreadId: head,
                });
                outcomes.push(delegated.allowed);
              }),
            ),
          );
          // Shadow mode judges repository slots, which the unit's one slot covers.
          assert.deepEqual(outcomes, mode === "shadow" ? [true, true, true] : [true, false, false]);
          // Nothing stays reserved once they are done.
          assert.isTrue((yield* admission.check(wake(2))).allowed);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(
    (["shadow", "enforce"] as const).flatMap((mode) => [
      // Another child takes the last seat while it starts: a woken one, or a delegated one.
      // `seats` is the machine's: one more than the running members take, or, for a delegated
      // child, than the unit takes. Idle members keep only their unit's one seat.
      { mode, limit: 2, running: 2, idle: 0, seats: 4, first: "wake" as const },
      { mode, limit: 1, running: 1, idle: 1, seats: 3, first: "delegate" as const },
      { mode, limit: 2, running: 0, idle: 2, seats: 1, first: "wake" as const },
    ]),
  )("a waking child takes a seat behind its siblings still starting: %o", (scenario) =>
    Effect.gen(function* () {
      const { mode, limit, running, idle, seats, first } = scenario;
      const fixture = makeUnitFixture();
      const landed = new Set<ThreadId>();
      const worktrees: Array<ReturnType<typeof idleHolders>[number]> = [];
      const idleThread = (name: string) => {
        const [worktree] = idleHolders(fixture, [name]);
        worktrees.push(worktree!);
        return worktree!.threadId;
      };
      const head = running === 0 ? idleThread("head") : fixture.addThread("head");
      if (running > 0) fixture.startTurn(head);
      const child = (name: string) =>
        fixture.addThread(name, { id: head, relationship: "subagent" });
      const idleChild = (name: string) => {
        const threadId = child(name);
        const thread = fixture.threads.get(threadId)!;
        fixture.threads.set(threadId, { ...thread, worktreePath: `/worktrees/${name}` });
        worktrees.push({
          threadId,
          projectId: TARGET_PROJECT_ID,
          revision: "initial",
          wakeReason: null,
        });
        return threadId;
      };
      for (let index = 0; index < running; index++) fixture.startTurn(child(`running-${index}`));
      for (let index = 0; index < idle; index++) idleChild(`idle-${index}`);
      if (limit === 2) idleThread("other");
      const clean = ["clean-1", "clean-2"].map(idleChild);
      for (const threadId of clean) landed.add(threadId);
      const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit } }).pipe(
        Layer.provide(gateSettings(mode, seats)),
        Layer.provide(layerUnlandedWork(landed)),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const wake = { projectId: TARGET_PROJECT_ID, wakeThreadId: clean[1]! };
        const starting = yield* admission.withReservation(
          first === "wake"
            ? { projectId: TARGET_PROJECT_ID, wakeThreadId: clean[0]! }
            : { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          () => admission.withReservation(wake, () => Effect.void),
        );
        assert.isTrue(starting.admitted);
        // Shadow mode judges repository slots, which the unit's one slot covers.
        if (starting.admitted) assert.equal(starting.value.admitted, mode === "shadow");
        assert.isTrue((yield* admission.check(wake)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  // Repository slots: enforce mode gates on seats, which the child that stops gives back.
  it.effect.each([
    { mode: "shadow" as const, next: "wake" as const },
    { mode: "shadow" as const, next: "start" as const },
  ])("a waking landing chat keeps the slot of a child that stops meanwhile: %o", ({ mode, next }) =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const worktrees = idleHolders(fixture, next === "wake" ? ["head", "other"] : ["head"]);
      const head = worktrees[0]!.threadId;
      fixture.startTurn(fixture.addThread("child", { id: head, relationship: "subagent" }));
      const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit: 1 } }).pipe(
        Layer.provide(gateSettings(mode, 2)),
        // A new start is judged by the full count, so there the landing chat holds nothing idle.
        Layer.provide(layerUnlandedWork(new Set(next === "wake" ? [] : [head]))),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const other = {
          projectId: TARGET_PROJECT_ID,
          ...(next === "wake" ? { wakeThreadId: worktrees[1]!.threadId } : {}),
        };
        const starting = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: head },
          () =>
            Effect.suspend(() => {
              fixture.activeWorkspaces.length = 0;
              return admission.withReservation(other, () => Effect.void);
            }),
        );
        assert.isTrue(starting.admitted);
        if (starting.admitted) {
          assert.isFalse(starting.value.admitted);
          // The idle landing chat is not what refuses another slot holder.
          if (next === "wake") {
            assert.deepEqual(starting.value.decision.breakdown[0]?.holders, []);
          }
        }
        assert.isTrue((yield* admission.check(other)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a read-only chat that wakes holds no slot while it starts", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const reader = fixture.addThread("reader");
      fixture.threads.set(reader, { ...fixture.threads.get(reader)!, interactionMode: "plan" });
      const layer = makeAdmissionLayer({ ...fixture, options: { limit: 1 } });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const starting = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: reader },
          () => admission.check({ projectId: TARGET_PROJECT_ID }),
        );
        assert.isTrue(starting.admitted && starting.value.allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a starting child takes a machine seat from other repositories", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const head = fixture.addThread("head");
      const child = (name: string) =>
        fixture.addThread(name, { id: head, relationship: "subagent" });
      fixture.startTurn(head);
      for (const name of ["running-1", "running-2", "running-3"]) fixture.startTurn(child(name));
      const fourth = child("fourth");
      // The landing chat and its three running children take 4 of 5 seats.
      const layer = makeAdmissionLayer({ ...fixture, options: { limit: 2 } }).pipe(
        Layer.provide(gateSettings("enforce", 5)),
      );
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const elsewhere = { projectId: OTHER_PROJECT_ID };
        const starting = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: fourth },
          () => admission.check(elsewhere),
        );
        assert.isTrue(starting.admitted);
        if (starting.admitted) assert.equal(starting.value.gateFailure, "machine_full");
        assert.isTrue((yield* admission.check(elsewhere)).allowed);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("wakes a chat without a slot only when the full count has room", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const worktrees = idleHolders(fixture, ["holder-1", "holder-2", "clean"]);
      const clean = worktrees[2]!.threadId;
      let peerLists = 0;
      const layer = makeAdmissionLayer({
        ...fixture,
        worktrees,
        options: { limit: 2 },
        onPeerList: () => Effect.sync(() => (peerLists++, [])),
      }).pipe(Layer.provide(layerUnlandedWork(new Set([clean]))));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const wake = { projectId: TARGET_PROJECT_ID, wakeThreadId: clean };
        const refused = yield* admission.check(wake);
        assert.isFalse(refused.allowed);
        assert.equal(refused.activeCount, 2);
        assert.isTrue(refused.takesNewSlot);
        assert.equal(peerLists, 1);
        // A caller that wants slot holders only learns so without asking the fleet.
        assert.isFalse((yield* admission.check({ ...wake, slotHolderOnly: true })).allowed);
        assert.equal(peerLists, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a slot holder's wake counts only the chats a linked machine has running", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const [holder] = idleHolders(fixture, ["holder"]);
      const peerHolder = (name: string, reason: string) => ({
        threadId: ThreadId.make(name),
        title: name,
        reason,
        worktreePath: null,
        createdAt: "",
      });
      for (const [reasons, allowed] of [
        [["uncommitted work", "unmerged commits", "active turn"], true],
        [["running command", "unmerged commits", "active turn"], false],
        // A reason this version does not know may be running work.
        [["something newer", "unmerged commits", "active turn"], false],
        // An older server names no holders, so all of them count.
        [undefined, false],
      ] as const) {
        const key = "github.com/gigazoro/codeship";
        const layer = makeAdmissionLayer({
          ...fixture,
          worktrees: [holder!],
          options: { limit: 2 },
          peerLinks: [makeLink(PEER_A_ID)],
          onPeerCall: () =>
            Effect.succeed({
              capacity: {
                activeImplementationThreadsByRepo: { [key]: 3 },
                ...(reasons === undefined
                  ? {}
                  : {
                      implementationSlotHoldersByRepo: {
                        [key]: reasons.map((reason, index) => peerHolder(`peer-${index}`, reason)),
                      },
                    }),
              },
            }),
        }).pipe(Layer.provide(layerUnlandedWork()));
        const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
          admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: holder!.threadId }),
        ).pipe(Effect.provide(layer));
        assert.equal(decision.allowed, allowed, String(reasons));
      }
    }),
  );

  describe("machine seats of concurrent children (AB#11277)", () => {
    // Each admitted child commits as a running member of its unit, as a delegation does.
    const delegate = (fixture: ReturnType<typeof makeUnitFixture>, head: ThreadId, name: string) =>
      Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        return yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          (decision) =>
            Effect.sync(() => {
              fixture.startTurn(fixture.addThread(name, { id: head, relationship: "subagent" }));
              return decision;
            }),
        );
      });

    it.effect("starts one of a running parent's three children on a two-seat machine", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        const layer = makeAdmissionLayer(fixture).pipe(Layer.provide(gateSettings("enforce", 2)));
        yield* Effect.gen(function* () {
          const outcomes = [];
          for (const name of ["c1", "c2", "c3"])
            outcomes.push(yield* delegate(fixture, head, name));
          assert.deepEqual(
            outcomes.map((outcome) => outcome.admitted),
            [true, false, false],
          );
          assert.equal(outcomes[1]?.decision.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("starts a child in the seat of a parent that waits on it", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        fixture.startTurn(fixture.addThread("other"));
        const layer = makeAdmissionLayer({ ...fixture, blocked: new Set([head]) }).pipe(
          Layer.provide(gateSettings("enforce", 2)),
        );
        yield* Effect.gen(function* () {
          const child = yield* delegate(fixture, head, "c1");
          assert.isTrue(child.admitted);
          assert.equal(child.decision.sharesSlotOf, head);
          // The lent seat runs one child: the next one needs a seat of its own.
          const second = yield* delegate(fixture, head, "c2");
          assert.isFalse(second.admitted);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("refuses a running parent's child a seat on a full machine", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        fixture.startTurn(fixture.addThread("other"));
        const layer = makeAdmissionLayer(fixture).pipe(Layer.provide(gateSettings("enforce", 2)));
        yield* Effect.gen(function* () {
          const child = yield* delegate(fixture, head, "c1");
          assert.isFalse(child.admitted);
          assert.equal(child.decision.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("keeps the seat of a child waiting on a thread outside its unit", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        const waiting = fixture.addThread("waiting", { id: head, relationship: "subagent" });
        fixture.startTurn(waiting);
        fixture.startTurn(fixture.addThread("other"));
        // The running head, its waiting child and the other chat take all three seats.
        const layer = makeAdmissionLayer({ ...fixture, blocked: new Set([waiting]) }).pipe(
          Layer.provide(gateSettings("enforce", 3)),
        );
        yield* Effect.gen(function* () {
          const child = yield* delegate(fixture, head, "c2");
          assert.isFalse(child.admitted);
          assert.equal(child.decision.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("wakes a clean landing chat to land its idle child's work on a full machine", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const [lander, other] = idleHolders(fixture, ["lander", "other"]);
        const head = lander!.threadId;
        const child = fixture.addThread("child", { id: head, relationship: "subagent" });
        const thread = fixture.threads.get(child)!;
        fixture.threads.set(child, { ...thread, worktreePath: "/worktrees/child" });
        const worktrees = [
          lander!,
          other!,
          { threadId: child, projectId: TARGET_PROJECT_ID, revision: "initial", wakeReason: null },
        ];
        // The idle unit and the other idle holder take both seats.
        const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit: 2 } }).pipe(
          Layer.provide(gateSettings("enforce", 2)),
          Layer.provide(layerUnlandedWork(new Set([head]))),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const decision = yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: head,
          });
          assert.isTrue(decision.allowed);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("wakes a clean child of a running landing chat as a slot holder", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        const child = fixture.addThread("child", { id: head, relationship: "subagent" });
        const thread = fixture.threads.get(child)!;
        fixture.threads.set(child, { ...thread, worktreePath: "/worktrees/child" });
        const worktrees = [
          { threadId: child, projectId: TARGET_PROJECT_ID, revision: "initial", wakeReason: null },
        ];
        // The child holds no slot of its own: it wakes into its landing chat's.
        const layer = makeAdmissionLayer({ ...fixture, worktrees, options: { limit: 1 } }).pipe(
          Layer.provide(gateSettings("enforce", 3)),
          Layer.provide(layerUnlandedWork(new Set([child]))),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const decision = yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: child,
            slotHolderOnly: true,
          });
          assert.isTrue(decision.allowed);
          assert.equal(decision.wakesChildOf, head);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("admits a child joining its unit's slot in shadow mode over the repository cap", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("head");
        fixture.startTurn(head);
        fixture.startTurn(fixture.addThread("other"));
        // Two units hold this repository's one slot already.
        const layer = makeAdmissionLayer({ ...fixture, options: { limit: 1 } }).pipe(
          Layer.provide(gateSettings("shadow", 10)),
        );
        yield* Effect.gen(function* () {
          const child = yield* delegate(fixture, head, "c1");
          assert.isTrue(child.admitted);
          assert.equal(child.decision.joinsUnitOf, head);
        }).pipe(Effect.provide(layer));
      }),
    );

    // A landing chat `lander` with no worktree of its own, and children with worktrees: `idle`
    // keeps unmerged commits, `clean` has landed its work.
    const idleUnit = () => {
      const fixture = makeUnitFixture();
      const lander = fixture.addThread("lander");
      const childWorktree = (name: string) => {
        const threadId = fixture.addThread(name, { id: lander, relationship: "subagent" });
        const thread = fixture.threads.get(threadId)!;
        fixture.threads.set(threadId, { ...thread, worktreePath: `/worktrees/${name}` });
        return { threadId, projectId: TARGET_PROJECT_ID, revision: "initial", wakeReason: null };
      };
      const worktrees = [childWorktree("idle"), childWorktree("clean")];
      return { fixture, lander, worktrees, clean: worktrees[1]!.threadId };
    };

    it.effect("counts a landing chat waking into its idle unit's seat once while it starts", () =>
      Effect.gen(function* () {
        const { fixture, lander, worktrees, clean } = idleUnit();
        // The idle unit takes one of two seats; the landing chat runs in it once woken.
        const layer = makeAdmissionLayer({ ...fixture, worktrees }).pipe(
          Layer.provide(gateSettings("enforce", 2)),
          Layer.provide(layerUnlandedWork(new Set([clean]))),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const woken = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, wakeThreadId: lander },
            () => admission.check({ projectId: OTHER_PROJECT_ID }),
          );
          assert.isTrue(woken.admitted);
          if (woken.admitted) assert.isTrue(woken.value.allowed);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("wakes a landing chat elsewhere behind a child of its unit still starting", () =>
      Effect.gen(function* () {
        const { fixture, lander, worktrees, clean } = idleUnit();
        const layer = makeAdmissionLayer({ ...fixture, worktrees }).pipe(
          Layer.provide(gateSettings("enforce", 1)),
          Layer.provide(layerUnlandedWork(new Set([clean]))),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          // The woken child runs in the idle unit's one seat, so its landing chat needs another.
          const child = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, wakeThreadId: clean },
            () =>
              admission.check({
                projectId: TARGET_PROJECT_ID,
                wakeThreadId: lander,
                checkoutPath: "/wt/other-land",
              }),
          );
          assert.isTrue(child.admitted);
          if (child.admitted) assert.equal(child.value.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("starts the children of six waiting parents on a full six-seat machine", () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const heads = Array.from({ length: 6 }, (_, index) => fixture.addThread(`head-${index}`));
        for (const head of heads) fixture.startTurn(head);
        const layer = makeAdmissionLayer({ ...fixture, blocked: new Set(heads) }).pipe(
          Layer.provide(gateSettings("enforce", 6)),
        );
        yield* Effect.gen(function* () {
          const admitted = [];
          for (const [index, head] of heads.entries()) {
            admitted.push((yield* delegate(fixture, head, `child-${index}`)).admitted);
          }
          assert.deepEqual(
            admitted,
            Array.from({ length: 6 }, () => true),
          );
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          // The machine is still full for anything that is not lent a seat.
          const unrelated = yield* admission.check({ projectId: OTHER_PROJECT_ID });
          assert.equal(unrelated.gateFailure, "machine_full");
        }).pipe(Effect.provide(layer));
      }),
    );
  });

  it.effect("admits concurrent children of a running unit only while the machine has seats", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const head = fixture.addThread("head");
      fixture.startTurn(head);
      for (const name of ["other-1", "other-2", "other-3"]) {
        fixture.startTurn(fixture.addThread(name));
      }
      const records: Array<Record<string, unknown>> = [];
      // Four running chats take 4 of 7 seats, so three children still starting take the rest.
      const layer = makeAdmissionLayer(fixture).pipe(
        Layer.provide(gateSettings("enforce", 7)),
        Layer.provide(
          Layer.succeed(AdmissionJournal.AdmissionJournal, {
            recent: Effect.succeed([]),
            record: (decision) =>
              Effect.sync(() => void records.push(decision as Record<string, unknown>)),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const release = yield* Deferred.make<void>();
        const held = [];
        for (let index = 0; index < 3; index++) {
          const entered = yield* Deferred.make<void>();
          const fiber = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID, delegatingThreadId: head }, () =>
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
            )
            .pipe(Effect.forkChild);
          held.push(fiber);
          // A refused child finishes without entering, so this fails instead of hanging.
          const first = yield* Effect.raceFirst(
            Deferred.await(entered).pipe(Effect.as("entered" as const)),
            Fiber.join(fiber).pipe(Effect.as("finished" as const)),
          );
          assert.equal(first, "entered");
        }

        const overflow = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          () => Effect.void,
        );
        assert.isFalse(overflow.admitted);
        assert.equal(overflow.decision.gateFailure, "machine_full");

        yield* Deferred.succeed(release, undefined);
        for (const fiber of held) {
          assert.isTrue((yield* Fiber.join(fiber)).admitted);
        }
        const afterRelease = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
          (decision) => Effect.succeed(decision.joinsUnitOf),
        );
        assert.isTrue(afterRelease.admitted);
        if (afterRelease.admitted) assert.equal(afterRelease.value, head);
        // The three starting children, the refused fourth and the one after release.
        assert.deepEqual(
          records.map((record) => record.wouldAdmit),
          [true, true, true, false, true],
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "counts an in-flight child's seat once a sibling commits first, so a new start cannot exceed the seats",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("u1");
        fixture.startTurn(head);
        for (const name of ["u1-c1", "u1-c2"]) {
          fixture.startTurn(fixture.addThread(name, { id: head, relationship: "subagent" }));
        }
        fixture.startTurn(fixture.addThread("u2"));
        fixture.startTurn(fixture.addThread("u3"));
        // Five running chats take 5 of 7 seats.
        const layer = makeAdmissionLayer(fixture).pipe(Layer.provide(gateSettings("enforce", 7)));

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const sharedChild = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID, delegatingThreadId: head }, () =>
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
            )
            .pipe(Effect.forkChild);
          const first = yield* Effect.raceFirst(
            Deferred.await(entered).pipe(Effect.as("entered" as const)),
            Fiber.join(sharedChild).pipe(Effect.as("finished" as const)),
          );
          assert.equal(first, "entered");

          const fourthChild = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
            (decision) =>
              Effect.sync(() => {
                fixture.startTurn(
                  fixture.addThread("u1-c4", { id: head, relationship: "subagent" }),
                );
                return decision.joinsUnitOf;
              }),
          );
          assert.isTrue(fourthChild.admitted);
          if (fourthChild.admitted) assert.equal(fourthChild.value, head);

          const newUnit = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID },
            () => Effect.void,
          );
          assert.isFalse(newUnit.admitted);
          assert.equal(newUnit.decision.activeCount, 7);

          yield* Deferred.succeed(release, undefined);
          assert.isTrue((yield* Fiber.join(sharedChild)).admitted);
          fixture.startTurn(fixture.addThread("u1-c3", { id: head, relationship: "subagent" }));
          // Each child of the running landing chat takes a seat of its own.
          const settled = yield* admission.check({ projectId: TARGET_PROJECT_ID });
          assert.equal(settled.activeCount, 7);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "sees a child that commits while the projections are read, so the machine is not overfilled",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const head = fixture.addThread("u1");
        fixture.startTurn(head);
        for (const name of ["u1-c1", "u1-c2"]) {
          fixture.startTurn(fixture.addThread(name, { id: head, relationship: "subagent" }));
        }
        for (const name of ["u2", "u3", "u4"]) fixture.startTurn(fixture.addThread(name));
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let gateArmed = false;
        // Six running chats take 6 of 7 seats, so only the third child fits.
        const layer = makeAdmissionLayer({
          ...fixture,
          afterActiveTurnWorkspaces: Effect.suspend(() => {
            if (!gateArmed) return Effect.void;
            gateArmed = false;
            return Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)));
          }),
        }).pipe(Layer.provide(gateSettings("enforce", 7)));

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const thirdChild = yield* admission
            .withReservation({ projectId: TARGET_PROJECT_ID, delegatingThreadId: head }, () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(
                  Effect.sync(() =>
                    fixture.startTurn(
                      fixture.addThread("u1-c3", { id: head, relationship: "subagent" }),
                    ),
                  ),
                ),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);

          gateArmed = true;
          const fourthChild = yield* admission
            .withReservation(
              { projectId: TARGET_PROJECT_ID, delegatingThreadId: head },
              () => Effect.void,
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(paused);
          // The third child commits and releases after the fourth read the projections.
          yield* Deferred.succeed(release, undefined);
          assert.isTrue((yield* Fiber.join(thirdChild)).admitted);
          yield* Deferred.succeed(resume, undefined);

          const fourth = yield* Fiber.join(fourthChild);
          assert.isFalse(fourth.admitted);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("counts an archived landing chat's in-flight children as units of their own", () =>
    Effect.gen(function* () {
      const fixture = makeUnitFixture();
      const head = fixture.addThread("u1");
      for (const name of ["u2", "u3", "u4"]) fixture.startTurn(fixture.addThread(name));
      fixture.startTurn(head);
      const layer = makeAdmissionLayer(fixture);

      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const child = yield* admission
          .withReservation({ projectId: TARGET_PROJECT_ID, delegatingThreadId: head }, () =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        fixture.threads.set(head, {
          ...fixture.threads.get(head)!,
          archivedAt: DateTime.makeUnsafe("2026-11-29T00:00:00Z"),
        });

        const newUnit = yield* admission.withReservation(
          { projectId: TARGET_PROJECT_ID },
          () => Effect.void,
        );
        assert.isFalse(newUnit.admitted);
        assert.equal(newUnit.decision.activeCount, 4);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(child);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "shares no slot with a landing chat that holds none, and a deleted landing chat lands no child's work",
    () =>
      Effect.gen(function* () {
        const fixture = makeUnitFixture();
        const idleHead = fixture.addThread("idle");
        for (const name of ["u1", "u2", "u3", "u4"]) {
          fixture.startTurn(fixture.addThread(name));
        }
        const layer = makeAdmissionLayer(fixture);

        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const childOfIdle = yield* admission.withReservation(
            { projectId: TARGET_PROJECT_ID, delegatingThreadId: idleHead },
            () => Effect.void,
          );
          assert.isFalse(childOfIdle.admitted);
          assert.equal(childOfIdle.decision.activeCount, 4);
        }).pipe(Effect.provide(layer));

        const deletedHead = fixture.addThread("deleted");
        fixture.threads.set(deletedHead, {
          ...fixture.threads.get(deletedHead)!,
          deletedAt: DateTime.makeUnsafe("2026-11-29T00:00:00Z"),
        });
        const orphan = fixture.addThread("orphan", { id: deletedHead, relationship: "subagent" });
        assert.isUndefined(
          yield* MachinePlacement.landingTurnRefusal(
            fixture.threads.get(orphan)!,
            LAND,
            TARGET_ROOT,
            fixture.getThread,
            projectSlotRepositories,
          ),
        );
      }),
  );
});

describe("RepoConcurrencyAdmission checks the repository the work runs in", () => {
  const thread = (
    name: string,
    input: {
      readonly projectId?: ProjectId;
      readonly worktreePath?: string | null;
      readonly parent?: ThreadId;
      readonly tags?: ReadonlyArray<string>;
    } = {},
  ): readonly [ThreadId, OrchestrationV2AppThread] => {
    const id = ThreadId.make(`thread:${name}`);
    return [
      id,
      {
        id,
        projectId: input.projectId ?? TARGET_PROJECT_ID,
        interactionMode: "default",
        tags: input.tags ?? [],
        archivedAt: null,
        worktreePath: input.worktreePath ?? null,
        lineage: {
          rootThreadId: input.parent ?? id,
          parentThreadId: input.parent ?? null,
          relationshipToParent: input.parent === undefined ? null : "subagent",
        },
      } as unknown as OrchestrationV2AppThread,
    ];
  };
  const turning = (
    entries: ReadonlyArray<readonly [ThreadId, OrchestrationV2AppThread]>,
  ): ReadonlyArray<ActiveTurnWorkspace> =>
    entries.map(([threadId, entry]) => ({
      threadId,
      projectId: entry.projectId,
      worktreePath: entry.worktreePath ?? null,
    }));

  it.effect("refuses a delegate into its parent's worktree when that repository is full", () =>
    Effect.gen(function* () {
      const busy = thread("other-busy", { projectId: OTHER_PROJECT_ID });
      const parent = thread("codeship-parent-in-other", { worktreePath: "/wt/other-parent" });
      const layer = makeAdmissionLayer({
        threads: new Map([busy, parent]),
        activeWorkspaces: turning([busy, parent]),
        options: { limit: 2 },
      });
      const decision = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        return yield* admission.check({
          projectId: TARGET_PROJECT_ID,
          checkoutPath: "/wt/other-parent",
        });
      }).pipe(Effect.provide(layer));
      assert.isFalse(decision.allowed);
      assert.equal(decision.activeCount, 2);
    }),
  );

  it.effect("checks a woken thread against its worktree's repository", () =>
    Effect.gen(function* () {
      const busy = thread("other-busy", { projectId: OTHER_PROJECT_ID });
      const [wokenId, woken] = thread("woken-in-other", { worktreePath: "/wt/other-woken" });
      const layer = makeAdmissionLayer({
        threads: new Map([busy, [wokenId, woken]]),
        activeWorkspaces: turning([busy]),
        options: { limit: 1 },
      });
      const decision = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        return yield* admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: wokenId });
      }).pipe(Effect.provide(layer));
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect("checks a chat at its project's root against the repository it is woken into", () =>
    Effect.gen(function* () {
      const busy = thread("other-busy", { projectId: OTHER_PROJECT_ID });
      const [rootId, root] = thread("codeship-root-lands-other");
      const wakeInto = (activeWorkspaces: ReadonlyArray<ActiveTurnWorkspace>) =>
        Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          return yield* admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: rootId,
            checkoutPath: "/wt/other-land",
            scheduledPurpose: "slot_move",
          });
        }).pipe(
          Effect.provide(
            makeAdmissionLayer({
              threads: new Map([busy, [rootId, root]]),
              activeWorkspaces,
              options: { limit: 1 },
            }),
          ),
        );
      const full = yield* wakeInto(turning([busy]));
      const free = yield* wakeInto([]);
      assert.isFalse(full.allowed);
      assert.equal(full.repoKey, "github.com/gigazoro/other-repo");
      assert.isTrue(free.allowed);
    }),
  );

  it.effect("counts idle holders against a running chat taking a slot in another repository", () =>
    Effect.gen(function* () {
      const holder = thread("other-idle-holder", { worktreePath: "/wt/other-held" });
      const [holderId] = holder;
      const runner = thread("codeship-runner-lands-other");
      const [runnerId] = runner;
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({
          projectId: TARGET_PROJECT_ID,
          wakeThreadId: runnerId,
          checkoutPath: "/wt/other-land",
          scheduledPurpose: "slot_move",
        }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, runner]),
            activeWorkspaces: turning([runner]),
            worktrees: [
              {
                threadId: holderId,
                projectId: TARGET_PROJECT_ID,
                revision: "initial",
                wakeReason: null,
              },
            ],
            options: { limit: 1 },
          }).pipe(
            Layer.provide(
              Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
                read: () => Effect.succeed("unmerged commits"),
              }),
            ),
          ),
        ),
      );
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect(
    "checks a chat at its project's root woken without a checkout where its turn works",
    () =>
      Effect.gen(function* () {
        const busy = thread("other-busy", { projectId: OTHER_PROJECT_ID });
        const [rootId, root] = thread("codeship-root-checks-other");
        const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
          admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: rootId }),
        ).pipe(
          Effect.provide(
            makeAdmissionLayer({
              threads: new Map([busy, [rootId, root]]),
              activeWorkspaces: turning([busy]),
              turnCommands: [{ threadId: rootId, cwd: "/wt/other-check" }],
              options: { limit: 1 },
            }),
          ),
        );
        assert.isFalse(decision.allowed);
        assert.equal(decision.repoKey, "github.com/gigazoro/other-repo");
      }),
  );

  const openCommand = (threadId: ThreadId, cwd: string): ProjectionOpenCommandTask => ({
    parentThreadId: threadId,
    taskId: NodeId.make(`cmd:${threadId}:${cwd}`),
    threadTitle: threadId,
    threadClosed: null,
    label: null,
    command: "npm test",
    cwd,
  });

  it.effect("checks a woken chat at its project's root where it falls back to, its root", () =>
    Effect.gen(function* () {
      const busy = thread("codeship-busy");
      const [rootId, root] = thread("codeship-root-old-command-in-other");
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: rootId }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([busy, [rootId, root]]),
            activeWorkspaces: turning([busy]),
            openCommands: [openCommand(rootId, "/wt/other-old")],
            options: { limit: 1 },
          }),
        ),
      );
      assert.isFalse(decision.allowed);
      assert.equal(decision.repoKey, "github.com/gigazoro/codeship");
    }),
  );

  it.effect("checks a woken chat working in two repositories against each one's own count", () =>
    Effect.gen(function* () {
      const busyHere = thread("codeship-busy");
      const busyOther = thread("other-busy", { projectId: OTHER_PROJECT_ID });
      const [rootId, root] = thread("codeship-root-in-both");
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: rootId }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([busyHere, busyOther, [rootId, root]]),
            activeWorkspaces: turning([busyHere, busyOther]),
            openCommands: [openCommand(rootId, "/wt/codeship-x")],
            turnCommands: [{ threadId: rootId, cwd: "/wt/other-check" }],
            options: { limit: 2 },
          }),
        ),
      );
      assert.isTrue(decision.allowed);
    }),
  );

  it.effect("holds no slot while a wake that adds none starts", () =>
    Effect.gen(function* () {
      const lander = thread("zero-slot-lander");
      const [landerId] = lander;
      const [childId, child] = thread("zero-slot-child", { parent: landerId });
      const layer = makeAdmissionLayer({
        threads: new Map([lander, [childId, child]]),
        activeWorkspaces: turning([lander]),
        options: { limit: 2 },
      });
      const woken = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation({ projectId: TARGET_PROJECT_ID, wakeThreadId: childId }, () =>
          admission.check({ projectId: TARGET_PROJECT_ID }),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(woken.admitted);
      if (woken.admitted) assert.isTrue(woken.value.allowed);
    }),
  );

  it.effect("counts each start in flight once under every key of its repository", () =>
    Effect.gen(function* () {
      const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
      const at = (checkoutPath: string) => ({ projectId: TARGET_PROJECT_ID, checkoutPath });
      const forkOnly = yield* admission.withReservation(at("/wt/fork-only-a"), () =>
        admission.withReservation(at("/wt/upstream-only-b"), () =>
          admission.check(at("/wt/codeship-c")),
        ),
      );
      assert.isTrue(forkOnly.admitted && forkOnly.value.admitted);
      if (forkOnly.admitted && forkOnly.value.admitted)
        assert.equal(forkOnly.value.value.activeCount, 2);
    }).pipe(Effect.provide(makeAdmissionLayer({ options: { limit: 3 } }))),
  );

  it.effect("counts a start working in several aliases of one repository once", () =>
    Effect.gen(function* () {
      // A passive root switching to implementation, its commands in a fork-only and an
      // upstream-only checkout: one start, under three overlapping key sets.
      const [rootId, root] = thread("switching-root-in-aliases", { tags: ["delegate:general"] });
      const layer = makeAdmissionLayer({
        threads: new Map([[rootId, root]]),
        openCommands: [
          openCommand(rootId, "/wt/fork-only-a"),
          openCommand(rootId, "/wt/upstream-only-b"),
        ],
        options: { limit: 3 },
      });
      const starting = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: rootId, wakeLeavesPassiveIntent: true },
          () => admission.check({ projectId: TARGET_PROJECT_ID, checkoutPath: "/wt/codeship-c" }),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(starting.admitted);
      if (starting.admitted) assert.equal(starting.value.activeCount, 1);
    }),
  );

  it.effect(
    "admits a child sharing its landing chat's seat while changes wait in the repository it joins",
    () =>
      Effect.gen(function* () {
        const lander = thread("seat-sharing-lander");
        const [landerId] = lander;
        const moving = thread("seat-sharing-child", { parent: landerId });
        const [movingId] = moving;
        const finished = ["other-done-1", "other-done-2"].map((name) =>
          thread(name, { worktreePath: `/wt/${name}` }),
        );
        const layer = makeAdmissionLayer({
          threads: new Map([lander, moving, ...finished]),
          activeWorkspaces: turning([lander]),
          awaitingLanding: finished.map(([id]) => id),
        }).pipe(Layer.provide(gateSettings("enforce", 4)));
        const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
          admission.check({
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: movingId,
            checkoutPath: "/wt/other-move",
          }),
        ).pipe(Effect.provide(layer));
        assert.deepEqual([decision.allowed, decision.gateFailure], [true, undefined]);
      }),
  );

  it.effect("counts idle holders against a passive chat switching to implementation", () =>
    Effect.gen(function* () {
      const holder = thread("passive-switch-idle-holder", { worktreePath: "/wt/codeship-held" });
      const [holderId] = holder;
      const switching = thread("passive-switch-running", {
        worktreePath: "/wt/codeship-switch",
        tags: ["delegate:general"],
      });
      const [switchingId] = switching;
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({
          projectId: TARGET_PROJECT_ID,
          wakeThreadId: switchingId,
          wakeLeavesPassiveIntent: true,
        }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, switching]),
            activeWorkspaces: turning([switching]),
            worktrees: [
              {
                threadId: holderId,
                projectId: TARGET_PROJECT_ID,
                revision: "initial",
                wakeReason: null,
              },
            ],
            options: { limit: 1 },
          }).pipe(
            Layer.provide(
              Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
                read: () => Effect.succeed("unmerged commits"),
              }),
            ),
          ),
        ),
      );
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect("adds no slot for children joining a unit from clones its repository answers to", () =>
    Effect.gen(function* () {
      // Children of one landing chat join it from a fork-only and an upstream-only clone: only the
      // landing chat lands, so the unit keeps its one slot in each.
      const lander = thread("alias-lander", { worktreePath: "/wt/codeship-lander" });
      const [landerId] = lander;
      const running = [1, 2, 3].map((index) =>
        thread(`alias-running-${index}`, {
          worktreePath: `/wt/codeship-r${index}`,
          parent: landerId,
        }),
      );
      const forkChild = thread("alias-fork-child", {
        worktreePath: "/wt/fork-only-c",
        parent: landerId,
      });
      const upstreamChild = thread("alias-upstream-child", {
        worktreePath: "/wt/upstream-only-c",
        parent: landerId,
      });
      const layer = makeAdmissionLayer({
        threads: new Map([lander, ...running, forkChild, upstreamChild]),
        activeWorkspaces: turning([lander, ...running]),
        options: { limit: 2 },
      });
      const result = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation(
          { projectId: TARGET_PROJECT_ID, wakeThreadId: forkChild[0] },
          () =>
            admission.withReservation(
              { projectId: TARGET_PROJECT_ID, wakeThreadId: upstreamChild[0] },
              () =>
                admission.check({
                  projectId: TARGET_PROJECT_ID,
                  checkoutPath: "/wt/upstream-only-x",
                }),
            ),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(result.admitted && result.value.admitted);
      if (result.admitted && result.value.admitted) assert.isTrue(result.value.value.allowed);
    }),
  );

  it.effect("counts a child starting in another repository as a seat of its unit", () =>
    Effect.gen(function* () {
      const lander = thread("unit-seat-lander");
      const [landerId] = lander;
      const running = [1, 2].map((index) =>
        thread(`unit-seat-running-${index}`, { parent: landerId }),
      );
      const moving = thread("unit-seat-moving", { parent: landerId });
      const joining = thread("unit-seat-joining", { parent: landerId });
      const layer = makeAdmissionLayer({
        threads: new Map([lander, ...running, moving, joining]),
        activeWorkspaces: turning([lander, ...running]),
        options: { limit: 3 },
        // The landing chat and its two running children take 3 of 4 seats.
      }).pipe(Layer.provide(gateSettings("enforce", 4)));
      const result = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation(
          {
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: moving[0],
            checkoutPath: "/wt/other-move",
          },
          () =>
            admission.withReservation(
              { projectId: TARGET_PROJECT_ID, wakeThreadId: joining[0] },
              () => Effect.void,
            ),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(result.admitted);
      if (result.admitted) assert.isFalse(result.value.admitted);
    }),
  );

  const unmergedWorktrees = (threadIds: ReadonlyArray<ThreadId>) =>
    threadIds.map((threadId) => ({
      threadId,
      projectId: TARGET_PROJECT_ID,
      revision: "initial",
      wakeReason: null,
    }));
  const everyWorktreeUnmerged = Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
    read: () => Effect.succeed("unmerged commits"),
  });

  it.effect("counts idle holders against a running chat taking a slot under another alias", () =>
    Effect.gen(function* () {
      // The runner holds a slot under the fork key only; the landing checkout answers to the
      // upstream key too, where an idle holder already has the only slot.
      const holder = thread("alias-idle-holder", { worktreePath: "/wt/upstream-only-held" });
      const runner = thread("alias-runner-lands-both");
      const [runnerId] = runner;
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({
          projectId: TARGET_PROJECT_ID,
          wakeThreadId: runnerId,
          checkoutPath: "/wt/codeship-land",
          scheduledPurpose: "slot_move",
        }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, runner]),
            activeWorkspaces: turning([runner]),
            turnCommands: [{ threadId: runnerId, cwd: "/wt/fork-only-run" }],
            worktrees: unmergedWorktrees([holder[0]]),
            options: { limit: 1 },
          }).pipe(Layer.provide(everyWorktreeUnmerged)),
        ),
      );
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect("counts a child still joining a unit counted only in another repository", () =>
    Effect.gen(function* () {
      // The landing chat is idle here; its only running child works in another repository, so
      // the unit shares no running slot here with the child still joining it.
      const lander = thread("elsewhere-lander", { worktreePath: "/wt/codeship-lander" });
      const [landerId] = lander;
      const away = thread("elsewhere-running-child", { parent: landerId });
      const joining = thread("elsewhere-joining-child", {
        worktreePath: "/wt/codeship-joining",
        parent: landerId,
      });
      const idle = thread("elsewhere-idle", { worktreePath: "/wt/codeship-idle" });
      const layer = makeAdmissionLayer({
        threads: new Map([lander, away, joining, idle]),
        activeWorkspaces: turning([away]),
        turnCommands: [{ threadId: away[0], cwd: "/wt/other-away" }],
        worktrees: unmergedWorktrees([landerId, joining[0], idle[0]]),
        options: { limit: 1 },
      }).pipe(Layer.provide(everyWorktreeUnmerged));
      const result = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation({ projectId: TARGET_PROJECT_ID, wakeThreadId: joining[0] }, () =>
          admission.withReservation(
            { projectId: TARGET_PROJECT_ID, wakeThreadId: idle[0] },
            () => Effect.void,
          ),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(result.admitted);
      if (result.admitted) assert.isFalse(result.value.admitted);
    }),
  );

  it.effect("counts idle holders against a child joining a unit counted under one alias", () =>
    Effect.gen(function* () {
      // The landing chat works in a fork-only clone; its child works in a checkout that answers
      // to the upstream key too, where an idle holder already has the only slot.
      const holder = thread("alias-unit-idle-holder", { worktreePath: "/wt/upstream-only-held" });
      const lander = thread("alias-unit-lander");
      const [landerId] = lander;
      const child = thread("alias-unit-child", {
        worktreePath: "/wt/codeship-child",
        parent: landerId,
      });
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({ projectId: TARGET_PROJECT_ID, wakeThreadId: child[0] }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, lander, child]),
            activeWorkspaces: turning([lander]),
            turnCommands: [{ threadId: landerId, cwd: "/wt/fork-only-land" }],
            worktrees: unmergedWorktrees([holder[0]]),
            options: { limit: 1 },
          }).pipe(
            Layer.provide(
              Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
                read: ({ threadId }) =>
                  Effect.succeed(threadId === holder[0] ? "unmerged commits" : null),
              }),
            ),
          ),
        ),
      );
      assert.isFalse(decision.allowed);
    }),
  );

  it.effect("counts idle seat holders against a woken chat in a project with no repository", () =>
    Effect.gen(function* () {
      // With no repository there is no key it could hold a slot under, so it holds none.
      const holder = thread("no-repo-idle-holder", { worktreePath: "/wt/codeship-held" });
      const woken = thread("no-repo-woken", { projectId: NONGIT_PROJECT_ID });
      const decision = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.check({
          projectId: NONGIT_PROJECT_ID,
          wakeThreadId: woken[0],
          scheduledPurpose: "drain",
        }),
      ).pipe(
        Effect.provide(
          makeAdmissionLayer({
            threads: new Map([holder, woken]),
            activeWorkspaces: turning([woken]),
            worktrees: unmergedWorktrees([holder[0]]),
          }).pipe(Layer.provide(everyWorktreeUnmerged), Layer.provide(gateSettings("enforce", 1))),
        ),
      );
      assert.equal(decision.gateFailure, "machine_full");
    }),
  );

  it.effect("holds only the seats a wake adds while it starts in shadow mode", () =>
    Effect.gen(function* () {
      const lander = thread("shadow-lander");
      const [landerId] = lander;
      const moving = thread("shadow-moving-child", { parent: landerId });
      const [movingId] = moving;
      const records: Array<Record<string, unknown>> = [];
      const layer = makeAdmissionLayer({
        threads: new Map([lander, moving]),
        activeWorkspaces: turning([lander]),
        blocked: new Set([landerId]),
      }).pipe(
        Layer.provide(gateSettings("shadow", 4)),
        Layer.provide(
          Layer.succeed(AdmissionJournal.AdmissionJournal, {
            recent: Effect.succeed([]),
            record: (decision) =>
              Effect.sync(() => void records.push(decision as Record<string, unknown>)),
          }),
        ),
      );
      const woken = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission.use((admission) =>
        admission.withReservation(
          {
            projectId: TARGET_PROJECT_ID,
            wakeThreadId: movingId,
            checkoutPath: "/wt/other-move",
            scheduledPurpose: "slot_move",
          },
          () => admission.check({ projectId: OTHER_PROJECT_ID }),
        ),
      ).pipe(Effect.provide(layer));
      assert.isTrue(woken.admitted);
      // The waiting landing chat's seat, which its starting child runs in.
      assert.equal(records.at(-1)?.occupied, 1);
    }),
  );

  it.effect("keys requests apart for checkouts of one repository with different keys", () =>
    Effect.gen(function* () {
      const [both, forkOnly] = yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        return yield* Effect.all([
          admission.repositoryOf({ projectId: TARGET_PROJECT_ID, checkoutPath: "/wt/codeship-x" }),
          admission.repositoryOf({ projectId: TARGET_PROJECT_ID, checkoutPath: "/wt/fork-only" }),
        ]);
      }).pipe(Effect.provide(makeAdmissionLayer({})));
      assert.notEqual(both, forkOnly);
    }),
  );

  it.effect(
    "joins a parent's unit only when the child lives in the parent's repository and the parent works there",
    () =>
      Effect.gen(function* () {
        const parent = thread("project-root-parent");
        const [parentId] = parent;
        const landsOther = {
          parentThreadId: parentId,
          taskId: NodeId.make("cmd:other-land"),
          threadTitle: "lands other",
          threadClosed: null,
          label: null,
          command: "node tools/land-main.mjs",
          cwd: "/wt/other-checkout",
        };
        const sharedSlots = (
          openCommands: ReadonlyArray<ProjectionOpenCommandTask>,
          turnCommands: ReadonlyArray<ProjectionTurnCommandCheckout> = [],
        ) =>
          Effect.gen(function* () {
            const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
            const shared = (checkoutPath?: string) =>
              admission
                .check({
                  projectId: TARGET_PROJECT_ID,
                  delegatingThreadId: parentId,
                  ...(checkoutPath === undefined ? {} : { checkoutPath }),
                })
                .pipe(Effect.map((decision) => decision.joinsUnitOf));
            return {
              projectRoot: yield* shared(),
              otherCheckout: yield* shared("/wt/other-checkout"),
            };
          }).pipe(
            Effect.provide(
              makeAdmissionLayer({
                threads: new Map([parent]),
                activeWorkspaces: turning([parent]),
                openCommands,
                turnCommands,
              }),
            ),
          );
        assert.deepEqual(yield* sharedSlots([]), {
          projectRoot: parentId,
          otherCheckout: undefined,
        });
        // Its turn working only in another repository, the parent holds no slot of its own to share.
        const landsOtherInTurn = [{ threadId: parentId, cwd: landsOther.cwd }];
        assert.deepEqual(yield* sharedSlots([landsOther], landsOtherInTurn), {
          projectRoot: undefined,
          otherCheckout: undefined,
        });
      }),
  );
});

describe("RepoConcurrencyAdmission agrees with the counting read", () => {
  // Deterministic, so a failing seed reproduces.
  const prng = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const CHECKOUTS = [
    null,
    "/wt/codeship-a",
    "/wt/codeship-b",
    "/wt/fork-only-a",
    "/wt/upstream-only-a",
    "/wt/other-a",
  ] as const;
  const COMMAND_CHECKOUTS = CHECKOUTS.filter((checkout) => checkout !== null);

  it.effect.each(Array.from({ length: 150 }, (_, seed) => seed))(
    "never admits a start that takes a repository past its cap (seed %i)",
    (seed) =>
      Effect.gen(function* () {
        const random = prng(seed);
        const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)]!;
        const limit = 1 + Math.floor(random() * 2);
        const threads = new Map<ThreadId, OrchestrationV2AppThread>();
        const activeWorkspaces: Array<ActiveTurnWorkspace> = [];
        const openCommands: Array<ProjectionOpenCommandTask> = [];
        const turnCommands: Array<ProjectionTurnCommandCheckout> = [];
        const worktrees: Array<{
          threadId: ThreadId;
          projectId: ProjectId;
          revision: string;
          wakeReason: null;
        }> = [];
        const landed = new Set<ThreadId>();
        const deps = Layer.mergeAll(
          makeAdmissionDependencies({
            threads,
            activeWorkspaces,
            openCommands,
            turnCommands,
            worktrees,
          }),
          Layer.succeed(RepoWorktreeCapacity.RepoWorktreeCapacity, {
            read: ({ threadId }) =>
              Effect.succeed(landed.has(threadId) ? null : "unmerged commits"),
          }),
        );
        const layer = Layer.merge(
          deps,
          RepoConcurrencyAdmission.layerLive({ limit }).pipe(Layer.provide(deps)),
        );
        yield* Effect.gen(function* () {
          const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
          const projections = yield* ProjectionStoreV2;
          const projects = yield* ProjectService.ProjectService;
          const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
          const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
          const hostResources = yield* HostResources.HostResources;
          const worktreeCapacity = yield* RepoWorktreeCapacity.RepoWorktreeCapacity;
          const turning = () => new Set(activeWorkspaces.map(({ threadId }) => threadId));
          const startTurn = (threadId: ThreadId) =>
            Effect.sync(() => {
              const thread = threads.get(threadId)!;
              landed.delete(threadId);
              activeWorkspaces.push({
                threadId,
                projectId: thread.projectId,
                worktreePath: thread.worktreePath ?? null,
              });
            });
          const endTurn = (threadId: ThreadId) => {
            activeWorkspaces.splice(
              activeWorkspaces.findIndex((entry) => entry.threadId === threadId),
              1,
            );
            for (let index = turnCommands.length - 1; index >= 0; index--) {
              if (turnCommands[index]!.threadId === threadId) turnCommands.splice(index, 1);
            }
            const thread = threads.get(threadId)!;
            if (thread.worktreePath != null && !worktrees.some((w) => w.threadId === threadId)) {
              worktrees.push({
                threadId,
                projectId: thread.projectId,
                revision: "initial",
                wakeReason: null,
              });
            }
          };
          const addThread = (name: string, checkoutPath: string | null, parent?: ThreadId) => {
            const id = ThreadId.make(`thread:${seed}-${name}`);
            threads.set(id, {
              id,
              projectId: TARGET_PROJECT_ID,
              interactionMode: "default",
              archivedAt: null,
              worktreePath: checkoutPath,
              lineage: {
                rootThreadId: parent === undefined ? id : threads.get(parent)!.lineage.rootThreadId,
                parentThreadId: parent ?? null,
                relationshipToParent: parent === undefined ? null : "subagent",
              },
            } as unknown as OrchestrationV2AppThread);
            return id;
          };
          const countsOverCap = Effect.gen(function* () {
            const { capacity } = yield* MachinePlacement.readLocalCapacityWithUnits({
              hostResources: Option.some(hostResources),
              memoryAdmission,
              projections: Option.some(projections),
              projects,
              readRepositoryIdentity: enrichment.readRepositoryIdentity,
              worktreeCapacity,
            }).pipe(withIsolatedMachineChecks);
            return Object.entries(capacity.activeImplementationThreadsByRepo ?? {}).filter(
              ([, count]) => count > limit,
            );
          });

          interface Attempt {
            readonly what: string;
            readonly input: RepoConcurrencyAdmission.RepoConcurrencyCheckInput;
            readonly commit: Effect.Effect<void>;
            readonly woken?: ThreadId;
          }
          // Either changes the fixture at once, or returns a start to admit.
          const nextAttempt = (name: string, busy?: ThreadId): Attempt | undefined => {
            const live = turning();
            const idle = [...threads.keys()].filter((id) => !live.has(id) && id !== busy);
            const roots = [...live].filter((id) => threads.get(id)!.worktreePath == null);
            const parentOf = (id: ThreadId) => threads.get(id)!.lineage.parentThreadId;
            // Children of one landing unit starting together are where its shared slot overflows.
            const siblings =
              busy === undefined || parentOf(busy) === null
                ? []
                : idle.filter((id) => parentOf(id) === parentOf(busy));
            if (siblings.length > 0 && random() < 0.6) {
              const woken = pick(siblings);
              return {
                what: `wake sibling ${woken}`,
                input: { projectId: TARGET_PROJECT_ID, wakeThreadId: woken },
                commit: startTurn(woken),
                woken,
              };
            }
            const roll = random();
            if (roll < 0.2 && live.size > 0) {
              endTurn(pick([...live]));
              return undefined;
            }
            if (roll < 0.3 && worktrees.length > 0) {
              landed.add(pick(worktrees).threadId);
              return undefined;
            }
            if (roll < 0.33 && openCommands.length > 0) {
              openCommands.splice(Math.floor(random() * openCommands.length), 1);
              return undefined;
            }
            if (roll < 0.43 && roots.length > 0) {
              // A root chat's command in a repository it may not be counted under yet, admitted
              // as CommandRunner admits it.
              const root = pick(roots);
              const cwd = pick(COMMAND_CHECKOUTS);
              return {
                what: `${root} runs a command in ${cwd}`,
                input: {
                  projectId: TARGET_PROJECT_ID,
                  wakeThreadId: root,
                  checkoutPath: cwd,
                  scheduledPurpose: "slot_move",
                },
                commit: Effect.sync(() => {
                  openCommands.push({
                    parentThreadId: root,
                    taskId: NodeId.make(`cmd:${seed}-${name}`),
                    threadTitle: root,
                    threadClosed: null,
                    label: null,
                    command: "npm test",
                    cwd,
                  });
                  turnCommands.push({ threadId: root, cwd });
                }),
              };
            }
            if (roll < 0.75 && idle.length > 0) {
              const woken = pick(idle);
              return {
                what: `wake ${woken}`,
                input: { projectId: TARGET_PROJECT_ID, wakeThreadId: woken },
                commit: startTurn(woken),
                woken,
              };
            }
            // Mostly under a landing chat, so units fill up past the children they share a slot with.
            const heads = [...threads.keys()].filter((id) => parentOf(id) === null);
            const parent =
              heads.length > 0 && random() < 0.75
                ? pick(random() < 0.8 ? heads : [...threads.keys()])
                : undefined;
            const placement = random();
            const checkoutPath =
              parent !== undefined && placement < 0.4
                ? (threads.get(parent)!.worktreePath ?? null)
                : placement < 0.7
                  ? `/wt/codeship-${seed}-${name}`
                  : pick(CHECKOUTS);
            return {
              what: `start at ${checkoutPath ?? "root"} under ${parent ?? "nobody"}`,
              input: {
                projectId: TARGET_PROJECT_ID,
                ...(parent === undefined ? {} : { delegatingThreadId: parent }),
                ...(checkoutPath === null ? {} : { checkoutPath }),
              },
              commit: Effect.suspend(() => startTurn(addThread(name, checkoutPath, parent))),
            };
          };

          for (let step = 0; step < 30; step++) {
            const first = nextAttempt(`${step}`);
            if (first === undefined) continue;
            // Mostly a second start is admitted while the first still holds its reservation.
            const second = random() < 0.7 ? nextAttempt(`${step}b`, first.woken) : undefined;
            const what = second === undefined ? first.what : `${first.what}, then ${second.what}`;
            yield* admission.withReservation(first.input, () =>
              (second === undefined
                ? Effect.void
                : admission.withReservation(second.input, () => second.commit)
              ).pipe(Effect.andThen(first.commit)),
            );
            assert.deepEqual(yield* countsOverCap, [], `seed ${seed} step ${step}: ${what}`);
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("RepoConcurrencyAdmission.peerSlotsForKeys", () => {
  const KEYS = ["github.com/gigazoro/codeship", "github.com/pingdotgg/t3code"];
  const holder = (name: string) => ({
    threadId: ThreadId.make(`thread:${name}`),
    title: name,
    worktreePath: null,
    createdAt: "",
    reason: "active turn",
  });

  it("counts a peer's holders under different keys of one repository apart", () => {
    const slots = RepoConcurrencyAdmission.peerSlotsForKeys(
      { [KEYS[0]!]: 1, [KEYS[1]!]: 1 },
      { [KEYS[0]!]: [holder("fork-only")], [KEYS[1]!]: [holder("upstream-only")] },
      KEYS,
    );
    assert.equal(slots, 2);
  });

  it("counts a peer's holder under both keys of one repository once", () => {
    const both = holder("both-keys");
    const slots = RepoConcurrencyAdmission.peerSlotsForKeys(
      { [KEYS[0]!]: 1, [KEYS[1]!]: 1 },
      { [KEYS[0]!]: [both], [KEYS[1]!]: [both] },
      KEYS,
    );
    assert.equal(slots, 1);
  });
});

describe("RepoConcurrencyAdmission.seatShares", () => {
  it.effect("skips a stale seat-share probe after the link has been removed", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let linked = true;
      let calls = 0;
      const layer = makeAdmissionLayer({
        onPeerList: () =>
          linked
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as([makeLink(PEER_B_ID)]),
              )
            : Effect.succeed([]),
        onPeerCall: () =>
          Effect.sync(() => {
            calls++;
            return {};
          }),
      });
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const first = yield* admission.seatShares!.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        linked = false;
        yield* admission.seatShares!;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        assert.equal(calls, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reads each machine's taken seats over its own seat limit and journals nothing", () =>
    Effect.gen(function* () {
      const layer = makeAdmissionLayer({
        peerLinks: [makeLink(PEER_A_ID), makeLink(PEER_B_ID)],
        onPeerCall: (environmentId) =>
          Effect.succeed({
            capacity:
              environmentId === PEER_A_ID
                ? {
                    activeImplementationThreadsByRepo: {},
                    implementationBudget: { limit: 9 },
                    occupiedImplementationSeats: 3,
                  }
                : // A version that publishes no seats is left out.
                  { activeImplementationThreadsByRepo: {} },
          }),
      }).pipe(Layer.provide(gateSettings("enforce", 1)));
      yield* Effect.gen(function* () {
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        const shares = yield* admission.seatShares!;
        assert.equal(shares.here, 0);
        assert.deepEqual([...shares.peers], [[PEER_A_ID, 3 / 9]]);
        assert.deepEqual(yield* admission.recentDecisions!, []);
      }).pipe(Effect.provide(layer));
    }),
  );
});
