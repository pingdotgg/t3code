import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { BotInstructionsPanel } from "./BotInstructionsPanel";
import { BotMemoryPanel } from "./BotMemoryPanel";

export type BotMemoryTab = "memory" | "instructions";

export interface BotMemoryInstructionsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly activeTab?: BotMemoryTab | undefined;
  readonly onTabChange?: ((tab: BotMemoryTab) => void) | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly showMemory?: boolean | undefined;
  readonly showInstructions?: boolean | undefined;
}

export function BotMemoryInstructionsPanel({
  environmentId,
  activeTab: controlledTab,
  onTabChange,
  onBack,
  showMemory = true,
  showInstructions = true,
}: BotMemoryInstructionsPanelProps) {
  const gt = useGT();
  const [uncontrolledTab, setUncontrolledTab] = useState<BotMemoryTab>("memory");
  const requestedTab = controlledTab ?? uncontrolledTab;
  const showTabs = showMemory && showInstructions;
  const activeTab: BotMemoryTab = showTabs ? requestedTab : showMemory ? "memory" : "instructions";
  const setActiveTab = (tab: BotMemoryTab) => {
    onTabChange?.(tab);
    if (controlledTab === undefined) setUncontrolledTab(tab);
  };
  const headerTitle = showTabs
    ? gt`Memory & instructions`
    : showMemory
      ? gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`
      : gt`Standing instructions`;

  return (
    <section
      aria-label={headerTitle}
      data-bot-memory-instructions-panel={activeTab}
      tabIndex={-1}
      className="flex min-w-0 flex-col outline-none"
    >
      {onBack !== undefined ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/65 px-2 py-2">
          <Button size="xs" variant="ghost" onClick={onBack}>
            <ArrowLeftIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
            {gt`Back`}
          </Button>
          <span className="min-w-0 truncate pe-2.5 text-2xs font-medium text-muted-foreground">
            {headerTitle}
          </span>
        </div>
      ) : null}
      {showTabs ? (
        <div className="px-2 pt-2 pb-0.5">
          <div
            role="tablist"
            aria-label={gt`Memory and instructions`}
            className="grid grid-cols-2 items-center gap-0.5 rounded-lg bg-black/[0.04] p-0.5 dark:bg-white/[0.06]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "memory"}
              onClick={() => setActiveTab("memory")}
              className={cn(
                "inline-flex h-7 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                activeTab === "memory"
                  ? "bg-background text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="truncate">
                {gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "instructions"}
              onClick={() => setActiveTab("instructions")}
              className={cn(
                "inline-flex h-7 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                activeTab === "instructions"
                  ? "bg-background text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="truncate">{gt`Standing instructions`}</span>
            </button>
          </div>
        </div>
      ) : null}
      <div className="min-w-0">
        {activeTab === "memory" && showMemory ? (
          <BotMemoryPanel environmentId={environmentId} />
        ) : showInstructions ? (
          <BotInstructionsPanel environmentId={environmentId} />
        ) : null}
      </div>
    </section>
  );
}
