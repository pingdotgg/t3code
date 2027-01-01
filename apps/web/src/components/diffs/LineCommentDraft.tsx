import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useState, type ComponentProps } from "react";

import { DiffCommentAnnotation } from "./DiffCommentAnnotation";

interface UnsentLineComment<Anchor> {
  readonly anchor: Anchor;
  readonly text: string;
}

/**
 * The comment being written in each file or diff view, kept for the session. The view unmounts
 * when another file, tab or thread is shown. Never read it in render, except for initial state:
 * nothing re-renders when it changes.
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
  /** Where the box is now. */
  readonly anchor: Anchor;
  readonly onQuote: (text: string) => void;
}

/** The box of a comment being written. The text stays in here so typing re-renders no code. */
export function LineCommentDraft<Anchor>({
  unsent,
  viewKey,
  restored,
  anchor,
  onCancel,
  onComment,
  onQuote,
  ...props
}: LineCommentDraftProps<Anchor>) {
  const gt = useGT();
  const [opened] = useState(() => unsent.get(viewKey));
  const [text, setText] = useState(opened?.text ?? "");
  // A second view of the same file or diff may have saved another comment since. Leave that alone.
  const isSaved = () => unsent.get(viewKey)?.text === text;
  const forget = () => {
    if (isSaved()) unsent.delete(viewKey);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- `unsent` lives outside React and has to follow the box when its lines move
  useEffect(() => {
    if (isSaved()) unsent.set(viewKey, { anchor, text });
  });
  return (
    <DiffCommentAnnotation
      {...props}
      kind="draft"
      text={text}
      // Coming back to a comment must not take the keyboard from the message box.
      focusOnMount={opened === undefined || opened.text !== restored?.text}
      onTextChange={(next) => {
        setText(next);
        if (next) unsent.set(viewKey, { anchor, text: next });
        else unsent.delete(viewKey);
      }}
      onCancel={() => {
        forget();
        onCancel();
      }}
      onComment={(submitted) => {
        forget();
        onComment(submitted);
      }}
      secondaryAction={{
        label: gt({
          context: "verb, quotes selected code into the prompt",
        })`Quote`,
        icon: <QuoteIcon className="size-3" aria-hidden="true" />,
        allowEmpty: true,
        onAction: (submitted) => {
          forget();
          onQuote(submitted);
        },
      }}
    />
  );
}
