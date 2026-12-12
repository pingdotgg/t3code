import { pickerQuotaDetails, pickerQuotaFamilies } from "@t3tools/shared/usageLimitsCopy";
import { Toolbar } from "@base-ui/react/toolbar";
import {
  defaultInstanceIdForDriver,
  PROVIDER_DISPLAY_NAMES,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { memo } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, PlusIcon } from "lucide-react";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { QuotaRing } from "./ModelPickerQuota";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import type { MessageResolver } from "../../i18n/messages";
import {
  isProviderInstancePickerReady,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";

type PickerQuota = ReturnType<typeof pickerQuotaDetails>["windows"][number];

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

const PICKER_TOOLTIP_SIDE = "left" as const;
const PICKER_TOOLTIP_SIDE_OFFSET = 8;
const RAIL_BUTTON_CLASS_NAME =
  "group relative flex w-full min-w-0 cursor-pointer items-center justify-center rounded-lg border border-transparent text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:border-border/80 aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs dark:aria-pressed:border-foreground/[0.07] dark:aria-pressed:bg-foreground/[0.075] dark:aria-pressed:shadow-none dark:aria-pressed:inset-shadow-2xs dark:aria-pressed:inset-shadow-foreground/5";
const QUOTA_COLUMNS_CLASS_NAME = "sm:grid sm:grid-cols-[minmax(0,1fr)_3rem_3rem] sm:gap-x-1.5";

function slotSidebarQuotas(
  quotas: ReadonlyArray<PickerQuota>,
): readonly [PickerQuota | null, PickerQuota | null] {
  const session = quotas.find((quota) => quota.window.kind === "session") ?? null;
  const weekly = quotas.find((quota) => quota.window.kind === "weekly") ?? null;
  if (session || weekly) {
    return [session, weekly];
  }
  return [quotas[0] ?? null, quotas[1] ?? null];
}

function SidebarQuotaCell(props: { quota: PickerQuota | null; active: boolean }) {
  if (!props.quota) return <span />;
  const { remaining } = props.quota;
  const exhausted = remaining === 0;
  const low = !exhausted && remaining <= 20;
  return (
    <span className="flex min-w-0 items-center gap-1 tabular-nums">
      <QuotaRing remaining={remaining} active={props.active} />
      <span
        className={cn(
          "text-2xs leading-none",
          exhausted
            ? "font-semibold text-destructive-foreground"
            : low
              ? "font-semibold text-warning-foreground"
              : props.active
                ? "font-medium text-foreground/90"
                : "font-medium text-muted-foreground",
        )}
      >
        {remaining}%
      </span>
    </span>
  );
}

export function pickerProviderLabel(entry: ProviderInstanceEntry) {
  const provider = PROVIDER_DISPLAY_NAMES[entry.driverKind];
  const suffix =
    provider && entry.displayName.startsWith(provider + " ")
      ? entry.displayName.slice(provider.length).trim()
      : "";
  const account =
    /^[-–—·]\s+/u.test(suffix) || entry.driverKind === "antigravity"
      ? suffix.replace(/^[-–—·]\s+/u, "").trim()
      : "";
  return {
    name: account ? provider : entry.displayName,
    account,
    text: account ? `${provider} ${account}` : entry.displayName,
  };
}

export function PickerProviderName({ entry }: { entry: ProviderInstanceEntry }) {
  const label = pickerProviderLabel(entry);
  return (
    <>
      <span className="min-w-0 truncate text-xs">{label.name}</span>
      {label.account && (
        <span
          className={cn(
            "max-w-1/2 shrink-0 truncate rounded-md px-1.25 py-px text-3xs font-semibold leading-3.5 ring-1 ring-inset",
            entry.instanceId === defaultInstanceIdForDriver(entry.driverKind)
              ? "bg-foreground/[0.06] text-foreground/80 ring-foreground/10"
              : "bg-picker-accent/12 text-picker-accent-foreground ring-picker-accent/15",
          )}
        >
          {label.account}
        </span>
      )}
    </>
  );
}

const ModelPickerSidebarItem = memo(function ModelPickerSidebarItem(props: {
  entry: ProviderInstanceEntry;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  windows: ReadonlyArray<PickerQuota>;
  limiting: PickerQuota | undefined;
  showQuotaColumns: boolean;
  horizontal: boolean;
  selected: boolean;
  disabledInstanceIds: ReadonlySet<ProviderInstanceId> | undefined;
  selectableUnavailableInstanceIds: ReadonlySet<ProviderInstanceId> | undefined;
  getDisabledInstanceTooltip: ((entry: ProviderInstanceEntry) => string) | undefined;
  messageResolver: MessageResolver;
  onSelectInstance: (instanceId: ProviderInstanceId | "favorites") => void;
}) {
  const isUnavailable = !isProviderInstancePickerReady(props.entry);
  const isContextDisabled = props.disabledInstanceIds?.has(props.entry.instanceId) ?? false;
  const unavailableSelectionIsReachable =
    props.selectableUnavailableInstanceIds?.has(props.entry.instanceId) ?? false;
  const isDisabled = (isUnavailable && !unavailableSelectionIsReachable) || isContextDisabled;
  const showInstanceBadge = shouldShowInstanceBadge(props.entry, props.instanceEntries);
  const label = pickerProviderLabel(props.entry);
  const tooltip = isUnavailable
    ? describeUnavailableInstance(props.entry, props.messageResolver)
    : isContextDisabled
      ? (props.getDisabledInstanceTooltip?.(props.entry) ?? props.entry.displayName)
      : label.text;
  const description = [tooltip, ...props.windows.map((window) => window.description)].join(", ");
  const desktopQuotaColumns = props.showQuotaColumns && !props.horizontal;
  const hasDesktopQuotas = desktopQuotaColumns && props.windows.length > 0;
  const families = hasDesktopQuotas ? pickerQuotaFamilies(props.windows) : undefined;
  const [primaryQuota, secondaryQuota] =
    hasDesktopQuotas && !families ? slotSidebarQuotas(props.windows) : ([null, null] as const);

  const identity = (
    <span className="flex min-w-0 items-center gap-1.5 font-medium group-aria-pressed:font-semibold">
      <ProviderInstanceIcon
        driverKind={props.entry.driverKind}
        displayName={props.entry.displayName}
        accentColor={props.entry.accentColor}
        acpRegistryAgentId={props.entry.acpRegistryAgentId}
        acpRegistryIconUrl={props.entry.acpRegistryIconUrl}
        showBadge={showInstanceBadge && !!props.entry.accentColor}
        badgeContent="none"
        className="size-3.5"
        iconClassName="size-3.5"
        badgeClassName="size-2 min-w-0 p-0"
      />
      <PickerProviderName entry={props.entry} />
    </span>
  );

  const mobileLowIndicator =
    props.horizontal && !props.selected && props.limiting && props.limiting.remaining <= 20 ? (
      <span
        className={cn(
          "flex shrink-0 items-center gap-1 text-2xs font-semibold tabular-nums",
          props.limiting.remaining === 0
            ? "text-destructive-foreground"
            : "text-warning-foreground",
        )}
      >
        <QuotaRing remaining={props.limiting.remaining} />
        <span>{props.limiting.remaining}%</span>
      </span>
    ) : null;

  const button = (
    <Toolbar.Button
      className={cn(
        RAIL_BUTTON_CLASS_NAME,
        "text-foreground/85",
        families
          ? "h-auto flex-col items-stretch justify-start gap-0.5 px-1.5 py-1"
          : hasDesktopQuotas
            ? cn("h-7 items-center justify-start gap-1 px-1.5", QUOTA_COLUMNS_CLASS_NAME)
            : "h-8 justify-start gap-1.5 px-1.5 sm:h-7 sm:justify-between",
        isDisabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
      )}
      data-provider-accent-color={props.entry.accentColor}
      onClick={() => !isDisabled && props.onSelectInstance(props.entry.instanceId)}
      disabled={isDisabled}
      focusableWhenDisabled={!isDisabled}
      aria-pressed={props.selected}
      type="button"
      aria-label={description}
    >
      {families ? (
        <>
          <span className="flex h-4 min-w-0 items-center justify-between gap-1.5">
            {identity}
            {props.selected ? (
              <ChevronRightIcon
                aria-hidden="true"
                className="size-3 shrink-0 text-muted-foreground"
              />
            ) : null}
          </span>
          <span className="flex flex-col gap-0.5">
            {families.map(({ family, quotas: familyQuotas }) => {
              const [col1, col2] = slotSidebarQuotas(familyQuotas);
              return (
                <span key={family} className={cn("h-4 items-center", QUOTA_COLUMNS_CLASS_NAME)}>
                  <span className="truncate ps-5 text-left text-2xs font-medium text-muted-foreground/80 group-aria-pressed:text-muted-foreground">
                    {family}
                  </span>
                  <SidebarQuotaCell quota={col1} active={props.selected} />
                  <SidebarQuotaCell quota={col2} active={props.selected} />
                </span>
              );
            })}
          </span>
        </>
      ) : hasDesktopQuotas ? (
        <>
          <span className="flex min-w-0 items-center gap-1">{identity}</span>
          <SidebarQuotaCell quota={primaryQuota} active={props.selected} />
          <SidebarQuotaCell quota={secondaryQuota} active={props.selected} />
        </>
      ) : (
        <>
          {identity}
          {mobileLowIndicator}
          {!props.horizontal && props.selected ? (
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3 shrink-0 text-muted-foreground"
            />
          ) : null}
        </>
      )}
    </Toolbar.Button>
  );

  const trigger = isDisabled ? <span className="relative block w-full">{button}</span> : button;

  return (
    <div
      className="relative w-full max-sm:w-auto max-sm:max-w-64 max-sm:shrink-0"
      data-model-picker-provider={props.entry.instanceId}
    >
      <Tooltip>
        <TooltipTrigger render={trigger} />
        <TooltipPopup
          side={PICKER_TOOLTIP_SIDE}
          sideOffset={PICKER_TOOLTIP_SIDE_OFFSET}
          align="center"
        >
          {description}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
});

export const ModelPickerSidebar = memo(function ModelPickerSidebar(props: {
  selectedInstanceId: ProviderInstanceId | "favorites";
  onSelectInstance: (instanceId: ProviderInstanceId | "favorites") => void;
  onFocusSearch: () => void;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  disabledInstanceIds?: ReadonlySet<ProviderInstanceId>;
  selectableUnavailableInstanceIds?: ReadonlySet<ProviderInstanceId>;
  getDisabledInstanceTooltip?: (entry: ProviderInstanceEntry) => string;
  /** Pins an Add provider action under the scrolling provider list. */
  onAddProvider?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const horizontal = useMediaQuery("max-sm");
  const entriesWithQuotas = props.instanceEntries.map((entry) => ({
    entry,
    ...pickerQuotaDetails(entry.snapshot, m),
  }));
  const hasQuotas = entriesWithQuotas.some((item) => item.windows.length > 0);
  const hasNamedQuotaColumns = entriesWithQuotas.some((item) =>
    item.windows.some((quota) => quota.window.kind === "session" || quota.window.kind === "weekly"),
  );
  const fiveHourHeading = m(msg({ context: "five-hour usage window" })`5h`);
  const weeklyHeading = gt({ context: "short column heading for weekly usage limit" })`Wk`;

  return (
    <Toolbar.Root
      className={cn(
        "flex min-h-0 shrink-0 flex-col overflow-hidden border-e border-border/70 bg-background/15 max-sm:w-full max-sm:flex-row max-sm:items-center max-sm:gap-1 max-sm:border-e-0 max-sm:border-b max-sm:p-1.5",
        hasQuotas ? "sm:w-[15rem]" : "sm:w-[33%]",
      )}
      data-model-picker-sidebar="true"
      aria-label={m(msg("Providers"))}
      orientation={horizontal ? "horizontal" : "vertical"}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key === (horizontal ? "ArrowDown" : "ArrowRight")) {
          event.preventDefault();
          props.onFocusSearch();
          return;
        }
      }}
    >
      <div
        className={cn(
          "hidden h-6.5 shrink-0 items-center text-2xs font-medium text-muted-foreground/75",
          hasQuotas ? cn("ps-3.25 pe-3.5", QUOTA_COLUMNS_CLASS_NAME) : "px-3 sm:flex",
        )}
      >
        <span className="text-2xs font-medium text-muted-foreground">{m(msg("Providers"))}</span>
        {hasQuotas ? (
          <>
            <span className="tabular-nums">{hasNamedQuotaColumns ? fiveHourHeading : ""}</span>
            <span className="tabular-nums">{hasNamedQuotaColumns ? weeklyHeading : ""}</span>
          </>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain sm:ps-1.5 sm:pe-0.5 sm:pb-1 sm:scrollbar-gutter-stable max-sm:overflow-x-auto max-sm:overflow-y-hidden max-sm:[scrollbar-width:none]">
        <div className="flex flex-col gap-0.5 sm:pe-0.5 max-sm:flex-row">
          {entriesWithQuotas.map(({ entry, windows, limiting }) => (
            <ModelPickerSidebarItem
              key={entry.instanceId}
              entry={entry}
              instanceEntries={props.instanceEntries}
              windows={windows}
              limiting={limiting}
              showQuotaColumns={hasQuotas}
              horizontal={horizontal}
              selected={props.selectedInstanceId === entry.instanceId}
              disabledInstanceIds={props.disabledInstanceIds}
              selectableUnavailableInstanceIds={props.selectableUnavailableInstanceIds}
              getDisabledInstanceTooltip={props.getDisabledInstanceTooltip}
              messageResolver={m}
              onSelectInstance={props.onSelectInstance}
            />
          ))}
        </div>
      </div>
      {props.onAddProvider ? (
        <div className="shrink-0 sm:flex sm:h-7.5 sm:items-center sm:border-t sm:border-border/60 sm:px-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Toolbar.Button
                  className={cn(
                    RAIL_BUTTON_CLASS_NAME,
                    "justify-start font-medium",
                    "h-8 gap-1.5 px-1.5 text-xs sm:h-5.5 max-sm:justify-center max-sm:px-2",
                  )}
                  onClick={props.onAddProvider}
                  type="button"
                  aria-label={m(msg("Add provider"))}
                >
                  <PlusIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  {!horizontal ? (
                    <span className="truncate">
                      <T>Add provider</T>
                    </span>
                  ) : null}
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
