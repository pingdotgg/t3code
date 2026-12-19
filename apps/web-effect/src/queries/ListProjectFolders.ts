import { EnvironmentId, ProjectId, WorkspaceFolder } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import { DetailsActionError } from "../domain/thread/detailsData.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** A project's tracked folders with what is on disk now: a repository, plain files, or gone. */
export class ListProjectFolders extends Query.Service<ListProjectFolders>()(
  "workspace/ListProjectFolders",
  {
    args: { environmentId: EnvironmentId, projectId: ProjectId },
    success: Schema.Array(WorkspaceFolder),
    error: DetailsActionError,
    staleTime: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, projectId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(ThreadApi, (api) => api.projectFolders(projectId)),
        );
    }),
  );
}
