import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { EventId, ProjectId, RunId, ThreadId } from "./baseSchemas.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2GetArchivedShellSnapshotInput,
  OrchestrationV2OlderSettledThreadsPage,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2DomainEventJson,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellPatch,
} from "./orchestrationV2.ts";
import { PROJECT_SHELL_WIRE_POLICY, THREAD_SHELL_WIRE_POLICY } from "./orchestrationV2ShellWire.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const threadStream = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
const encodeThreadEvent = Schema.encodeSync(threadStream);
const decodeThreadEvent = Schema.decodeSync(threadStream);
const encodeStoredEvent = Schema.encodeSync(OrchestrationV2DomainEventJson);
const encodeHttp = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
const decodeHttp = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const decodeStreamItem = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ShellStreamItem),
);
const encodeArchived = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ArchivedShellSnapshot));
const decodeArchived = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ArchivedShellSnapshot),
);
const encodeFamily = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadFamily));
const decodeFamily = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ThreadFamily));
const encodeOlderPage = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2OlderSettledThreadsPage),
);
const decodeOlderPage = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2OlderSettledThreadsPage),
);
const decodePatch = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ThreadShellPatch));
const decodeArchivedInput = Schema.decodeUnknownSync(OrchestrationV2GetArchivedShellSnapshotInput);

const t0 = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
const t1 = DateTime.makeUnsafe("2026-10-02T12:30:00.000Z");
const projectA = ProjectId.make("project:alpha-workspace");
const projectB = ProjectId.make("project:beta-workspace");
const codexInstance = ProviderInstanceId.make("codex-default-instance");
const claudeInstance = ProviderInstanceId.make("claudeAgent-default-instance");

function makeProjectShell(
  id: ProjectId,
  overrides: Partial<OrchestrationProjectShell> = {},
): OrchestrationProjectShell {
  return {
    id,
    title: "Project",
    workspaceRoot: "/Users/dev/workspaces/monorepo-project",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeFullThreadShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: projectA,
    title: `Thread ${id}`,
    providerInstanceId: codexInstance,
    modelSelection: { instanceId: codexInstance, model: "gpt-5.4-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestRunStopRequested: false,
    latestRunBackgroundWake: false,
    latestRunQuiet: false,
    latestRunPermissionDenied: false,
    activeRunId: null,
    activityRunStartedAt: null,
    activityRunStatus: null,
    blockedOnThreadWait: false,
    status: "idle",
    lastError: null,
    lastErrorClass: null,
    lastErrorCode: null,
    usageLimitResetAt: null,
    pendingRuntimeRequest: null,
    pendingGuestMessageCount: 0,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: t0,
    updatedAt: t0,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    limitRecovery: null,
    pinnedAt: null,
    autoSettleDisabledAt: null,
    pinOrderKey: null,
    lastResultAt: null,
    lastVisitedAt: null,
    opens: null,
    titleRegeneration: null,
    lastTitleRegeneration: null,
    deletedAt: null,
    ...overrides,
  };
}

describe("compact shell wire codec", () => {
  it("compacts and interns a 27-thread HTTP shell snapshot with >=65% byte savings and exact parity", () => {
    const parentId = ThreadId.make("thread:root-active");
    const richSubagent = makeFullThreadShell("thread:subagent-rich", {
      projectId: projectB,
      createdBy: "agent",
      creationSource: "mcp",
      providerInstanceId: claudeInstance,
      modelSelection: { instanceId: codexInstance, model: "gpt-5.4-codex" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
      branch: "feature/compact-shell",
      worktreePath: "/Users/dev/worktrees/compact-shell",
      pullRequests: [
        {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 42,
          url: "https://github.com/pingdotgg/t3code/pull/42",
          source: "agent",
          linkedAt: "2026-10-02T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
      lineage: {
        parentThreadId: parentId,
        relationshipToParent: "subagent",
        rootThreadId: parentId,
      },
      latestRunId: RunId.make("run:latest-1"),
      activeRunId: RunId.make("run:latest-1"),
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: t1,
      latestRunStopRequested: true,
      blockedOnThreadWait: true,
      pendingGuestMessageCount: 2,
      hasActionableProposedPlan: true,
      providerInstanceHistory: [codexInstance, claudeInstance],
      itemCount: 12,
      visibleItemCount: 18,
      updatedAt: t1,
      pinnedAt: t1,
      lastVisitedAt: t1,
    });
    const settledThreads = Array.from({ length: 25 }, (_, index) => {
      const settledAt = DateTime.makeUnsafe(DateTime.toEpochMillis(t0) + (index + 1) * 60_000);
      return makeFullThreadShell(`thread:settled-${String(index).padStart(2, "0")}`, {
        status: "completed",
        itemCount: 8,
        visibleItemCount: 8,
        settledOverride: "settled",
        settledAt,
        updatedAt: settledAt,
      });
    });
    const snapshot: OrchestrationV2ShellHttpSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 420,
      projects: [
        makeProjectShell(projectA),
        makeProjectShell(projectB, {
          title: "Beta",
          workspaceRoot: "/Users/dev/workspaces/beta-project",
          defaultModelSelection: { instanceId: codexInstance, model: "gpt-5.4-codex" },
          updatedAt: "2026-10-02T00:00:00.000Z",
        }),
      ],
      threads: [makeFullThreadShell(parentId), richSubagent, ...settledThreads],
      archivedThreads: [],
      olderSettled: {
        before: "2026-10-01T00:01:00.000Z",
        asOfSequence: 420,
        counts: [{ projectId: projectA, count: 80 }],
      },
      projectIdentities: "digest-abc",
    };

    const plainJson = JSON.stringify(encodeHttp(snapshot));
    const compactWire = JSON.parse(
      JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })),
    ) as Record<string, unknown>;
    const compactJson = JSON.stringify(compactWire);

    expect(compactWire.compactShell).toBe(true);
    expect(Array.isArray(compactWire.ids)).toBe(true);
    expect(compactWire.archivedThreads).toBeUndefined();
    expect(compactJson.length).toBeLessThanOrEqual(plainJson.length * 0.35);

    const decoded = decodeHttp(compactWire);
    expect(decoded).toEqual(snapshot);
    expect(decodeHttp(compactWire)).toEqual(snapshot);

    const plainParsed = JSON.parse(plainJson) as Record<string, unknown>;
    expect(plainParsed.compactShell).toBeUndefined();
    expect(plainParsed.ids).toBeUndefined();
    expect(decodeHttp(plainParsed)).toEqual(snapshot);
  });

  it("round-trips shell stream items and keeps thread.patched sparse without array defaults", () => {
    const thread = makeFullThreadShell("thread:stream-1", {
      itemCount: 4,
      visibleItemCount: 4,
      updatedAt: t1,
    });
    const project = makeProjectShell(projectA);

    const streamSnapshot = {
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: 12,
        projects: [project],
        threads: [
          thread,
          makeFullThreadShell("thread:stream-2", {
            lineage: {
              parentThreadId: thread.id,
              rootThreadId: thread.id,
              relationshipToParent: "peer",
            },
          }),
        ],
        archivedThreads: [],
      },
    } as const satisfies OrchestrationV2ShellStreamItem;
    const encodedSnapshot = JSON.parse(
      JSON.stringify(encodeStreamItem({ ...streamSnapshot, compactShell: true, idTable: true })),
    );
    expect(JSON.stringify(encodedSnapshot)).toContain('"relationshipToParent":"subagent"');
    expect(decodeStreamItem(encodedSnapshot)).toEqual(streamSnapshot);

    const threadUpdated = {
      kind: "thread.updated",
      sequence: 13,
      location: "active",
      thread,
    } as const satisfies OrchestrationV2ShellStreamItem;
    const plainUpdated = JSON.stringify(encodeStreamItem(threadUpdated));
    const compactUpdated = JSON.parse(
      JSON.stringify(encodeStreamItem({ ...threadUpdated, compactShell: true })),
    );
    expect(JSON.stringify(compactUpdated).length).toBeLessThan(plainUpdated.length * 0.45);
    expect(decodeStreamItem(compactUpdated)).toEqual(threadUpdated);

    const projectUpdated = {
      kind: "project.updated",
      sequence: 14,
      project,
    } as const satisfies OrchestrationV2ShellStreamItem;
    const compactProject = JSON.parse(
      JSON.stringify(encodeStreamItem({ ...projectUpdated, compactShell: true })),
    );
    expect(decodeStreamItem(compactProject)).toEqual(projectUpdated);

    const cursor = {
      kind: "cursor",
      sequence: 15,
    } as const satisfies OrchestrationV2ShellStreamItem;
    const cursorWire = JSON.parse(JSON.stringify(encodeStreamItem(cursor)));
    expect(JSON.stringify(cursorWire).length).toBeLessThan(50);
    expect(decodeStreamItem(cursorWire)).toEqual(cursor);

    const patched = {
      kind: "thread.patched",
      sequence: 16,
      location: "active",
      threadId: thread.id,
      patch: {
        itemCount: 5,
        visibleItemCount: 5,
        updatedAt: t1,
      },
    } as const satisfies OrchestrationV2ShellStreamItem;
    const patchedWire = JSON.parse(JSON.stringify(encodeStreamItem(patched)));
    const decodedPatched = decodeStreamItem(patchedWire);
    expect(decodedPatched).toEqual(patched);
    if (decodedPatched.kind === "thread.patched") {
      expect("pendingBackgroundTasks" in decodedPatched.patch).toBe(false);
      expect("providerInstanceHistory" in decodedPatched.patch).toBe(false);
    }

    const decodedDirectPatch = decodePatch({ title: "Renamed" });
    expect(decodedDirectPatch).toEqual({ title: "Renamed" });
    expect("pendingBackgroundTasks" in decodedDirectPatch).toBe(false);
    expect("providerInstanceHistory" in decodedDirectPatch).toBe(false);
  });

  it("round-trips archived snapshots, thread families, and older settled pages including empty arrays", () => {
    const thread = makeFullThreadShell("thread:other");
    const archived = {
      schemaVersion: 1,
      snapshotSequence: 9,
      projects: [makeProjectShell(projectA)],
      threads: [thread],
    };
    expect(
      decodeArchived(
        JSON.parse(
          JSON.stringify(encodeArchived({ ...archived, compactShell: true, idTable: true })),
        ),
      ),
    ).toEqual(archived);
    const emptyArchived = { schemaVersion: 1, snapshotSequence: 9, projects: [], threads: [] };
    const emptyArchivedWire = JSON.parse(
      JSON.stringify(encodeArchived({ ...emptyArchived, compactShell: true, idTable: true })),
    ) as Record<string, unknown>;
    expect(emptyArchivedWire.projects).toBeUndefined();
    expect(emptyArchivedWire.threads).toBeUndefined();
    expect(decodeArchived(emptyArchivedWire)).toEqual(emptyArchived);

    const family = { snapshotSequence: 9, threads: [thread, makeFullThreadShell("thread:child")] };
    expect(
      decodeFamily(
        JSON.parse(JSON.stringify(encodeFamily({ ...family, compactShell: true, idTable: true }))),
      ),
    ).toEqual(family);
    const emptyFamily = { snapshotSequence: 9, threads: [] };
    expect(
      decodeFamily(
        JSON.parse(JSON.stringify(encodeFamily({ ...emptyFamily, compactShell: true }))),
      ),
    ).toEqual(emptyFamily);

    const olderPage = {
      snapshotSequence: 9,
      threads: [thread],
      counts: [{ projectId: projectA, count: 3 }],
    };
    expect(
      decodeOlderPage(
        JSON.parse(
          JSON.stringify(encodeOlderPage({ ...olderPage, compactShell: true, idTable: true })),
        ),
      ),
    ).toEqual(olderPage);
    const emptyOlderPage = { snapshotSequence: 9, threads: [], counts: [] };
    expect(
      decodeOlderPage(
        JSON.parse(JSON.stringify(encodeOlderPage({ ...emptyOlderPage, compactShell: true }))),
      ),
    ).toEqual(emptyOlderPage);

    expect(decodeArchivedInput({})).toEqual({});
    expect(decodeArchivedInput({ compactShell: true, compactIds: true })).toEqual({
      compactShell: true,
      compactIds: true,
    });
  });

  it("rejects out-of-bounds idTable indices", () => {
    const snapshot: OrchestrationV2ShellHttpSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 1,
      projects: [makeProjectShell(projectA)],
      threads: [makeFullThreadShell("thread:a"), makeFullThreadShell("thread:b")],
      archivedThreads: [],
    };
    const wire = JSON.parse(
      JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })),
    ) as { threads: Array<Record<string, unknown>>; ids: Array<string> };
    wire.threads[0]!.projectId = wire.ids.length + 5;

    expect(() => decodeHttp(wire)).toThrow();
  });

  it("keeps wire policy maps and thread patch fields exhaustive against shell schemas", () => {
    const threadSchemaKeys = Object.keys(OrchestrationV2ThreadShell.fields).toSorted();
    expect(Object.keys(THREAD_SHELL_WIRE_POLICY).toSorted()).toEqual(threadSchemaKeys);
    expect(Object.keys(OrchestrationV2ThreadShellPatch.fields).toSorted()).toEqual(
      threadSchemaKeys.filter((key) => key !== "id"),
    );
    expect(Object.keys(PROJECT_SHELL_WIRE_POLICY).toSorted()).toEqual(
      Object.keys(OrchestrationProjectShell.fields).toSorted(),
    );

    // Expanding a minimal compact wire payload must satisfy the full schemas and re-compact cleanly.
    const minimalWire = {
      schemaVersion: 1,
      snapshotSequence: 1,
      compactShell: true,
      projects: [
        {
          id: projectA,
          title: "Minimal",
          workspaceRoot: "/workspace/minimal",
          createdAt: "2026-10-01T00:00:00.000Z",
        },
      ],
      threads: [
        {
          id: ThreadId.make("thread:minimal"),
          projectId: projectA,
          title: "Minimal thread",
          modelSelection: { instanceId: codexInstance, model: "gpt-5.4-codex" },
          createdAt: "2026-10-01T00:00:00.000Z",
        },
      ],
    };
    const decoded = decodeHttp(minimalWire);
    expect(decoded.projects[0]?.defaultModelSelection).toBeNull();
    expect(decoded.projects[0]?.scripts).toEqual([]);
    expect(decoded.projects[0]?.updatedAt).toBe("2026-10-01T00:00:00.000Z");
    expect(decoded.threads[0]?.providerInstanceId).toBe(codexInstance);
    expect(decoded.threads[0]?.lineage).toEqual({
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread:minimal"),
    });
    const reencoded = JSON.parse(
      JSON.stringify(encodeHttp({ ...decoded, compactShell: true })),
    ) as {
      readonly projects: ReadonlyArray<Record<string, unknown>>;
      readonly threads: ReadonlyArray<Record<string, unknown>>;
    };
    expect(Object.keys(reencoded.projects[0]!).toSorted()).toEqual([
      "createdAt",
      "id",
      "title",
      "workspaceRoot",
    ]);
    expect(Object.keys(reencoded.threads[0]!).toSorted()).toEqual([
      "createdAt",
      "id",
      "modelSelection",
      "projectId",
      "title",
    ]);
  });

  it("preserves optional lineage flags and rejects unknown compactShell versions or non-string ids", () => {
    const sideChatThread = makeFullThreadShell("thread:side-chat", {
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("thread:side-chat"),
        sideChat: true,
      },
    });
    const workflowThread = makeFullThreadShell("thread:workflow-step", {
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("thread:workflow-step"),
        workflowStep: true,
      },
    });
    const snapshot: OrchestrationV2ShellHttpSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 3,
      projects: [makeProjectShell(projectA)],
      threads: [sideChatThread, workflowThread],
      archivedThreads: [],
    };
    const wire = JSON.parse(
      JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })),
    ) as Record<string, unknown>;
    expect(decodeHttp(wire)).toEqual(snapshot);

    // Unsupported future compactShell marker must fail schema decoding rather than silently mis-expanding.
    const futureWire = JSON.parse(
      JSON.stringify(encodeHttp({ ...snapshot, compactShell: true })),
    ) as Record<string, unknown>;
    futureWire.compactShell = 2;
    expect(() => decodeHttp(futureWire)).toThrow();

    // Non-string entries in ids must not resolve into string fields.
    const badIdsWire = JSON.parse(
      JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })),
    ) as { ids: Array<unknown> };
    badIdsWire.ids[0] = 999;
    expect(() => decodeHttp(badIdsWire)).toThrow();
  });

  it("preserves runningSubagentCount (omitted, explicit 0, and > 0) in compact snapshots and sparse patches", () => {
    const omitted = makeFullThreadShell("thread:subagents-omitted");
    const explicitZero = makeFullThreadShell("thread:subagents-zero", {
      runningSubagentCount: 0,
    });
    const active = makeFullThreadShell("thread:subagents-active", {
      runningSubagentCount: 3,
    });
    const snapshot: OrchestrationV2ShellHttpSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 9,
      projects: [makeProjectShell(projectA)],
      threads: [omitted, explicitZero, active],
      archivedThreads: [],
    };

    const wire = JSON.parse(
      JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })),
    ) as { readonly threads: ReadonlyArray<Record<string, unknown>> };
    expect("runningSubagentCount" in wire.threads[0]!).toBe(false);
    expect(wire.threads[1]?.runningSubagentCount).toBe(0);
    expect(wire.threads[2]?.runningSubagentCount).toBe(3);

    const decoded = decodeHttp(wire);
    expect(decoded.threads[0]?.runningSubagentCount).toBeUndefined();
    expect(decoded.threads[1]?.runningSubagentCount).toBe(0);
    expect(decoded.threads[2]?.runningSubagentCount).toBe(3);
    expect(decoded).toEqual(snapshot);

    expect(decodePatch({ runningSubagentCount: 2 })).toEqual({ runningSubagentCount: 2 });
    expect(decodePatch({ runningSubagentCount: 0 })).toEqual({ runningSubagentCount: 0 });

    const patched: OrchestrationV2ShellStreamItem = {
      kind: "thread.patched",
      sequence: 10,
      location: "active",
      threadId: active.id,
      patch: { runningSubagentCount: 0 },
    };
    expect(decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(patched))))).toEqual(
      patched,
    );
    const syncMarker: OrchestrationV2ShellStreamItem = {
      kind: "synchronized",
      throughSequence: 12,
    };
    expect(decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(syncMarker))))).toEqual(
      syncMarker,
    );
  });

  it("preserves pullRequests (omitted, explicit [], and non-empty) across compact round-trips", () => {
    const { pullRequests: _omitted, ...omitted } = makeFullThreadShell("thread:prs-omitted");
    const empty = makeFullThreadShell("thread:prs-empty", { pullRequests: [] });
    const linked = makeFullThreadShell("thread:prs-linked", {
      pullRequests: [
        {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 48467,
          url: "https://github.com/pingdotgg/t3code/pull/48467",
          source: "agent",
          linkedAt: "2026-10-02T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    });
    const snapshot: OrchestrationV2ShellHttpSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 11,
      projects: [makeProjectShell(projectA)],
      threads: [omitted, empty, linked],
      archivedThreads: [],
    };

    const plainWire = JSON.parse(JSON.stringify(encodeHttp(snapshot))) as Record<string, unknown>;
    const compactWire = JSON.parse(
      JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })),
    ) as { readonly threads: ReadonlyArray<Record<string, unknown>> };

    expect("pullRequests" in compactWire.threads[0]!).toBe(false);
    expect(compactWire.threads[1]?.pullRequests).toEqual([]);
    expect(compactWire.threads[2]?.pullRequests).toHaveLength(1);

    const decodedPlain = decodeHttp(plainWire);
    const decodedCompact = decodeHttp(compactWire);
    expect(decodedCompact.threads[0]?.pullRequests).toBeUndefined();
    expect("pullRequests" in decodedCompact.threads[0]!).toBe(false);
    expect(decodedCompact.threads[1]?.pullRequests).toEqual([]);
    expect(decodedCompact.threads[2]?.pullRequests).toEqual(linked.pullRequests);
    expect(decodedCompact).toEqual(decodedPlain);
    expect(decodedCompact).toEqual(snapshot);

    const updatedOmitted: OrchestrationV2ShellStreamItem = {
      kind: "thread.updated",
      sequence: 12,
      location: "active",
      thread: omitted,
    };
    const decodedUpdated = decodeStreamItem(
      JSON.parse(JSON.stringify(encodeStreamItem({ ...updatedOmitted, compactShell: true }))),
    );
    expect(decodedUpdated).toEqual(updatedOmitted);
    if (decodedUpdated.kind === "thread.updated") {
      expect(decodedUpdated.thread.pullRequests).toBeUndefined();
    }
  });

  it("encodes peer lineage compatibly on thread snapshots and preserves teamMode/teamMaxTurns", () => {
    const parentId = ThreadId.make("thread:turns-room");
    const peerId = ThreadId.make("thread:turns-peer");
    const encodeProjection = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadProjection));
    const decodeProjection = Schema.decodeUnknownSync(
      Schema.toCodecJson(OrchestrationV2ThreadProjection),
    );
    const peerProjection: OrchestrationV2ThreadProjection = {
      thread: {
        id: peerId,
        projectId: projectA,
        title: "Peer",
        providerInstanceId: codexInstance,
        modelSelection: { instanceId: codexInstance, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "peer",
          rootThreadId: parentId,
        },
        forkedFrom: null,
        activeProviderThreadId: null,
        pullRequests: [],
        createdBy: "agent",
        creationSource: "server",
        createdAt: t0,
        updatedAt: t1,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [],
      updatedAt: t1,
    };
    const wire = JSON.parse(JSON.stringify(encodeProjection(peerProjection))) as {
      readonly thread: { readonly lineage: Record<string, unknown> };
    };
    expect(wire.thread.lineage.relationshipToParent).toBe("subagent");
    expect(wire.thread.lineage.teamPeer).toBe(true);
    expect(decodeProjection(wire).thread.lineage.relationshipToParent).toBe("peer");

    for (const type of ["thread.created", "thread.metadata-updated"] as const) {
      const event = {
        id: EventId.make("peer-event"),
        threadId: peerId,
        occurredAt: t1,
        type,
        payload: peerProjection.thread,
      };
      const encoded = encodeThreadEvent({ kind: "event", sequence: 1, event });
      expect(encoded).toMatchObject({
        event: { payload: { lineage: { relationshipToParent: "subagent", teamPeer: true } } },
      });
      expect(decodeThreadEvent(encoded)).toMatchObject({
        event: { payload: { lineage: { relationshipToParent: "peer" } } },
      });
      expect(encodeStoredEvent(event)).toMatchObject({
        payload: { lineage: { relationshipToParent: "peer" } },
      });
    }

    const turnsRoom = makeFullThreadShell(parentId, {
      teamMembers: [
        { instanceId: codexInstance, model: "gpt-5.4" },
        { instanceId: claudeInstance, model: "claude-opus-4-6" },
      ],
      teamMode: "turns",
      teamMaxTurns: 6,
      teamDriverMinutes: 5,
    });
    const decodedRoom = decodeHttp(
      JSON.parse(
        JSON.stringify(
          encodeHttp({
            schemaVersion: 1,
            snapshotSequence: 13,
            projects: [makeProjectShell(projectA)],
            threads: [turnsRoom],
            archivedThreads: [],
            compactShell: true,
          }),
        ),
      ),
    );
    expect(decodedRoom.threads[0]?.teamMode).toBe("turns");
    expect(decodedRoom.threads[0]?.teamDriverMinutes).toBe(5);
    expect(decodedRoom.threads[0]?.teamMaxTurns).toBe(6);
  });
});
