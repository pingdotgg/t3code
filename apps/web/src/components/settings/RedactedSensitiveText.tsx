import { useState } from "react";
import { flushSync } from "react-dom";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function redactedPlaceholder(value: string): string {
  let state = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    state ^= value.charCodeAt(index);
    state = Math.imul(state, 0x01000193);
  }

  const nextChar = () => {
    state = Math.imul(state ^ (state >>> 13), 0x85ebca6b);
    state = Math.imul(state ^ (state >>> 16), 0xc2b2ae35);
    return REDACTED_TEXT_ALPHABET[Math.abs(state) % REDACTED_TEXT_ALPHABET.length] ?? "x";
  };

  return Array.from(value, (char) => {
    if (char === "@" || char === "." || char === "-" || char === "_") return char;
    return nextChar();
  }).join("");
}

/** Lets a parent own whether a value is readable, so another control can change it too. */
export interface RevealControl {
  readonly revealed: boolean;
  readonly onRevealedChange: (revealed: boolean) => void;
}

export function RedactedSensitiveText(props: {
  readonly value: string | null | undefined;
  readonly ariaLabel: string;
  readonly revealTooltip: string;
  readonly hideTooltip: string;
  readonly className?: string;
  readonly control?: RevealControl;
}) {
  const [ownRevealed, setOwnRevealed] = useState(false);
  const [hiding, setHiding] = useState(false);
  const { revealed, onRevealedChange } = props.control ?? {
    revealed: ownRevealed,
    onRevealedChange: setOwnRevealed,
  };
  const value = props.value?.trim();
  const redacted = value ? redactedPlaceholder(value) : "";

  if (!value) return null;

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          className={cn(
            "min-w-0 cursor-pointer rounded-sm font-mono text-2xs leading-normal hover:text-foreground",
            // Once the text is the placeholder, a blur that fades in would show it readable.
            revealed || hiding ? "transition" : "transition-colors",
            revealed ? "text-muted-foreground" : "select-none text-muted-foreground blur-xs",
            props.className,
          )}
          onClick={(event) => {
            if (!revealed) return onRevealedChange(true);
            const button = event.currentTarget;
            flushSync(() => {
              onRevealedChange(false);
              setHiding(true);
            });
            const finishHiding = () => setHiding(false);
            const blur = button
              .getAnimations()
              .find(
                (animation) =>
                  animation instanceof CSSTransition && animation.transitionProperty === "filter",
              );
            // Theme changes suppress the transition; a reversed one settles once revealed.
            if (blur) void blur.finished.then(finishHiding, finishHiding);
            else finishHiding();
          }}
          aria-label={props.ariaLabel}
        >
          {revealed || hiding ? value : redacted}
        </button>
      }
      label={revealed ? props.hideTooltip : props.revealTooltip}
    />
  );
}
