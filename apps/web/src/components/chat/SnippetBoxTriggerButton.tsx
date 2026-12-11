import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BookmarkIcon } from "lucide-react";
import { memo } from "react";

import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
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
          aria-label={gt`Toggle saved items`}
          data-snippet-box-trigger="true"
          className={cn("shrink-0 [-webkit-app-region:no-drag]", className)}
        />
      }
      label={gt`Saved items`}
    >
      <BookmarkIcon className="size-4" aria-hidden />
    </SharedTooltipTrigger>
  );
});
