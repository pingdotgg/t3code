import {
  ReadingPathConflict,
  ReadingPathInvalid,
  type ReadMap,
  type ReadingFileQuery,
  type ReadingMarkInput,
  type ReadingPathSnapshot,
  type ReadingRow,
  type ReadingTarget,
  type ReadingTargetChoice,
  type ReadingTargetsQuery,
} from "@t3tools/contracts/pipelineReadingPath";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

import * as FeishuBridge from "../feishu/bridge.ts";
import { notifyProjectOwner } from "../feishu/notifications.ts";
import { buildVersion, fileRows } from "./diffBuilder.ts";
import type { ReadingPathSourceError } from "./gitSource.ts";
import { makeStore } from "./store.ts";
import { makeTargets } from "./targets.ts";

export type ReadingPathFailure =
  | ReadingPathConflict
  | ReadingPathInvalid
  | ReadingPathSourceError
  | Schema.SchemaError
  | SqlError.SqlError;
export class ReadingPathService extends Context.Service<
  ReadingPathService,
  {
    readonly targets: (
      input: typeof ReadingTargetsQuery.Type,
    ) => Effect.Effect<readonly ReadingTargetChoice[], ReadingPathFailure>;
    readonly load: (
      target: ReadingTarget,
    ) => Effect.Effect<ReadingPathSnapshot, ReadingPathFailure>;
    readonly refresh: (
      target: ReadingTarget,
    ) => Effect.Effect<ReadingPathSnapshot, ReadingPathFailure>;
    readonly markRead: (
      input: typeof ReadingMarkInput.Type,
    ) => Effect.Effect<ReadMap, ReadingPathFailure>;
    readonly fileRows: (
      input: typeof ReadingFileQuery.Type,
    ) => Effect.Effect<readonly ReadingRow[], ReadingPathFailure>;
  }
>()("t3/pipeline/readingPath/service/ReadingPathService") {}

const make = Effect.gen(function* () {
  const store = yield* makeStore;
  const bridge = yield* Effect.serviceOption(FeishuBridge.FeishuBridge);
  const scope = yield* Effect.scope;
  const targets = yield* makeTargets;
  const observe = Effect.fn("ReadingPathService.observe")((target: ReadingTarget) =>
    target.kind === "local" ? targets.local(target) : targets.pull(target),
  );
  const read = Effect.fn("ReadingPathService.read")(function* (
    target: ReadingTarget,
    refresh: boolean,
  ) {
    const observed = yield* observe(target);
    const current = yield* store.get(observed.key);
    if (current && (!refresh || current.sha === observed.sha)) {
      return yield* store.view(yield* store.observe(current, observed.headSha), observed.sha);
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { checkout, baseSha } = yield* targets.captureCheckout(observed);
        const { headSha, sha, worktree } = observed;
        const { source } = targets;
        const [changes, basePaths, headPaths] = yield* Effect.all(
          [
            source.changes(checkout, baseSha, headSha, worktree),
            source.paths(checkout, baseSha, false),
            source.paths(checkout, headSha, worktree !== null),
          ],
          { concurrency: 3 },
        );
        const { version, headFiles } = buildVersion(changes, sha, baseSha);
        const { buildSlices } = yield* Effect.promise(() => import("./sliceBuilder.ts"));
        const sliced = yield* buildSlices(
          version,
          changes,
          { paths: basePaths, read: (path) => source.sourceAt(checkout, baseSha, path, false) },
          {
            paths: headPaths,
            read: (path) => source.sourceAt(checkout, headSha, path, worktree !== null),
          },
        );
        if (worktree !== null || current !== undefined) {
          const latest = yield* observe(observed.target);
          if (latest.sha !== sha || latest.key !== observed.key)
            return yield* new ReadingPathConflict();
        }
        const snapshot = yield* store.save(
          {
            ...observed,
            version: sliced,
            headFiles,
            repoPath: observed.checkout?.cwd ?? null,
          },
          current,
        );
        if (target.kind === "pr" && target.projectId && Option.isSome(bridge)) {
          yield* notifyProjectOwner(bridge.value, target.projectId, {
            kind: "reading-chain",
            text: `PR 阅读链已就绪：${snapshot.title}。请打开 Pipeline 查看。`,
            dedupeKey: `reading-chain:${snapshot.targetKey.slice(0, 95)}:${snapshot.version.sha}`,
          }).pipe(Effect.forkIn(scope));
        }
        return snapshot;
      }),
    );
  });

  const file = Effect.fn("ReadingPathService.fileRows")(function* (
    input: typeof ReadingFileQuery.Type,
  ) {
    const { version, head } = yield* store.file(input);
    const changed = version.files.find((file) => file.path === input.path);
    if (!changed) return yield* new ReadingPathInvalid({ code: "file" });
    return head === null ? [] : fileRows(head, version, changed);
  });

  return ReadingPathService.of({
    targets: targets.list,
    load: Effect.fn("ReadingPathService.load")((target: ReadingTarget) => read(target, false)),
    refresh: Effect.fn("ReadingPathService.refresh")((target: ReadingTarget) => read(target, true)),
    markRead: store.markRead,
    fileRows: file,
  });
});

export const layer = Layer.effect(ReadingPathService, make);
