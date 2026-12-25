import { useAtomValue } from "@effect/atom-react";
import { T } from "gt-react";
import type { Editor } from "@tiptap/core";
import { BotIcon } from "lucide-react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SPACE_AGENT_ASK_LIMITS, type SpaceBlockId } from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import { Separator } from "~/components/ui/separator";
import { spacesEnvironment } from "~/state/spaces";
import { openSpaceAskAgent } from "./agent/askAgentState";
import type { SpaceEditorAdapter } from "./adapter";
import { spaceCommentTarget } from "./comments/commentsPlugin";
import { useSpacesFeatures } from "./spacesFeatures";
import { selectedBlock } from "./spaceEditorSupport";

/** Whether this viewer may send an agent a request about the page. */
export function useCanAskAgent(environmentId: EnvironmentId): boolean {
  const supported = useSpacesFeatures(environmentId).agentAsk === true;
  const allowed = useAtomValue(spacesEnvironment.askAgent.permissionAtom(environmentId));
  return supported && allowed;
}

function clipQuote(text: string): string {
  const max = SPACE_AGENT_ASK_LIMITS.maxQuoteChars;
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function askAgentAboutPage(adapter: SpaceEditorAdapter) {
  const { environmentId, pageId } = adapter.target;
  openSpaceAskAgent({ environmentId, pageId });
}

export function askAgentAboutBlock(adapter: SpaceEditorAdapter, blockId: SpaceBlockId) {
  const { environmentId, pageId } = adapter.target;
  openSpaceAskAgent({
    environmentId,
    pageId,
    blockId,
    comment: { blockId, anchor: { kind: "block" } },
  });
}

/** Asks about the selected text, scoped to its block when the selection stays inside one. */
function askAgentAboutSelection(editor: Editor, adapter: SpaceEditorAdapter) {
  const { environmentId, pageId } = adapter.target;
  const { state } = editor;
  const { from, to, $from, $to } = state.selection;
  const quote = clipQuote(state.doc.textBetween(from, to, "\n").trim());
  const blockId = $from.sameParent($to) ? selectedBlock(state)?.id : undefined;
  const range = spaceCommentTarget(state);
  openSpaceAskAgent({
    environmentId,
    pageId,
    ...(blockId === undefined ? {} : { blockId }),
    ...(quote === "" ? {} : { quote }),
    ...(range?.anchor.kind === "range" ? { comment: range } : {}),
  });
}

export function AskAgentBubbleButton({
  editor,
  adapter,
  separated,
}: {
  readonly editor: Editor;
  readonly adapter: SpaceEditorAdapter;
  /** Set when other toolbar buttons come before this one. */
  readonly separated: boolean;
}) {
  const allowed = useCanAskAgent(adapter.target.environmentId);
  if (!allowed) return null;
  return (
    <>
      {separated ? <Separator orientation="vertical" className="mx-1 h-5" /> : null}
      <Button variant="ghost" size="sm" onClick={() => askAgentAboutSelection(editor, adapter)}>
        <BotIcon />
        <T>Ask agent</T>
      </Button>
    </>
  );
}

/** The empty page's hint line: the page-level entry into Ask agent. */
export function AskAgentHint({ adapter }: { readonly adapter: SpaceEditorAdapter }) {
  const allowed = useCanAskAgent(adapter.target.environmentId);
  return allowed ? (
    <button
      type="button"
      className="underline underline-offset-2 hover:text-foreground"
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => askAgentAboutPage(adapter)}
    >
      <T>Ask an agent to write or improve this page.</T>
    </button>
  ) : (
    <T>Ask an agent from a comment on any block.</T>
  );
}
