import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LearningRecall from "../../../learning/LearningRecall.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LearningToolkit } from "./tools.ts";

const SEARCH_LIMIT = 10;

export const layer = McpToolAccess.toLayer(LearningToolkit, {
  t3_learning_search: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const recall = yield* LearningRecall.LearningRecall;
      const projects = yield* ProjectService.ProjectService;
      const learnings = yield* recall
        .search({ ...input, limit: SEARCH_LIMIT })
        .pipe(
          Effect.mapError(
            ({ message }) => new OrchestratorMcpFailure({ code: "orchestration_error", message }),
          ),
        );
      const titles = new Map<ProjectId, string>();
      for (const projectId of new Set(learnings.flatMap(({ projectId }) => projectId ?? []))) {
        const project = yield* projects
          .getById(projectId, { includeDeleted: true })
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(project)) titles.set(projectId, project.value.title);
      }
      return {
        learnings: learnings.map(
          ({ kind, situation, guidance, reason, projectId, evidence: [latest] }) => ({
            kind,
            situation,
            guidance,
            reason,
            project: projectId === null ? null : (titles.get(projectId) ?? projectId),
            ...(latest === undefined
              ? {}
              : { thread: McpInvocationContext.threadLinkFor(scope, latest.threadId) }),
          }),
        ),
      };
    }),
  ),
});
