import { useLegendListRef } from "~/hooks/useLegendListRef";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  displayFontFamily,
  isMonospaceFamily,
  queryInstalledFontFamilies,
} from "../../appearanceFonts";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxListVirtualized,
  ComboboxPopup,
  ComboboxTrigger,
} from "../ui/combobox";
import { SelectButton } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";

const DEFAULT_FONT_VALUE = "__default__";

function supportsFontEnumeration(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as { queryLocalFonts?: unknown }).queryLocalFonts === "function"
  );
}

type FontEnumerationState =
  | { readonly status: "unknown" }
  | { readonly status: "granted"; readonly families: readonly string[] }
  | { readonly status: "unavailable" };

let enumerationState: FontEnumerationState = supportsFontEnumeration()
  ? { status: "unknown" }
  : { status: "unavailable" };
const enumerationListeners = new Set<() => void>();

function subscribeToEnumeration(listener: () => void): () => void {
  probeAlreadyGrantedPermission();
  enumerationListeners.add(listener);
  return () => enumerationListeners.delete(listener);
}

function readEnumerationState(): FontEnumerationState {
  return enumerationState;
}

let enumerationLoad: Promise<void> | null = null;

/** Query installed fonts; call from a user gesture (the permission prompt needs one). */
export function discoverInstalledFonts(): void {
  if (enumerationState.status === "unavailable" || enumerationLoad !== null) return;
  const current = enumerationState;
  enumerationLoad = queryInstalledFontFamilies().then((result) => {
    enumerationLoad = null;
    if (current.status === "granted") {
      // A refresh that failed or found nothing new leaves the list, and every picker, as it is.
      if (
        result.status !== "granted" ||
        result.families.join("\n") === current.families.join("\n")
      ) {
        return;
      }
      enumerationState = { status: "granted", families: result.families };
    } else {
      enumerationState =
        result.status === "granted"
          ? { status: "granted", families: result.families }
          : { status: "unavailable" };
    }
    for (const listener of enumerationListeners) listener();
  });
}

let grantedProbeStarted = false;

/** Electron and previously granted browsers need no user gesture to enumerate fonts. */
function probeAlreadyGrantedPermission(): void {
  if (grantedProbeStarted || enumerationState.status !== "unknown") return;
  grantedProbeStarted = true;
  const permissions = typeof navigator !== "undefined" ? navigator.permissions : undefined;
  if (typeof permissions?.query !== "function") return;
  permissions.query({ name: "local-fonts" as PermissionName }).then(
    (status) => {
      if (status.state === "granted") discoverInstalledFonts();
    },
    () => {},
  );
}

export function useFontEnumeration(): FontEnumerationState {
  return useSyncExternalStore(subscribeToEnumeration, readEnumerationState);
}

export function FontFamilyPicker({
  ariaLabel,
  defaultFamily,
  selectedFamily,
  requireMonospace = false,
  initialOpen = false,
  onSelect,
}: {
  ariaLabel: string;
  defaultFamily: string;
  selectedFamily: string;
  requireMonospace?: boolean;
  initialOpen?: boolean;
  onSelect: (family: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // Base UI needs an initial closed commit; mounting open loses exit transitionend and leaves the popup
  // stuck.
  const [openAfterMount] = useState(initialOpen);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the Base UI popup after its first closed commit so the entrance transition is recorded
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Base UI needs one closed commit first to record the popup's entrance style.
    if (openAfterMount) setOpen(true);
  }, [openAfterMount]);
  const listRef = useRef<LegendListRef | null>(null);
  const [listHeight, setListHeight] = useState(288);
  const handleMetricsChange = () => {
    const metrics = listRef.current?.getState();
    if (metrics) setListHeight(Math.min(metrics.contentLength, 288));
  };
  const scrollRef = useLegendListRef(listRef, handleMetricsChange);
  const enumeration = useFontEnumeration();

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) return;
    setQuery("");
    // Fonts installed while the app runs only show up when the list is read again.
    discoverInstalledFonts();
  };

  const families = enumeration.status === "granted" ? enumeration.families : [];

  const defaultLabel = gt({ context: "marks the default font" })`default`;
  const items = (() => {
    const trimmedQuery = query.trim().toLowerCase();
    const result: string[] = [];
    if (
      defaultFamily.toLowerCase().includes(trimmedQuery) ||
      defaultLabel.toLowerCase().includes(trimmedQuery)
    ) {
      result.push(DEFAULT_FONT_VALUE);
    }
    result.push(
      ...families.filter(
        (family) => trimmedQuery.length === 0 || family.toLowerCase().includes(trimmedQuery),
      ),
    );
    return result;
  })();

  const selectedValue = selectedFamily.length === 0 ? DEFAULT_FONT_VALUE : selectedFamily;

  const handlePick = (value: string) => {
    setOpen(false);
    if (value !== DEFAULT_FONT_VALUE && requireMonospace && !isMonospaceFamily(value)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`"${{ font: value }}" isn't monospace`,
          description: gt`Code and terminal need a fixed-width font, so the current font was kept.`,
        }),
      );
      return;
    }
    onSelect(value === DEFAULT_FONT_VALUE ? "" : value);
  };

  const renderItem = (item: string, index: number) => {
    const isDefault = item === DEFAULT_FONT_VALUE;
    const family = isDefault ? defaultFamily : item;
    return (
      <ComboboxItem hideIndicator index={index} key={item} value={item}>
        <div className="flex w-full min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 truncate" style={{ fontFamily: displayFontFamily(family) }}>
            {family}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {isDefault ? (
              <span className="text-3xs text-muted-foreground/60">{defaultLabel}</span>
            ) : null}
            {item === selectedValue ? (
              <CheckIcon className="size-3.5 text-muted-foreground" />
            ) : null}
          </span>
        </div>
      </ComboboxItem>
    );
  };

  const extraData = { items, selectedValue, defaultFamily };

  return (
    <Combobox
      items={items}
      filteredItems={items}
      autoHighlight
      virtualized
      open={open}
      onOpenChange={handleOpenChange}
      value={selectedValue}
      onValueChange={(next) => {
        if (typeof next === "string") handlePick(next);
      }}
      onItemHighlighted={(_value, eventDetails) => {
        if (!open || eventDetails.index < 0 || eventDetails.reason !== "keyboard") return;
        void listRef.current?.scrollIndexIntoView?.({ index: eventDetails.index, animated: false });
      }}
    >
      <ComboboxTrigger aria-label={ariaLabel} render={<SelectButton size="sm" />}>
        {selectedFamily.length === 0 ? defaultFamily : selectedFamily}
      </ComboboxTrigger>
      <ComboboxPopup align="end" className="flex w-72 flex-col">
        <ComboboxSearchInput
          placeholder={gt`Search fonts…`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ComboboxEmpty>
            <T>No fonts found.</T>
          </ComboboxEmpty>
          {/* Short windows cap the popup; every level down to the list must shrink or rows are clipped unreachably. */}
          <div className="relative flex min-h-0 max-h-72 w-full flex-1 flex-col overflow-hidden">
            <ComboboxListVirtualized className="flex min-h-0 flex-col">
              <LegendList<string>
                ref={scrollRef}
                data={items}
                dataKey={query}
                initialScrollOffset={0}
                // Base UI selects virtualized rows by index; rerender surviving items when filtering changes
                // their indices.
                extraData={extraData}
                keyExtractor={(item) => item}
                renderItem={({ item, index }) => renderItem(item, index)}
                estimatedItemSize={30}
                drawDistance={360}
                onScroll={handleMetricsChange}
                onLayout={handleMetricsChange}
                onReady={handleMetricsChange}
                className="min-h-0"
                style={{ height: listHeight }}
              />
            </ComboboxListVirtualized>
          </div>
        </div>
      </ComboboxPopup>
    </Combobox>
  );
}
