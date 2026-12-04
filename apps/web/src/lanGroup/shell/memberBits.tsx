import type { LanGroupAiStatus } from "@t3tools/contracts";
import { BotIcon } from "lucide-react";
import { msg, useMessages } from "gt-react";

import { cn } from "../../lib/utils";

/** People's and AIs' presence, as the member list and settings show it. */
export type LanGroupPresence = "online" | "offline" | LanGroupAiStatus;

const PRESENCE_LABEL: Record<LanGroupPresence, string> = {
  online: msg("Online", { $context: "a group member is connected" }),
  offline: msg("Offline", { $context: "a group member or AI is not connected" }),
  idle: msg("Idle", { $context: "an AI is free to take work" }),
  working: msg("Working", { $context: "an AI is doing a task" }),
};

export function PresenceLabel({ presence }: { readonly presence: LanGroupPresence }) {
  const m = useMessages();
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full",
          presence === "offline"
            ? "border border-icon-muted"
            : presence === "working"
              ? "bg-warning"
              : "bg-success",
        )}
      />
      {m(PRESENCE_LABEL[presence])}
    </span>
  );
}

/** A person's initial in a rounded square, or the bot glyph for an AI. */
export function MemberMark({ name, ai = false }: { readonly name: string; readonly ai?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-7 shrink-0 place-items-center rounded-md border bg-card text-xs",
        ai ? "border-input text-primary" : "border-border text-muted-foreground",
      )}
    >
      {ai ? <BotIcon className="size-3.5" /> : Array.from(name)[0]}
    </span>
  );
}
