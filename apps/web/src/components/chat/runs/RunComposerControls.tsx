import { useGT } from "gt-react";
import { InfoIcon, PaperclipIcon, TriangleAlertIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { type RunComposerHint, runComposerHintBlocksSend } from "./runComposer.logic";
import type { RunComposerSteering } from "./useRunComposer";

export function useRunComposerHintText(
  hint: RunComposerHint | null,
  blockedReason: string | null,
): string | null {
  const gt = useGT();
  switch (hint) {
    case null:
      return null;
    case "blocked":
      return blockedReason;
    case "slash-command":
      return gt("Slash commands can't be sent to a terminal session");
    case "bang-command":
      return gt("Shell commands can't be sent to a terminal session");
    case "too-long":
      return gt("Too long to send");
    case "too-many-attachments":
      return gt("At most 4 attachments");
    case "attachment-too-large":
      return gt("Each attachment must be under 5 MB");
    case "stuck":
      return gt("Later messages are blocked until the session restarts");
    case "file":
      return gt("Sent as a file the session reads");
    case "flattened":
      return gt("Sent as one line");
    case "driver-bypass":
      return gt("Goes around the supervisor; it won't see this message.");
  }
}

/** The composer footer in a run: who the message goes to, and how or why not it will be sent. */
export function RunComposerControls(props: {
  readonly steering: RunComposerSteering;
  readonly hint: RunComposerHint | null;
  readonly hintText: string | null;
}) {
  const { steering, hint, hintText } = props;
  const gt = useGT();
  const warning = hint !== "blocked" && runComposerHintBlocksSend(hint);
  const HintIcon = warning ? TriangleAlertIcon : hint === "file" ? PaperclipIcon : InfoIcon;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="shrink-0 text-muted-foreground text-xs">{gt("To")}</span>
      <ToggleGroup
        aria-label={gt("Send to")}
        variant="segmented"
        value={[steering.recipient]}
        onValueChange={(next) => {
          const value = next[0];
          if (value === "supervisor" || value === "driver") steering.onRecipientChange(value);
        }}
      >
        <Toggle value="supervisor">{gt("Supervisor")}</Toggle>
        <Toggle value="driver">{gt("Driver")}</Toggle>
      </ToggleGroup>
      {hintText === null ? null : (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                className={cn(
                  "flex min-w-0 items-center gap-1 ps-1 text-xs",
                  warning ? "text-warning-foreground" : "text-muted-foreground",
                )}
              />
            }
          >
            <HintIcon aria-hidden="true" className="size-3 shrink-0" />
            <span className="min-w-0 truncate">{hintText}</span>
          </TooltipTrigger>
          <TooltipPopup side="top">{hintText}</TooltipPopup>
        </Tooltip>
      )}
    </div>
  );
}
