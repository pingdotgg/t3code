import type { SpaceAskTarget } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import type {
  SpaceAgentAskAction,
  SpaceAgentAskInput,
  SpaceBlockId,
  SpaceCommentDispatchMode,
  SpacePageId,
} from "@t2code/contracts/spaces";

export const ASK_PROMPT_MAX = 2000;
export const ASK_LANGUAGE_MAX = 64;

export const ASK_QUICK_ACTIONS: readonly Exclude<SpaceAgentAskAction, "draft">[] = [
  "improve",
  "shorten",
  "fix_grammar",
  "summarize",
  "translate",
];

/** The request the Ask agent sheet sends, or null while it is not complete or not valid. */
export function buildAskInput(input: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly blockId?: SpaceBlockId | undefined;
  readonly requestId: string;
  readonly prompt: string;
  readonly action?: SpaceAgentAskAction | undefined;
  readonly language?: string | undefined;
  readonly mode: SpaceCommentDispatchMode;
  readonly target: SpaceAskTarget | null;
  /** Only used when the target starts a new session. */
  readonly modelSelection?: ModelSelection | null | undefined;
}): SpaceAgentAskInput | null {
  const prompt = input.prompt.trim();
  const language = input.action === "translate" ? input.language?.trim() : undefined;
  if (input.target === null || input.requestId === "") return null;
  if (prompt === "" && input.action === undefined) return null;
  if (prompt.length > ASK_PROMPT_MAX) return null;
  if (input.action === "translate" && (language === undefined || language === "")) return null;
  if (language !== undefined && language.length > ASK_LANGUAGE_MAX) return null;
  return {
    environmentId: input.environmentId,
    requestId: input.requestId,
    pageId: input.pageId,
    ...(input.blockId === undefined ? {} : { blockId: input.blockId }),
    prompt,
    ...(input.action === undefined ? {} : { action: input.action }),
    ...(language === undefined ? {} : { language }),
    mode: input.mode,
    target:
      input.target.kind === "thread"
        ? { kind: "thread", threadId: input.target.threadId }
        : { kind: "new", projectId: input.target.projectId },
    creationSource: "mobile",
    ...(input.target.kind === "new" && input.modelSelection
      ? { modelSelection: input.modelSelection }
      : {}),
  };
}

type AskAvailability = "ready" | "unsupported" | "forbidden" | "save_first";

/** An ask edits the saved page, so a local draft or pending save must be resolved before it. */
export function askAvailability(input: {
  readonly agentAsk: boolean;
  readonly canOperate: boolean;
  readonly dirty: boolean;
  readonly pending: boolean;
}): AskAvailability {
  if (!input.agentAsk) return "unsupported";
  if (!input.canOperate) return "forbidden";
  return input.dirty || input.pending ? "save_first" : "ready";
}

/** Copy and share read the saved page; pasting appends to it, so it also needs write access. */
export function markdownActionState(input: {
  readonly appendBlocks: boolean;
  readonly writable: boolean;
  readonly canOperate: boolean;
  readonly dirty: boolean;
  readonly pending: boolean;
  readonly focused: boolean;
  readonly trashed: boolean;
  readonly busy: boolean;
}): { readonly copy: boolean; readonly share: boolean; readonly paste: boolean } {
  const settled = !input.dirty && !input.pending && !input.busy;
  return {
    copy: settled,
    share: settled,
    paste:
      settled &&
      input.appendBlocks &&
      input.writable &&
      input.canOperate &&
      !input.focused &&
      !input.trashed,
  };
}
