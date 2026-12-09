import { GlobeIcon, TerminalIcon } from "lucide-react";

import { cn } from "../lib/utils";

/** The icon an MCP server shows, as a data URL; a generic glyph when it shows none. */
export function McpServerIcon({
  icon,
  command = false,
  className = "size-4",
}: {
  readonly icon: string | undefined;
  readonly command?: boolean;
  readonly className?: string;
}) {
  if (icon !== undefined) {
    return <img src={icon} alt="" className={cn("shrink-0 rounded-row", className)} />;
  }
  const Glyph = command ? TerminalIcon : GlobeIcon;
  return <Glyph aria-hidden className={cn("shrink-0 text-muted-foreground", className)} />;
}
