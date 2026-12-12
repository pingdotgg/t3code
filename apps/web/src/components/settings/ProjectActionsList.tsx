import type { ProjectScript, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { settleProjectScript } from "@t3tools/shared/projectScripts";
import { T, useGT } from "gt-react";
import { SettingsIcon } from "lucide-react";
import { shortcutLabelForCommand } from "../../keybindings";
import { commandForProjectScript } from "../../projectScripts";
import { ScriptIcon } from "../projectScriptEditor";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsRow } from "./settingsLayout";

export function ProjectActionsList({
  scripts,
  keybindings,
  disabled,
  onEdit,
}: {
  scripts: readonly ProjectScript[];
  keybindings: ResolvedKeybindingsConfig;
  disabled: boolean;
  onEdit: (script: ProjectScript) => void;
}) {
  const gt = useGT();
  if (scripts.length === 0)
    return (
      <p className="px-3 py-2 text-base text-muted-foreground sm:px-4 sm:text-sm">
        <T>No actions configured.</T>
      </p>
    );
  // Settlement runs only the first settle action; older settings can still flag more.
  const settleScript = settleProjectScript(scripts);
  return scripts.map((script) => {
    const shortcutLabel = shortcutLabelForCommand(keybindings, commandForProjectScript(script.id));
    return (
      <SettingsRow
        key={script.id}
        className="group py-2"
        title={
          <span className="flex min-w-0 items-center gap-2">
            <ScriptIcon icon={script.icon} className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{script.name}</span>
            {script.runOnWorktreeCreate ? (
              <span className="shrink-0 rounded-sm border border-border/60 px-1.5 py-px text-2xs font-normal text-muted-foreground">
                {gt({ context: "badge, action runs when a worktree is created" })`setup`}
              </span>
            ) : null}
            {script.runOnSettle && script !== settleScript ? (
              <Tooltip>
                <TooltipTrigger
                  delay={200}
                  render={
                    <span className="shrink-0 rounded-sm border border-warning/40 px-1.5 py-px text-2xs font-normal text-warning">
                      {gt({
                        context: "badge, settle action that does not run",
                      })`on settle · skipped`}
                    </span>
                  }
                />
                <TooltipPopup side="top" className="max-w-72">
                  {gt`Only the first on-settle action runs. Combine the commands in one action.`}
                </TooltipPopup>
              </Tooltip>
            ) : script.runOnSettle ? (
              <span className="shrink-0 rounded-sm border border-border/60 px-1.5 py-px text-2xs font-normal text-muted-foreground">
                <T>on settle</T>
              </span>
            ) : null}
            {script.previewUrl ? (
              <span className="shrink-0 rounded-sm border border-border/60 px-1.5 py-px text-2xs font-normal text-muted-foreground max-sm:hidden">
                <T>preview · desktop only</T>
              </span>
            ) : null}
          </span>
        }
        description={<code className="block max-w-full truncate font-mono">{script.command}</code>}
        control={
          <>
            {shortcutLabel ? (
              <span className="text-xs text-muted-foreground">{shortcutLabel}</span>
            ) : null}
            <span className="flex shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Edit ${{ name: script.name }}`}
                disabled={disabled}
                onClick={() => onEdit(script)}
              >
                <SettingsIcon className="size-3.5" />
              </Button>
            </span>
          </>
        }
      />
    );
  });
}
