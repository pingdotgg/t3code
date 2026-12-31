import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { SakubanOperationError } from "@t3tools/contracts/sakuban";
import { buildWorkspace } from "@t3tools/shared/sakuban";
import * as Effect from "effect/Effect";

import * as SakubanService from "../../../sakuban/SakubanService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SakubanToolkit } from "./tools.ts";

function toMcpFailure(error: SakubanOperationError): OrchestratorMcpFailure {
  const code =
    error.code === "project_not_found" ||
    error.code === "section_not_found" ||
    error.code === "invalid_path" ||
    error.code === "invalid_ref"
      ? "invalid_request"
      : "orchestration_error";
  return new OrchestratorMcpFailure({ code, message: error.message });
}

export const layer = McpToolAccess.toLayer(SakubanToolkit, {
  t3_sakuban_sections: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const sakuban = yield* SakubanService.SakubanService;
      const snapshot = yield* sakuban
        .getWorkspace({ projectId: input.projectId })
        .pipe(Effect.mapError(toMcpFailure));
      const ws = buildWorkspace([...snapshot.files]);
      return {
        projectId: snapshot.projectId,
        specDir: snapshot.specDir,
        chapters: ws.chapters.map((chapter) => ({
          key: chapter.key,
          path: chapter.path,
          title: chapter.title,
          sections: chapter.sections.map((section) => ({
            ref: section.ref,
            title: section.title,
            level: section.level,
            status: section.status,
          })),
        })),
      };
    }),
  ),
  t3_sakuban_context: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const sakuban = yield* SakubanService.SakubanService;
      return yield* sakuban
        .compileContext({
          projectId: input.projectId,
          sectionRef: input.sectionRef,
          scope: input.scope ?? "slice",
        })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
});
