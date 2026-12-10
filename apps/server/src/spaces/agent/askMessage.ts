import type { SpaceAgentAskAction, SpaceCommentDispatchMode } from "@t2code/contracts/spaces";

const ACTION_LINES = {
  improve: "Improve the writing of the target. Keep its meaning, facts and formatting.",
  shorten: "Make the target shorter. Keep its key points.",
  fix_grammar: "Fix spelling and grammar in the target. Change nothing else.",
  summarize:
    "Add a short summary of the target as a new block right after it. Leave the target as it is.",
  draft: "This page is new. Write its content for the request below. Keep the page title.",
} as const satisfies Record<Exclude<SpaceAgentAskAction, "translate">, string>;

const EDIT =
  "Use the Spaces tools: read the target with t2_spaces_blocks_read, then change only what was asked with t2_spaces_blocks_apply. Do not create comments. When you are done, say in one or two sentences what you changed.";
const MESSAGE = "Answer here in the chat. Do not change the page.";

const actionLine = (action: SpaceAgentAskAction, language: string | undefined) =>
  action === "translate"
    ? `Translate the target into ${language ?? ""}. Keep its formatting.`
    : ACTION_LINES[action];

export function agentAskMessage(input: {
  readonly mode: SpaceCommentDispatchMode;
  readonly pageTitle: string;
  readonly environmentId: string;
  readonly pageId: string;
  readonly blockId?: string | undefined;
  readonly quote?: string | undefined;
  readonly prompt: string;
  readonly action?: SpaceAgentAskAction | undefined;
  readonly language?: string | undefined;
}) {
  const prompt = input.prompt.trim();
  const target =
    (input.blockId === undefined ? "Target: the whole page" : `Target: block ${input.blockId}`) +
    (input.quote === undefined ? "" : ` (selected text: "${input.quote}")`);
  return [
    `You were asked to work on the Spaces page "${input.pageTitle || "Untitled page"}".`,
    ...(input.action === undefined ? [] : [actionLine(input.action, input.language)]),
    ...(prompt === "" ? [] : [`Request: ${prompt}`]),
    target,
    input.mode === "edit" ? EDIT : MESSAGE,
    `environmentId: ${input.environmentId} · pageId: ${input.pageId}${input.blockId === undefined ? "" : ` · blockId: ${input.blockId}`}`,
  ].join("\n");
}
