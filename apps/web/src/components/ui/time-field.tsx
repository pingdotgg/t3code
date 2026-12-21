import { T, useGT } from "gt-react";
import { ClockIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  DEFAULT_TIME_SLOTS,
  filterTimeOptions,
  normalizeHHMM,
  parseHHMM,
  parseTimeInput,
  type TimeParseOptions,
} from "@t3tools/client-runtime/time-field";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatTimeOfDay, getTimeOfDayFormatInfo } from "~/timestampFormat";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "./combobox";

export interface TimeFieldProps {
  readonly id?: string | undefined;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly size?: "sm" | "default" | "lg" | undefined;
  readonly timestampFormat?: TimestampFormat | undefined;
  readonly required?: boolean | undefined;
  /** Keep invalid typed text visible on blur and emit `""` so form submit validates instead of using a stale time. */
  readonly allowInvalid?: boolean | undefined;
  readonly className?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly "aria-describedby"?: string | undefined;
}

export function TimeField({
  id,
  value,
  onValueChange,
  size = "default",
  timestampFormat: timestampFormatProp,
  required = false,
  allowInvalid = false,
  className,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
}: TimeFieldProps) {
  const gt = useGT();
  const clientTimestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const timestampFormat = timestampFormatProp ?? clientTimestampFormat;
  const formatInfo = getTimeOfDayFormatInfo(timestampFormat);
  const normalizedValue = normalizeHHMM(value);
  const parsedCurrent = parseHHMM(normalizedValue);
  const preferredPeriod: "am" | "pm" | undefined =
    parsedCurrent === null ? undefined : parsedCurrent.hours >= 12 ? "pm" : "am";

  const formatSlot = (slot: string) => (slot ? formatTimeOfDay(slot, timestampFormat) : "");
  const formattedValue = formatSlot(normalizedValue);

  const [draftQuery, setDraftQuery] = useState<string | null>(null);
  const [committedInvalid, setCommittedInvalid] = useState(false);
  const [prevNormalizedValue, setPrevNormalizedValue] = useState(normalizedValue);
  const [valueRevision, setValueRevision] = useState(0);
  // Mirror draftQuery synchronously with its revision so focus-out + blur never commit twice or overwrite external updates.
  const draftQueryRef = useRef<{ readonly text: string; readonly revision: number } | null>(null);
  const selectOnMouseUpRef = useRef(false);
  const hasScrolledOnOpenRef = useRef(false);

  let currentRevision = valueRevision;
  if (prevNormalizedValue !== normalizedValue) {
    currentRevision = valueRevision + 1;
    setPrevNormalizedValue(normalizedValue);
    setValueRevision(currentRevision);
    if (!(normalizedValue === "" && committedInvalid)) {
      if (draftQuery !== null) setDraftQuery(null);
      if (committedInvalid) setCommittedInvalid(false);
    }
  }

  const setDraft = (next: string | null) => {
    draftQueryRef.current = next === null ? null : { text: next, revision: currentRevision };
    setDraftQuery(next);
    setCommittedInvalid(false);
  };

  const parseOptions: TimeParseOptions = {
    hour12: formatInfo.hour12,
    ...(formatInfo.hourCycle !== undefined ? { hourCycle: formatInfo.hourCycle } : {}),
    ...(formatInfo.am ? { amTokens: [formatInfo.am] } : {}),
    ...(formatInfo.pm ? { pmTokens: [formatInfo.pm] } : {}),
    ...(preferredPeriod !== undefined ? { preferredPeriod } : {}),
  };

  const items = filterTimeOptions({
    query: draftQuery,
    currentValue: normalizedValue,
    slots: DEFAULT_TIME_SLOTS,
    formatSlot,
    parseOptions,
  });

  const hasNoMatches = draftQuery !== null && draftQuery.trim() !== "" && items.length === 0;
  const isInvalidDraft = hasNoMatches || committedInvalid;

  const commitDraft = () => {
    const pending = draftQueryRef.current;
    if (pending === null) return;
    draftQueryRef.current = null;
    if (pending.revision !== currentRevision) {
      setDraftQuery(null);
      return;
    }
    const parsed = parseTimeInput(pending.text, parseOptions);
    if (parsed !== null) {
      setDraftQuery(null);
      setCommittedInvalid(false);
      if (parsed !== normalizedValue) {
        onValueChange(parsed);
      }
      return;
    }
    if (allowInvalid) {
      // Keep the unparsed text visible and clear the committed value so form submission validates it.
      setDraftQuery(pending.text);
      setCommittedInvalid(pending.text.trim() !== "");
      if (normalizedValue !== "") {
        onValueChange("");
      }
      return;
    }
    setDraftQuery(null);
    setCommittedInvalid(false);
  };

  const scrollSelectedIntoView = (element: HTMLDivElement | null) => {
    if (!element || draftQuery !== null || hasScrolledOnOpenRef.current) return;
    const viewport = element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!viewport) return;
    hasScrolledOnOpenRef.current = true;
    const center = () => {
      if (!element.isConnected || !viewport.isConnected) return;
      const targetTop = element.offsetTop - viewport.clientHeight / 2 + element.offsetHeight / 2;
      viewport.scrollTop = Math.max(0, targetTop);
    };
    const win = element.ownerDocument.defaultView;
    if (win) {
      win.requestAnimationFrame(center);
    } else {
      center();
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
        onInputValueChange={(next, details) => {
          if (details.reason === "input-change") {
            setDraft(next);
          } else if (details.reason === "item-press" || details.reason === "escape-key") {
            setDraft(null);
          }
        }}
        onValueChange={(next) => {
          if (typeof next !== "string") return;
          setDraft(null);
          if (next !== normalizedValue) {
            onValueChange(next);
          }
        }}
        onOpenChange={(nextOpen, details) => {
          if (!nextOpen) {
            hasScrolledOnOpenRef.current = false;
            if (details.reason === "escape-key" || details.reason === "item-press") {
              setDraft(null);
            } else {
              commitDraft();
            }
          }
        }}
      >
        <div
          className="relative w-full"
          onKeyDownCapture={(event) => {
            if (event.key === "Enter" && hasNoMatches) {
              // Keep Enter from closing the popup or submitting an enclosing form while invalid text has no matches.
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          <ComboboxInput
            id={id}
            size={size}
            showTrigger={false}
            required={required}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={formatSlot("09:00")}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            aria-invalid={isInvalidDraft || undefined}
            className={cn(
              "w-full [&_input]:tabular-nums",
              size === "sm" ? "[&_input]:pe-8" : "[&_input]:pe-9",
            )}
            onMouseDown={(event) => {
              const win = event.currentTarget.ownerDocument.defaultView;
              if (
                event.currentTarget.ownerDocument.activeElement !== event.currentTarget &&
                win?.matchMedia("(pointer: fine)").matches
              ) {
                selectOnMouseUpRef.current = true;
              }
            }}
            onFocus={(event) => {
              const win = event.currentTarget.ownerDocument.defaultView;
              if (win?.matchMedia("(pointer: fine)").matches) {
                event.currentTarget.select();
              }
            }}
            onMouseUp={(event) => {
              if (selectOnMouseUpRef.current) {
                event.preventDefault();
                selectOnMouseUpRef.current = false;
              }
            }}
            onKeyDown={() => {
              selectOnMouseUpRef.current = false;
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
