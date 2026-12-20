import { useUiTranslation } from "../../hooks/useUiTranslation";
import { Toolbar } from "@base-ui/react/toolbar";
import { type ProviderInstanceId } from "@t3tools/contracts";
import { memo, type Dispatch, type SetStateAction, useLayoutEffect, useRef, useState } from "react";
import { msg, T, useMessages } from "gt-react";
import { PlusIcon, StarIcon } from "lucide-react";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import type { MessageResolver } from "../../i18n/messages";
import {
  isProviderInstancePickerReady,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";

function describeUnavailableInstance(
  entry: ProviderInstanceEntry,
  resolve: MessageResolver,
): string {
  const label = entry.displayName;
  // An unavailable instance (a driver this build lacks or the policy leaves out) says why instead.
  if ((!entry.enabled && entry.isAvailable) || entry.status === "disabled") {
    return resolve(msg`${{ label }}: Disabled in settings.`);
  }
  if (entry.status === "ready" && entry.isAvailable) {
    return label;
  }
  const message = entry.snapshot.message?.trim();
  if (message) {
    return resolve(
      entry.status === "error"
        ? msg`${{ label }}: Unavailable. ${{ message }}`
        : entry.status === "warning"
          ? msg`${{ label }}: Limited. ${{ message }}`
          : msg`${{ label }}: Not ready. ${{ message }}`,
    );
  }
  return resolve(
    entry.status === "error"
      ? msg`${{ label }}: Unavailable.`
      : entry.status === "warning"
        ? msg`${{ label }}: Limited.`
        : msg`${{ label }}: Not ready.`,
  );
}

function shortProviderInstanceLabel(displayName: string): string {
  const trimmed = displayName.trim();
  for (const separator of [" · ", " - ", " / ", ": "]) {
    const index = trimmed.indexOf(separator);
    if (index > 0) {
      const suffix = trimmed.slice(index + separator.length).trim();
      if (suffix.length > 0) return suffix;
    }
  }
  const words = trimmed.split(/\s+/);
  if (words.length >= 2) {
    const tail = words.slice(1).join(" ");
    if (tail.length > 0) return tail;
  }
  return trimmed;
}

const PICKER_TOOLTIP_SIDE = "left" as const;
const PICKER_TOOLTIP_SIDE_OFFSET = 8;
const RAIL_BUTTON_CLASS_NAME =
  "relative isolate flex w-full cursor-pointer aspect-square items-center justify-center rounded-md transition-colors hover:bg-foreground/10 focus-visible:bg-foreground/10 focus-visible:outline-none";

const ModelPickerSidebarItem = memo(function ModelPickerSidebarItem(props: {
  entry: ProviderInstanceEntry;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  horizontal?: boolean;
  selected: boolean;
  hovered: boolean;
  disabledInstanceIds: ReadonlySet<ProviderInstanceId> | undefined;
  selectableUnavailableInstanceIds: ReadonlySet<ProviderInstanceId> | undefined;
  getDisabledInstanceTooltip: ((entry: ProviderInstanceEntry) => string) | undefined;
  messageResolver: MessageResolver;
  onSelectInstance: (instanceId: ProviderInstanceId | "favorites") => void;
  setHoveredInstanceId: Dispatch<SetStateAction<ProviderInstanceId | null>>;
}) {
  const isUnavailable = !isProviderInstancePickerReady(props.entry);
  const isContextDisabled = props.disabledInstanceIds?.has(props.entry.instanceId) ?? false;
  const unavailableSelectionIsReachable =
    props.selectableUnavailableInstanceIds?.has(props.entry.instanceId) ?? false;
  const isDisabled = (isUnavailable && !unavailableSelectionIsReachable) || isContextDisabled;
  const showInstanceBadge = shouldShowInstanceBadge(props.entry, props.instanceEntries);
  const tooltip = isUnavailable
    ? describeUnavailableInstance(props.entry, props.messageResolver)
    : isContextDisabled
      ? (props.getDisabledInstanceTooltip?.(props.entry) ?? props.entry.displayName)
      : props.entry.displayName;

  const showInlinePillLabel = Boolean(props.horizontal && showInstanceBadge);
  const button = (
    <Toolbar.Button
      className={cn(
        "relative isolate flex shrink-0 cursor-pointer items-center justify-center transition-colors hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.horizontal
          ? cn(
              "h-8 rounded-md aria-pressed:bg-foreground/[0.08] not-focus-visible:aria-pressed:ring-1 not-focus-visible:aria-pressed:ring-inset not-focus-visible:aria-pressed:ring-border/50",
              showInlinePillLabel ? "gap-1.5 px-2" : "w-8",
            )
          : "aspect-square w-full rounded-md",
        isDisabled && "opacity-50 cursor-not-allowed hover:bg-transparent",
      )}
      data-provider-accent-color={props.entry.accentColor}
      onClick={() => !isDisabled && props.onSelectInstance(props.entry.instanceId)}
      onMouseEnter={() => props.setHoveredInstanceId(props.entry.instanceId)}
      onMouseLeave={() =>
        props.setHoveredInstanceId((current) =>
          current === props.entry.instanceId ? null : current,
        )
      }
      onFocus={() => props.setHoveredInstanceId(props.entry.instanceId)}
      onBlur={() =>
        props.setHoveredInstanceId((current) =>
          current === props.entry.instanceId ? null : current,
        )
      }
      disabled={isDisabled}
      focusableWhenDisabled={!isDisabled}
      aria-pressed={props.selected}
      type="button"
      aria-label={isUnavailable || isContextDisabled ? tooltip : props.entry.displayName}
    >
      <ProviderInstanceIcon
        driverKind={props.entry.driverKind}
        displayName={props.entry.displayName}
        accentColor={props.entry.accentColor}
        acpRegistryAgentId={props.entry.acpRegistryAgentId}
        acpRegistryIconUrl={props.entry.acpRegistryIconUrl}
        showBadge={showInstanceBadge && !props.horizontal}
        {...(props.horizontal ? { badgePlacement: "inline" as const } : {})}
        className={props.horizontal ? "size-4 z-30" : "size-6 z-30"}
        iconClassName={props.horizontal ? (showInlinePillLabel ? "size-3.5" : "size-4") : "size-5"}
        indicatorBackground={
          props.hovered && !isDisabled
            ? "var(--muted)"
            : props.selected
              ? "var(--background)"
              : "color-mix(in oklab, var(--muted) 30%, transparent)"
        }
      />
      {showInlinePillLabel ? (
        <span className="max-w-20 truncate text-xs font-medium text-foreground/85">
          {shortProviderInstanceLabel(props.entry.displayName)}
        </span>
      ) : null}
    </Toolbar.Button>
  );

  const trigger = isDisabled ? (
    <span className="relative block w-full shrink-0">{button}</span>
  ) : (
    button
  );

  return (
    <div
      className={props.horizontal ? "relative shrink-0" : "relative w-full"}
      data-model-picker-provider={props.entry.instanceId}
    >
      <Tooltip>
        <TooltipTrigger render={trigger} />
        <TooltipPopup
          side={props.horizontal ? "top" : PICKER_TOOLTIP_SIDE}
          sideOffset={PICKER_TOOLTIP_SIDE_OFFSET}
          align="center"
        >
          {tooltip}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
});

type SidebarProps = {
  selectedInstanceId: ProviderInstanceId | "favorites";
  onSelectInstance: (instanceId: ProviderInstanceId | "favorites") => void;
  onFocusSearch: () => void;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  showFavorites?: boolean;
  disabledInstanceIds?: ReadonlySet<ProviderInstanceId>;
  selectableUnavailableInstanceIds?: ReadonlySet<ProviderInstanceId>;
  getDisabledInstanceTooltip?: (entry: ProviderInstanceEntry) => string;
  /** Pins an Add provider action under the scrolling provider list. */
  onAddProvider?: () => void;
};

function FavoritesTab(props: { selected: boolean; horizontal: boolean; onSelect: () => void }) {
  const t = useUiTranslation();
  return (
    <div
      className={props.horizontal ? "relative shrink-0" : "relative w-full"}
      data-model-picker-provider="favorites"
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <Toolbar.Button
              className={cn(
                "relative isolate flex shrink-0 cursor-pointer items-center justify-center transition-colors hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                props.horizontal
                  ? "size-8 rounded-md text-muted-foreground hover:text-foreground aria-pressed:bg-foreground/[0.08] aria-pressed:text-primary not-focus-visible:aria-pressed:ring-1 not-focus-visible:aria-pressed:ring-inset not-focus-visible:aria-pressed:ring-border/50"
                  : "aspect-square w-full rounded-md",
              )}
              onClick={props.onSelect}
              type="button"
              aria-label={t("Favorites")}
              aria-pressed={props.selected}
            >
              <StarIcon
                className={cn(
                  "shrink-0",
                  props.horizontal ? "size-4" : "size-5 fill-current",
                  props.horizontal && props.selected && "fill-current",
                )}
                aria-hidden
              />
            </Toolbar.Button>
          }
        />
        <TooltipPopup
          side={props.horizontal ? "top" : PICKER_TOOLTIP_SIDE}
          sideOffset={PICKER_TOOLTIP_SIDE_OFFSET}
          align="center"
        >
          {t("Favorites")}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

/** The tabs along the picker's top edge: providers in a row, with the favorites first. */
function HorizontalModelPickerSidebar(props: SidebarProps & { onFocusList?: () => void }) {
  const t = useUiTranslation();
  const m = useMessages();
  const [hoveredInstanceId, setHoveredInstanceId] = useState<ProviderInstanceId | null>(null);
  return (
    <Toolbar.Root
      className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overscroll-x-contain [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      data-model-picker-sidebar="true"
      aria-label={t("Providers")}
      orientation="horizontal"
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          props.onFocusList?.();
        }
      }}
    >
      {(props.showFavorites ?? true) ? (
        <FavoritesTab
          horizontal
          selected={props.selectedInstanceId === "favorites"}
          onSelect={() => props.onSelectInstance("favorites")}
        />
      ) : null}
      {props.instanceEntries.map((entry) => (
        <ModelPickerSidebarItem
          key={entry.instanceId}
          horizontal
          entry={entry}
          instanceEntries={props.instanceEntries}
          selected={props.selectedInstanceId === entry.instanceId}
          hovered={hoveredInstanceId === entry.instanceId}
          disabledInstanceIds={props.disabledInstanceIds}
          selectableUnavailableInstanceIds={props.selectableUnavailableInstanceIds}
          getDisabledInstanceTooltip={props.getDisabledInstanceTooltip}
          messageResolver={m}
          onSelectInstance={props.onSelectInstance}
          setHoveredInstanceId={setHoveredInstanceId}
        />
      ))}
      {props.onAddProvider ? (
        <div className="relative shrink-0">
          <Tooltip>
            <TooltipTrigger
              render={
                <Toolbar.Button
                  className="relative isolate flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/75 transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:bg-foreground/[0.08] focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={props.onAddProvider}
                  type="button"
                  aria-label={m(msg("Add provider"))}
                >
                  <PlusIcon className="size-4 shrink-0" aria-hidden />
                </Toolbar.Button>
              }
            />
            <TooltipPopup side="top" sideOffset={PICKER_TOOLTIP_SIDE_OFFSET} align="center">
              <T>Add provider</T>
            </TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
    </Toolbar.Root>
  );
}

const VerticalModelPickerSidebar = memo(function VerticalModelPickerSidebar(props: SidebarProps) {
  const t = useUiTranslation();
  const m = useMessages();
  const showFavorites = props.showFavorites ?? true;
  const [hoveredInstanceId, setHoveredInstanceId] = useState<ProviderInstanceId | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement>(null);
  const [selectedIndicatorTop, setSelectedIndicatorTop] = useState<number | null>(null);
  const selectedEntryIndex =
    props.selectedInstanceId === "favorites"
      ? -1
      : props.instanceEntries.findIndex((entry) => entry.instanceId === props.selectedInstanceId);
  // The selected tab's row: favorites first, then the entries in order. -1 when it is not shown.
  const selectedRow =
    props.selectedInstanceId === "favorites"
      ? showFavorites
        ? 0
        : -1
      : selectedEntryIndex < 0
        ? -1
        : selectedEntryIndex + (showFavorites ? 1 : 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the selected provider item's DOM offset to position the selection indicator
  useLayoutEffect(() => {
    // Adding, removing or reordering providers moves the selected row, so the indicator re-measures.
    const selectedItem =
      selectedRow < 0
        ? undefined
        : sidebarContentRef.current?.querySelectorAll<HTMLElement>("[data-model-picker-provider]")[
            selectedRow
          ];
    if (!selectedItem) {
      setSelectedIndicatorTop(null);
      return;
    }
    setSelectedIndicatorTop(selectedItem.offsetTop + selectedItem.offsetHeight / 2 - 10);
  }, [selectedRow]);

  return (
    <Toolbar.Root
      className="flex w-11 shrink-0 flex-col overflow-hidden bg-muted/30"
      data-model-picker-sidebar="true"
      aria-label={t("Providers")}
      orientation="vertical"
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key === "ArrowRight") {
          event.preventDefault();
          props.onFocusSearch();
          return;
        }
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div ref={sidebarContentRef} className="relative flex min-h-full flex-col gap-1 p-1">
          {selectedIndicatorTop !== null ? (
            <div
              data-model-picker-selected-indicator="true"
              className="pointer-events-none absolute right-1 z-10 h-5 w-0.75 rounded-full bg-primary transition-[top] duration-200 ease-out forced-colors:bg-[Highlight] motion-reduce:transition-none"
              style={{ top: selectedIndicatorTop }}
            />
          ) : null}
          {showFavorites ? (
            <>
              <FavoritesTab
                horizontal={false}
                selected={props.selectedInstanceId === "favorites"}
                onSelect={() => props.onSelectInstance("favorites")}
              />
              <div className="border-b border-border/70" aria-hidden="true" />
            </>
          ) : null}

          {props.instanceEntries.map((entry) => (
            <ModelPickerSidebarItem
              key={entry.instanceId}
              entry={entry}
              instanceEntries={props.instanceEntries}
              selected={props.selectedInstanceId === entry.instanceId}
              hovered={hoveredInstanceId === entry.instanceId}
              disabledInstanceIds={props.disabledInstanceIds}
              selectableUnavailableInstanceIds={props.selectableUnavailableInstanceIds}
              getDisabledInstanceTooltip={props.getDisabledInstanceTooltip}
              messageResolver={m}
              onSelectInstance={props.onSelectInstance}
              setHoveredInstanceId={setHoveredInstanceId}
            />
          ))}
        </div>
      </div>
      {props.onAddProvider ? (
        <div className="shrink-0 p-1 pt-0">
          <Tooltip>
            <TooltipTrigger
              render={
                <Toolbar.Button
                  className={cn(
                    RAIL_BUTTON_CLASS_NAME,
                    "text-muted-foreground hover:text-foreground focus-visible:text-foreground",
                  )}
                  onClick={props.onAddProvider}
                  type="button"
                  aria-label={m(msg("Add provider"))}
                >
                  <PlusIcon className="size-5 shrink-0" aria-hidden />
                </Toolbar.Button>
              }
            />
            <TooltipPopup
              side={PICKER_TOOLTIP_SIDE}
              sideOffset={PICKER_TOOLTIP_SIDE_OFFSET}
              align="center"
            >
              <T>Add provider</T>
            </TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
    </Toolbar.Root>
  );
});

export const ModelPickerSidebar = memo(function ModelPickerSidebar(
  props: SidebarProps & {
    /** `horizontal` runs the tabs along the picker's top edge instead of down its left side. */
    orientation?: "vertical" | "horizontal";
    /** Arrow Down on a horizontal tab row moves into the models. */
    onFocusList?: () => void;
  },
) {
  const { orientation = "vertical", onFocusList, ...rest } = props;
  return orientation === "horizontal" ? (
    <HorizontalModelPickerSidebar {...rest} {...(onFocusList ? { onFocusList } : {})} />
  ) : (
    <VerticalModelPickerSidebar {...rest} />
  );
});
