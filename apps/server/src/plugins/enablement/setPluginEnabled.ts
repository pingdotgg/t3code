import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../../config.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import { holdServerOwnershipLock } from "../../serverOwnership.ts";
import { setPluginEnabledOffline } from "../host/PluginHost.ts";
import { isPluginId } from "../host/manifest.ts";
import { PluginEnablementError, requestEnablement } from "./commands.ts";

export const setPluginEnabled = Effect.fn("PluginEnablement.setEnabled")(function* (
  pluginId: string,
  enabled: boolean,
  hostVersion: string,
  cliBaseDir?: string,
) {
  if (!isPluginId(pluginId)) {
    return yield* new PluginEnablementError({ reason: "Invalid plugin identifier." });
  }
  const { baseDir, isExplicit } = yield* resolveBaseDir(cliBaseDir);
  const devUrl = Option.getOrUndefined(yield* Config.option(Config.URL("VITE_DEV_SERVER_URL")));
  const { stateDir, serverRuntimeStatePath } = yield* ServerConfig.deriveServerPaths(
    baseDir,
    devUrl,
    { baseDirIsExplicit: isExplicit },
  );
  const ownership = yield* holdServerOwnershipLock(serverRuntimeStatePath).pipe(Effect.result);
  if (ownership._tag === "Failure") {
    if (ownership.failure._tag === "ServerAlreadyRunningError") {
      return yield* requestEnablement(stateDir, { pluginId, enabled });
    }
    return yield* ownership.failure;
  }
  return yield* setPluginEnabledOffline(stateDir, hostVersion, pluginId, enabled);
}, Effect.scoped);
