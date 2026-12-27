import { refusedUpdateReason, serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";
import type { M } from "gt-i18n";

import { CLIENT_VERSION } from "../components/settings/connections/ServerUpdate.ts";
import { ComposerEnvironmentNotices } from "../domain/composer/composerSchemas.ts";
import { serverIsBehind } from "../domain/updates/updateEverything.logic.ts";
import { ComposerApi } from "../services/ComposerApi.ts";
import { UpdateFleet } from "../services/desktop/UpdateFleet.ts";
import * as Environments from "../services/Environments.ts";
import { environmentRouter } from "./environment.ts";

// Marks a client-runtime message so the view resolves it in its own locale.
const keepMarked = ((message: string | null | undefined) => message) as M;

/** The notices the composer shows for one environment: its connection and a server update. */
export class LiveComposerNotices extends Query.StreamService<LiveComposerNotices>()(
  "composer/LiveComposerNotices",
  {
    args: { environmentId: EnvironmentId },
    success: ComposerEnvironmentNotices,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ComposerApi>();
      const fleet = yield* UpdateFleet;
      const environments = yield* Environments.Environments;
      // apps/web's useSystemComposerBanners server update notice, from the update this client runs.
      const serverUpdate = (environmentId: EnvironmentId) =>
        Stream.zipLatest(fleet.serverUpdate(environmentId), environments.entries).pipe(
          Stream.map(([{ state, config }, entries]): ComposerEnvironmentNotices["serverUpdate"] => {
            if (state.status === "idle") return null;
            const serverName =
              entries.length > 1
                ? (entries.find((entry) => entry.environmentId === environmentId)?.label ??
                  config?.environment.label ??
                  environmentId)
                : null;
            if (state.status === "running") {
              return {
                status: "running",
                stage: state.stage,
                targetVersion: state.targetVersion,
                message: null,
                serverName,
                retry: false,
              };
            }
            const capabilities = config?.environment.capabilities;
            return {
              status: "failed",
              stage: state.stage,
              targetVersion: state.targetVersion,
              message: serverUpdateFailureText(state, keepMarked),
              serverName,
              // A release the server already refused is not offered again until it restarts.
              retry:
                serverIsBehind(config?.environment.serverVersion ?? null, CLIENT_VERSION) &&
                refusedUpdateReason(config, CLIENT_VERSION) === null &&
                !(
                  capabilities?.serverSelfUpdate === "desktop-managed" &&
                  capabilities.desktopAppUpdate !== true
                ),
            };
          }),
        );
      return ({ environmentId }) =>
        Stream.zipLatest(
          route.stream(
            environmentId,
            Stream.unwrap(Effect.map(ComposerApi, (api) => api.notices(environmentId))),
          ),
          serverUpdate(environmentId),
        ).pipe(Stream.map(([notices, update]) => ({ ...notices, serverUpdate: update })));
    }),
  );
}
