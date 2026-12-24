import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectService from "../project/ProjectService.ts";

/**
 * Resolves a project to its owning company project when it belongs to one.
 * Threads in a company's codebase or child projects share the company's brain and channels.
 */
export const resolveCompanyShell = Effect.fn("resolveCompanyShell")(function* (
  projects: Pick<ProjectService.ProjectService["Service"], "getShell">,
  projectId: ProjectId,
): Effect.fn.Return<
  Option.Option<OrchestrationProjectShell>,
  Effect.Error<ReturnType<ProjectService.ProjectService["Service"]["getShell"]>>
> {
  const shell = yield* projects.getShell(projectId);
  if (Option.isNone(shell)) return Option.none();
  const parentId = shell.value.companyProjectId;
  if (parentId == null || parentId === shell.value.id) return shell;
  const company = yield* projects.getShell(parentId);
  return Option.isSome(company) ? company : shell;
});
