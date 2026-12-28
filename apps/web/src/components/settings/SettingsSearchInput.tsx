import { SearchIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { type ComponentProps, type KeyboardEvent, type ReactNode, type Ref } from "react";

import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";

/** The one search field of Settings: icon, text, and a clear button once there is something to clear. */
export function SettingsSearchInput({
  label,
  value,
  onChange,
  onKeyDown,
  icon,
  inputRef,
  ...props
}: Pick<
  ComponentProps<typeof InputGroupInput>,
  "placeholder" | "autoFocus" | "disabled" | "maxLength"
> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Keys the field itself leaves alone. Never sees those of an input method. */
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  /** Replaces the magnifier, such as with a spinner. */
  icon?: ReactNode;
  inputRef?: Ref<HTMLInputElement> | undefined;
}) {
  const gt = useGT();
  return (
    <InputGroup>
      <InputGroupAddon>{icon ?? <SearchIcon aria-hidden />}</InputGroupAddon>
      {/* Native search inputs clear on Escape even during IME composition. */}
      <InputGroupInput
        {...props}
        ref={inputRef}
        type="text"
        role="searchbox"
        enterKeyHint="search"
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) {
            event.stopPropagation();
            return;
          }
          const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
          if (event.key === "Escape" && !modified && (value || event.repeat)) {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
            return;
          }
          onKeyDown?.(event);
        }}
      />
      {value ? (
        <InputGroupAddon align="inline-end">
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Clear search`}
            disabled={props.disabled}
            onClick={(event) => {
              onChange("");
              event.currentTarget
                .closest('[data-slot="input-group"]')
                ?.querySelector("input")
                ?.focus();
            }}
          >
            <XIcon />
          </Button>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}
