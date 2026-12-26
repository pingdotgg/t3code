import { Link } from "@tanstack/react-router";
import { BlocksIcon } from "lucide-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export const GAMES_BAR_HEIGHT = 48;

const GAME_FEATURES = [
  {
    to: "/minecraft-mods",
    title: "Minecraft mods",
    detail: "Install and manage mods in Lunar Client",
    icon: BlocksIcon,
  },
] as const;

export function GamesBar() {
  return (
    <nav
      aria-label="Games"
      className="flex h-12 overflow-x-auto border-t border-border bg-background"
    >
      {GAME_FEATURES.map(({ to, title, detail, icon: Icon }) => (
        <Tooltip key={to}>
          <TooltipTrigger
            render={
              <Link
                to={to}
                className="flex w-72 shrink-0 items-center gap-3 border-r border-border bg-card px-4 text-card-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              />
            }
          >
            <Icon className="size-5 shrink-0 text-primary" />
            <span className="truncate text-sm font-medium">{title}</span>
          </TooltipTrigger>
          <TooltipPopup>{detail}</TooltipPopup>
        </Tooltip>
      ))}
    </nav>
  );
}
