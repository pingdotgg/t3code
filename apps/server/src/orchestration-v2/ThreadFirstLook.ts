import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { estimateSerializedBytes } from "./LiveStreamBudget.ts";
import type { ThreadManagementServiceShape } from "./ThreadManagementService.ts";
import { buildBoundedThreadProjection } from "./threadHistoryPaging.ts";
import { boundedSnapshotResponseFields } from "./ThreadStream.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";

const FIRST_LOOKS_BUILD_MS = 1_500;

/** The looks arrive beside the first full page, so together they must stay small. */
const MAX_FIRST_LOOKS_BYTES = 256 * 1024;

/** About two phone screens. The newest row always fits, however long it is. */
const FIRST_LOOK_POLICY = {
  maxUserTurns: 4,
  maxItems: 12,
  maxEncodedBytes: 32 * 1024,
  trimUnmatchedTurn: true,
} as const;

/** The thread's bounded snapshot with a small window: what its full page ends with. */
const buildThreadFirstLook = Effect.fn("ThreadFirstLook.build")(function* (
  threadManagement: Pick<ThreadManagementServiceShape, "getThreadSnapshotWindow">,
  threadId: ThreadId,
) {
  const window = yield* threadManagement.getThreadSnapshotWindow(threadId, {
    rowLimit: FIRST_LOOK_POLICY.maxItems + 2,
    userTurnLimit: FIRST_LOOK_POLICY.maxUserTurns,
    deferWork: "turn",
    pruneOffWindowMessages: true,
  });
  return {
    snapshotSequence: window.snapshotSequence,
    ...boundedSnapshotResponseFields({
      bounded: buildBoundedThreadProjection({
        projection: projectThreadProjectionForWire(window.projection),
        snapshotSequence: window.snapshotSequence,
        policy: FIRST_LOOK_POLICY,
        pruneOffWindowMessages: true,
      }),
      compactTurnItems: true,
      dedupeBodies: true,
      compactIds: true,
      compactItemBodies: true,
    }),
  };
});

/**
 * One at a time, so building them never holds the event loop for more than one thread. A busy
 * server answers with the ones it built in time; the rest load their full pages as usual.
 */
export const loadThreadFirstLooks = Effect.fn("ThreadFirstLook.load")(function* (
  threadManagement: Pick<ThreadManagementServiceShape, "getThreadSnapshotWindow">,
  threadIds: ReadonlyArray<ThreadId>,
) {
  const looks: Array<Effect.Success<ReturnType<typeof buildThreadFirstLook>>> = [];
  let bytes = 0;
  const startedAt = yield* Clock.currentTimeMillis;
  for (const threadId of threadIds) {
    if ((yield* Clock.currentTimeMillis) - startedAt > FIRST_LOOKS_BUILD_MS) break;
    // A missing or unreadable thread costs its own look only.
    const look = yield* buildThreadFirstLook(threadManagement, threadId).pipe(
      Effect.catch((cause) =>
        Effect.logDebug("Left out a thread's first look.").pipe(
          Effect.annotateLogs({ threadId, cause }),
          Effect.as(null),
        ),
      ),
    );
    if (look === null) continue;
    // One huge thread must not hold back the others.
    const size = estimateSerializedBytes(look);
    if (bytes + size > MAX_FIRST_LOOKS_BYTES) continue;
    bytes += size;
    looks.push(look);
  }
  return looks;
});
