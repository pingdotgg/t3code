import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useState, type ComponentProps } from "react";

import { DiffCommentAnnotation } from "./DiffCommentAnnotation";

interface UnsentLineComment<Anchor> {
  readonly anchor: Anchor;
  readonly text: string;
}

/**
 * The comment being written in each file or diff view, kept for the session. The view unmounts
 * when another file, tab or thread is shown. Read it in handlers and initial state only: nothing
 * re-renders when it changes.
 */
export type UnsentLineComments<Anchor> = Map<string, UnsentLineComment<Anchor>>;

interface LineCommentDraftProps<Anchor> extends Pick<
  ComponentProps<typeof DiffCommentAnnotation>,
  "environmentId" | "projectId" | "ownerKey" | "rangeLabel" | "onCancel" | "onComment"
> {
  readonly unsent: UnsentLineComments<Anchor>;
  readonly viewKey: string;
  /** What `unsent` held when the view opened. */
  readonly restored: UnsentLineComment<Anchor> | undefined;
  readonly getAnchor: () => Anchor;
  readonly onQuote: (text: string) => void;
}

/** The box of a comment being written. The text stays in here so typing re-renders no code. */
export function LineCommentDraft<Anchor>({
  unsent,
  viewKey,
  restored,
  getAnchor,
  onCancel,
  onComment,
  onQuote,
  ...props
}: LineCommentDraftProps<Anchor>) {
  const gt = useGT();
  const [opened] = useState(() => unsent.get(viewKey));
  const [text, setText] = useState(opened?.text ?? "");
  return (
    <DiffCommentAnnotation
      {...props}
      kind="draft"
      text={text}
      // Coming back to a comment must not take the keyboard from the message box.
      focusOnMount={opened === undefined || opened !== restored}
      onTextChange={(next) => {
        setText(next);
        if (next) unsent.set(viewKey, { anchor: getAnchor(), text: next });
        else unsent.delete(viewKey);
      }}
      onCancel={() => {
        unsent.delete(viewKey);
        onCancel();
      }}
      onComment={(submitted) => {
        unsent.delete(viewKey);
        onComment(submitted);
      }}
      secondaryAction={{
        label: gt({
          context: "verb, quotes selected code into the prompt",
        })`Quote`,
        icon: <QuoteIcon className="size-3" aria-hidden="true" />,
        allowEmpty: true,
        onAction: (submitted) => {
          unsent.delete(viewKey);
          onQuote(submitted);
        },
      }}
    />
  );
}
