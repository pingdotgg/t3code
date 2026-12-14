import {
  type ProjectId,
  type ProviderInstanceId,
  repositoryGroupingKeyOf,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";

export type OriginError = ProjectionStore.ProjectionStoreV2Error | ProjectStore.ProjectStoreV2Error;

export interface ThreadOrigin {
  readonly title: string;
  readonly exists: boolean;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  /** The folder a relative path in a reply is read from. */
  readonly workspaceRoot: string | null;
}

/** What T3 Code knows about where an artifact was made. */
export class ArtifactOrigin extends Context.Service<
  ArtifactOrigin,
  {
    readonly thread: (id: ThreadId) => Effect.Effect<ThreadOrigin | null, OriginError>;
    /** The run at work in a thread, for something its agent makes right now. */
    readonly activeRun: (id: ThreadId) => Effect.Effect<RunId | null, OriginError>;
    readonly runProvider: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<ProviderInstanceId | null, OriginError>;
    readonly repositoryKey: (id: ProjectId) => Effect.Effect<string | null, OriginError>;
    /** The names of those of these threads that still exist. */
    readonly titles: (
      ids: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyMap<ThreadId, string>, OriginError>;
  }
>()("t3/moorage/artifacts/ArtifactOrigin") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const repositories = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

  const project = (id: ProjectId) => projects.get(id, { includeDeleted: true });

  return ArtifactOrigin.of({
    thread: Effect.fn("ArtifactOrigin.thread")(function* (id) {
      const thread = yield* projections.findThread(id);
      if (thread === null) return null;
      const root =
        thread.worktreePath ??
        (yield* project(thread.projectId)).pipe(
          Option.map(({ workspaceRoot }) => workspaceRoot),
          Option.getOrNull,
        );
      return {
        title: thread.title,
        exists: thread.deletedAt === null,
        projectId: thread.projectId,
        providerInstanceId: thread.providerInstanceId,
        workspaceRoot: root,
      };
    }),
    activeRun: Effect.fn("ArtifactOrigin.activeRun")(function* (id) {
      const { runs } = yield* projections.getThreadRecords(id, ["runs"], {
        runStatuses: ["starting", "running", "waiting"],
      });
      return runs.at(-1)?.id ?? null;
    }),
    runProvider: Effect.fn("ArtifactOrigin.runProvider")(function* (threadId, runId) {
      return (yield* projections.getRun(threadId, runId))?.providerInstanceId ?? null;
    }),
    repositoryKey: Effect.fn("ArtifactOrigin.repositoryKey")(function* (id) {
      const row = yield* project(id);
      if (Option.isNone(row)) return null;
      const identity = yield* repositories.resolve(row.value.workspaceRoot);
      // As the app groups folders: a fork's folder belongs to the fork, not to its original.
      return identity === null ? null : repositoryGroupingKeyOf(identity).toLowerCase();
    }),
    titles: Effect.fn("ArtifactOrigin.titles")(function* (ids) {
      const found = yield* projections.getThreadTitles(ids);
      return new Map(ids.flatMap((id) => (found[id] === undefined ? [] : [[id, found[id]]])));
    }),
  });
});

export const layer = Layer.effect(ArtifactOrigin, make);
