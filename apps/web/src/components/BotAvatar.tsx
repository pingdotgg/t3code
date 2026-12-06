import type { Bot } from "@t3tools/contracts";

import { cn } from "~/lib/utils";

const AVATAR_COLORS = [
  "bg-sky-600",
  "bg-emerald-600",
  "bg-violet-600",
  "bg-amber-600",
  "bg-rose-600",
  "bg-teal-600",
  "bg-indigo-600",
  "bg-orange-600",
];

function avatarColor(botId: string): string {
  let hash = 0;
  for (const char of botId) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

/** A bot's first letter on a color picked from its id; bots carry no logos. */
export function BotAvatar(props: { bot: Pick<Bot, "id" | "name">; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-white",
        avatarColor(props.bot.id),
        props.className,
      )}
    >
      {[...props.bot.name][0]?.toUpperCase()}
    </span>
  );
}
