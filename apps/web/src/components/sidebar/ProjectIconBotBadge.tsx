import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ReactNode } from "react";

import { BotAvatar } from "../bot/BotAvatar";

export type ProjectIconBot = Pick<EnvironmentThreadShell, "id" | "title" | "botConfig">;

/** A project icon with the Bot whose session the row is, badged on its corner. */
export function ProjectIconBotBadge(props: { bot: ProjectIconBot; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0" role="img" aria-label={props.bot.title}>
      {props.children}
      <span className="absolute -right-1.5 -bottom-1.5 flex rounded-full bg-sidebar p-px ring-1 ring-sidebar-border">
        <BotAvatar
          threadId={props.bot.id}
          choice={props.bot.botConfig?.avatar}
          state="idle"
          size={11}
        />
      </span>
    </span>
  );
}
