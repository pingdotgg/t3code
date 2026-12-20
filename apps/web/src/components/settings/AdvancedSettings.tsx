import { useUiTranslation } from "../../hooks/useUiTranslation";

import { ChevronRightIcon } from "lucide-react";
import { createContext, type ReactNode, use, useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { useSettingsSearchTargetId } from "./settingsLayout";

const AdvancedSettingsOpenContext = createContext(true);

/** False inside a collapsed fold that keeps its rows mounted, so a row can pause background work. */
export const useAdvancedSettingsOpen = () => use(AdvancedSettingsOpenContext);

/**
 * Folds power-user rows at the end of a section. `targetIds` names the search targets inside, so a
 * search jump opens the fold before its row mounts.
 */
export function AdvancedSettings({
  targetIds,
  ariaLabel,
  keepsState = false,
  children,
}: {
  readonly targetIds: ReadonlyArray<string>;
  readonly ariaLabel?: string;
  /** Keeps the rows mounted once opened, for a fold holding work in progress such as a recording. */
  readonly keepsState?: boolean;
  readonly children: ReactNode;
}) {
  const t = useUiTranslation();
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  if (open && !opened) setOpened(true);
  const searchTargetId = useSettingsSearchTargetId();
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(null);
  if (seenSearchTargetId !== searchTargetId) {
    setSeenSearchTargetId(searchTargetId);
    if (searchTargetId !== null && targetIds.includes(searchTargetId)) setOpen(true);
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        aria-label={ariaLabel}
        className="group flex min-h-10 w-full items-center gap-1.5 rounded-b-xl px-3 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-panel-open:rounded-none sm:px-4"
      >
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
        {t("Advanced")}
      </CollapsibleTrigger>
      <CollapsiblePanel keepMounted={keepsState && opened}>
        <div className="border-t border-border/50 *:not-first:border-t *:not-first:border-border/50 [&_[data-slot=settings-row]]:rounded-none">
          <AdvancedSettingsOpenContext value={open}>{children}</AdvancedSettingsOpenContext>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
