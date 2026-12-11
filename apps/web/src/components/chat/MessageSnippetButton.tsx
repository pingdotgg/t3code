import type { ScopedThreadRef } from "@t3tools/contracts";
import { BookmarkPlusIcon, CheckIcon } from "lucide-react";
import { useGT } from "gt-react";
import { selectThreadSnippets, useSnippetBoxStore } from "~/state/snippetBoxStore";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
export function MessageSnippetButton({
  threadRef,
  messageId,
  text,
}: {
  threadRef: ScopedThreadRef;
  messageId: string;
  text: string;
}) {
  const gt = useGT();
  const saved = useSnippetBoxStore((s) =>
    selectThreadSnippets(s.byThreadKey, threadRef).some((item) => item.messageId === messageId),
  );
  const label = saved ? gt`Message saved as snippet` : gt`Save message as snippet`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          aria-label={label}
          disabled={saved || !text.trim()}
          size="xs"
          variant="ghost-muted"
          onClick={() =>
            useSnippetBoxStore.getState().addSnippet(threadRef, { messageId, text, source: "chat" })
          }
        />
      }
    >
      {saved ? (
        <CheckIcon className="size-3 text-primary" />
      ) : (
        <BookmarkPlusIcon className="size-3" />
      )}
    </SharedTooltipTrigger>
  );
}
