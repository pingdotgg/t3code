import { T, useGT } from "gt-react";
import { ClockIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { TimestampFormat } from "@t3tools/contracts/settings";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatTimeOfDay, getTimeOfDayDayPeriods, resolveHour12 } from "~/timestampFormat";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "./combobox";
import {
  buildTimeSlots,
  DEFAULT_TIME_SLOTS,
  filterTimeOptions,
  normalizeHHMM,
  parseHHMM,
  parseTimeInput,
} from "./time-field.logic";

export interface TimeFieldProps {
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly size?: "sm" | "default" | "lg" | undefined;
  readonly stepMinutes?: number | undefined;
  readonly timestampFormat?: TimestampFormat | undefined;
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly required?: boolean | undefined;
  readonly className?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly "aria-describedby"?: string | undefined;
  readonly "aria-invalid"?: boolean | undefined;
}

export function TimeField({
  id,
  name,
  value,
  onValueChange,
  size = "default",
  stepMinutes = 15,
  timestampFormat: timestampFormatProp,
  placeholder,
  disabled = false,
  required = false,
  className,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
}: TimeFieldProps) {
  const gt = useGT();
  const clientTimestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const timestampFormat = timestampFormatProp ?? clientTimestampFormat;
  const hour12 = resolveHour12(timestampFormat);
  const periods = getTimeOfDayDayPeriods(timestampFormat);
  const normalizedValue = normalizeHHMM(value);
  const parsedCurrent = parseHHMM(normalizedValue);
  const preferredPeriod: "am" | "pm" | undefined =
    parsedCurrent === null ? undefined : parsedCurrent.hours >= 12 ? "pm" : "am";

  const slots = stepMinutes === 15 ? DEFAULT_TIME_SLOTS : buildTimeSlots(stepMinutes);
  const formatSlot = (slot: string) => (slot ? formatTimeOfDay(slot, timestampFormat) : "");
  const formattedValue = formatSlot(normalizedValue);

  const [draftQuery, setDraftQuery] = useState<string | null>(null);
  const selectOnMouseUpRef = useRef(false);
  const hasScrolledOnOpenRef = useRef(false);

  const parseOptions = {
    hour12,
    ...(periods.am ? { amTokens: [periods.am] } : {}),
    ...(periods.pm ? { pmTokens: [periods.pm] } : {}),
    ...(preferredPeriod !== undefined ? { preferredPeriod } : {}),
  };

  const items = filterTimeOptions({
    query: draftQuery ?? "",
    currentValue: normalizedValue,
    slots,
    formatSlot,
    parseOptions,
  });

  const commitDraft = () => {
    if (draftQuery === null) return;
    const parsed = parseTimeInput(draftQuery, parseOptions);
    setDraftQuery(null);
    if (parsed !== null && parsed !== normalizedValue) {
      onValueChange(parsed);
    }
  };

  const scrollSelectedIntoView = (element: HTMLDivElement | null) => {
    if (!element || draftQuery !== null || hasScrolledOnOpenRef.current) return;
    hasScrolledOnOpenRef.current = true;
    const win = element.ownerDocument.defaultView;
    if (win) {
      win.requestAnimationFrame(() => {
        element.scrollIntoView({ block: "center" });
      });
    } else {
      element.scrollIntoView({ block: "center" });
    }
  };

  return (
    <div className={cn("relative w-full min-w-0", className)}>
      <Combobox
        items={items}
        filteredItems={items}
        value={normalizedValue || null}
        inputValue={draftQuery ?? formattedValue}
        itemToStringLabel={formatSlot}
        autoHighlight
        disabled={disabled}
        onInputValueChange={(next, details) => {
          if (details.reason === "input-change" || details.reason === "input-clear") {
            setDraftQuery(next);
          } else if (details.reason === "item-press" || details.reason === "escape-key") {
            setDraftQuery(null);
          }
        }}
        onValueChange={(next) => {
          setDraftQuery(null);
          if (typeof next === "string" && next !== normalizedValue) {
            onValueChange(next);
          }
        }}
        onOpenChange={(nextOpen, details) => {
          if (!nextOpen) {
            hasScrolledOnOpenRef.current = false;
            if (details.reason === "escape-key" || details.reason === "item-press") {
              setDraftQuery(null);
            } else {
              commitDraft();
            }
          }
        }}
      >
        <div className="relative w-full">
          <ComboboxInput
            id={id}
            name={name}
            size={size}
            showTrigger={false}
            required={required}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={placeholder ?? formatSlot("09:00")}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            aria-invalid={ariaInvalid}
            className={cn(
              "w-full [&_input]:tabular-nums",
              size === "sm" ? "[&_input]:pe-8" : "[&_input]:pe-9",
            )}
            onFocus={(event) => {
              const win = event.currentTarget.ownerDocument.defaultView;
              if (win?.matchMedia("(pointer: fine)").matches) {
                event.currentTarget.select();
                selectOnMouseUpRef.current = true;
              }
            }}
            onMouseUp={(event) => {
              if (selectOnMouseUpRef.current) {
                event.preventDefault();
                selectOnMouseUpRef.current = false;
              }
            }}
            onBlur={() => {
              selectOnMouseUpRef.current = false;
              commitDraft();
            }}
          />
          <ClockIcon
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted-foreground",
              size === "sm" ? "end-2.5 size-3.5" : "end-3 size-4",
            )}
          />
        </div>
        <ComboboxPopup
          align="start"
          aria-label={gt`Choose time`}
          className="min-w-[max(var(--anchor-width),9rem)] rounded-xl"
        >
          <ComboboxEmpty>
            <T>Not a valid time</T>
          </ComboboxEmpty>
          <ComboboxList
            scrollAreaClassName="max-h-[min(15.5rem,var(--available-height))]"
            className="not-empty:p-2"
          >
            {(slot: string) => (
              <ComboboxItem
                key={slot}
                ref={slot === normalizedValue ? scrollSelectedIntoView : undefined}
                value={slot}
                selectedFill={false}
                className={cn(
                  "min-h-10 rounded-lg px-3 whitespace-nowrap tabular-nums sm:min-h-9",
                  slot === normalizedValue &&
                    "bg-primary! text-primary-foreground! data-highlighted:bg-primary! data-highlighted:text-primary-foreground!",
                )}
              >
                {formatSlot(slot)}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
    </div>
  );
}
