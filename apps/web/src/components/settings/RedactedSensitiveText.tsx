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

/** One reveal state shared by several values, so a single control hides them all. */
export interface SensitiveTextVisibility {
  readonly revealed: boolean;
  readonly onChange: (revealed: boolean) => void;
}

export function RedactedSensitiveText(props: {
  readonly value: string | null | undefined;
  readonly ariaLabel: string;
  readonly revealTooltip: string;
  readonly hideTooltip: string;
  readonly className?: string;
  /** Without it, the text keeps its own reveal state. */
  readonly visibility?: SensitiveTextVisibility | undefined;
}) {
  const [ownRevealed, setOwnRevealed] = useState(false);
  const [hiding, setHiding] = useState(false);
  const { revealed, onChange: setRevealed } = props.visibility ?? {
    revealed: ownRevealed,
    onChange: setOwnRevealed,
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
            "min-w-0 cursor-pointer rounded-sm font-mono text-2xs leading-normal transition hover:text-foreground",
            revealed ? "text-muted-foreground" : "select-none text-muted-foreground blur-xs",
            // Hidden from outside, the placeholder replaces the value at once, so its blur must too.
            !revealed && !hiding && "transition-colors",
            props.className,
          )}
          onClick={(event) => {
            if (!revealed) return setRevealed(true);
            const button = event.currentTarget;
            flushSync(() => {
              setHiding(true);
              setRevealed(false);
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
