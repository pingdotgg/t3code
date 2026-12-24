import {
  MinecraftModInstallResult,
  MinecraftModSource,
  MinecraftModsListResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as MinecraftMods from "../../../minecraftMods/MinecraftMods.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const MinecraftModsToolkit = Toolkit.make(
  Tool.make("minecraft_mods", {
    description:
      "Manage Minecraft mods in the user's Lunar Client. install: download `source` and put the right build in every Lunar version it supports, or only in `folderId`; replaces older versions. list: folders and their mods. remove: needs `folderId` and `fileName` from list. Install or remove only what the user asked for.",
    parameters: Schema.Struct({
      environmentId: OrchestratorMcpEnvironmentTarget,
      action: Schema.Literals(["install", "list", "remove"]),
      source: Schema.optional(MinecraftModSource).annotate({
        description:
          "Modrinth or GitHub link, direct .jar link, Modrinth name, or path to a .jar or a mod project.",
      }),
      folderId: Schema.optional(Schema.String),
      fileName: Schema.optional(Schema.String),
    }),
    success: Schema.Union([
      MinecraftModInstallResult,
      MinecraftModsListResult,
      Schema.Struct({ removed: Schema.String }),
    ]),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      MinecraftMods.MinecraftMods,
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
    ],
  }).annotate(Tool.Destructive, true),
);
