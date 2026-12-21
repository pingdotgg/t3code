import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationProjectShell,
  OrchestrationV2ShellHttpSnapshot,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { answer, route, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { project, thread } from "../fixtures/ServerData.ts";
import type { ServerContext } from "./Context.ts";

/** The sidebar's shell: the server's projects, and its threads in every state. */
export interface ShellOptions {
  /** `proj-1` unless set. */
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  /**
   * The threads the sidebar lists: working, settled, snoozed, pinned and subagent threads alike
   * (see `fixtures/ServerData.ts`). `thread-1` in `proj-1` unless set.
   */
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** Archived threads, which only the archive reads. None unless set. */
  readonly archived?: ReadonlyArray<OrchestrationV2ThreadShell>;
}

const encodeHttpShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));

/**
 * The shell as the server holds it. The page loads it over HTTP, then resumes the socket's stream
 * from that sequence; every change streams to open subscriptions.
 */
export const install = (ctx: ServerContext, options: ShellOptions = {}) => {
  let snapshot: OrchestrationV2ShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: options.projects ?? [project({ id: "proj-1" })],
    threads: options.threads ?? [thread({ id: "thread-1", projectId: "proj-1" })],
    archivedThreads: [],
  };
  let archived = options.archived ?? [];
  const loads = route(ctx.host, "/api/orchestration/shell", () =>
    Effect.sync(() => Response.json(encodeHttpShell(snapshot))),
  );
  const stream = subscription(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.subscribeShell,
    ({ afterSequence }): ReadonlyArray<OrchestrationV2ShellStreamItem> =>
      afterSequence === snapshot.snapshotSequence
        ? [{ kind: "synchronized" }]
        : [{ kind: "snapshot", snapshot }, { kind: "synchronized" }],
  );
  const archiveReads = answer(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
    () => ({
      schemaVersion: 1,
      snapshotSequence: snapshot.snapshotSequence,
      projects: snapshot.projects.filter((candidate) =>
        archived.some((archivedThread) => archivedThread.projectId === candidate.id),
      ),
      threads: archived,
    }),
  );
  answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.getThreadTitles, ({ threadIds }) =>
    Object.fromEntries(
      [...snapshot.threads, ...archived]
        .filter((candidate) => threadIds.includes(candidate.id))
        .map((candidate) => [candidate.id, candidate.title]),
    ),
  );
  answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.getThreadFamily, ({ threadId }) => {
    const root = snapshot.threads.find((candidate) => candidate.id === threadId)?.lineage
      .rootThreadId;
    return {
      snapshotSequence: snapshot.snapshotSequence,
      threads:
        root === undefined
          ? []
          : snapshot.threads.filter((candidate) => candidate.lineage.rootThreadId === root),
    };
  });
  // Every settled thread is in the shell, so none are older than it.
  answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads, () => ({
    snapshotSequence: snapshot.snapshotSequence,
    threads: [],
    counts: [],
  }));
  // Titles match in the client's own shell; the server finds no messages.
  const searches = answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.searchThreads, () => ({
    matches: [],
  }));

  const next = () => {
    snapshot = { ...snapshot, snapshotSequence: snapshot.snapshotSequence + 1 };
    return snapshot.snapshotSequence;
  };
  const find = (threadId: string) =>
    snapshot.threads.find((candidate) => candidate.id === threadId) ??
    archived.find((candidate) => candidate.id === threadId);

  return {
    loads,
    subscriptions: stream.payloads,
    archiveReads,
    searches,
    /** The shell as the server holds it now. */
    current: () => ({ ...snapshot, archived }),
    /** A thread, active or archived, as the server holds it. */
    thread: find,
    /** Replaces an active thread (or adds it) and streams the change. */
    updateThread: (changed: OrchestrationV2ThreadShell) => {
      snapshot = {
        ...snapshot,
        threads: [...snapshot.threads.filter((existing) => existing.id !== changed.id), changed],
      };
      stream.push({
        kind: "thread.updated",
        sequence: next(),
        location: "active",
        thread: changed,
      });
    },
    /** Moves an active thread to the archive, stamped `archivedAt`, and streams the move. */
    archiveThread: (threadId: string, archivedAt: OrchestrationV2ThreadShell["archivedAt"]) => {
      const active = snapshot.threads.find((candidate) => candidate.id === threadId);
      if (active === undefined) return;
      const moved = { ...active, archivedAt };
      snapshot = {
        ...snapshot,
        threads: snapshot.threads.filter((candidate) => candidate.id !== threadId),
      };
      archived = [...archived, moved];
      stream.push(
        { kind: "thread.removed", sequence: next(), location: "active", threadId: active.id },
        { kind: "thread.updated", sequence: next(), location: "archive", thread: moved },
      );
    },
    /** Brings an archived thread back to the active shell. */
    unarchiveThread: (threadId: string) => {
      const held = archived.find((candidate) => candidate.id === threadId);
      if (held === undefined) return;
      const restored = { ...held, archivedAt: null };
      archived = archived.filter((candidate) => candidate.id !== threadId);
      snapshot = { ...snapshot, threads: [...snapshot.threads, restored] };
      stream.push(
        { kind: "thread.removed", sequence: next(), location: "archive", threadId: held.id },
        { kind: "thread.updated", sequence: next(), location: "active", thread: restored },
      );
    },
    /** Deletes a thread wherever it is. */
    removeThread: (threadId: string) => {
      const removed = find(threadId);
      if (removed === undefined) return;
      const location = removed.archivedAt === null ? ("active" as const) : ("archive" as const);
      snapshot = {
        ...snapshot,
        threads: snapshot.threads.filter((candidate) => candidate.id !== threadId),
      };
      archived = archived.filter((candidate) => candidate.id !== threadId);
      stream.push({ kind: "thread.removed", sequence: next(), location, threadId: removed.id });
    },
  };
};

export type FakeShell = ReturnType<typeof install>;
