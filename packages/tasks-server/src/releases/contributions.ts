import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  RELEASES_RPC_METHODS as M,
  RELEASES_RPC_NAMESPACE,
  ReleasesRpcGroup,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { defineNamespacedRpcContribution } from "../../../../apps/server/src/extensionApi.ts";
import { ReleaseService } from "./ReleaseService.ts";

export const RELEASES_RPC_CONTRIBUTION = defineNamespacedRpcContribution({
  id: "releases-rpc-v1",
  ownerId: "cue.tasks",
  version: 1,
  namespace: RELEASES_RPC_NAMESPACE,
  group: ReleasesRpcGroup,
  requiredScopes: {
    [M.startRelease]: AuthOrchestrationOperateScope,
    [M.listReleases]: AuthOrchestrationReadScope,
    [M.dismissRelease]: AuthOrchestrationOperateScope,
    [M.restartReleaseApp]: AuthOrchestrationOperateScope,
    [M.subscribeReleases]: AuthOrchestrationReadScope,
    [M.getDeployStatus]: AuthOrchestrationReadScope,
    [M.setProjectReleasePrefs]: AuthOrchestrationOperateScope,
  },
  handlers: () =>
    ReleasesRpcGroup.toLayer(
      ReleasesRpcGroup.of({
        [M.startRelease]: (input) =>
          Effect.flatMap(ReleaseService, (releases) => releases.start(input)),
        [M.listReleases]: () => Effect.flatMap(ReleaseService, (releases) => releases.list),
        [M.dismissRelease]: (input) =>
          Effect.flatMap(ReleaseService, (releases) =>
            releases.dismiss(input.id).pipe(Effect.asVoid),
          ),
        [M.restartReleaseApp]: (input) =>
          Effect.flatMap(ReleaseService, (releases) => releases.restartApp(input.id)),
        [M.subscribeReleases]: () =>
          Stream.unwrap(Effect.map(ReleaseService, (releases) => releases.stream)),
        [M.getDeployStatus]: (input) =>
          Effect.flatMap(ReleaseService, (releases) => releases.getDeployStatus(input)),
        [M.setProjectReleasePrefs]: (input) =>
          Effect.flatMap(ReleaseService, (releases) => releases.setProjectReleasePrefs(input)),
      }),
    ),
});
