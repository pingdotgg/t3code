import {
  OrchestratorMcpFailure,
  type OrchestrationProjectShell,
  type Project as ProjectRecord,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import type * as Project from "../project/ProjectService.ts";
import { unavailable } from "./threadAccess.ts";

const MAX_LISTED_PROJECTS = 10;

export type ProjectTargetCandidate = Pick<
  OrchestrationProjectShell,
  "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "archivedAt"
>;

const normalizeText = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, " ");

const normalizePath = (value: string): string =>
  value.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

const pathBasename = (value: string): string => {
  const normalized = normalizePath(value);
  if (normalized.length === 0) return "";
  const slash = normalized.lastIndexOf("/");
  return slash === -1 ? normalized : normalized.slice(slash + 1);
};

const activeProjects = (
  projects: ReadonlyArray<ProjectTargetCandidate>,
): ReadonlyArray<ProjectTargetCandidate> =>
  projects.filter((project) => project.archivedAt == null);

const repoTokens = (project: ProjectTargetCandidate): ReadonlyArray<string> => {
  const identity = project.repositoryIdentity;
  if (identity == null) return [];
  const raw = [identity.displayName, identity.name, identity.origin?.displayName].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  return raw.map(normalizeText);
};

export const formatProjectOptions = (
  projects: ReadonlyArray<Pick<ProjectTargetCandidate, "id" | "title">>,
  limit = MAX_LISTED_PROJECTS,
): string => {
  const shown = projects.slice(0, limit).map((project) => `"${project.title}" (id: ${project.id})`);
  if (projects.length <= limit) return shown.join(", ");
  return `${shown.join(", ")}, and ${projects.length - limit} more`;
};

export type ProjectTargetMatch =
  | { readonly kind: "matched"; readonly project: ProjectTargetCandidate }
  | { readonly kind: "ambiguous"; readonly candidates: ReadonlyArray<ProjectTargetCandidate> }
  | { readonly kind: "not_found"; readonly available: ReadonlyArray<ProjectTargetCandidate> };

/**
 * Matches a caller-supplied project identifier (when exact ID lookup misses) against active
 * projects by exact title, exact workspace/repository name, or unique partial match.
 */
export const matchProjectTarget = (
  query: string,
  projects: ReadonlyArray<ProjectTargetCandidate>,
): ProjectTargetMatch => {
  const candidates = activeProjects(projects);
  const trimmed = query.trim();
  const normalized = normalizeText(query);
  const normalizedPath = normalizePath(query);
  if (normalized.length === 0) {
    return { kind: "not_found", available: candidates };
  }

  const pick = (matches: ReadonlyArray<ProjectTargetCandidate>): ProjectTargetMatch | null => {
    if (matches.length === 1) return { kind: "matched", project: matches[0]! };
    if (matches.length > 1) return { kind: "ambiguous", candidates: matches };
    return null;
  };

  const byId = pick(candidates.filter((project) => project.id === trimmed));
  if (byId !== null) return byId;

  const byTitle = pick(candidates.filter((project) => normalizeText(project.title) === normalized));
  if (byTitle !== null) return byTitle;

  const byWorkspaceOrRepo = pick(
    candidates.filter((project) => {
      if (normalizedPath.length > 0 && normalizePath(project.workspaceRoot) === normalizedPath) {
        return true;
      }
      const base = pathBasename(project.workspaceRoot);
      if (base.length > 0 && base === normalized) return true;
      return repoTokens(project).includes(normalized);
    }),
  );
  if (byWorkspaceOrRepo !== null) return byWorkspaceOrRepo;

  if (normalized.length >= 2) {
    const byPartial = pick(
      candidates.filter((project) => {
        if (normalizeText(project.title).includes(normalized)) return true;
        const base = pathBasename(project.workspaceRoot);
        if (base.length > 0 && base.includes(normalized)) return true;
        return repoTokens(project).some((token) => token.includes(normalized));
      }),
    );
    if (byPartial !== null) return byPartial;
  }

  return { kind: "not_found", available: candidates };
};

const listActiveShells = (
  projects: Pick<Project.ProjectService["Service"], "listShells">,
): Effect.Effect<ReadonlyArray<ProjectTargetCandidate>> =>
  projects.listShells().pipe(
    Effect.map(activeProjects),
    Effect.catchCause(() => Effect.succeed<ReadonlyArray<ProjectTargetCandidate>>([])),
  );

const filterNonScratch = (
  candidates: ReadonlyArray<ProjectTargetCandidate>,
  folders: Pick<ManagedProjectFolders.ManagedProjectFolders["Service"], "isScratchProject">,
): Effect.Effect<ReadonlyArray<ProjectTargetCandidate>> =>
  Effect.filter(candidates, (project) =>
    folders.isScratchProject(project.id).pipe(
      Effect.map((isScratch) => !isScratch),
      Effect.catchCause(() => Effect.succeed(true)),
    ),
  );

export const missingLaunchProjectTarget = Effect.fn("mcp.missingLaunchProjectTarget")(function* (
  projects: Pick<Project.ProjectService["Service"], "listShells">,
  folders: Pick<ManagedProjectFolders.ManagedProjectFolders["Service"], "isScratchProject">,
) {
  const available = yield* filterNonScratch(yield* listActiveShells(projects), folders);
  const message =
    available.length > 0
      ? `Pass projectId (a project ID or project title) or scratch: true: this MCP client is not running inside a T3 thread. Available projects: ${formatProjectOptions(available)}.`
      : "Pass projectId or scratch: true: this MCP client is not running inside a T3 thread.";
  return yield* new OrchestratorMcpFailure({
    code: "target_required",
    message,
  });
});

export const resolveLaunchProject = Effect.fn("mcp.resolveLaunchProject")(function* (
  projects: Pick<Project.ProjectService["Service"], "getById" | "listShells">,
  folders: Pick<ManagedProjectFolders.ManagedProjectFolders["Service"], "isScratchProject">,
  requestedId: ProjectId,
): Effect.fn.Return<ProjectRecord, OrchestratorMcpFailure> {
  const exact = yield* projects.getById(requestedId).pipe(Effect.mapError(unavailable));
  if (Option.isSome(exact)) {
    return exact.value;
  }

  const active = yield* listActiveShells(projects);
  const match = matchProjectTarget(requestedId, active);
  if (match.kind === "matched") {
    const resolved = yield* projects.getById(match.project.id).pipe(Effect.mapError(unavailable));
    if (Option.isSome(resolved)) {
      return resolved.value;
    }
  }
  if (match.kind === "ambiguous") {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Project "${requestedId}" is ambiguous. Matching projects: ${formatProjectOptions(match.candidates)}. Pass the exact projectId.`,
    });
  }

  const hintProjects = yield* filterNonScratch(active, folders);
  const message =
    hintProjects.length > 0
      ? `Project "${requestedId}" was not found. Available projects: ${formatProjectOptions(hintProjects)}. Pass a projectId, project title, or scratch: true.`
      : "The project was not found.";
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message,
  });
});
