import { ClockIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { resolveHour12 } from "~/timestampFormat";

import { Button } from "./button";
import type { InputProps } from "./input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./input-group";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "./popover";
import { TimeDial, TimeLists } from "./time-picker-panels";
import { formatTimeText, joinTime, parseTimeText, splitTime } from "./timePicker.logic";

type TimePickerProps = Pick<
  InputProps,
  "id" | "ref" | "disabled" | "required" | "aria-label" | "aria-invalid" | "aria-describedby"
> & {
  /** 24-hour "HH:MM", or "" when unset. */
  readonly value: string;
  /** Called with a new "HH:MM" once it is chosen, or with "" when the field is cleared or unreadable. */
  readonly onChange: (value: string) => void;
  readonly size?: "sm" | "compact" | "default";
  readonly className?: string;
  readonly onNow?: (() => void) | undefined;
};

export function TimePicker({
  value,
  onChange,
  className,
  size = "default",
  disabled,
  onNow,
  ...inputProps
}: TimePickerProps) {
  const gt = useGT();
  const hour12 = useClientSettings((settings) => resolveHour12(settings.timestampFormat));
  const style = useClientSettings((settings) => settings.timePickerStyle);
  // What is being typed. Null while the field shows the value.
  const [text, setText] = useState<string | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const [seenValue, setSeenValue] = useState(value);
  if (value !== seenValue) {
    setSeenValue(value);
    // A time set from outside replaces what was typed. "" is this field unsetting unreadable text.
    if (value !== "") {
      setText(null);
      setUnreadable(false);
    }
  }
  // The popup outlives a close by its exit animation, so each opening gets a fresh panel.
  const [openings, setOpenings] = useState(0);
  const fieldRef = useRef<HTMLDivElement>(null);
  const initialFocusRef = useRef<HTMLElement>(null);
  const Panel = style === "digital" ? TimeLists : TimeDial;

  function change(next: string) {
    setText(null);
    setUnreadable(false);
    if (next !== value) onChange(next);
  }

  function commitText() {
    if (text === null) return;
    const next = text.trim() === "" ? "" : parseTimeText(text);
    if (next !== null) return change(next);
    // Unset rather than restored, so no form saves a time other than the one shown.
    setUnreadable(true);
    if (value !== "") onChange("");
  }

  // The popup stays out of the addon: its mousedown handler, which React also runs for the
  // popup's portal, would move focus from the dial to the field.
  return (
    <Popover
      onOpenChange={(open) => {
        if (open) setOpenings((count) => count + 1);
      }}
    >
      <InputGroup
        ref={fieldRef}
        size={size === "compact" ? "compact" : "default"}
        className={className}
      >
        <InputGroupInput
          {...inputProps}
          nativeInput
          size={size}
          disabled={disabled}
          autoComplete="off"
          placeholder="--:--"
          value={text ?? formatTimeText(value, hour12)}
          onFocus={(event) => event.currentTarget.select()}
          aria-invalid={unreadable || inputProps["aria-invalid"]}
          onChange={(event) => {
            setText(event.target.value);
            setUnreadable(false);
          }}
          onBlur={commitText}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) commitText();
          }}
        />
        <InputGroupAddon align="inline-end">
          <PopoverTrigger
            aria-label={gt`Choose time`}
            disabled={disabled}
            render={<Button size="icon-xs" variant="ghost" />}
          >
            <ClockIcon aria-hidden />
          </PopoverTrigger>
        </InputGroupAddon>
      </InputGroup>
      <PopoverPopup
        anchor={fieldRef}
        align="end"
        padding="compact"
        aria-label={gt`Choose time`}
        initialFocus={initialFocusRef}
      >
        {onNow && (
          <div className="mb-1 flex justify-end">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const now = new Date();
                change(joinTime(now.getHours(), now.getMinutes()));
                setOpenings((count) => count + 1);
                onNow();
              }}
            >{gt`Now`}</Button>
          </div>
        )}
        <Panel
          key={openings}
          value={value}
          hour12={hour12}
          onChange={change}
          initialFocusRef={initialFocusRef}
        />
        <div className="mt-1 flex justify-end">
          <PopoverClose
            render={
              <Button
                size="sm"
                onClick={() => change(joinTime(splitTime(value).hour, splitTime(value).minute))}
              />
            }
          >{gt`Set`}</PopoverClose>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
