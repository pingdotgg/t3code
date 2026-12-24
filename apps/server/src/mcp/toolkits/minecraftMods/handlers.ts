import { type MinecraftModsError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as MinecraftMods from "../../../minecraftMods/MinecraftMods.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { MinecraftModsToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const failure = (error: MinecraftModsError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

export const layer = McpToolAccess.toLayer(MinecraftModsToolkit, {
  minecraft_mods: McpToolAccess.either(
    ({ action }) => action === "list",
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        yield* readCaller();
        return yield* (yield* MinecraftMods.MinecraftMods).list.pipe(Effect.mapError(failure));
      }),
    ),
    McpToolAccess.writesEnvironment(({ action, source, folderId, fileName }) =>
      Effect.gen(function* () {
        const mods = yield* MinecraftMods.MinecraftMods;
        if (action === "install") {
          if (source === undefined) return yield* invalid("install needs `source`.");
          return yield* mods
            .install({ mod: { source }, ...(folderId === undefined ? {} : { folderId }) })
            .pipe(Effect.mapError(failure));
        }
        if (folderId === undefined || fileName === undefined) {
          return yield* invalid("remove needs `folderId` and `fileName` from list.");
        }
        yield* mods.remove({ folderId, fileName }).pipe(Effect.mapError(failure));
        return { removed: fileName };
      }),
    ),
  ),
});
