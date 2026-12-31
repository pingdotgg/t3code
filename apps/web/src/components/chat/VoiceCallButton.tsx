import type { PointerEvent } from "react";
import { useGT } from "gt-react";
import { PhoneIcon, PhoneOffIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const keepFocus = (event: PointerEvent) => event.preventDefault();

type VoiceCallButtonProps = {
  readonly active: boolean;
  readonly disabled?: boolean | undefined;
  readonly onToggle: () => void;
};

/**
 * Starts or hangs up a hands-free voice call on the active thread. Sits next to the composer mic
 * and keeps the same pill footprint.
 */
export function VoiceCallButton({ active, disabled, onToggle }: VoiceCallButtonProps) {
  const gt = useGT();
  const label = active ? gt`Hang up voice call` : gt`Call thread`;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-pill"
          variant={active ? "destructive-outline" : "ghost"}
          data-voice-call-button="true"
          aria-label={label}
          aria-pressed={active}
          disabled={!active && disabled}
          onPointerDown={keepFocus}
          onClick={onToggle}
          className="shrink-0"
        />
      }
      label={active ? gt`Hang up voice call` : gt`Call thread (live voice)`}
    >
      {active ? <PhoneOffIcon className="size-4" /> : <PhoneIcon className="size-4" />}
    </SharedTooltipTrigger>
  );
}
