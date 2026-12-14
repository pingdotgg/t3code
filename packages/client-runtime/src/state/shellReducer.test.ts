import { describe, expect, it } from "@effect/vitest";
import {
  OrchestrationShellHttpSnapshot,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  fixtureNow,
  fixtureProject,
  fixtureShellSnapshot,
  fixtureThreadShell,
} from "./orchestrationTestFixtures.ts";
import {
  decodeShellSnapshotDeferringPullRequests,
  type DeferredShellSnapshot,
} from "./shellPullRequests.ts";
import {
  applyShellStreamEvent,
  applyShellStreamEvents,
  applyShellStreamEventsWithStatus,
  applyShellStreamThreadPatch,
  type ShellStreamEvent,
  mergeShellSnapshotProjects,
  reuseUnchangedThreadShells,
} from "./shellReducer.ts";

const repositoryIdentity = {
  canonicalKey: "github.com/example/repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/repo.git",
  },
};

describe("applyShellStreamEvent", () => {
  it("ignores stale project updates without mutating the snapshot", () => {
    const snapshotWithProject = {
      ...fixtureShellSnapshot,
      snapshotSequence: 4,
      projects: [fixtureProject],
    };

    for (const sequence of [3, 4]) {
      const next = applyShellStreamEvent(snapshotWithProject, {
        kind: "project.updated",
        sequence,
        project: { ...fixtureProject, title: "Stale Title" },
      });

      expect(next).toBe(snapshotWithProject);
      expect(next.snapshotSequence).toBe(4);
      expect(next.projects[0]?.title).toBe(fixtureProject.title);
    }
  });

  it("keeps prior repositoryIdentity when a delta arrives with null identity", () => {
    const withIdentity = applyShellStreamEvent(fixtureShellSnapshot, {
      kind: "project.updated",
      sequence: 1,
      project: { ...fixtureProject, repositoryIdentity },
    });
    expect(withIdentity.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);

    const withoutIdentity = applyShellStreamEvent(withIdentity, {
      kind: "project.updated",
      sequence: 2,
      project: { ...fixtureProject, title: "Still same root", repositoryIdentity: null },
    });
    expect(withoutIdentity.projects[0]?.title).toBe("Still same root");
    expect(withoutIdentity.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
  });

  it("authoritative lower-sequence reset replaces client-ahead structural state", () => {
    const unchanged = {
      ...fixtureProject,
      id: ProjectId.make("project-unchanged"),
      repositoryIdentity,
    };
    const previous = {
      ...fixtureShellSnapshot,
      snapshotSequence: 9,
      projects: [{ ...fixtureProject, title: "Client ahead", repositoryIdentity }, unchanged],
      threads: [{ ...fixtureThreadShell, title: "Local-only thread" }],
    };
    const next = mergeShellSnapshotProjects(previous, {
      ...fixtureShellSnapshot,
      snapshotSequence: 3,
      projects: [
        { ...fixtureProject, title: "Server reset", repositoryIdentity: null },
        { ...unchanged, scripts: [...unchanged.scripts] },
      ],
      threads: [{ ...fixtureThreadShell, title: "Server thread" }],
    });

    expect(next.snapshotSequence).toBe(3);
    expect(next.projects[0]?.title).toBe("Server reset");
    expect(next.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
    expect(next.projects[1]).toBe(unchanged);
    expect(
      mergeShellSnapshotProjects(next, { ...fixtureShellSnapshot, projects: [...next.projects] })
        .projects,
    ).toBe(next.projects);
    expect(next.threads[0]?.title).toBe("Server thread");
  });

  it("takes identity from a lower-sequence enrichment without reverting live thread state", () => {
    const previous = {
      ...fixtureShellSnapshot,
      snapshotSequence: 5,
      projects: [{ ...fixtureProject, repositoryIdentity: null }],
      threads: [{ ...fixtureThreadShell, title: "Newest title" }],
    };
    const next = mergeShellSnapshotProjects(
      previous,
      {
        ...fixtureShellSnapshot,
        snapshotSequence: 4,
        projects: [{ ...fixtureProject, repositoryIdentity }],
        threads: [{ ...fixtureThreadShell, title: "Stale title" }],
      },
      { resolvedRepositoryIdentityRoots: [fixtureProject.workspaceRoot] },
    );

    expect(next.snapshotSequence).toBe(5);
    expect(next.threads[0]?.title).toBe("Newest title");
    expect(next.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
  });
});

describe("reuseUnchangedThreadShells", () => {
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "pingdotgg/t3code",
    number: 3,
    url: "https://github.com/pingdotgg/t3code/pull/3",
    source: "agent",
    linkedAt: "2026-06-20T00:00:00.000Z",
    snapshot: null,
    stack: null,
  };
  const linked = { ...fixtureThreadShell, pullRequests: [link] };
  const other = { ...fixtureThreadShell, id: ThreadId.make("thread-other"), title: "Other" };

  it("keeps the previous object for an unchanged row, even without its deferred links", () => {
    const previous = { ...fixtureShellSnapshot, threads: [linked, other] };
    const { pullRequests: _links, ...withoutLinks } = linked;
    const next = reuseUnchangedThreadShells(previous, {
      ...fixtureShellSnapshot,
      snapshotSequence: 5,
      threads: [withoutLinks, { ...other, title: "Renamed" }],
    });
    expect(next.snapshotSequence).toBe(5);
    expect(next.threads[0]).toBe(linked);
    expect(next.threads[1]).not.toBe(other);
    expect(next.threads[1]?.title).toBe("Renamed");
  });
});

describe("applyShellStreamEvents", () => {
  const row = (id: string) => ({ ...fixtureThreadShell, id: ThreadId.make(id) });
  const a = row("a");
  const b = row("b");
  const unchanged = row("unchanged");
  const archived = row("archived");
  const oldArchive = row("old-archive");
  const added = row("new");
  const update = (
    sequence: number,
    thread: typeof fixtureThreadShell,
    location: "active" | "archive" = "active",
  ): ShellStreamEvent => ({ kind: "thread.updated", sequence, location, thread });
  const remove = (sequence: number, thread: typeof fixtureThreadShell): ShellStreamEvent => ({
    kind: "thread.removed",
    sequence,
    location: "active",
    threadId: thread.id,
  });

  it("matches sequential mixed deltas, including remove/reinsert order and stale events", () => {
    const otherProject = { ...fixtureProject, id: ProjectId.make("other-project") };
    const seed = {
      ...fixtureShellSnapshot,
      snapshotSequence: 4,
      projects: [{ ...fixtureProject, repositoryIdentity }, otherProject],
      threads: [a, b, unchanged],
      archivedThreads: [archived, oldArchive],
    };
    const events: Array<ShellStreamEvent> = [
      update(5, { ...b, title: "Renamed" }),
      remove(5, a),
      remove(6, a),
      update(7, a),
      update(8, b, "archive"),
      update(9, archived),
      update(10, oldArchive, "archive"),
      update(11, added),
      remove(12, { ...a, id: ThreadId.make("missing") }),
      remove(11, added),
      remove(13, added),
      update(14, added),
      update(15, { ...archived }),
      { kind: "project.updated", sequence: 16, project: { ...fixtureProject, title: "Updated" } },
      {
        kind: "project.updated",
        sequence: 17,
        project: { ...fixtureProject, workspaceRoot: "/moved" },
      },
      { kind: "project.removed", sequence: 18, projectId: fixtureProject.id },
      { kind: "project.updated", sequence: 19, project: fixtureProject },
    ];
    const sequential = events.reduce(applyShellStreamEvent, seed);
    const next = applyShellStreamEvents(seed, events);
    expect(next).toEqual(sequential);
    expect(next.threads.map((row) => row.id)).toEqual([unchanged.id, a.id, archived.id, added.id]);
    expect(next.threads[0]).toBe(unchanged);
    expect(next.threads[2]).toBe(archived);
    expect(next.projects[0]).toBe(otherProject);
    expect(next.archivedThreads).toEqual([]);
    expect(seed.threads).toEqual([a, b, unchanged]);
    expect(seed.archivedThreads).toEqual([archived, oldArchive]);
    // Identity retention must use the latest project in this batch.
    expect(applyShellStreamEvents(seed, events.slice(0, 14)).projects[0]?.repositoryIdentity).toBe(
      repositoryIdentity,
    );
    expect(
      applyShellStreamEvents(seed, events.slice(0, 15)).projects[0]?.repositoryIdentity,
    ).toBeNull();
  });

  it("keeps collection identities for equal rows and rejects stale deltas without indexing", () => {
    const seed = { ...fixtureShellSnapshot, threads: [a, b], snapshotSequence: 4 };
    const next = applyShellStreamEvents(seed, [update(5, { ...a }), update(6, { ...b })]);
    expect(next).toEqual(
      [update(5, { ...a }), update(6, { ...b })].reduce(applyShellStreamEvent, seed),
    );
    expect(next.threads).toBe(seed.threads);
    expect(next.projects).toBe(seed.projects);
    expect(next.archivedThreads).toBe(seed.archivedThreads);
    expect(next.snapshotSequence).toBe(6);
    expect(applyShellStreamEvents(seed, [remove(3, a), update(4, b)])).toBe(seed);
    expect(applyShellStreamEvents(seed, [])).toBe(seed);
  });

  it("handles cursor heartbeats and sparse thread.patched deltas preserving untouched fields", () => {
    const later = DateTime.makeUnsafe(DateTime.toEpochMillis(fixtureNow) + 5_000);
    const tracked = {
      ...a,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [ProviderInstanceId.make("codex")],
    };
    const seed = {
      ...fixtureShellSnapshot,
      snapshotSequence: 4,
      threads: [tracked, b],
      archivedThreads: [archived],
    };

    const afterCursor = applyShellStreamEvent(seed, { kind: "cursor", sequence: 5 });
    expect(afterCursor.snapshotSequence).toBe(5);
    expect(afterCursor.threads).toBe(seed.threads);
    expect(afterCursor.projects).toBe(seed.projects);
    expect(afterCursor.archivedThreads).toBe(seed.archivedThreads);
    expect(applyShellStreamEvent(afterCursor, { kind: "cursor", sequence: 5 })).toBe(afterCursor);

    const noopPatched = applyShellStreamThreadPatch(tracked, {
      title: tracked.title,
      itemCount: tracked.itemCount,
    });
    expect(noopPatched).toBe(tracked);

    const withSubagents = applyShellStreamThreadPatch(tracked, { runningSubagentCount: 2 });
    expect(withSubagents.runningSubagentCount).toBe(2);
    expect(applyShellStreamThreadPatch(withSubagents, { runningSubagentCount: 2 })).toBe(
      withSubagents,
    );
    const zeroSubagents = applyShellStreamThreadPatch(withSubagents, { runningSubagentCount: 0 });
    expect(zeroSubagents.runningSubagentCount).toBe(0);

    const mixed: Array<ShellStreamEvent> = [
      { kind: "cursor", sequence: 6 },
      {
        kind: "thread.patched",
        sequence: 7,
        location: "active",
        threadId: tracked.id,
        patch: { itemCount: 3, visibleItemCount: 3, lastVisitedAt: later, updatedAt: later },
      },
      {
        kind: "thread.patched",
        sequence: 8,
        location: "active",
        threadId: tracked.id,
        patch: { itemCount: 3 },
      },
      {
        kind: "thread.patched",
        sequence: 9,
        location: "archive",
        threadId: b.id,
        patch: { archivedAt: later },
      },
    ];
    const batched = applyShellStreamEvents(seed, mixed);
    const sequential = mixed.reduce(applyShellStreamEvent, seed);
    expect(batched).toEqual(sequential);
    expect(batched.snapshotSequence).toBe(9);
    expect(batched.threads).toHaveLength(1);
    expect(batched.threads[0]?.itemCount).toBe(3);
    expect(batched.threads[0]?.visibleItemCount).toBe(3);
    expect(batched.threads[0]?.lastVisitedAt).toEqual(later);
    expect(batched.threads[0]?.providerInstanceHistory).toEqual([ProviderInstanceId.make("codex")]);
  });

  it("flags missing active thread.patched targets without advancing snapshotSequence past them", () => {
    const seed = { ...fixtureShellSnapshot, snapshotSequence: 4, threads: [a] };
    const missingId = ThreadId.make("missing-thread");

    const single = applyShellStreamEventsWithStatus(seed, [
      {
        kind: "thread.patched",
        sequence: 5,
        location: "active",
        threadId: missingId,
        patch: { title: "Ghost" },
      },
    ]);
    expect(single.missingPatchTarget).toBe(true);
    expect(single.snapshot).toBe(seed);

    const stale = applyShellStreamEventsWithStatus(seed, [
      {
        kind: "thread.patched",
        sequence: 4,
        location: "active",
        threadId: missingId,
        patch: { title: "Stale" },
      },
    ]);
    expect(stale.missingPatchTarget).toBe(false);
    expect(stale.snapshot).toBe(seed);

    const multi = applyShellStreamEventsWithStatus(seed, [
      update(5, { ...a, title: "Applied before gap" }),
      {
        kind: "thread.patched",
        sequence: 6,
        location: "active",
        threadId: missingId,
        patch: { title: "Missing" },
      },
      { kind: "cursor", sequence: 7 },
    ]);
    expect(multi.missingPatchTarget).toBe(true);
    expect(multi.snapshot.snapshotSequence).toBe(5);
    expect(multi.snapshot.threads[0]?.title).toBe("Applied before gap");
  });
});

describe("decodeShellSnapshotDeferringPullRequests with compact wire", () => {
  const encodeHttp = Schema.encodeSync(Schema.toCodecJson(OrchestrationShellHttpSnapshot));
  const decodeHttp = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationShellHttpSnapshot));
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "pingdotgg/t3code",
    number: 99,
    url: "https://github.com/pingdotgg/t3code/pull/99",
    source: "agent",
    linkedAt: "2026-06-20T00:00:00.000Z",
    snapshot: null,
    stack: null,
  };

  it.live(
    "preserves absent pullRequests separately from [] so reuseUnchangedThreadShells retains prior links",
    () =>
      Effect.gen(function* () {
        const plainId = ThreadId.make("thread-plain");
        const omittedId = ThreadId.make("thread-omitted");
        const { pullRequests: _omittedLinks, ...omittedThread } = {
          ...fixtureThreadShell,
          id: omittedId,
          lineage: { ...fixtureThreadShell.lineage, rootThreadId: omittedId },
        };
        const snapshot: OrchestrationShellHttpSnapshot = {
          ...fixtureShellSnapshot,
          snapshotSequence: 12,
          threads: [
            { ...fixtureThreadShell, pullRequests: [link] },
            {
              ...fixtureThreadShell,
              id: plainId,
              lineage: { ...fixtureThreadShell.lineage, rootThreadId: plainId },
              pullRequests: [],
            },
            omittedThread,
          ],
        };
        const wire = JSON.parse(
          JSON.stringify(encodeHttp({ ...snapshot, compactShell: true, idTable: true })),
        );

        const decoded: DeferredShellSnapshot =
          yield* decodeShellSnapshotDeferringPullRequests(wire);
        expect(decoded.threads[0]?.id).toBe(fixtureThreadShell.id);
        expect(decoded.threads[0]?.pullRequests).toBeUndefined();
        expect(decoded.threads[1]?.id).toBe(plainId);
        expect(decoded.threads[1]?.pullRequests).toBeUndefined();
        expect(decoded.threads[2]?.id).toBe(omittedId);
        expect(decoded.threads[2]?.pullRequests).toBeUndefined();
        expect(decoded.loadPullRequests).toBeDefined();

        const previousSnapshot = decodeHttp(
          JSON.parse(
            JSON.stringify(
              encodeHttp({
                ...fixtureShellSnapshot,
                snapshotSequence: 11,
                threads: [{ ...fixtureThreadShell, pullRequests: [link] }],
                compactShell: true,
                idTable: true,
              }),
            ),
          ),
        );
        const previousLinked = previousSnapshot.threads[0]!;
        const reusedDeferred = reuseUnchangedThreadShells(previousSnapshot, decoded);
        expect(reusedDeferred.threads[0]).toBe(previousLinked);
        expect(reusedDeferred.threads[0]?.pullRequests).toEqual([link]);

        const filled = yield* decoded.loadPullRequests!;
        expect(filled.get(fixtureThreadShell.id)).toEqual([link]);
        expect(filled.get(plainId)).toEqual([]);
        expect(filled.has(omittedId)).toBe(false);

        const { pullRequests: _stripped, ...withoutPullRequests } = fixtureThreadShell;
        const omittedWire = JSON.parse(
          JSON.stringify(
            encodeHttp({
              ...fixtureShellSnapshot,
              snapshotSequence: 13,
              threads: [withoutPullRequests],
              compactShell: true,
              idTable: true,
            }),
          ),
        );
        const decodedOmitted: DeferredShellSnapshot =
          yield* decodeShellSnapshotDeferringPullRequests(omittedWire);
        expect(decodedOmitted.loadPullRequests).toBeUndefined();
        expect(decodedOmitted.threads[0]?.pullRequests).toBeUndefined();
        const reusedOmitted = reuseUnchangedThreadShells(previousSnapshot, decodedOmitted);
        expect(reusedOmitted.threads[0]).toBe(previousLinked);

        const explicitEmptyWire = JSON.parse(
          JSON.stringify(
            encodeHttp({
              ...fixtureShellSnapshot,
              snapshotSequence: 14,
              threads: [{ ...fixtureThreadShell, pullRequests: [] }],
              compactShell: true,
              idTable: true,
            }),
          ),
        );
        const decodedExplicitEmpty = decodeHttp(explicitEmptyWire);
        expect(decodedExplicitEmpty.threads[0]?.pullRequests).toEqual([]);
        const replacedWithEmpty = reuseUnchangedThreadShells(
          previousSnapshot,
          decodedExplicitEmpty,
        );
        expect(replacedWithEmpty.threads[0]).not.toBe(previousLinked);
        expect(replacedWithEmpty.threads[0]?.pullRequests).toEqual([]);
      }),
  );
});
