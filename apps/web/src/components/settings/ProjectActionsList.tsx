import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import { T, useGT } from "gt-react";
import { shortcutLabelForCommand } from "../../keybindings";
import { commandForProjectScript } from "../../projectScripts";
import { ScriptIcon } from "../projectScriptEditor";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsItem } from "./SettingsItem";

export function ProjectActionsList({
  scripts,
  keybindings,
  disabled,
  shared = false,
  onEdit,
}: {
  scripts: readonly ProjectScript[];
  keybindings: ResolvedKeybindingsConfig;
  disabled: boolean;
  /** The list for every project, whose section already says what an action is. */
  shared?: boolean;
  onEdit: (script: ProjectScript) => void;
}) {
  const gt = useGT();
  if (scripts.length === 0)
    return (
      <SettingsEmpty>
        {shared ? (
          <T>No shared actions yet.</T>
        ) : (
          <T>No actions yet. An action is a command you run from the top bar, like a dev server.</T>
        )}
      </SettingsEmpty>
    );
  return scripts.map((script) => {
    const shortcutLabel = shortcutLabelForCommand(keybindings, commandForProjectScript(script.id));
    const runs = [
      ...(script.runOnWorktreeCreate ? [gt`Runs in new worktrees`] : []),
      ...(script.runOnSettle ? [gt`Runs on settle`] : []),
      ...(script.previewUrl ? [gt`Opens a preview`] : []),
    ];
    return (
      <SettingsItem
        key={script.id}
        icon={<ScriptIcon icon={script.icon} />}
        name={script.name}
        detail={
          <code dir="ltr" className="font-mono">
            {script.command}
          </code>
        }
        onOpen={disabled ? undefined : () => onEdit(script)}
        openLabel={gt`Edit ${{ name: script.name }}`}
        actions={
          runs.length > 0 || shortcutLabel ? (
            <span className="pointer-events-none flex items-center gap-3 text-xs text-muted-foreground">
              {runs.length > 0 ? <span className="max-sm:hidden">{runs.join(", ")}</span> : null}
              {shortcutLabel ? <span>{shortcutLabel}</span> : null}
            </span>
          ) : undefined
        }
      />
    );
  });
}
