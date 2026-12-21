import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationProjectShell,
  OrchestrationV2ShellHttpSnapshot,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { project, thread } from "../fixtures/ServerData.ts";
import type { ServerContext } from "./Context.ts";

/** The sidebar's shell: the server's projects and threads. */
export interface ShellOptions {
  /** `proj-1` unless set. */
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  /** `thread-1` in `proj-1` unless set (see `fixtures/ServerData.ts`). */
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
}

const encodeHttpShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));

/**
 * The shell as the server serves it. The page loads it over HTTP, then resumes the socket's stream
 * from that sequence; every change streams to open subscriptions. A row starts as the story wrote
 * it; once the server changes the thread, its row is the one `Threads` derives from the projection.
 */
export const install = (ctx: ServerContext, options: ShellOptions = {}) => {
  let snapshot: OrchestrationV2ShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: options.projects ?? [project({ id: "proj-1" })],
    threads: options.threads ?? [thread({ id: "thread-1", projectId: "proj-1" })],
    archivedThreads: [],
  };
  const loads = ctx.route("/api/orchestration/shell", () =>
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
  const next = () => {
    snapshot = { ...snapshot, snapshotSequence: snapshot.snapshotSequence + 1 };
    return snapshot.snapshotSequence;
  };
  const find = (threadId: string) =>
    snapshot.threads.find((candidate) => candidate.id === threadId);

  return {
    loads,
    subscriptions: stream.payloads,
    /** The shell as the server holds it now. */
    current: () => snapshot,
    /** An active thread as the server holds it. */
    thread: find,
    /**
     * Replaces a thread's row where it is (or adds it last) and streams the change. An archived
     * row leaves the active list for the archive, as apps/server's shell stream removes it.
     */
    setRow: (changed: OrchestrationV2ThreadShell) => {
      const others = (rows: ReadonlyArray<OrchestrationV2ThreadShell>) =>
        rows.filter((existing) => existing.id !== changed.id);
      if (changed.archivedAt !== null) {
        snapshot = {
          ...snapshot,
          threads: others(snapshot.threads),
          archivedThreads: [...others(snapshot.archivedThreads), changed],
        };
        stream.push([
          { kind: "thread.removed", sequence: next(), location: "active", threadId: changed.id },
        ]);
        return;
      }
      const known = find(changed.id) !== undefined;
      snapshot = {
        ...snapshot,
        threads: known
          ? snapshot.threads.map((existing) => (existing.id === changed.id ? changed : existing))
          : [...snapshot.threads, changed],
        archivedThreads: others(snapshot.archivedThreads),
      };
      stream.push([
        { kind: "thread.updated", sequence: next(), location: "active", thread: changed },
      ]);
    },
    /** Replaces a project where it is and streams the change. */
    setProject: (changed: OrchestrationProjectShell) => {
      snapshot = {
        ...snapshot,
        projects: snapshot.projects.map((existing) =>
          existing.id === changed.id ? changed : existing,
        ),
      };
      stream.push([{ kind: "project.updated", sequence: next(), project: changed }]);
    },
    /** Removes a thread's row and streams its removal. */
    removeRow: (threadId: string) => {
      const removed = find(threadId);
      if (removed === undefined) return;
      snapshot = {
        ...snapshot,
        threads: snapshot.threads.filter((candidate) => candidate.id !== threadId),
      };
      stream.push([
        { kind: "thread.removed", sequence: next(), location: "active", threadId: removed.id },
      ]);
    },
  };
};

export type FakeShell = ReturnType<typeof install>;
