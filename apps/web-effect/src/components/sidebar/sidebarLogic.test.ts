import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { activeOrderKeyAt } from "@t3tools/client-runtime/state/thread-sort";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { assert, describe, it } from "@effect/vitest";

import { makeShellProjector, projectShellSnapshot, tagFilterShowsLinked } from "../../model.ts";
import { mergeShells, tagFilterRoute } from "../app/appState.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  environmentConnectionOf,
  groupPullRequestCount,
  partitionThreads,
  resolveFolderDot,
  resolveGroupHeadingStatus,
  resolveThreadStatus,
  resolveTopStatus,
  sidebarThreadOf,
} from "./sidebarLogic.ts";

const thread = (status: string, id = "thread-1", fields: object = {}) =>
  sidebarThreadOf({
    ...fields,
    id: ThreadId.make(id),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: ProjectId.make("proj-1"),
    title: "Try Effect UI",
    status,
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: "main",
    updatedAt: "2026-11-26T03:00:00.000Z",
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
  });

const topLabel = (status: string, phase: string) => {
  const row = thread(status);
  return resolveTopStatus({
    thread: row,
    status: resolveThreadStatus(row),
    isUnread: false,
    isWoke: false,
    connection: environmentConnectionOf({ phase, attempt: 2, error: null }),
  })?.label;
};

describe("sidebar rows", () => {
  it("a collapsed group heading shows its most urgent member's status, as apps/web", () => {
    const statusOf = (...rows: ReadonlyArray<ReturnType<typeof thread>>) =>
      resolveGroupHeadingStatus(rows)?.status ?? null;
    assert.strictEqual(statusOf(thread("idle", "a")), null);
    assert.strictEqual(statusOf(thread("idle", "a"), thread("running", "b")), "working");
    assert.strictEqual(statusOf(thread("running", "a"), thread("failed", "b")), "failed");
  });

  it("a group heading counts each visible pull request once, not threads with one, as apps/web", () => {
    const link = (number: number, source: "agent" | "stack-dismissed" = "agent") => ({
      host: "github.com",
      repository: "acme/api",
      number,
      url: `https://github.com/acme/api/pull/${number}`,
      source,
      linkedAt: "2026-11-26T01:00:00.000Z",
    });
    const stack = thread("idle", "a", {
      pullRequests: [link(1), link(2), link(3, "stack-dismissed")],
    });
    // A fork keeps its source's links.
    const fork = thread("idle", "b", { pullRequests: [link(1)] });
    const legacy = thread("idle", "c", {
      pullRequest: { number: 9, url: "https://github.com/acme/api/pull/9" },
    });
    assert.strictEqual(groupPullRequestCount([stack, fork, legacy]), 3);
  });

  it("a thread waiting only on work the user must finish reads Needs you, as apps/web", () => {
    const waits = {
      ...thread("running", "a"),
      hasPendingApproval: true,
      pendingRequestKind: "user_input",
      waitsOnUserAction: true,
    };
    assert.strictEqual(resolveThreadStatus(waits), "action");
    assert.strictEqual(
      resolveTopStatus({
        thread: waits,
        status: resolveThreadStatus(waits),
        isUnread: false,
        isWoke: false,
      })?.label,
      "Needs you",
    );
    assert.strictEqual(resolveFolderDot([waits]), "attention");
    // A subagent's question still asks for input.
    assert.strictEqual(
      resolveThreadStatus({ ...waits, pendingSubagentRequest: "user_input" }),
      "input",
    );
  });

  it("keep a collapsed group blue while a thread works or waits, as apps/web (#55414)", () => {
    assert.strictEqual(resolveFolderDot([thread("waiting")]), "working");
    assert.strictEqual(
      resolveFolderDot([thread("running"), thread("failed", "thread-2")]),
      "failed",
    );
  });

  it("say a running thread's environment is down, as apps/web's rows do", () => {
    assert.strictEqual(topLabel("running", "backoff"), "Reconnecting");
    assert.strictEqual(topLabel("running", "offline"), "Offline");
    assert.strictEqual(topLabel("running", "connected"), "Working");
    // An idle thread has nothing to lose, so it keeps its own status.
    assert.isUndefined(topLabel("idle", "offline"));
  });
});

describe("active order", () => {
  it("keeps a thread where it was dropped while the Working shelf is on, as apps/web", () => {
    const returnedEarlier = thread("idle", "dropped", {
      createdAt: "2026-12-01T00:00:00.000Z",
      activeOrderKey: activeOrderKeyAt(Date.parse("2026-12-06T00:00:00.000Z")),
      activeOrderAt: "2026-12-06T00:00:00.000Z",
    });
    const returnedLater = thread("idle", "returned", {
      createdAt: "2026-12-05T00:00:00.000Z",
    });
    const order = partitionThreads({
      threads: [returnedLater, returnedEarlier],
      projectScope: [],
      workingShelf: true,
      now: "2026-12-07T00:00:00.000Z",
    }).active.map((row) => row.id);
    assert.deepStrictEqual(order, ["dropped", "returned"]);
  });

  it("moves a running thread out of Working while it waits on a request, as apps/web", () => {
    const working = (fields: object) =>
      partitionThreads({
        threads: [thread("running", "thread-1", fields)],
        projectScope: [],
        workingShelf: true,
        now: "2026-12-07T00:00:00.000Z",
      }).working.map((row) => row.id);
    assert.deepStrictEqual(working({}), ["thread-1"]);
    assert.deepStrictEqual(working({ pendingGuestMessageCount: 1 }), []);
    assert.deepStrictEqual(working({ pendingSubagentRequest: "approval" }), []);
  });

  it("reuses the sorted Settled shelf while other threads stream, as apps/web (#61397)", () => {
    const older = thread("idle", "older", { settled: true, settledAt: "2026-12-01T00:00:00.000Z" });
    const newer = thread("idle", "newer", { settled: true, settledAt: "2026-12-02T00:00:00.000Z" });
    const partition = (working: ReturnType<typeof thread>) =>
      partitionThreads({
        threads: [older, working, newer],
        projectScope: [],
        workingShelf: false,
        now: "2026-12-07T00:00:00.000Z",
      });
    const first = partition(thread("running", "streaming"));
    assert.deepStrictEqual(
      first.settled.map((row) => row.id),
      ["newer", "older"],
    );
    assert.strictEqual(partition(thread("running", "streaming")).settled, first.settled);
  });

  it("lists thread groups above ungrouped threads in Active and Snoozed, as apps/web (#51400)", () => {
    const group = { id: "g1", name: "Launch" };
    const keyed = (id: string, key: string, fields: object = {}) =>
      thread("idle", id, { activeOrderKey: key, ...fields });
    const active = partitionThreads({
      threads: [keyed("lone", "a0"), keyed("member", "b0", { group })],
      projectScope: [],
      workingShelf: false,
      now: "2026-12-07T00:00:00.000Z",
    }).active.map((row) => row.id);
    assert.deepStrictEqual(active, ["member", "lone"]);
    const snoozed = partitionThreads({
      threads: [
        thread("idle", "soon", { snoozedUntil: "2026-12-08T00:00:00.000Z" }),
        thread("idle", "later", { snoozedUntil: "2026-12-09T00:00:00.000Z", group }),
      ],
      projectScope: [],
      workingShelf: false,
      now: "2026-12-07T00:00:00.000Z",
    }).snoozed.map((row) => row.id);
    assert.deepStrictEqual(snoozed, ["later", "soon"]);
  });

  it("lists the latest snooze first among threads waking at the same time, as apps/web (#63607)", () => {
    const indefinitely = "9999-12-31T23:59:59.000Z";
    const snoozed = (id: string, snoozedUntil: string, snoozedAt?: string) =>
      thread("idle", id, { snoozedUntil, snoozedAt });
    const order = partitionThreads({
      threads: [
        snoozed("forever-old", indefinitely, "2026-04-08T09:00:00.000Z"),
        snoozed("tie-old", "2026-04-11T09:00:00.000Z", "2026-04-09T09:00:00.000Z"),
        snoozed("forever-new", indefinitely, "2026-04-10T09:00:00.000Z"),
        snoozed("tie-unknown", "2026-04-11T09:00:00.000Z"),
        snoozed("tie-new", "2026-04-11T09:00:00.000Z", "2026-04-10T10:00:00.000Z"),
      ],
      projectScope: [],
      workingShelf: false,
      now: "2026-04-10T12:00:00.000Z",
    }).snoozed.map((row) => row.id);
    assert.deepStrictEqual(order, [
      "tie-new",
      "tie-old",
      "tie-unknown",
      "forever-new",
      "forever-old",
    ]);
  });
});

const decodeShell = Schema.decodeSync(OrchestrationV2ThreadShell);

const shell = (id: string, fields: object = {}) =>
  decodeShell({
    id,
    projectId: "proj-1",
    title: id,
    providerInstanceId: "devReplay",
    modelSelection: { instanceId: "devReplay", model: "showcase" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: DateTime.makeUnsafe("2026-12-07T10:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-07T10:00:00.000Z"),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...fields,
  });

describe("pending requests from the shell, as apps/web (#51045)", () => {
  const statuses = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    Object.fromEntries(
      projectShellSnapshot(LOCAL_ENVIRONMENT_ID, {
        schemaVersion: 1,
        snapshotSequence: 1,
        projects: [],
        threads,
        archivedThreads: [],
      }).threads.map((row) => [row.id, resolveThreadStatus(sidebarThreadOf(row))]),
    );

  it("needs the user while the agent waits on work only the user can finish", () => {
    const login = (needsUserAction: object) => ({
      pendingBackgroundTasks: [
        { taskId: "login", kind: "command", awaited: true, ...needsUserAction },
      ],
    });
    assert.deepStrictEqual(statuses([shell("plain", login({}))]), { plain: "waiting" });
    assert.deepStrictEqual(
      statuses([
        shell("login", login({ needsUserAction: true, needsUserActionAt: "2026-12-07T11:00:00Z" })),
      ]),
      { login: "action" },
    );
  });

  it("flags a parent while its subagent waits on the user", () => {
    const parent = shell("parent");
    const child = shell("child", {
      lineage: {
        rootThreadId: "parent",
        parentThreadId: "parent",
        relationshipToParent: "subagent",
      },
      pendingBackgroundTasks: [
        {
          taskId: "login",
          kind: "command",
          awaited: true,
          needsUserAction: true,
          needsUserActionAt: "2026-12-07T11:00:00Z",
        },
      ],
    });
    assert.strictEqual(statuses([parent, child]).parent, "input");
  });
});

describe("the tag filter, as apps/web (#29053)", () => {
  const other = EnvironmentId.make("other");
  const snapshot = (
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    archivedThreads: ReadonlyArray<OrchestrationV2ThreadShell> = [],
  ) => ({ schemaVersion: 1 as const, snapshotSequence: 1, projects: [], threads, archivedThreads });
  const subagentOf = (parent: string) => ({
    lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
  });
  const ids = (rows: ReadonlyArray<{ readonly id: string }>) =>
    rows.map((row) => row.id).toSorted();
  const local = makeShellProjector(LOCAL_ENVIRONMENT_ID)(
    snapshot(
      [
        shell("open"),
        shell("secret", { tags: ["private"] }),
        shell("secret-agent", subagentOf("secret")),
        shell("open-agent", subagentOf("open")),
      ],
      [
        shell("old-secret", {
          tags: ["private"],
          archivedAt: DateTime.makeUnsafe("2026-12-07T11:00:00.000Z"),
        }),
      ],
    ),
    ["private"],
  );

  it("leaves hidden threads, their subagents and archived ones out of every list", () => {
    assert.deepStrictEqual(ids(local.threads), ["open"]);
    assert.deepStrictEqual(ids(local.unlistedThreads ?? []), ["open-agent"]);
    assert.deepStrictEqual(ids(local.archivedThreads ?? []), []);
    assert.deepStrictEqual([...(local.hiddenThreadIds ?? [])].toSorted(), [
      "old-secret",
      "secret",
      "secret-agent",
    ]);
  });

  it("computes nothing while the filter is off, so turning it off shows every thread again", () => {
    const off = makeShellProjector(LOCAL_ENVIRONMENT_ID)(
      snapshot([shell("open"), shell("secret", { tags: ["private"] })]),
      null,
    );
    assert.deepStrictEqual(ids(off.threads), ["open", "secret"]);
    assert.isUndefined(off.hiddenThreadIds);
  });

  it("hides a task delegated from another environment's hidden or unloaded thread", () => {
    const delegated = (id: string, threadId: string) =>
      shell(id, {
        delegatedFrom: { environmentId: LOCAL_ENVIRONMENT_ID, threadId, title: threadId },
      });
    const remote = makeShellProjector(other)(
      snapshot([delegated("from-secret", "secret"), delegated("from-open", "open")]),
      null,
    );
    const environment = (environmentId: EnvironmentId, primary: boolean) => ({
      environmentId,
      label: environmentId,
      primary,
      phase: "connected",
      error: null,
      address: null,
    });
    const environments = [environment(LOCAL_ENVIRONMENT_ID, true), environment(other, false)];
    const merged = (localShell: typeof local) =>
      ids(
        mergeShells(
          new Map([
            [LOCAL_ENVIRONMENT_ID, localShell],
            [other, remote],
          ]),
          environments,
        ).threads,
      );
    assert.deepStrictEqual(merged(local), ["from-open", "open"]);
    const unfiltered = makeShellProjector(LOCAL_ENVIRONMENT_ID)(
      snapshot([shell("open"), shell("secret", { tags: ["private"] })]),
    );
    assert.deepStrictEqual(merged(unfiltered), ["from-open", "from-secret", "open", "secret"]);
  });

  it("keeps a hidden thread's route closed, and an off-shell one unless its parent shows", () => {
    const environments = [
      {
        environmentId: LOCAL_ENVIRONMENT_ID,
        label: "local",
        primary: true,
        phase: "connected",
        error: null,
        address: null,
      },
    ];
    const merged = mergeShells(new Map([[LOCAL_ENVIRONMENT_ID, local]]), environments);
    const ref = (threadId: string) => ({
      environmentId: LOCAL_ENVIRONMENT_ID,
      threadId: ThreadId.make(threadId),
    });
    const unlisted = (threadId: string, status: "loading" | "ready", parent: string | null) => ({
      ...ref(threadId),
      status,
      projectId: null,
      title: null,
      error: null,
      visibilityParent: parent === null ? null : threadKey(ref(parent)),
    });
    const route = (threadId: string, loaded: ReturnType<typeof unlisted> | null = null) =>
      tagFilterRoute(
        { ...merged, unlistedThread: loaded, shellsBootstrapped: true },
        ref(threadId),
      );
    assert.strictEqual(route("open"), "open");
    assert.strictEqual(route("secret"), "leave");
    assert.strictEqual(route("secret-agent"), "leave");
    assert.strictEqual(route("paged", unlisted("paged", "loading", null)), "blocked");
    assert.strictEqual(route("paged", unlisted("paged", "ready", null)), "leave");
    assert.strictEqual(route("side", unlisted("side", "ready", "open")), "open");
    // An issue's or pull request's linked threads: a thread the shells do not hold stays out too.
    assert.deepStrictEqual(
      ["open", "open-agent", "secret", "paged"].filter((id) =>
        tagFilterShowsLinked(merged.tagFilter, ref(id)),
      ),
      ["open", "open-agent"],
    );
    assert.isTrue(tagFilterShowsLinked(null, ref("paged")));
    const off = mergeShells(
      new Map([[LOCAL_ENVIRONMENT_ID, projectShellSnapshot(LOCAL_ENVIRONMENT_ID, snapshot([]))]]),
      environments,
    );
    assert.isNull(off.tagFilter);
    assert.strictEqual(
      tagFilterRoute(
        { ...off, unlistedThread: unlisted("secret", "ready", null), shellsBootstrapped: true },
        ref("secret"),
      ),
      "open",
    );
  });
});

describe("a branch pull request another thread linked, as apps/web (#57983)", () => {
  const url = "https://github.com/acme/api/pull/42";
  const branchPullRequest = { projectId: "proj-1", repository: "acme/api", number: 42, url };
  const link = {
    host: "github.com",
    repository: "acme/api",
    number: 42,
    url,
    source: "agent",
    linkedAt: "2026-11-26T01:00:00.000Z",
    snapshot: null,
    stack: null,
  };
  const project = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    makeShellProjector(LOCAL_ENVIRONMENT_ID)({
      schemaVersion: 1 as const,
      snapshotSequence: 1,
      projects: [],
      threads,
      archivedThreads: [],
    }).threads;
  const pullRequestOf = (rows: ReturnType<typeof project>, id: string) =>
    rows.find((row) => row.id === id)?.pullRequest ?? null;

  it("leaves it to the thread that linked it on a shared checkout", () => {
    const rows = project([
      shell("owner", { branchPullRequest, pullRequests: [link] }),
      shell("bystander", { branchPullRequest }),
      shell("worktree", { branchPullRequest, worktreePath: "/worktrees/feature" }),
    ]);
    assert.strictEqual(pullRequestOf(rows, "owner")?.number, 42);
    assert.strictEqual(pullRequestOf(rows, "bystander"), null);
    assert.strictEqual(pullRequestOf(rows, "worktree")?.number, 42);
  });

  it("keeps it while no thread links it, or only a stack derived it", () => {
    const rows = project([
      shell("stacked", { pullRequests: [{ ...link, source: "stack" }] }),
      shell("bystander", { branchPullRequest }),
    ]);
    assert.strictEqual(pullRequestOf(rows, "bystander")?.number, 42);
  });
});
