import type {
  UnsentLineComment,
  UnsentLineCommentSlot,
} from "@t3tools/client-runtime/unsent-line-comments";
import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";

import { DiffCommentAnnotation } from "./DiffCommentAnnotation";

interface LineCommentDraftProps<Anchor> extends Pick<
  ComponentProps<typeof DiffCommentAnnotation>,
  | "environmentId"
  | "projectId"
  | "ownerKey"
  | "rangeLabel"
  | "completionScope"
  | "placeholder"
  | "submitLabel"
  | "submitTarget"
  | "secondaryAction"
  | "onCancel"
  | "onComment"
> {
  /** Never read it in render, except for initial state: nothing re-renders when it changes. */
  readonly unsent: UnsentLineCommentSlot<Anchor>;
  /** What `unsent` held when the view opened. */
  readonly restored: UnsentLineComment<Anchor> | undefined;
  /** Where the box is now. */
  readonly anchor: Anchor;
  /** Offers Quote as the `secondaryAction`. */
  readonly onQuote?: (text: string) => void;
}

/** The box of a comment being written. The text stays in here so typing re-renders no code. */
export function LineCommentDraft<Anchor>({
  unsent,
  restored,
  anchor,
  onCancel,
  onComment,
  onQuote,
  secondaryAction,
  ...props
}: LineCommentDraftProps<Anchor>) {
  const gt = useGT();
  const [opened] = useState(() => unsent.read());
  const [text, setText] = useState(opened?.text ?? "");
  // Comment waits for dictation in the handler of an older render, so it cannot compare `text`.
  const latestText = useRef(text);
  const forget = () => unsent.forget(latestText.current);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- `unsent` lives outside React and has to follow the box when its lines move
  useEffect(() => {
    unsent.move({ anchor, text });
  });
  const action = onQuote
    ? {
        label: gt({
          context: "verb, quotes selected code into the prompt",
        })`Quote`,
        icon: <QuoteIcon className="size-3" aria-hidden="true" />,
        allowEmpty: true,
        onAction: onQuote,
      }
    : secondaryAction;
  return (
    <DiffCommentAnnotation
      {...props}
      kind="draft"
      text={text}
      // Coming back to a comment must not take the keyboard from the message box.
      focusOnMount={opened === undefined || opened.text !== restored?.text}
      onTextChange={(next) => {
        setText(next);
        latestText.current = next;
        unsent.save({ anchor, text: next });
      }}
      onCancel={() => {
        forget();
        onCancel();
      }}
      onComment={(submitted) => {
        forget();
        onComment(submitted);
      }}
      {...(action
        ? {
            secondaryAction: {
              ...action,
              onAction: (submitted: string) => {
                forget();
                action.onAction(submitted);
              },
            },
          }
        : {})}
    />
  );
}
