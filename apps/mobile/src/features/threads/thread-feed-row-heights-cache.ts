import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as MobileDatabase from "../../persistence/mobile-database";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { seedThreadFeedRowHeights, snapshotThreadFeedRowHeights } from "./thread-feed-row-heights";

const CACHE_KIND = "feed-row-heights";
// One record per environment: the thread a cold start reopens is the one closed last.
const CACHE_KEY = "last-thread";
const CACHE_SCHEMA_VERSION = 1;

const StoredRowHeights = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(CACHE_SCHEMA_VERSION),
    threadId: Schema.String,
    layout: Schema.Struct({
      textKey: Schema.String,
      width: Schema.Number,
      windowWidth: Schema.Number,
    }),
    rows: Schema.Array(Schema.Tuple([Schema.String, Schema.Number, Schema.String])),
  }),
);
const decodeStoredRowHeights = Schema.decodeUnknownEffect(StoredRowHeights);
const encodeStoredRowHeights = Schema.encodeEffect(StoredRowHeights);

let database: MobileDatabase.MobileDatabase["Service"] | undefined;
const lastSaved = new Map<
  EnvironmentId,
  { readonly threadKey: string; readonly version: number }
>();

export function attachThreadFeedRowHeightsDatabase(
  service: MobileDatabase.MobileDatabase["Service"],
) {
  database = service;
}

/** Seeds the feed's row heights saved for this thread, if it was the last one closed. Never fails. */
export const loadThreadFeedRowHeights = (
  service: MobileDatabase.MobileDatabase["Service"],
  environmentId: EnvironmentId,
  threadId: ThreadId,
) =>
  service.loadCache(environmentId, CACHE_KIND, CACHE_KEY).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (raw) =>
          decodeStoredRowHeights(raw).pipe(
            Effect.map((stored) => {
              if (stored.threadId !== threadId) return;
              seedThreadFeedRowHeights(scopedThreadKey(environmentId, threadId), stored);
            }),
          ),
      }),
    ),
    Effect.ignore,
  );

/** Saves the heights of the thread's last rows when they changed since the last save. */
export function persistThreadFeedRowHeights(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  rowIds: ReadonlyArray<string>,
) {
  const service = database;
  const threadKey = scopedThreadKey(environmentId, threadId);
  const current = snapshotThreadFeedRowHeights(threadKey, rowIds);
  if (!service || !current) return;
  const saved = lastSaved.get(environmentId);
  if (saved?.threadKey === threadKey && saved.version === current.version) return;
  lastSaved.set(environmentId, { threadKey, version: current.version });
  Effect.runFork(
    encodeStoredRowHeights({
      schemaVersion: CACHE_SCHEMA_VERSION,
      threadId,
      ...current.snapshot,
    }).pipe(
      Effect.flatMap((payload) =>
        service.saveCache(environmentId, CACHE_KIND, CACHE_KEY, CACHE_SCHEMA_VERSION, payload),
      ),
      Effect.ignore,
    ),
  );
}
