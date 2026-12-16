import { RunId, ThreadId } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";

import type { HostRef } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Thread } = Story;

/** Snapshots come over the socket, so no thread opens over HTTP. */
const socketSnapshotConfig = {
  threadResumeCompletionMarker: true,
  threadSnapshotPagination: true,
} as const;

/** Serves a snapshot to a new subscription and only the sync marker to a resumed one. */
const openThreads = (box: HostRef, textFor: (threadId: ThreadId) => string) =>
  Thread.open(box, {
    initialItems: (input) =>
      input.afterSequence === undefined
        ? [
            Thread.snapshot(
              7,
              Thread.projection({
                threadId: input.threadId,
                turnItems: [
                  Thread.turnMessage(
                    `item-${input.threadId}`,
                    `message-${input.threadId}`,
                    RunId.make("run-1"),
                    1,
                    textFor(input.threadId),
                    input.threadId,
                  ).item,
                ],
              }),
            ),
            Thread.synced(),
          ]
        : [Thread.synced()],
  });

/**
 * Mounts a thread until it is live. A thread still warm in memory reopens without reading the
 * device's thread cache, so `threadLoads` counts the mounts that found no retained snapshot.
 */
const mount = (box: HostRef, id: string, threadLoads: number) => [
  Thread.mount(box, ThreadId.make(id)),
  Thread.acceptSub(box, { as: id }),
  Thread.await(box, ThreadId.make(id), { status: "live" }),
  Thread.expectHost(box, { threadLoads }),
];

const unmount = (box: HostRef, id: string) => [
  Thread.unmount(box, ThreadId.make(id)),
  Thread.awaitSubClosed(box, id),
];

describe("Spec: Idle Thread Snapshot Retention", () => {
  it.effect(
    "retains only the 12 most recently closed threads and protects a remounted thread",
    () => {
      const box = Thread.box("env-thread-retention-count", { serverConfig: socketSnapshotConfig });
      const idle = Array.from({ length: 13 }, (_, index) => `idle-${index}`);

      return Story.make({ name: "thread-retention-count", hosts: [box] })(
        openThreads(box, () => "Hello"),
        ...mount(box, "active", 1),
        ...unmount(box, "active"),
        ...mount(box, "active", 1),
        ...idle.flatMap((id, index) => [...mount(box, id, index + 2), ...unmount(box, id)]),
        // Socket closure resumes inside the atom's teardown, before the last unmount finishes.
        Thread.flushMicrotasks(),
        ...mount(box, "idle-1", 14),
        ...unmount(box, "active"),
        ...mount(box, "active", 14),
        ...mount(box, "idle-12", 14),
        ...mount(box, "idle-0", 15),
      );
    },
  );

  it.effect(
    "evicts by aggregate bytes and drops an oversized snapshot without displacing a warm one",
    () => {
      const box = Thread.box("env-thread-retention-bytes", { serverConfig: socketSnapshotConfig });
      // About 12 MiB retained each: the text counts in its turn item and in its visible row.
      const large = "x".repeat(3 * 1024 * 1024);

      return Story.make({ name: "thread-retention-bytes", hosts: [box] })(
        openThreads(box, (threadId) => (threadId === "oversized" ? large + large : large)),
        ...mount(box, "older", 1),
        ...unmount(box, "older"),
        ...mount(box, "newer", 2),
        ...unmount(box, "newer"),
        ...mount(box, "oversized", 3),
        ...unmount(box, "oversized"),
        Thread.flushMicrotasks(),
        ...mount(box, "newer", 3),
        ...mount(box, "oversized", 4),
        ...mount(box, "older", 5),
      );
    },
  );
});
