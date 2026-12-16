import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { BotInstructionsPanel } from "./BotInstructionsPanel";
import { BotMemoryPanel } from "./BotMemoryPanel";

type MemoryDrawerTab = "memory" | "instructions";

export function BotMemoryDrawer({
  open,
  onOpenChange,
  environmentId,
  botName,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly botName: string;
}) {
  const gt = useGT();
  const [tab, setTab] = useState<MemoryDrawerTab>("memory");

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right">
        <SheetHeader>
          <SheetTitle>{gt`Memory & instructions`}</SheetTitle>
          <SheetDescription>
            {gt`Persistent notes and standing rules for ${{ name: botName }}.`}
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden px-4 pb-4">
          <ToggleGroup
            variant="segmented"
            size="sm"
            aria-label={gt`Memory and instructions`}
            value={[tab]}
            onValueChange={(next) => {
              const selected = next[0];
              if (selected === "memory" || selected === "instructions") setTab(selected);
            }}
          >
            <Toggle value="memory">
              {gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
            </Toggle>
            <Toggle value="instructions">{gt`Standing instructions`}</Toggle>
          </ToggleGroup>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {tab === "memory" ? (
              <BotMemoryPanel environmentId={environmentId} />
            ) : (
              <BotInstructionsPanel environmentId={environmentId} />
            )}
          </div>
        </div>
      </SheetPopup>
    </Sheet>
  );
}
