import {
  INSTALL_POWERSHELL_SCRIPT_URL,
  INSTALL_SCRIPT_URL,
} from "@t3tools/shared/sourceRepository";
import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `ca-desktop`, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">macOS, Linux</p>
      <CommandBlock command={`curl -fsSL ${INSTALL_SCRIPT_URL} | sh`} />
      <p className="text-xs text-muted-foreground">Windows (PowerShell)</p>
      <CommandBlock command={`irm ${INSTALL_POWERSHELL_SCRIPT_URL} | iex`} />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">ca-desktop</code>. If{" "}
          <code className="font-mono">ca-desktop</code> is not found after installing, add the
          folder the installer names to your PATH.
        </T>
      </p>
    </div>
  );
}
