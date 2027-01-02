import { useMessages } from "gt-react";
import {
  Binary,
  Braces,
  CalendarClock,
  Clock,
  Columns2,
  Fingerprint,
  HardDrive,
  KeyRound,
  Link2,
  Network,
  type LucideIcon,
} from "lucide-react";

import { MenuItem, MenuSeparator } from "~/components/ui/menu";
import { Separator } from "~/components/ui/separator";
import { cn } from "~/lib/utils";
import { DEVELOPER_TOOLS, toolLabels, type DeveloperTool } from "./toolboxStore";

export const developerToolIcons: Record<DeveloperTool, LucideIcon> = {
  base64: Binary,
  json: Braces,
  url: Link2,
  timestamp: Clock,
  uuid: Fingerprint,
  cron: CalendarClock,
  diff: Columns2,
  password: KeyRound,
  datastore: HardDrive,
  subnet: Network,
};

export function DeveloperToolMenuItems({ onSelect }: { onSelect: (tool: DeveloperTool) => void }) {
  const messages = useMessages();
  return (
    <>
      <MenuSeparator />
      {DEVELOPER_TOOLS.map((tool) => {
        const Icon = developerToolIcons[tool];
        return (
          <MenuItem key={tool} onClick={() => onSelect(tool)}>
            <Icon />
            {messages(toolLabels[tool])}
          </MenuItem>
        );
      })}
    </>
  );
}

export function DeveloperToolLauncherItems({
  offset,
  highlightIndex,
  onHighlight,
  onSelect,
}: {
  offset: number;
  highlightIndex: number;
  onHighlight: (index: number | ((current: number) => number)) => void;
  onSelect: (tool: DeveloperTool) => void;
}) {
  const messages = useMessages();
  return (
    <>
      <Separator className="my-1.5" />
      {DEVELOPER_TOOLS.map((tool, i) => {
        const Icon = developerToolIcons[tool];
        const index = offset + i;
        const highlighted = highlightIndex === index;
        return (
          <button
            key={tool}
            type="button"
            data-launcher-highlighted={highlighted || undefined}
            onMouseEnter={() => onHighlight(index)}
            onMouseLeave={() => onHighlight((current) => (current === index ? -1 : current))}
            onClick={() => onSelect(tool)}
            className={cn(
              "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-2.5 text-left text-sm transition-colors hover:bg-accent/60",
              highlighted &&
                "bg-accent/60 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
            )}
          >
            <span className="relative inline-flex shrink-0">
              <Icon className="size-4" />
            </span>
            <span className="min-w-0 flex-1 truncate">{messages(toolLabels[tool])}</span>
          </button>
        );
      })}
    </>
  );
}
