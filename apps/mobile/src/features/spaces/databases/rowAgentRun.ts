import {
  resolveSpaceAskTarget,
  type SpaceAskTarget,
  type SpaceRowRunTargetMemory,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type {
  SpaceDataSourceId,
  SpacePageId,
  SpacePropertyId,
  SpaceRowAgentRunInput,
} from "@t2code/contracts/spaces";

type RowRunTargetInput = Parameters<typeof resolveSpaceAskTarget>[0];

export type RowRunAvailability = "ready" | "unsupported" | "forbidden" | "template" | "no_prompt";

/** Whether a Run agent button can start a run, and the reason when it cannot. */
export function rowRunAvailability(input: {
  readonly databaseAgentButtons: boolean;
  readonly canOperate: boolean;
  readonly template: boolean;
  readonly prompt: string;
}): RowRunAvailability {
  if (!input.databaseAgentButtons) return "unsupported";
  if (input.template) return "template";
  if (input.prompt.trim() === "") return "no_prompt";
  return input.canOperate ? "ready" : "forbidden";
}

/** The picked session or project, else the one row runs went to last, else the Ask fallbacks. */
export function rowRunTarget(
  input: Omit<RowRunTargetInput, "remembered"> & {
    readonly choice: SpaceAskTarget | null;
    readonly remembered: SpaceRowRunTargetMemory | undefined;
  },
): SpaceAskTarget | null {
  const { choice, ...resolve } = input;
  return choice ?? resolveSpaceAskTarget(resolve);
}

/**
 * The run request. `requestId` is minted once per sheet open and kept across retries, so a click
 * that reached the server twice is one run.
 */
export function buildRowRunInput(input: {
  readonly environmentId: EnvironmentId;
  readonly dataSourceId: SpaceDataSourceId;
  readonly pageId: SpacePageId;
  readonly propertyId: SpacePropertyId;
  readonly requestId: string;
  readonly target: SpaceAskTarget | null;
}): SpaceRowAgentRunInput | null {
  if (input.target === null || input.requestId === "") return null;
  return {
    environmentId: input.environmentId,
    requestId: input.requestId,
    dataSourceId: input.dataSourceId,
    pageId: input.pageId,
    propertyId: input.propertyId,
    target:
      input.target.kind === "thread"
        ? { kind: "thread", threadId: input.target.threadId }
        : { kind: "new", projectId: input.target.projectId },
    creationSource: "mobile",
  };
}
