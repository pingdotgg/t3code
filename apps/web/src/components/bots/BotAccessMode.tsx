import { T, useGT } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";

import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { BOT_ACCESS_MODES, botAccessMode, type BotAccessMode } from "./botAbilities.logic";

/** Full access, or a narrower preset; Custom shows each ability and the raw lists. */
export function BotAccessModeToggle({
  allow,
  disabled,
  onChange,
}: {
  readonly allow: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (mode: BotAccessMode) => void;
}) {
  const gt = useGT();
  return (
    <ToggleGroup
      className="max-w-full flex-wrap *:flex-auto"
      aria-label={gt`Access`}
      disabled={disabled}
      value={[botAccessMode(allow)]}
      onValueChange={(next) => {
        const mode = BOT_ACCESS_MODES.find((candidate) => candidate === next[0]);
        if (mode !== undefined) onChange(mode);
      }}
    >
      {BOT_ACCESS_MODES.map((mode) => (
        <ToggleGroupItem key={mode} value={mode}>
          {mode === "full" ? (
            <T>Full access</T>
          ) : mode === "files" ? (
            <T>Files only</T>
          ) : mode === "filesShell" ? (
            <T>Files + shell</T>
          ) : (
            <T>Custom</T>
          )}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/** Shown while a bot has full access: what that means, and a nudge to give it less. */
export function BotFullAccessNote() {
  return (
    <div
      role="note"
      className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs"
    >
      <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-icon-muted" aria-hidden />
      <p className="text-pretty text-muted-foreground">
        <T>
          This bot can use every tool a normal thread can, including the shell, in conversations you
          start and your routines. Anyone else gets its files, browser and helpers only. Give it
          only what it needs: pick Files only or Files + shell, or Custom to choose each ability.
        </T>
      </p>
    </div>
  );
}
