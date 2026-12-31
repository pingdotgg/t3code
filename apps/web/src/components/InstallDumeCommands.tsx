import { CLI_INSTALL_PS1_COMMAND, CLI_INSTALL_SH_COMMAND } from "@dume/shared/cliRelease";
import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `dume`, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallDumeCommands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">macOS, Linux</p>
      <CommandBlock command={CLI_INSTALL_SH_COMMAND} />
      <p className="text-xs text-muted-foreground">Windows (PowerShell)</p>
      <CommandBlock command={CLI_INSTALL_PS1_COMMAND} />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">dume</code>. If{" "}
          <code className="font-mono">dume</code> is not found after installing, add the folder the
          installer names to your PATH.
        </T>
      </p>
    </div>
  );
}
