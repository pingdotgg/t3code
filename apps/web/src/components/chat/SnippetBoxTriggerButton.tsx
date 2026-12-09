import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BookmarkIcon } from "lucide-react";
import { memo } from "react";

import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { selectThreadSnippets, useSnippetBoxStore } from "~/state/snippetBoxStore";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle } from "../ui/toggle";

export const SnippetBoxTriggerButton = memo(function SnippetBoxTriggerButton({
  threadRef,
  className,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string;
}) {
  const gt = useGT();
  const count = useSnippetBoxStore(
    (state) => selectThreadSnippets(state.byThreadKey, threadRef).length,
  );
  const isActive = useRightPanelStore(
    (state) => selectActiveRightPanelSurface(state.byThreadKey, threadRef)?.kind === "snippets",
  );

  const handleToggle = () => {
    const store = useRightPanelStore.getState();
    if (isActive) {
      store.closeSurface(threadRef, "snippets");
      return;
    }
    store.open(threadRef, "snippets");
  };

  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          variant="ghost"
          size="sm"
          pressed={isActive}
          onPressedChange={handleToggle}
          aria-label={gt`Toggle session snippets`}
          data-snippet-box-trigger="true"
          className={cn("shrink-0 [-webkit-app-region:no-drag]", className)}
        />
      }
      label={count > 0 ? gt`Session snippets (${{ count }})` : gt`Session snippets`}
    >
      <BookmarkIcon className="size-4" aria-hidden />
      {count > 0 ? <span className="font-mono text-xs leading-none">{count}</span> : null}
    </SharedTooltipTrigger>
  );
});
