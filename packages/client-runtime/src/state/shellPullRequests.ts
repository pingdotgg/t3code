import {
  type OrchestrationV2ShellSnapshot,
  type ThreadId,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { lazyLoad } from "../lazyLoad.ts";

export interface DeferredShellSnapshot extends OrchestrationV2ShellSnapshot {
  readonly loadPullRequests?: Effect.Effect<
    ReadonlyMap<ThreadId, ReadonlyArray<ThreadPullRequestLink>>
  >;
}

// A zero sleep is a microtask yield, which on React Native runs before the next frame.
// A 1ms sleep takes a host timer, so the rows can render before the deferred decode.
const yieldToHost = Effect.sleep("1 millis");

const makeDecodeThreadLinks = () =>
  Schema.decodeUnknownEffect(
    Schema.UndefinedOr(Schema.toCodecJson(Schema.Array(ThreadPullRequestLink))),
  );
let decodeThreadLinksCodec: ReturnType<typeof makeDecodeThreadLinks> | undefined;
const decodeThreadLinks = (raw: unknown) =>
  (decodeThreadLinksCodec ??= makeDecodeThreadLinks())(raw);
const LINKS_PER_BATCH = 400;
const DECODE_SLICE_NS = 4_000_000n;

/**
 * Removes each parsed thread row's pull request links from `snapshot` in place and returns
 * them in row order, for `deferPullRequests` once the rows are decoded.
 */
function detachPullRequests(snapshot: unknown): ReadonlyArray<unknown> {
  if (!Predicate.isObject(snapshot)) return [];
  const rows: unknown = snapshot.threads;
  if (!Array.isArray(rows)) return [];
  return rows.map((row: unknown) => {
    if (!Predicate.isObject(row)) return undefined;
    const links = row.pullRequests;
    delete row.pullRequests;
    return links;
  });
}

function deferPullRequests<S extends OrchestrationV2ShellSnapshot>(
  snapshot: S,
  rawLinks: ReadonlyArray<unknown>,
): S & Required<Pick<DeferredShellSnapshot, "loadPullRequests">> {
  const threadIds = snapshot.threads.map((thread) => thread.id);
  // Schema decoding runs when called, so each thread's decode is built after a yield.
  const loadPullRequests = Effect.gen(function* () {
    const linksByThreadId = new Map<ThreadId, ReadonlyArray<ThreadPullRequestLink>>();
    let batchSize = LINKS_PER_BATCH;
    let deadline = 0n;
    for (const [index, threadId] of threadIds.entries()) {
      const raw = rawLinks[index];
      if (raw === undefined) continue;
      const size = Array.isArray(raw) ? raw.length : 1;
      if (batchSize + size > LINKS_PER_BATCH || (yield* Clock.monotonicTimeNanos) >= deadline) {
        yield* yieldToHost;
        batchSize = 0;
        deadline = (yield* Clock.monotonicTimeNanos) + DECODE_SLICE_NS;
      }
      batchSize += size;
      const links = yield* decodeThreadLinks(raw).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Discarding unreadable shell pull request links.", {
            threadId,
            cause: String(cause),
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (links !== undefined) linksByThreadId.set(threadId, links);
    }
    return linksByThreadId as ReadonlyMap<ThreadId, ReadonlyArray<ThreadPullRequestLink>>;
  });
  return { ...snapshot, loadPullRequests };
}

// Shell snapshot codecs compile the whole shell schema; build them on the first snapshot.
const shellSnapshotCodecs = lazyLoad(async () => {
  const [{ OrchestrationV2ShellHttpSnapshot }, { StoredOrchestrationShellSnapshot }] =
    await Promise.all([
      import("@t3tools/contracts/orchestrationV2"),
      import("../platform/orchestrationCache.ts"),
    ]);
  return {
    decodeShellSnapshotJson: Schema.decodeUnknownEffect(
      Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
    ),
    decodeJson: Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown)),
    decodeStoredShell: Schema.decodeUnknownEffect(StoredOrchestrationShellSnapshot),
  };
});

export const decodeShellSnapshotDeferringPullRequests = Effect.fnUntraced(function* (
  json: unknown,
) {
  const { decodeShellSnapshotJson } = yield* shellSnapshotCodecs;
  const rawLinks = detachPullRequests(json);
  const { projectIdentities: _projectIdentities, ...snapshot } =
    yield* decodeShellSnapshotJson(json);
  return rawLinks.some((links) => links !== undefined)
    ? deferPullRequests(snapshot, rawLinks)
    : snapshot;
});

export const decodeStoredShellSnapshot = Effect.fnUntraced(function* (raw: string) {
  const { decodeJson, decodeStoredShell } = yield* shellSnapshotCodecs;
  const parsed = yield* decodeJson(raw);
  const rawLinks = Predicate.isObject(parsed) ? detachPullRequests(parsed.snapshot) : [];
  const stored = yield* decodeStoredShell(parsed);
  if (!rawLinks.some((links) => links !== undefined)) return stored;
  return { ...stored, snapshot: deferPullRequests(stored.snapshot, rawLinks) };
});
