// oxlint-disable effecttsgo/node-builtin-import -- Nanosecond ctimes are required to validate cached Git stat data.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { routineSpan } from "@t3tools/shared/observability";
import { indexEntryStat, invalidateChangedIndexStats, parseIndex } from "./gitIndexStat.ts";

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_CACHED_INDEXES = 16;

class CheckpointIndexCacheError extends Schema.TaggedError<
  CheckpointIndexCacheError,
  { readonly brand: unique symbol }
>()("CheckpointIndexCacheError", {
  operation: Schema.Literals(["load", "prepare", "remember", "stat"]),
  cause: Schema.Defect(),
}) {}

interface IndexFingerprint {
  readonly fingerprint: string;
  readonly timestamp: number;
}

interface CachedIndex {
  readonly source: string;
  readonly head: string;
  readonly bytes: Uint8Array;
  readonly timestamp: number;
}

interface IndexSeed {
  readonly indexPath: string;
  readonly source: string;
  readonly head: string;
  readonly previous: CachedIndex | undefined;
  readonly cached: CachedIndex | undefined;
}

const fingerprint = (stat: NodeFS.BigIntStats) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

export function makeCheckpointIndexCache() {
  const entries = new Map<string, CachedIndex>();
  const load = Effect.fn("CheckpointIndexCache.load")((indexPath: string, head: string) =>
    Effect.tryPromise({
      try: async (): Promise<IndexSeed | undefined> => {
        const stat = await NodeFSP.stat(indexPath, { bigint: true });
        if (stat.size > MAX_INDEX_BYTES) return undefined;
        const source = fingerprint(stat);
        const previous = entries.get(indexPath);
        const cached = previous?.source === source && previous.head === head ? previous : undefined;
        if (!cached) {
          const bytes = await NodeFSP.readFile(indexPath);
          if (!parseIndex(bytes)) return undefined;
          if (fingerprint(await NodeFSP.stat(indexPath, { bigint: true })) !== source)
            return undefined;
        }
        return { indexPath, source, head, previous, cached };
      },
      catch: (cause) => new CheckpointIndexCacheError({ operation: "load", cause }),
    }).pipe(Effect.orElseSucceed(() => undefined)),
  );
  const prepare = Effect.fn("CheckpointIndexCache.prepare")(
    (
      target: string,
      root: string,
      timestamp: number,
      options?: { readonly ignoreFileMode?: boolean },
    ) =>
      Effect.gen(function* () {
        const raw = yield* Effect.tryPromise({
          try: () => NodeFSP.readFile(target),
          catch: (cause) => new CheckpointIndexCacheError({ operation: "prepare", cause }),
        });
        const parsed = yield* Effect.try({
          try: () => parseIndex(raw, { allowVersion4: true }),
          catch: (cause) => new CheckpointIndexCacheError({ operation: "prepare", cause }),
        });
        if (!parsed) return null;
        const stats = new Array<ReturnType<typeof indexEntryStat> | undefined>(
          parsed.entries.length,
        );
        const pending = parsed.entries.entries();
        yield* Effect.forEach(
          Array.from({ length: Math.min(32, parsed.entries.length) }),
          () =>
            Effect.tryPromise({
              try: async (signal) => {
                for (const [index, entry] of pending) {
                  if (signal.aborted) return;
                  stats[index] = await NodeFSP.lstat(`${root}/${entry.path}`, {
                    bigint: true,
                  }).then(indexEntryStat, () => undefined);
                }
              },
              catch: (cause) => new CheckpointIndexCacheError({ operation: "prepare", cause }),
            }),
          { concurrency: 32, discard: true },
        );
        return yield* Effect.try({
          try: () => invalidateChangedIndexStats(parsed, stats, timestamp, options),
          catch: (cause) => new CheckpointIndexCacheError({ operation: "prepare", cause }),
        });
      }).pipe(
        Effect.flatMap((bytes) =>
          bytes === null
            ? Effect.succeed(false)
            : Effect.tryPromise({
                try: () => NodeFSP.writeFile(target, bytes),
                catch: (cause) => new CheckpointIndexCacheError({ operation: "prepare", cause }),
              }).pipe(
                Effect.as(true),
                // Finish writes before capture interruption removes the private index.
                Effect.uninterruptible,
              ),
        ),
        Effect.orElseSucceed(() => false),
      ),
  );
  /** Nanosecond index identity and racy-git boundary; returns null while index.lock exists. */
  const statIndexFingerprint = Effect.fn("CheckpointIndexCache.statIndexFingerprint", {
    attributes: routineSpan,
  })((indexPath: string) =>
    Effect.tryPromise({
      try: async (): Promise<IndexFingerprint | null> => {
        try {
          await NodeFSP.access(`${indexPath}.lock`);
          return null;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
        }
        const stat = await NodeFSP.stat(indexPath, { bigint: true });
        const timestamp = Number((stat.mtimeNs - 1_000_000n) / 1_000_000_000n);
        if (timestamp <= 0) return null;
        return { fingerprint: fingerprint(stat), timestamp };
      },
      catch: (cause) => new CheckpointIndexCacheError({ operation: "stat", cause }),
    }).pipe(Effect.orElseSucceed(() => null)),
  );
  const remember = Effect.fn("CheckpointIndexCache.remember")((seed: IndexSeed, target: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const stat = await NodeFSP.stat(target, { bigint: true });
        if (stat.size > MAX_INDEX_BYTES) return;
        const bytes = await NodeFSP.readFile(target);
        if (!parseIndex(bytes)) return;
        const source = fingerprint(await NodeFSP.stat(seed.indexPath, { bigint: true }));
        // An older capture cannot replace a cache published by another capture.
        if (
          signal.aborted ||
          source !== seed.source ||
          entries.get(seed.indexPath) !== seed.previous
        )
          return;
        entries.delete(seed.indexPath);
        while (entries.size >= MAX_CACHED_INDEXES) entries.delete(entries.keys().next().value!);
        entries.set(seed.indexPath, {
          source,
          head: seed.head,
          bytes,
          timestamp: Number((stat.mtimeNs - 1_000_000n) / 1_000_000_000n),
        });
      },
      catch: (cause) => new CheckpointIndexCacheError({ operation: "remember", cause }),
    }).pipe(Effect.ignore),
  );
  return { load, prepare, remember, statIndexFingerprint };
}
