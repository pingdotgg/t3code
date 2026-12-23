import { useGT } from "gt-react";
import { BoxIcon, MessageSquareTextIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ResolvedComposerShortcutChip } from "./composerShortcutChips.logic";

interface ComposerSkillShortcutsProps {
  readonly chips: ReadonlyArray<ResolvedComposerShortcutChip>;
  readonly centered: boolean;
  readonly sendDisabled: boolean;
  readonly onActivate: (chip: ResolvedComposerShortcutChip, mode: "send" | "insert") => void;
  readonly onFocusCapture?: (() => void) | undefined;
  readonly onBlurCapture?: (() => void) | undefined;
}

export function ComposerSkillShortcuts({
  chips,
  centered,
  sendDisabled,
  onActivate,
  onFocusCapture,
  onBlurCapture,
}: ComposerSkillShortcutsProps) {
  const gt = useGT();

  if (chips.length === 0) return null;

  return (
    <div
      data-slot="composer-shortcut-chips"
      data-chat-composer-shortcuts="true"
      role="group"
      aria-label={gt`Quick skill and prompt chips`}
      onFocusCapture={onFocusCapture}
      onBlurCapture={onBlurCapture}
      className={cn(
        "pointer-events-none flex flex-wrap items-center gap-1.5 pb-2",
        centered ? "justify-center pb-2.5" : "justify-start px-1",
      )}
    >
      {chips.map((chip) => {
        const defaultSends = chip.action === "send";
        const hint = sendDisabled
          ? gt`Click to insert`
          : defaultSends
            ? gt`Click to send · Shift-click to insert`
            : gt`Click to insert · Shift-click to send`;

        return (
          <Tooltip key={chip.id}>
            <TooltipTrigger
              delay={300}
              render={
                <Button
                  size="xs"
                  variant="glass"
                  className="pointer-events-auto"
                  data-composer-shortcut-chip={chip.id}
                  data-composer-shortcut-kind={chip.kind}
                  data-composer-shortcut-action={sendDisabled ? "insert" : chip.action}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    const resolvedMode: "send" | "insert" = sendDisabled
                      ? "insert"
                      : event.shiftKey
                        ? defaultSends
                          ? "insert"
                          : "send"
                        : chip.action;
                    onActivate(chip, resolvedMode);
                  }}
                />
              }
            >
              {chip.kind === "skill" ? (
                <BoxIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <MessageSquareTextIcon className="size-3.5" aria-hidden="true" />
              )}
              <span className="max-w-44 truncate">{chip.label}</span>
            </TooltipTrigger>
            <TooltipPopup side="top" variant="glass" className="max-w-72">
              <div className="flex flex-col gap-1">
                {chip.description ? (
                  <span className="line-clamp-2 text-xs">{chip.description}</span>
                ) : null}
                <span className="text-2xs text-muted-foreground">{hint}</span>
              </div>
            </TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}
