import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { layerProjectService } from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as DumeProjectFileLoader from "../project/DumeProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

/** Opens the database in this process. Import it lazily: it loads most of the server. */
export const layerProjectOffline = layerProjectService.pipe(
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(RepositoryIdentityResolver.layer),
  Layer.provideMerge(
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(DumeProjectFileLoader.layer),
    ),
  ),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    ServerSettings.layer.pipe(
      Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layer)),
    ),
  ),
  // Built after acquireServerOwnership; layerCliConfig would contend with this process's own lock.
  Layer.provideMerge(SqlitePersistence.layerConfig),
);

export const projectService = Effect.service(ProjectService.ProjectService);
