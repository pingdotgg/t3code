import { View } from "react-native";

import { cn } from "../../lib/cn";
import type { SubagentRowTone } from "./threadAgentsPresentation";

const TONE_CLASS = {
  working: "bg-adaptive-sky-600-400",
  approval: "bg-warning-foreground",
  completed: "bg-adaptive-emerald-600-400",
  failed: "bg-adaptive-rose-600-400",
  stopped: "bg-foreground-muted",
} as const satisfies Record<SubagentRowTone, string>;

export const SUBAGENT_TONE_TEXT_CLASS = {
  working: "text-adaptive-sky-600-400",
  approval: "text-warning-foreground",
  completed: "text-adaptive-emerald-600-400",
  failed: "text-adaptive-rose-600-400",
  stopped: "text-foreground-muted",
} as const satisfies Record<SubagentRowTone, string>;

export function SubagentStatusDot({
  tone,
  placement = "inline",
  halo = false,
}: {
  readonly tone: SubagentRowTone;
  readonly placement?: "inline" | "sheet";
  /** A still, translucent ring that marks a running agent in a list. */
  readonly halo?: boolean;
}) {
  const dot = (
    <View
      className={cn(
        "shrink-0 rounded-full",
        placement === "sheet" ? "h-2 w-2" : "h-1.5 w-1.5",
        TONE_CLASS[tone],
      )}
    />
  );
  return halo && tone === "working" ? (
    <View className="size-3.5 items-center justify-center rounded-full bg-adaptive-sky-500-a25-400-a25">
      {dot}
    </View>
  ) : (
    dot
  );
}
