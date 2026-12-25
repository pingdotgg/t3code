import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  ThreadSyncError,
} from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { resolveBackgroundThreadRequest } from "../components/backgroundThreadAnnouncement";
import { desktopLocalConnectionId } from "../connection/desktopLocal";
import { makeThreadProjectionFixture } from "../test-fixtures";
import {
  createLocalKeepAliveEnvironmentIdsAtom,
  createRunningThreadKeepAliveAtom,
  localKeepAliveEnvironmentIds,
} from "./threads";

const LOCAL = EnvironmentId.make("local");
const WSL = EnvironmentId.make("local-wsl");
const REMOTE = EnvironmentId.make("remote");
const RELAY = EnvironmentId.make("relay");
const SSH = EnvironmentId.make("ssh");
const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");

type Status = "running" | "starting" | "preparing" | "queued" | "waiting" | "idle";
function shell(id: string, status: Status | null) {
  return { id: ThreadId.make(id), status: status ?? "idle" } satisfies Pick<
    OrchestrationV2ThreadShell,
    "id" | "status"
  >;
}

function fullShell(
  id: string,
  status: Status,
  pendingRuntimeRequest: OrchestrationV2PendingRuntimeRequestSummary | null = null,
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id: threadId,
    projectId: ProjectId.make("project-1"),
    title: `Thread ${id}`,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make(`run-${id}`),
    activeRunId: status === "idle" ? null : RunId.make(`run-${id}`),
    status,
    pendingRuntimeRequest,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function detail(id: string, status: Status, overrides: Partial<EnvironmentThreadState> = {}) {
  const projection = makeThreadProjectionFixture();
  const threadId = ThreadId.make(id);
  const thread = {
    ...projection,
    thread: { ...projection.thread, id: threadId },
    runs:
      status === "idle"
        ? []
        : [
            {
              id: RunId.make(`run-${id}`),
              threadId,
              ordinal: 1,
              providerInstanceId: projection.thread.providerInstanceId,
              modelSelection: projection.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message-${id}`),
              rootNodeId: null,
              activeAttemptId: null,
              status,
              requestedAt: projection.updatedAt,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
  };
  return AsyncResult.success<EnvironmentThreadState>({
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some(thread),
    ...overrides,
  });
}

function catalogState(
  entries: ReadonlyArray<readonly [EnvironmentId, ConnectionCatalogEntry]>,
): EnvironmentCatalogState {
  return {
    isReady: true,
    entries: new Map(entries),
  };
}

function primaryEntry(
  environmentId: EnvironmentId,
  overrides: Partial<ConnectionCatalogEntry> = {},
): readonly [EnvironmentId, ConnectionCatalogEntry] {
  return [
    environmentId,
    {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Local",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773/ws",
      }),
      profile: Option.none(),
      enabled: true,
      ...overrides,
    },
  ];
}

function bearerEntry(
  environmentId: EnvironmentId,
  connectionId: string,
  httpBaseUrl: string,
  overrides: Partial<ConnectionCatalogEntry> = {},
): readonly [EnvironmentId, ConnectionCatalogEntry] {
  return [
    environmentId,
    {
      target: new BearerConnectionTarget({
        environmentId,
        label: connectionId,
        connectionId,
      }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: connectionId,
          httpBaseUrl,
          wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
        }),
      ),
      enabled: true,
      ...overrides,
    },
  ];
}

function relayEntry(
  environmentId: EnvironmentId,
): readonly [EnvironmentId, ConnectionCatalogEntry] {
  return [
    environmentId,
    {
      target: new RelayConnectionTarget({ environmentId, label: "Relay" }),
      profile: Option.none(),
      enabled: true,
    },
  ];
}

function sshEntry(environmentId: EnvironmentId): readonly [EnvironmentId, ConnectionCatalogEntry] {
  return [
    environmentId,
    {
      target: new SshConnectionTarget({
        environmentId,
        label: "SSH",
        connectionId: "ssh-1",
      }),
      profile: Option.none(),
      enabled: true,
    },
  ];
}

function makeHarness(environmentIdsAtom?: Atom.Atom<ReadonlyArray<EnvironmentId>>) {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  const flush = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const environmentIds = Atom.make<ReadonlyArray<EnvironmentId>>([LOCAL, REMOTE]).pipe(
    Atom.keepAlive,
  );
  const threads = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "status">>>([]).pipe(
      Atom.keepAlive,
    ),
  );
  const keys = new Set<string>();
  const states = Atom.family((_key: string) =>
    Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    ),
  );
  const stateAtom = (environmentId: EnvironmentId, threadId: string) => {
    const key = `${environmentId}:${threadId}`;
    keys.add(key);
    return states(key);
  };
  const keepAlive = createRunningThreadKeepAliveAtom({
    environmentIdsAtom: environmentIdsAtom ?? environmentIds,
    threadsAtom: threads,
    stateAtom,
  });
  registry.mount(keepAlive);
  return {
    registry,
    environmentIds,
    threads,
    stateAtom,
    keepAlive,
    openStreams: () => {
      flush();
      return [...keys].filter((key) => registry.getNodes().has(states(key))).toSorted();
    },
  };
}

describe("localKeepAliveEnvironmentIds", () => {
  it("selects only enabled desktop-local environments and excludes remote, relay, and ssh targets", () => {
    const disabledLocal = EnvironmentId.make("disabled-local");
    const unsupportedLocal = EnvironmentId.make("unsupported-local");
    const catalog = catalogState([
      primaryEntry(LOCAL),
      bearerEntry(WSL, desktopLocalConnectionId("wsl-ubuntu"), "http://127.0.0.1:4100"),
      primaryEntry(disabledLocal, { enabled: false }),
      bearerEntry(unsupportedLocal, desktopLocalConnectionId("wsl-old"), "http://127.0.0.1:4101", {
        unsupportedReason: "Server version mismatch",
      }),
      bearerEntry(REMOTE, "direct-remote", "https://remote.example.com"),
      relayEntry(RELAY),
      sshEntry(SSH),
    ]);

    expect(localKeepAliveEnvironmentIds(catalog)).toEqual([LOCAL, WSL]);
  });

  it("keeps the derived atom reference stable across remote catalog changes", () => {
    const registry = AtomRegistry.make();
    const catalogAtom = Atom.make(catalogState([primaryEntry(LOCAL), relayEntry(RELAY)])).pipe(
      Atom.keepAlive,
    );
    const localIdsAtom = createLocalKeepAliveEnvironmentIdsAtom(catalogAtom);

    const first = registry.get(localIdsAtom);
    expect(first).toEqual([LOCAL]);

    registry.set(
      catalogAtom,
      catalogState([primaryEntry(LOCAL), relayEntry(RELAY), sshEntry(SSH)]),
    );
    expect(registry.get(localIdsAtom)).toBe(first);

    registry.set(
      catalogAtom,
      catalogState([
        primaryEntry(LOCAL),
        bearerEntry(WSL, desktopLocalConnectionId("wsl-ubuntu"), "http://127.0.0.1:4100"),
      ]),
    );
    expect(registry.get(localIdsAtom)).toEqual([LOCAL, WSL]);
    registry.dispose();
  });
});

describe("createRunningThreadKeepAliveAtom", () => {
  it("keeps running threads open across shell updates and thread view visits", () => {
    const h = makeHarness();
    h.registry.set(h.threads(LOCAL), [shell("a", "running"), shell("b", "idle"), shell("c", null)]);
    h.registry.set(h.threads(REMOTE), [shell("d", "starting")]);
    expect(h.openStreams()).toEqual(["local:a", "remote:d"]);

    const live = detail("a", "running");
    h.registry.set(h.stateAtom(LOCAL, "a"), live);
    h.registry.mount(h.stateAtom(LOCAL, "a"))();

    const kept = h.registry.get(h.keepAlive);
    h.registry.set(h.threads(LOCAL), [shell("a", "running"), shell("b", "idle")]);
    expect(h.registry.get(h.keepAlive)).toBe(kept);
    expect(h.openStreams()).toEqual(["local:a", "remote:d"]);
    expect(h.registry.get(h.stateAtom(LOCAL, "a"))).toBe(live);
  });

  it("holds a stopped thread until its own stream is live and shows the stop", () => {
    const h = makeHarness();
    h.registry.set(h.threads(LOCAL), [
      shell("a", "running"),
      shell("b", "running"),
      shell("c", "running"),
    ]);
    h.registry.set(h.stateAtom(LOCAL, "a"), detail("a", "running"));
    h.registry.set(
      h.stateAtom(LOCAL, "c"),
      detail("c", "running", {
        status: "cached",
        error: Option.some(new ThreadSyncError({ detail: "Could not sync." })),
      }),
    );

    h.registry.set(h.threads(LOCAL), [shell("a", "idle"), shell("b", "idle"), shell("c", "idle")]);
    expect(h.openStreams()).toEqual(["local:a", "local:b"]);

    h.registry.set(h.stateAtom(LOCAL, "a"), detail("a", "idle"));
    h.registry.set(h.stateAtom(LOCAL, "b"), detail("b", "idle", { status: "synchronizing" }));
    expect(h.openStreams()).toEqual(["local:b"]);
    h.registry.set(h.stateAtom(LOCAL, "b"), detail("b", "idle"));
    expect(h.openStreams()).toEqual([]);
  });

  it("follows environments that connect and go away", () => {
    const h = makeHarness();
    h.registry.set(h.environmentIds, [LOCAL]);
    h.registry.set(h.threads(REMOTE), [shell("d", "running")]);
    expect(h.openStreams()).toEqual([]);

    h.registry.set(h.environmentIds, [LOCAL, REMOTE]);
    expect(h.openStreams()).toEqual(["remote:d"]);

    h.registry.set(h.stateAtom(REMOTE, "d"), detail("d", "running"));
    h.registry.set(h.threads(REMOTE), [shell("d", "idle")]);
    expect(h.openStreams()).toEqual(["remote:d"]);
    h.registry.set(h.environmentIds, [LOCAL]);
    expect(h.openStreams()).toEqual([]);
  });

  it("keeps local running threads warm while skipping remote detail streams and preserving shell approval/input alerts", () => {
    const catalogAtom = Atom.make(
      catalogState([
        primaryEntry(LOCAL),
        bearerEntry(WSL, desktopLocalConnectionId("wsl-ubuntu"), "http://127.0.0.1:4100"),
        bearerEntry(REMOTE, "direct-remote", "https://remote.example.com"),
        relayEntry(RELAY),
        sshEntry(SSH),
      ]),
    ).pipe(Atom.keepAlive);
    const h = makeHarness(createLocalKeepAliveEnvironmentIdsAtom(catalogAtom));

    const remoteApprovalShell = fullShell("r-approval", "waiting", {
      id: RuntimeRequestId.make("req-approval"),
      kind: "command",
      createdAt: NOW,
    });
    const remoteInputShell = fullShell("r-input", "waiting", {
      id: RuntimeRequestId.make("req-input"),
      kind: "user_input",
      createdAt: NOW,
    });

    h.registry.set(h.threads(LOCAL), [fullShell("local-run", "running")]);
    h.registry.set(h.threads(WSL), [fullShell("wsl-run", "running")]);
    h.registry.set(h.threads(REMOTE), [fullShell("remote-run", "running"), remoteApprovalShell]);
    h.registry.set(h.threads(RELAY), [fullShell("relay-run", "running"), remoteInputShell]);
    h.registry.set(h.threads(SSH), [fullShell("ssh-run", "running")]);

    // Only desktop-local environments mount background detail streams.
    expect(h.openStreams()).toEqual(["local-wsl:wsl-run", "local:local-run"]);

    // Background approvals and user-input requests on hidden remote threads still arrive via the shell stream.
    const approvalThread = presentThreadShell(REMOTE, remoteApprovalShell);
    expect(approvalThread.hasPendingApprovals).toBe(true);
    expect(resolveThreadListStatus(approvalThread)).toBe("approval");
    expect(resolveBackgroundThreadRequest(approvalThread)).toEqual({
      request: "approval",
      requestId: "req-approval",
      subagentRequestAt: null,
    });

    const inputThread = presentThreadShell(RELAY, remoteInputShell);
    expect(inputThread.hasPendingUserInput).toBe(true);
    expect(resolveThreadListStatus(inputThread)).toBe("input");
    expect(resolveBackgroundThreadRequest(inputThread)).toEqual({
      request: "input",
      requestId: "req-input",
      subagentRequestAt: null,
    });
  });
});
