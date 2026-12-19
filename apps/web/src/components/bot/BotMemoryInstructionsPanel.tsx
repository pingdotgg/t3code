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
}

export function BotMemoryInstructionsPanel({
  environmentId,
  activeTab: controlledTab,
  onTabChange,
  onBack,
}: BotMemoryInstructionsPanelProps) {
  const gt = useGT();
  const [uncontrolledTab, setUncontrolledTab] = useState<BotMemoryTab>("memory");
  const activeTab = controlledTab ?? uncontrolledTab;
  const setActiveTab = (tab: BotMemoryTab) => {
    onTabChange?.(tab);
    if (controlledTab === undefined) setUncontrolledTab(tab);
  };

  return (
    <section
      aria-label={gt`Memory & instructions`}
      data-bot-memory-instructions-panel={activeTab}
      tabIndex={-1}
      className="flex min-w-0 flex-col outline-none"
    >
      {onBack !== undefined ? (
        <div className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
          <Button size="xs" variant="ghost" onClick={onBack}>
            <ArrowLeftIcon className="size-3.5" aria-hidden strokeWidth={1.5} />
            {gt`Back`}
          </Button>
          <span className="min-w-0 truncate pr-2 text-xs font-medium text-muted-foreground">
            {gt`Memory & instructions`}
          </span>
        </div>
      ) : null}
      <div className="flex h-12 shrink-0 items-center border-b border-border/60 px-4">
        <div
          role="tablist"
          aria-label={gt`Memory and instructions`}
          className="flex min-w-0 flex-1 items-center gap-0.5 rounded-lg border border-border/60 bg-muted/60 p-0.75"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "memory"}
            onClick={() => setActiveTab("memory")}
            className={cn(
              "inline-flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              activeTab === "memory"
                ? "bg-background text-foreground shadow-2xs ring-1 ring-border/50"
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
              "inline-flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              activeTab === "instructions"
                ? "bg-background text-foreground shadow-2xs ring-1 ring-border/50"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span className="truncate">{gt`Standing instructions`}</span>
          </button>
        </div>
      </div>
      <div className="min-w-0">
        {activeTab === "memory" ? (
          <BotMemoryPanel environmentId={environmentId} />
        ) : (
          <BotInstructionsPanel environmentId={environmentId} />
        )}
      </div>
    </section>
  );
}
