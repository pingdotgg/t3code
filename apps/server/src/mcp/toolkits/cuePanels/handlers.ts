import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as CuePanels from "../../../cuePanels.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CuePanelsToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(CuePanelsToolkit, {
  cue_panel_list: McpToolAccess.reads(({ includeGuide }) =>
    Effect.gen(function* () {
      const service = yield* CuePanels.CuePanelsService;
      const snapshot = yield* service.list;
      const withGuide = includeGuide !== false;
      return {
        panelsDir: snapshot.panelsDir,
        revision: snapshot.revision,
        panels: [...snapshot.panels],
        ...(withGuide ? { guide: service.guide, types: service.types } : {}),
      };
    }),
  ),
  cue_panel_write: McpToolAccess.writesEnvironment(({ id, title, description, html }, check) =>
    Effect.gen(function* () {
      yield* check;
      const service = yield* CuePanels.CuePanelsService;
      const bundle = yield* service
        .writePanel({
          id,
          title,
          ...(description !== undefined ? { description } : {}),
          html,
        })
        .pipe(
          Effect.catchTag("CuePanelValidationError", (error) =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          ),
        );
      return {
        id: bundle.id,
        title: bundle.title,
        ...(bundle.description !== undefined ? { description: bundle.description } : {}),
        ...(bundle.icon !== undefined ? { icon: bundle.icon } : {}),
        updatedAt: bundle.updatedAt,
        ...(bundle.error !== undefined ? { error: bundle.error } : {}),
      };
    }),
  ),
  cue_panel_delete: McpToolAccess.writesEnvironment(({ id }, check) =>
    Effect.gen(function* () {
      yield* check;
      const service = yield* CuePanels.CuePanelsService;
      const deleted = yield* service
        .deletePanel(id)
        .pipe(
          Effect.catchTag("CuePanelValidationError", (error) =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          ),
        );
      return { id, deleted };
    }),
  ),
});
