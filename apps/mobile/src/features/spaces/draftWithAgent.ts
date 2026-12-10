import type { SpaceAskTargetMemory } from "@t2code/client-runtime/spaces";
import type { EnvironmentId, ProjectId } from "@t2code/contracts";
import type { SpacePageId } from "@t2code/contracts/spaces";

import { buildAskInput } from "./agentActions";

interface DraftCapability {
  readonly version: number;
  readonly features?: { readonly agentAsk?: boolean | undefined };
}

interface DraftProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly archivedAt?: unknown;
  readonly isScratch?: true | undefined;
}

/** Older servers decode an ask strictly, so mobile hides drafting for them. */
export const draftWithAgentAvailable = (capability: DraftCapability | undefined) =>
  capability?.version === 2 && capability.features?.agentAsk === true;

/** Projects a draft session can start in: this environment's live, non-scratch projects. */
export const draftProjects = <T extends DraftProject>(
  projects: ReadonlyArray<T>,
  environmentId: EnvironmentId,
): T[] =>
  projects.filter(
    (project) =>
      project.environmentId === environmentId && !project.archivedAt && !project.isScratch,
  );

/** The project last used for a new session while it still exists, else the first one. */
export function draftProjectChoice(input: {
  readonly remembered: SpaceAskTargetMemory | undefined;
  readonly projects: ReadonlyArray<DraftProject>;
  readonly environmentId: EnvironmentId;
}): ProjectId | null {
  const usable = draftProjects(input.projects, input.environmentId);
  const remembered = input.remembered?.[input.environmentId];
  if (remembered?.kind === "new" && usable.some((project) => project.id === remembered.projectId))
    return remembered.projectId;
  return usable[0]?.id ?? null;
}

/** The draft request for a page just created, or null until there is a prompt and a project. */
export function draftAskInput(input: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly requestId: string;
  readonly prompt: string;
  readonly projectId: ProjectId | null;
}) {
  if (input.prompt.trim() === "" || input.projectId === null) return null;
  return buildAskInput({
    environmentId: input.environmentId,
    pageId: input.pageId,
    requestId: input.requestId,
    prompt: input.prompt,
    action: "draft",
    mode: "edit",
    target: { kind: "new", projectId: input.projectId },
  });
}
