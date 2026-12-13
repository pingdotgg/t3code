import { useGT } from "gt-react";
import { useEffect, useRef, type KeyboardEvent } from "react";
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { Button } from "./ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group";
import { cn } from "~/lib/utils";
import { useFindStepShortcutRef } from "~/shortcuts/findStepShortcut";

interface FindBarProps {
  readonly label: string;
  readonly query: string;
  /** The `active/total` count; empty while nothing has been searched. */
  readonly countLabel: string;
  readonly noResults: boolean;
  readonly navigationDisabled: boolean;
  readonly focusRequestId: number;
  readonly onQueryChange: (query: string) => void;
  readonly onStep: (forward: boolean) => void;
  readonly onClose: () => void;
  readonly stepShortcutEnabled?: boolean;
  readonly className?: string;
}

export function FindBar({
  label,
  query,
  countLabel,
  noResults,
  navigationDisabled,
  focusRequestId,
  onQueryChange,
  onStep,
  onClose,
  stepShortcutEnabled = false,
  className,
}: FindBarProps) {
  const gt = useGT();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const findStepRef = useFindStepShortcutRef(stepShortcutEnabled, (delta) => onStep(delta === 1));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses and selects the input DOM node when the bar opens or a find shortcut fires
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Each find shortcut bumps the request id, so an already-open bar refocuses and reselects its query.
  }, [focusRequestId]);

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter" && event.target === inputRef.current) {
      event.preventDefault();
      event.stopPropagation();
      onStep(!event.shiftKey);
    } else if (event.key === "Escape") {
      // From the input or a button the bar's last click left focused.
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  return (
    <div
      ref={findStepRef}
      className={cn(
        "pointer-events-auto absolute top-3 right-3 z-40 w-[min(22rem,calc(100%-1.5rem))]",
        className,
      )}
      onKeyDown={handleKeyDown}
    >
      <InputGroup variant="popover" size="lg" role="search" aria-label={label} className="w-full">
        <InputGroupInput
          ref={inputRef}
          type="search"
          size="sm"
          value={query}
          aria-label={label}
          placeholder={label}
          maxLength={200}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => onQueryChange(event.target.value)}
        />
        <InputGroupAddon align="inline-end" inset="pill">
          <span
            aria-live="polite"
            className={cn(
              "min-w-10 text-center text-xs tabular-nums",
              noResults ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {countLabel}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Previous match`}
            disabled={navigationDisabled}
            onClick={() => onStep(false)}
          >
            <ChevronUpIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Next match`}
            disabled={navigationDisabled}
            onClick={() => onStep(true)}
          >
            <ChevronDownIcon />
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label={gt`Close find`} onClick={onClose}>
            <XIcon />
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
