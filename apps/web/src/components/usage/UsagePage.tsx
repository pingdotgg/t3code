import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  InfoIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import { Fragment, useEffect, useEffectEvent, useRef, useState } from "react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { environmentIdsKey, refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
  usageLoadingState,
} from "@t3tools/client-runtime/state/usage-progress";

import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";

import { cn } from "../../lib/utils";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
} from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { shortcutLabelForCommand } from "../../keybindings";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { useUsage } from "../../state/usage";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatDateTimeShort,
  formatDayShort,
  formatPercent,
  formatTokens,
  formatUsd,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import {
  formatUsageContractMismatch,
  formatCacheSavings,
  usageSourceMessages,
} from "@t3tools/shared/usageFormatCopy";
import { Button, InlineButton } from "../ui/button";
import { ProjectPinButton } from "../ProjectPinButton";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { UsageAccessQuestion } from "./UsageAccessDialog";
import { UsageLimitsSection } from "./UsageLimitsPooled";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { UsageProviderChart } from "./UsageProviderChart";
import { SpeedPremium, UsageModelDialog } from "./UsageModelDialog";
import { UsageShareBar } from "./UsageShareBar";
import {
  breakdownHourLabel,
  costTypeSegments,
  modelShare,
  sortModelsByTokens,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import {
  METRIC_OPTIONS,
  WINDOW_OPTIONS,
  resolveUsageShortcut,
  type UsageMetric,
} from "./usageShortcuts";
import {
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsagePagePreferences,
} from "./usagePagePreferences";

function isUsageWindowDays(value: number): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

const providerLabel = (provider: UsageProviderKind) => PROVIDER_PRESENTATION[provider].label;

function usageLoading(
  showingKept: boolean,
  selectedEnvironments: Parameters<typeof usageLoadingState>[0],
  refreshingUsage: boolean,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
) {
  if (showingKept) {
    return { partial: true, everyProvider: true, providers: new Set<UsageProviderKind>() };
  }
  const state = usageLoadingState(selectedEnvironments, refreshingUsage);
  const providers = new Set([...state.providers].filter((p) => !hiddenProviders.has(p)));
  return {
    partial: state.everyProvider || providers.size > 0,
    everyProvider: state.everyProvider,
    providers,
  };
}

/** Keep dialog selection outside UsagePage so opening/closing rerenders only its host. */
const selectedUsageModelKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("usage:selected-model-key"),
);

function selectUsageModel(key: string | null): void {
  appAtomRegistry.set(selectedUsageModelKeyAtom, key);
}

function UsageModelDialogHost({
  models,
  onSetPrice,
  ...dialogProps
}: Omit<Parameters<typeof UsageModelDialog>[0], "model" | "onSetPrice" | "onClose"> & {
  readonly models: MergedUsage["models"];
  readonly onSetPrice: (model: string) => void;
}) {
  const selectedKey = useAtomValue(selectedUsageModelKeyAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the shared selected-model atom on unmount
  useEffect(() => () => selectUsageModel(null), []);
  const model =
    selectedKey === null
      ? undefined
      : models.find((candidate) => `${candidate.provider}:${candidate.model}` === selectedKey);
  if (model === undefined) return null;
  return (
    <UsageModelDialog
      {...dialogProps}
      model={model}
      onSetPrice={() => {
        selectUsageModel(null);
        onSetPrice(model.model);
      }}
      onClose={() => selectUsageModel(null)}
    />
  );
}

export function UsagePage() {
  const [preferences, setPreferences] = useState(readUsagePagePreferences);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const usageLimitsShowUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const usageLimitsProviderOrder = useClientSettings(
    (settings) => settings.usageLimitsProviderOrder,
  );
  const usageLimitsAccountOrder = useClientSettings((settings) => settings.usageLimitsAccountOrder);
  const hasCustomLimitsOrder =
    usageLimitsProviderOrder.length > 0 ||
    Object.values(usageLimitsAccountOrder).some((keys) => keys.length > 0);
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? gt`${{ label: m(option.label) }} (${{ shortcut }})` : m(option.label);
  };
  const [windowSelection, setWindowSelection] = useState(() => ({
    days: preferences.windowDays,
    window: makeWindow(
      preferences.windowDays,
      undefined,
      preferences.windowDays === 1 ? "hour" : "day",
    ),
  }));
  const metric = preferences.metric;
  const showingLimits = metric === "limits";
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const modalActionsRef = useRef<DialogPrimitive.Root.Actions | null>(null);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [environmentFilter, setEnvironmentFilter] = useState<ReadonlySet<EnvironmentId> | null>(
    null,
  );
  const selectedEnvironmentIds = showingLimits ? null : environmentFilter;
  const hiddenProviders = new Set(showingLimits ? [] : preferences.hiddenProviders);
  const { days: windowDays, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
  const {
    merged: answeredUsage,
    environments,
    selectedEnvironments,
    shown,
    isPartial,
    refresh,
  } = useUsage(window, selectedEnvironmentIds, hiddenProviders);
  const merged = shown?.merged ?? answeredUsage;
  const shownWindow = shown?.window ?? window;
  const shownHourly = shownWindow.resolution === "hour";
  const refreshingUsage = isRefreshing && !showingLimits;
  const showingKept = shown !== null && shown.window !== window;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const accessPrompts: UsageAccessPrompt[] = selectedEnvironments.flatMap((environment) =>
    environment.accessRequests.map((request) => ({
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
      instanceId: request.instanceId,
      driver: request.driver,
    })),
  );

  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );

  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    const nextPreferences = { ...preferences, ...patch };
    setPreferences(nextPreferences);
    saveUsagePagePreferences(nextPreferences);
  };
  const selectWindow = (days: number) => {
    if (!isUsageWindowDays(days)) return;
    updatePreferences({ windowDays: days });
    setWindowSelection({
      days,
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };
  const selectMetric = (nextMetric: UsageMetric) => {
    if (nextMetric === "limits") setLimitsNow(Date.now());
    updatePreferences({ metric: nextMetric });
  };
  const refreshLimits = (automatic = false) =>
    // Settled so the timestamp still advances when a refresh throws.
    settlePromise(() =>
      Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
            return refreshUsageLimits(
              environmentId,
              () =>
                refreshProviders({
                  environmentId,
                  input: { limitsOnly: true, fresh: !automatic },
                }),
              automatic,
            );
          }
        }),
      ),
    ).then((result) => {
      setLimitsNow(Date.now());
      if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
    });
  const onUsageKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    )
      return;

    const command = resolveUsageShortcut(event, keybindings);
    if (command === "usage.open") {
      event.preventDefault();
      event.stopPropagation();
      modalActionsRef.current?.close();
      return;
    }
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption = WINDOW_OPTIONS.find((option) => option.command === command);
    if (!metricOption && !periodOption) return;

    event.preventDefault();
    event.stopPropagation();
    if (metricOption) selectMetric(metricOption.value);
    if (periodOption && !showingLimits) selectWindow(periodOption.days);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture keydown listener for usage metric, period, and close shortcuts
  useEffect(() => {
    globalThis.window.addEventListener("keydown", onUsageKeyDown, true);
    return () => globalThis.window.removeEventListener("keydown", onUsageKeyDown, true);
  }, []);

  const refreshWindow = () => {
    if (refreshingRef.current) return;

    if (showingLimits) {
      refreshingRef.current = true;
      setIsRefreshing(true);
      void refreshLimits().finally(() => {
        refreshingRef.current = false;
        setIsRefreshing(false);
      });
      return;
    }
    const nextWindow = makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ days: windowDays, window: nextWindow });
    }
    refreshingRef.current = true;
    setIsRefreshing(true);
    void refresh(nextWindow).finally(() => {
      refreshingRef.current = false;
      setIsRefreshing(false);
    });
  };
  const connectedLimitsEnvironments = environmentIdsKey(
    [...presentations]
      .filter(
        ([, presentation]) =>
          presentation.connection.phase === "connected" && presentation.serverConfig !== null,
      )
      .map(([environmentId]) => environmentId),
  );
  const autoRefreshLimits = useEffectEvent(() => {
    void refreshLimits(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes provider limits from the server when the connected environment set changes
  useEffect(() => {
    if (showingLimits && connectedLimitsEnvironments) autoRefreshLimits();
  }, [showingLimits, connectedLimitsEnvironments]);

  const days = enumerateDays(shownWindow.sinceDay, shownWindow.untilDay);
  const hours =
    shownWindow.sinceTime === undefined || shownWindow.untilTime === undefined
      ? []
      : enumerateHourStarts(shownWindow.sinceTime, shownWindow.untilTime);
  const showChatGptSharing =
    !hiddenProviders.has("codex") &&
    [...presentationsWithProviders].some(
      ([id, presentation]) =>
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(id)) &&
        (presentation.serverConfig?.providers ?? []).some(usesChatGptSharing),
    );

  const windowLabel =
    shownHourly && shownWindow.sinceTime !== undefined && shownWindow.untilTime !== undefined
      ? gt`${{ start: formatDateTimeShort(shownWindow.sinceTime, shownWindow.timeZone, hour12, locale) }} to ${{ end: formatDateTimeShort(shownWindow.untilTime, shownWindow.timeZone, hour12, locale) }}`
      : gt`${{ start: formatDayShort(shownWindow.sinceDay, locale) }} to ${{ end: formatDayShort(shownWindow.untilDay, locale) }}`;
  const windowOptionLabel = WINDOW_OPTIONS.find((option) => option.days === windowDays)?.label;
  const resolvedWindowOptionLabel = windowOptionLabel ? m(windowOptionLabel) : "";

  return (
    <AppRouteModal label={gt`Usage`} actionsRef={modalActionsRef}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="@container/usage-header flex shrink-0 flex-col border-b">
          <div className="flex min-h-12 items-center gap-3 py-2 ps-5 pe-2.5">
            <h1 className="shrink-0 text-base font-semibold tracking-tight text-foreground @max-xs/usage-header:sr-only">
              <T>Usage</T>
            </h1>
            <ToggleGroup
              aria-label={gt`Usage metric`}
              variant="segmented"
              value={[metric]}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "cost" || value === "tokens" || value === "limits") {
                  selectMetric(value);
                }
              }}
            >
              {METRIC_OPTIONS.map((option) => (
                <Toggle key={option.value} value={option.value} title={shortcutTitle(option)}>
                  {m(option.label)}
                </Toggle>
              ))}
            </ToggleGroup>
            <div className="ms-auto flex shrink-0 items-center gap-1">
              <Button
                onClick={refreshWindow}
                aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
                aria-busy={isRefreshing}
                disabled={isRefreshing || (!showingLimits && !canReadDiagnostics)}
                size="icon-sm"
                variant="ghost"
              >
                <RefreshIcon size="sm" refreshing={isRefreshing} />
              </Button>
              <AppRouteModalClose />
            </div>
          </div>

          <div className="flex min-h-10 flex-wrap items-center gap-2 border-t border-border/50 px-5 py-2">
            {showingLimits ? (
              <>
                <div className="flex items-center gap-2">
                  <ToggleGroup
                    aria-label={gt`Limit display mode`}
                    variant="segmented"
                    value={[usageLimitsShowUsed ? "used" : "remaining"]}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value === "remaining" || value === "used") {
                        void updateClientSettings({ usageLimitsShowUsed: value === "used" });
                      }
                    }}
                  >
                    <Toggle value="remaining">
                      <T>Remaining</T>
                    </Toggle>
                    <Toggle value="used">
                      <T>Used</T>
                    </Toggle>
                  </ToggleGroup>
                </div>
                {hasCustomLimitsOrder ? (
                  <div className="ms-auto flex items-center gap-2">
                    <Button
                      variant="ghost-muted"
                      size="xs"
                      onClick={() =>
                        void updateClientSettings({
                          usageLimitsProviderOrder: [],
                          usageLimitsAccountOrder: {},
                        })
                      }
                    >
                      <RotateCcwIcon className="size-3" aria-hidden="true" />
                      <T>Reset order</T>
                    </Button>
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <UsageEnvironmentFilter
                    environments={environments}
                    selectedEnvironments={selectedEnvironments}
                    selectedEnvironmentIds={selectedEnvironmentIds}
                    onSelectionChange={setEnvironmentFilter}
                    refreshing={refreshingUsage}
                    isPartial={isPartial}
                    duplicateSources={merged.duplicateSources}
                    contractMismatches={merged.contractMismatches}
                    onOpenModelPrices={() => setPriceDialog({})}
                  />
                  <UsageProviderFilter
                    hiddenProviders={hiddenProviders}
                    onChange={(next) => updatePreferences({ hiddenProviders: next })}
                  />
                </div>
                <div className="ms-auto hidden shrink-0 @2xl/usage-header:block">
                  <ToggleGroup
                    aria-label={gt`Usage period`}
                    variant="segmented"
                    value={[String(windowDays)]}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value) selectWindow(Number(value));
                    }}
                  >
                    {WINDOW_OPTIONS.map((option) => (
                      <Toggle
                        key={option.days}
                        value={String(option.days)}
                        title={shortcutTitle(option)}
                      >
                        {m(option.label)}
                      </Toggle>
                    ))}
                  </ToggleGroup>
                </div>
                <div className="ms-auto shrink-0 @2xl/usage-header:hidden">
                  <Select
                    value={String(windowDays)}
                    onValueChange={(value) => selectWindow(Number(value))}
                  >
                    <SelectTrigger aria-label={gt`Usage period`} size="compact" variant="ghost">
                      <SelectValue>{resolvedWindowOptionLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {WINDOW_OPTIONS.map((option) => (
                        <SelectItem
                          key={option.days}
                          value={String(option.days)}
                          title={shortcutTitle(option)}
                        >
                          {m(option.label)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </>
            )}
          </div>
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide" className="max-w-none pt-5 pb-8 sm:px-6">
            {selectedEnvironments.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {environments.length === 0
                  ? showingLimits
                    ? gt`Connect an environment to see limits.`
                    : gt`Connect an environment to see usage.`
                  : gt`Select an environment to see usage.`}
              </p>
            ) : showingLimits ? (
              <UsageLimitsSection now={limitsNow} accessPrompts={accessPrompts} />
            ) : accessPrompts.length > 0 ? (
              <UsageAccessQuestion prompts={accessPrompts} />
            ) : shown === null ? (
              <UsageSkeleton metric={metric === "tokens" ? "tokens" : "cost"} />
            ) : !canReadDiagnostics ? (
              <div className="space-y-2 py-12 text-center text-sm text-muted-foreground">
                {selectedEnvironments.map((environment) => (
                  <p key={environment.environmentId}>
                    {selectedEnvironments.length > 1
                      ? gt`${{ environment: environment.label }}: ${{ error: environment.error }}`
                      : environment.error}
                  </p>
                ))}
              </div>
            ) : (
              <UsageOverview
                merged={merged}
                shownWindow={shownWindow}
                windowLabel={windowLabel}
                windowOptionLabel={resolvedWindowOptionLabel}
                hour12={hour12}
                days={days}
                hours={hours}
                showingKept={showingKept}
                metric={metric === "tokens" ? "tokens" : "cost"}
                selectedEnvironments={selectedEnvironments}
                hiddenProviders={hiddenProviders}
                refreshingUsage={refreshingUsage}
                showChatGptSharing={showChatGptSharing}
                onSelectModel={selectUsageModel}
              />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
      {showingLimits ? null : (
        <UsageModelDialogHost
          models={merged.models}
          environments={shown?.environments ?? selectedEnvironments}
          metric={metric === "tokens" ? "tokens" : "cost"}
          chartWindow={{
            days,
            hours,
            resolution: shownHourly ? "hour" : "day",
            timeZone: shownWindow.timeZone,
            referenceTime: shownWindow.untilTime,
            hour12,
          }}
          onSetPrice={(model) => setPriceDialog({ model })}
        />
      )}
      {priceDialog ? (
        <UsagePriceOverrides
          usage={environments}
          initialSelectedEnvironmentIds={selectedEnvironmentIds}
          initialModel={priceDialog.model}
          onOpenChange={(open) => {
            if (!open) setPriceDialog(null);
          }}
        />
      ) : null}
    </AppRouteModal>
  );
}

function UsageOverview({
  merged,
  shownWindow,
  windowLabel,
  windowOptionLabel,
  hour12,
  days,
  hours,
  showingKept,
  metric,
  selectedEnvironments,
  hiddenProviders,
  refreshingUsage,
  showChatGptSharing,
  onSelectModel,
}: {
  readonly merged: MergedUsage;
  readonly shownWindow: UsageSummaryInput;
  readonly windowLabel: string;
  readonly windowOptionLabel: string;
  readonly hour12: boolean;
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly showingKept: boolean;
  readonly metric: "tokens" | "cost";
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly refreshingUsage: boolean;
  readonly showChatGptSharing: boolean;
  readonly onSelectModel: (key: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [breakdown, setBreakdown] = useState<"model" | "time">("model");
  const shownHourly = shownWindow.resolution === "hour";
  const loading = usageLoading(showingKept, selectedEnvironments, refreshingUsage, hiddenProviders);
  // Copy the primitive; JSX reads of loading.partial would merge all derivations into one compiler cache
  // scope.
  const loadingPartial = loading.partial === true;
  const unpricedShare = formatPercent(merged.costQuality.unpricedShare, undefined, locale);
  const loadingProviders = new Set(
    PROVIDER_ORDER.filter((provider) => loading.everyProvider || loading.providers.has(provider)),
  );
  const providersWithData = new Set(providersWithUsage(merged.providers));
  // Only loading.providers excludes hidden providers without data. Filter a fresh array so the compiler can
  // cache independently.
  const activeProviders = [...PROVIDER_ORDER].filter(
    (provider) => providersWithData.has(provider) || loading.providers.has(provider),
  );
  const chartLoadingProviders = new Set(
    activeProviders.filter((provider) => loadingProviders.has(provider)),
  );
  const sourceMessages = usageSourceMessages(
    selectedEnvironments.flatMap(
      (environment) =>
        environment.summary?.sources.filter(
          (source) => !hiddenProviders.has(source.fingerprint.provider),
        ) ?? [],
    ),
    m,
  );
  const breakdownPeriods: readonly (DailyTotals | HourlyTotals)[] = (
    shownHourly ? merged.hourly : merged.daily
  ).toReversed();
  const breakdownModels =
    breakdown === "model" && metric === "tokens"
      ? sortModelsByTokens(merged.models)
      : merged.models;
  const breakdownPeak = breakdownModels.reduce(
    (peak, model) => Math.max(peak, metric === "tokens" ? model.totalTokens : model.costUsd),
    0,
  );
  const rankedProviders = rankProvidersByMetric(activeProviders, merged.providers, metric);
  const providerSegments = rankedProviders.map((provider) => {
    const totals = merged.providers.find((entry) => entry.provider === provider);
    return {
      label: PROVIDER_PRESENTATION[provider].label,
      value: metric === "cost" ? (totals?.costUsd ?? 0) : (totals?.totalTokens ?? 0),
      color: PROVIDER_PRESENTATION[provider].color,
    };
  });
  const hasProviderShareBar = providerSegments.some((segment) => segment.value > 0);

  const totalInputTokens = merged.cachedInputTokens + merged.uncachedInputTokens;
  const cacheHitRate = totalInputTokens > 0 ? merged.cachedInputTokens / totalInputTokens : 0;
  const hasSpeedCost = merged.speedCost.fast + merged.speedCost.ultrafast > 0;
  const tokenSegments = metric === "tokens" ? tokenTypeSegments(merged) : [];
  const [uncachedTokenSegment, cachedTokenSegment, , , outputTokenSegment] = tokenSegments;
  const tokenMixTiles =
    metric === "tokens"
      ? [
          {
            label: gt`Cached input`,
            value: formatTokens(merged.cachedInputTokens, locale),
            color: cachedTokenSegment?.color,
            sublabel:
              merged.totalTokens > 0
                ? gt`${{ share: formatPercent(merged.cachedInputTokens / merged.totalTokens, undefined, locale) }} of total`
                : null,
          },
          {
            label: gt`Uncached input`,
            value: formatTokens(merged.uncachedInputTokens, locale),
            color: uncachedTokenSegment?.color,
            sublabel:
              merged.totalTokens > 0
                ? gt`${{ share: formatPercent(merged.uncachedInputTokens / merged.totalTokens, undefined, locale) }} of total`
                : null,
          },
          {
            label: gt({ context: "output tokens" })`Output`,
            value: formatTokens(merged.outputTokens, locale),
            color: outputTokenSegment?.color,
            sublabel:
              merged.totalTokens > 0
                ? gt`${{ share: formatPercent(merged.outputTokens / merged.totalTokens, undefined, locale) }} of total`
                : null,
          },
          {
            label: gt`Cache hit rate`,
            value: formatPercent(cacheHitRate, undefined, locale),
            color: undefined,
            sublabel: gt`Of input tokens`,
          },
        ]
      : [];
  const costStatTiles =
    metric === "cost"
      ? [
          {
            label: gt`Cache savings`,
            value: formatCacheSavings(merged.costQuality, m, locale),
          },
          {
            label: gt`Processed tokens`,
            value: formatTokens(merged.totalTokens, locale),
          },
          {
            label: gt`Avg per session`,
            value: formatUsd(merged.sessions > 0 ? merged.costUsd / merged.sessions : 0, locale),
          },
          hasSpeedCost
            ? {
                label: gt`Speed premium`,
                value: formatUsd(merged.speedCost.premium, locale),
              }
            : merged.costQuality.unpricedShare > 0
              ? {
                  label: gt`Unpriced share`,
                  value: unpricedShare,
                }
              : {
                  label: gt`Cache hit rate`,
                  value: formatPercent(cacheHitRate, undefined, locale),
                },
        ]
      : [];

  const costSegments = metric === "cost" ? costTypeSegments(merged.categoryCost) : [];
  const speedSegments = metric === "cost" ? speedCostSegments(merged.speedCost) : [];
  const hasTokenBar = tokenSegments.some((segment) => segment.value > 0);
  const hasCostBar = costSegments.some((segment) => segment.value > 0);
  const hasSpeedBar =
    metric === "cost" && hasSpeedCost && speedSegments.some((segment) => segment.value > 0);
  const showCostShareBarsCard =
    metric === "cost" && merged.totalTokens > 0 && (hasCostBar || hasSpeedBar);

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-4">
      {sourceMessages.map((message) => (
        <p key={message} className="text-sm text-muted-foreground">
          {message}
        </p>
      ))}

      <section className="rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60">
        <div className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] lg:items-stretch">
          <div className="flex min-w-0 flex-col justify-between gap-4 lg:border-e lg:border-border/45 lg:pe-6">
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <p
                  className={cn(
                    "text-4xl font-semibold leading-none tracking-tight text-foreground tabular-nums",
                    figureClass(loadingPartial),
                  )}
                >
                  {metric === "cost"
                    ? formatUsd(merged.costUsd, locale)
                    : formatTokens(merged.totalTokens, locale)}
                </p>
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                  {windowOptionLabel ? (
                    <>
                      <span>{windowOptionLabel}</span>
                      <span aria-hidden>·</span>
                    </>
                  ) : null}
                  <span>{windowLabel}</span>
                  <span aria-hidden>·</span>
                  <span className={figureClass(loadingPartial)}>
                    {gt`${plural(
                      { count: merged.sessions },
                      {
                        one: part`${{ formatted: formatCount(merged.sessions, locale) }} session`,
                        other: part`${{ formatted: formatCount(merged.sessions, locale) }} sessions`,
                      },
                    )}`}
                  </span>
                  {metric === "cost" ? (
                    <>
                      <span aria-hidden>·</span>
                      <span>
                        <T>API estimate</T>
                      </span>
                    </>
                  ) : null}
                  {metric === "cost" && merged.costQuality.unpricedShare > 0 ? (
                    <Popover>
                      <PopoverTrigger
                        openOnHover
                        render={<InlineButton tone="muted" />}
                        aria-label={gt`Unpriced usage details`}
                      >
                        <InfoIcon className="size-3" aria-hidden />
                      </PopoverTrigger>
                      <PopoverPopup side="top" tooltipStyle>
                        <T>
                          API estimate excludes <Var>{unpricedShare}</Var> unpriced records.
                        </T>
                      </PopoverPopup>
                    </Popover>
                  ) : null}
                </p>
              </div>

              {showChatGptSharing ? (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                  <span>
                    <T>ChatGPT shared usage</T>
                  </span>
                  <ChatGptUsageButton size="xs" />
                </div>
              ) : null}
            </div>

            {rankedProviders.length > 0 ? (
              <div className="flex flex-col gap-3">
                {hasProviderShareBar ? (
                  <div className={figureClass(loadingPartial)}>
                    <UsageShareBar
                      label={metric === "cost" ? gt`Cost by provider` : gt`Tokens by provider`}
                      segments={providerSegments}
                      format={(value) =>
                        metric === "cost" ? formatUsd(value, locale) : formatTokens(value, locale)
                      }
                      hideHeader
                      hideLegend
                    />
                  </div>
                ) : null}

                <div className="flex flex-col gap-0.5">
                  {rankedProviders.map((provider) => {
                    const totals = merged.providers.find((entry) => entry.provider === provider);
                    const share =
                      metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
                    const providerSessions = totals?.sessions ?? 0;
                    const formatted = formatCount(providerSessions, locale);
                    const sessionLabel = gt`${plural(
                      { count: providerSessions },
                      {
                        one: part`${{ formatted }} session`,
                        other: part`${{ formatted }} sessions`,
                      },
                    )}`;
                    const secondaryMetric =
                      metric === "cost"
                        ? gt`${{ tokens: formatTokens(totals?.totalTokens ?? 0, locale) }} ${plural(
                            { n: Math.round(totals?.totalTokens ?? 0) },
                            {
                              one: "token",
                              other: "tokens",
                            },
                          )}`
                        : formatUsd(totals?.costUsd ?? 0, locale);
                    const providerLoading = loadingProviders.has(provider);
                    const awaitingData = providerLoading && !providersWithData.has(provider);
                    return (
                      <SharedTooltipTrigger
                        key={provider}
                        disabled={awaitingData}
                        render={
                          <div className="-mx-2 flex items-center justify-between gap-3 rounded-xl px-2 py-1.5 transition-colors hover:bg-muted/50" />
                        }
                        label={`${sessionLabel} · ${secondaryMetric}`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <ProviderMark provider={provider} className="size-4 shrink-0" />
                          <span className="truncate text-sm font-medium text-foreground">
                            {PROVIDER_PRESENTATION[provider].label}
                          </span>
                        </div>
                        <div
                          className={cn(
                            "flex shrink-0 items-baseline gap-2.5 tabular-nums",
                            figureClass(providerLoading),
                          )}
                        >
                          <span className="text-sm font-semibold text-foreground">
                            {awaitingData
                              ? "-"
                              : metric === "cost"
                                ? formatUsd(totals?.costUsd ?? 0, locale)
                                : formatTokens(totals?.totalTokens ?? 0, locale)}
                          </span>
                          <span
                            className={cn(
                              "w-12 text-right text-xs text-muted-foreground",
                              awaitingData && "invisible",
                            )}
                          >
                            {formatPercent(share, undefined, locale)}
                          </span>
                        </div>
                      </SharedTooltipTrigger>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>

          <div className="flex min-w-0 flex-col justify-between gap-2.5">
            <h2 className="text-xs font-medium text-muted-foreground">
              {shownHourly
                ? metric === "tokens"
                  ? gt`Hourly processed tokens`
                  : gt`Hourly cost`
                : metric === "tokens"
                  ? gt`Daily processed tokens`
                  : gt`Daily cost`}
            </h2>
            <UsageProviderChart
              providers={activeProviders}
              loadingProviders={chartLoadingProviders}
              days={days}
              daily={merged.daily}
              hours={hours}
              hourly={merged.hourly}
              metric={metric}
              referenceTime={shownWindow.untilTime}
              resolution={shownHourly ? "hour" : "day"}
              timeZone={shownWindow.timeZone}
              hour12={hour12}
            />
          </div>
        </div>
      </section>

      {metric === "tokens" ? (
        <section className="rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-tight text-foreground">
              <T>Token mix</T>
            </h2>
            {totalInputTokens > 0 ? (
              <span
                className={cn(
                  "text-xs text-muted-foreground tabular-nums",
                  figureClass(loadingPartial),
                )}
              >
                <T>
                  Cache hit rate{" "}
                  <span className="font-semibold text-foreground">
                    <Var>{formatPercent(cacheHitRate, undefined, locale)}</Var>
                  </span>
                </T>
              </span>
            ) : null}
          </div>

          {hasTokenBar ? (
            <div className={cn("mt-3", figureClass(loadingPartial))}>
              <UsageShareBar
                label={gt`Tokens by type`}
                segments={tokenSegments}
                format={(value) => formatTokens(value, locale)}
                hideHeader
                hideLegend
                size="md"
              />
            </div>
          ) : null}

          <dl className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            {tokenMixTiles.map((tile) => (
              <div key={tile.label} className="rounded-xl bg-muted/45 px-4 py-3">
                <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  {tile.color ? (
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: tile.color }}
                    />
                  ) : null}
                  <span className="truncate">{tile.label}</span>
                </dt>
                <dd
                  className={cn(
                    "mt-1 text-xl font-semibold tracking-tight text-foreground tabular-nums",
                    figureClass(loadingPartial),
                  )}
                >
                  {tile.value}
                </dd>
                {tile.sublabel ? (
                  <dd
                    className={cn(
                      "mt-0.5 text-xs text-muted-foreground tabular-nums",
                      figureClass(loadingPartial),
                    )}
                  >
                    {tile.sublabel}
                  </dd>
                ) : null}
              </div>
            ))}
          </dl>
        </section>
      ) : (
        <>
          <section aria-label={gt`Summary totals`}>
            <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {costStatTiles.map((tile) => (
                <div
                  key={tile.label}
                  className="rounded-2xl bg-card px-4 py-3.5 shadow-xs dark:border dark:border-border/60"
                >
                  <dt className="text-xs font-medium text-muted-foreground">{tile.label}</dt>
                  <dd
                    className={cn(
                      "mt-1 text-xl font-semibold tracking-tight text-foreground tabular-nums",
                      figureClass(loadingPartial),
                    )}
                  >
                    {tile.value}
                  </dd>
                </div>
              ))}
            </dl>
          </section>

          {showCostShareBarsCard ? (
            <section
              className={cn(
                "rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60",
                hasCostBar && hasSpeedBar && "grid gap-x-10 gap-y-6 lg:grid-cols-2",
                figureClass(loadingPartial),
              )}
            >
              {hasCostBar ? (
                <UsageShareBar
                  label={gt`Cost by type`}
                  segments={costSegments}
                  format={(value: number) => formatUsd(value, locale)}
                />
              ) : null}
              {hasSpeedBar ? (
                <UsageShareBar
                  label={gt`Cost by speed`}
                  segments={speedSegments}
                  format={(value: number) => formatUsd(value, locale)}
                  aside={<SpeedPremium premiumUsd={merged.speedCost.premium} />}
                />
              ) : null}
            </section>
          ) : null}
        </>
      )}

      <section className="rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            <T>Breakdown</T>
          </h2>
          <ToggleGroup
            aria-label={gt`Usage breakdown`}
            variant="segmented"
            value={[breakdown]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "model" || value === "time") setBreakdown(value);
            }}
          >
            {(
              [
                { value: "model", label: gt`Model` },
                { value: "time", label: shownHourly ? gt`Hour` : gt`Day` },
              ] as const
            ).map((option) => (
              <Toggle key={option.value} value={option.value}>
                {option.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>

        {breakdown === "model" ? (
          breakdownModels.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              <T>No activity in this window.</T>
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              {breakdownModels.map((model) => {
                const key = `${model.provider}:${model.model}`;
                const value = metric === "tokens" ? model.totalTokens : model.costUsd;
                const hasBar = value > 0 && breakdownPeak > 0;
                const share = modelShare(model, metric === "tokens" ? "tokens" : "cost");
                const rowFigures = figureClass(loadingProviders.has(model.provider));
                const sharePrefix =
                  share !== null ? `${formatPercent(share, undefined, locale)} · ` : "";
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onSelectModel(key)}
                    className="group relative flex w-full cursor-pointer items-center justify-between gap-3 overflow-hidden rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    {hasBar ? (
                      <span
                        aria-hidden
                        className={cn(
                          "pointer-events-none absolute inset-y-0 start-0 rounded-xl",
                          rowFigures,
                        )}
                        style={{
                          width: `max(0.75rem, ${(value / breakdownPeak) * 100}%)`,
                          backgroundColor: `color-mix(in srgb, ${PROVIDER_PRESENTATION[model.provider].color} 8%, transparent)`,
                        }}
                      />
                    ) : null}
                    <span className="relative z-10 flex min-w-0 items-center gap-3">
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70">
                        <ProviderMark provider={model.provider} className="size-4" />
                      </span>
                      <span className="truncate text-sm font-medium text-foreground">
                        {model.model}
                      </span>
                    </span>
                    <span className="relative z-10 flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
                      <span className={cn("text-sm font-semibold text-foreground", rowFigures)}>
                        {metric === "cost" ? (
                          isModelCostUnknown(model) ? (
                            <span className="font-medium text-muted-foreground">
                              <T>Unpriced</T>
                            </span>
                          ) : (
                            formatUsd(model.costUsd, locale)
                          )
                        ) : (
                          formatTokens(model.totalTokens, locale)
                        )}
                      </span>
                      <span className={cn("text-xs text-muted-foreground", rowFigures)}>
                        {metric === "cost"
                          ? `${sharePrefix}${formatTokens(model.totalTokens, locale)}`
                          : `${sharePrefix}${isModelCostUnknown(model) ? gt`Unpriced` : formatUsd(model.costUsd, locale)}`}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )
        ) : (
          <div
            className="overflow-x-auto rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            role="region"
            aria-label={gt`Usage breakdown by time`}
            tabIndex={0}
          >
            <table className="w-full border-separate border-spacing-0 text-sm whitespace-nowrap">
              <colgroup>
                <col className="w-2/5" />
              </colgroup>
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="border-b border-border/40 py-2 ps-2.5 font-normal">
                    {shownHourly ? gt`Hour` : gt`Day`}
                  </th>
                  {activeProviders.map((provider) => (
                    <th
                      key={provider}
                      className="border-b border-border/40 py-2 ps-4 text-right font-normal"
                    >
                      {PROVIDER_PRESENTATION[provider].label}
                    </th>
                  ))}
                  <th className="border-b border-border/40 py-2 ps-4 text-right font-normal">
                    <T>Total</T>
                  </th>
                  <th className="border-b border-border/40 py-2 ps-4 pe-2.5 text-right font-normal">
                    {metric === "tokens" ? <T>Cost</T> : <T>Tokens</T>}
                  </th>
                </tr>
              </thead>
              <tbody>
                {breakdownPeriods.length === 0 ? (
                  <tr>
                    <td
                      colSpan={activeProviders.length + 3}
                      className="py-8 text-center text-muted-foreground"
                    >
                      <T>No activity in this window.</T>
                    </td>
                  </tr>
                ) : (
                  breakdownPeriods.map((period) => (
                    <tr
                      key={"hourStart" in period ? period.hourStart : period.day}
                      className="group"
                    >
                      <td className="py-2.5 ps-2.5 font-medium text-foreground transition-colors first:rounded-s-lg group-hover:bg-muted/50">
                        {"hourStart" in period
                          ? breakdownHourLabel(
                              period.hourStart,
                              hours,
                              shownWindow.timeZone,
                              hour12,
                              locale,
                            )
                          : formatDayShort(period.day, locale)}
                      </td>
                      {activeProviders.map((provider) => {
                        const providerTotals = period.byProvider.get(provider);
                        return (
                          <td
                            key={provider}
                            className={cn(
                              "py-2.5 ps-4 text-right text-muted-foreground tabular-nums transition-colors group-hover:bg-muted/50",
                              figureClass(loadingProviders.has(provider)),
                            )}
                          >
                            {metric === "tokens"
                              ? formatTokens(providerTotals?.totalTokens ?? 0, locale)
                              : formatUsd(providerTotals?.costUsd ?? 0, locale)}
                          </td>
                        );
                      })}
                      <td
                        className={cn(
                          "py-2.5 ps-4 text-right font-semibold text-foreground tabular-nums transition-colors group-hover:bg-muted/50",
                          figureClass(loadingPartial),
                        )}
                      >
                        {metric === "tokens"
                          ? formatTokens(period.totalTokens, locale)
                          : formatUsd(period.costUsd, locale)}
                      </td>
                      <td
                        className={cn(
                          "py-2.5 ps-4 pe-2.5 text-right text-muted-foreground tabular-nums transition-colors last:rounded-e-lg group-hover:bg-muted/50",
                          figureClass(loadingPartial),
                        )}
                      >
                        {metric === "tokens"
                          ? formatUsd(period.costUsd, locale)
                          : formatTokens(period.totalTokens, locale)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function ProviderMark({
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly className: string;
}) {
  const presentation = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function UsageCoverageNotice({
  environments,
  duplicateSources,
  contractMismatches,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
}) {
  const gt = useGT();
  const m = useMessages();
  const failed = environments.filter((environment) => environment.error !== null);
  const mismatchByEnvironment = new Map(
    contractMismatches.map((mismatch) => [mismatch.environmentId, mismatch]),
  );
  const incompatible = environments.flatMap((environment) => {
    const mismatch = mismatchByEnvironment.get(environment.environmentId);
    return mismatch === undefined ? [] : [{ environment, mismatch }];
  });
  if (failed.length === 0 && incompatible.length === 0 && duplicateSources.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1 border-t border-border px-2 py-2 text-xs text-muted-foreground">
      {failed.map((environment) => (
        <span key={environment.label}>
          {gt`${{ environment: environment.label }}: ${{ error: environment.error }}`}
        </span>
      ))}
      {incompatible.map(({ environment, mismatch }) => (
        <span key={environment.environmentId}>
          {formatUsageContractMismatch(environment.label, mismatch, m)}
        </span>
      ))}
      {duplicateSources.length > 0 ? (
        <span>
          {gt`Counted once across environments sharing a transcript directory: ${{ sources: duplicateSources.join(", ") }}`}
        </span>
      ) : null}
    </div>
  );
}

function UsageEnvironmentFilter({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onSelectionChange,
  refreshing,
  isPartial,
  duplicateSources,
  contractMismatches,
  onOpenModelPrices,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onSelectionChange: (ids: ReadonlySet<EnvironmentId> | null) => void;
  readonly refreshing: boolean;
  readonly isPartial: boolean;
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
  readonly onOpenModelPrices: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [menuOpen, setMenuOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    environments,
    (environment) => environment.environmentId,
    menuOpen,
  );
  const allSelected = selectedEnvironmentIds === null;
  const label = allSelected
    ? gt`All environments`
    : selectedEnvironments.length === 1
      ? selectedEnvironments[0]!.label
      : gt`${plural(
          { count: selectedEnvironments.length },
          {
            one: part`${{ count: selectedEnvironments.length }} environments`,
            other: part`${{ count: selectedEnvironments.length }} environments`,
          },
        )}`;
  const hasIssue =
    selectedEnvironments.some((environment) => environment.error !== null) ||
    contractMismatches.length > 0;

  return (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <MenuTrigger
        render={
          <button
            type="button"
            className="inline-flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-muted/65 px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted data-popup-open:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <span className="min-w-0 truncate">{label}</span>
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          {hasIssue ? (
            <CircleAlertIcon
              className="size-3.5 text-warning-foreground"
              aria-label={gt`Some environments could not report usage`}
            />
          ) : (
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
        </span>
      </MenuTrigger>
      <MenuPopup
        align="start"
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (environment) => environment.environmentId,
            (environment) => setEnvironmentPinned(environment.environmentId, !environment.pinned),
          )
        }
      >
        <MenuCheckboxItem
          checked={allSelected}
          closeOnClick={false}
          onCheckedChange={(checked) => onSelectionChange(checked ? null : new Set())}
        >
          <T>All environments</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {orderedEnvironments.map((environment, index) => {
          const checked =
            selectedEnvironmentIds === null ||
            selectedEnvironmentIds.has(environment.environmentId);
          const progress = usageEnvironmentProgress(environment, refreshing);
          const status =
            environment.error !== null
              ? gt`Unavailable`
              : environment.summary !== null &&
                  !isCompatibleUsageContractVersion(
                    environment.summary.contractVersion,
                    USAGE_CONTRACT_VERSION,
                  )
                ? gt`Update required`
                : !environment.isConnected
                  ? gt`Connecting…`
                  : progress.phase === "loading"
                    ? gt`Scanning…`
                    : progress.phase === "stale"
                      ? gt`Refreshing…`
                      : progress.phase === "partway"
                        ? updatingProvidersLabel(progress.providers, providerLabel, m)
                        : gt({ context: "environment usage status" })`Ready`;
          const showPinnedBreak = isPinnedSectionBoundary(
            orderedEnvironments,
            index,
            (candidate) => candidate.pinned,
          );
          return (
            <Fragment key={environment.environmentId}>
              {showPinnedBreak ? <MenuSeparator /> : null}
              <MenuCheckboxItem
                data-pin-item-id={environment.environmentId}
                checked={checked}
                closeOnClick={false}
                onCheckedChange={(nextChecked) => {
                  const next = new Set(selectedEnvironments.map((entry) => entry.environmentId));
                  if (nextChecked) next.add(environment.environmentId);
                  else next.delete(environment.environmentId);
                  onSelectionChange(next.size === environments.length ? null : next);
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span dir="auto" className="min-w-0 flex-1 truncate">
                    {environment.label}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 text-xs text-muted-foreground",
                      environment.error !== null && "text-destructive",
                    )}
                  >
                    {status}
                  </span>
                  <ProjectPinButton
                    name={environment.label}
                    pinned={environment.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() =>
                      setEnvironmentPinned(environment.environmentId, !environment.pinned)
                    }
                  />
                </span>
              </MenuCheckboxItem>
            </Fragment>
          );
        })}
        {environments.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>No environments connected.</T>
          </p>
        ) : null}
        {isPartial ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>Totals are partial while selected environments scan.</T>
          </p>
        ) : null}
        <UsageCoverageNotice
          environments={selectedEnvironments}
          duplicateSources={duplicateSources}
          contractMismatches={contractMismatches}
        />
        <MenuSeparator />
        <MenuItem onClick={onOpenModelPrices}>
          <SlidersHorizontalIcon aria-hidden />
          <T>Model prices</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function UsageProviderFilter({
  hiddenProviders,
  onChange,
}: {
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
}) {
  const gt = useGT();
  const visible = PROVIDER_ORDER.filter((provider) => !hiddenProviders.has(provider));
  const label =
    visible.length === PROVIDER_ORDER.length
      ? gt`All providers`
      : visible.length === 0
        ? gt`No providers`
        : visible.length === 1
          ? PROVIDER_PRESENTATION[visible[0]!].label
          : gt`${plural(
              { count: visible.length },
              {
                one: part`${{ count: visible.length }} providers`,
                other: part`${{ count: visible.length }} providers`,
              },
            )}`;

  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            className="inline-flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-full bg-muted/65 px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted data-popup-open:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={hiddenProviders.size === 0}
          closeOnClick={false}
          onCheckedChange={(checked) => onChange(checked ? [] : PROVIDER_ORDER)}
        >
          <T>All providers</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {PROVIDER_ORDER.map((provider) => (
          <MenuCheckboxItem
            key={provider}
            checked={!hiddenProviders.has(provider)}
            closeOnClick={false}
            onCheckedChange={(checked) =>
              onChange(
                PROVIDER_ORDER.filter((entry) =>
                  entry === provider ? !checked : hiddenProviders.has(entry),
                ),
              )
            }
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProviderMark provider={provider} className="size-3.5" />
              <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function UsageSkeleton({ metric }: { readonly metric: "tokens" | "cost" }) {
  const gt = useGT();
  const statLabels =
    metric === "tokens"
      ? [
          gt`Cached input`,
          gt`Uncached input`,
          gt({ context: "output tokens" })`Output`,
          gt`Cache hit rate`,
        ]
      : [gt`Cache savings`, gt`Processed tokens`, gt`Avg per session`, gt`Cache hit rate`];

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60">
        <div className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] lg:items-stretch">
          <div className="flex min-w-0 flex-col justify-between gap-4 lg:border-e lg:border-border/45 lg:pe-6">
            <div className="flex flex-col gap-1.5">
              <Skeleton className="h-9 w-36" />
              <Skeleton className="h-4 w-48" />
            </div>

            <div className="flex flex-col gap-3">
              <Skeleton shape="pill" className="h-2 w-full" />
              <div className="flex flex-col gap-0.5">
                {PROVIDER_ORDER.slice(0, 3).map((provider) => (
                  <div
                    key={provider}
                    className="-mx-2 flex items-center justify-between gap-3 rounded-xl px-2 py-1.5"
                  >
                    <span className="flex items-center gap-2">
                      <Skeleton shape="pill" className="size-4 shrink-0" />
                      <Skeleton className="h-4 w-24" />
                    </span>
                    <span className="flex items-baseline gap-2.5">
                      <Skeleton className="h-4 w-16" />
                      <Skeleton className="h-3.5 w-10" />
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="flex min-w-0 flex-col justify-between gap-2.5">
            <Skeleton className="h-4 w-28" />
            <div className="flex flex-col gap-2">
              <Skeleton className="ml-16 h-56" />
              <Skeleton className="ml-16 h-4" />
            </div>
          </div>
        </div>
      </section>

      {metric === "tokens" ? (
        <section className="rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-tight text-foreground">
              <T>Token mix</T>
            </h2>
            <Skeleton className="h-4 w-32" />
          </div>
          <Skeleton shape="pill" className="mt-3 h-2.5 w-full" />
          <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            {statLabels.map((label) => (
              <div key={label} className="rounded-xl bg-muted/45 px-4 py-3">
                <span className="block text-xs font-medium text-muted-foreground">{label}</span>
                <Skeleton className="mt-1.5 h-6 w-20" />
                <Skeleton className="mt-1.5 h-3.5 w-24" />
              </div>
            ))}
          </div>
        </section>
      ) : (
        <>
          <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {statLabels.map((label) => (
              <div
                key={label}
                className="rounded-2xl bg-card px-4 py-3.5 shadow-xs dark:border dark:border-border/60"
              >
                <span className="block text-xs font-medium text-muted-foreground">{label}</span>
                <Skeleton className="mt-1.5 h-6 w-20" />
              </div>
            ))}
          </section>

          <section className="rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60">
            <div className="flex flex-col gap-2.5">
              <Skeleton className="h-4 w-28" />
              <Skeleton shape="pill" className="h-2 w-full" />
              <Skeleton className="h-4 w-72" />
            </div>
          </section>
        </>
      )}

      <section className="rounded-2xl bg-card p-5 shadow-xs dark:border dark:border-border/60">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            <T>Breakdown</T>
          </h2>
          <Skeleton shape="card" className="h-7 w-28" />
        </div>
        <div className="flex flex-col gap-1">
          {["first", "second", "third"].map((row) => (
            <div
              key={row}
              className="flex items-center justify-between gap-3 rounded-xl px-3 py-2.5"
            >
              <span className="flex items-center gap-3">
                <Skeleton shape="card" className="size-7 shrink-0" />
                <Skeleton className="h-4 w-40" />
              </span>
              <span className="flex flex-col items-end gap-1">
                <Skeleton className="h-4 w-16" />
                <Skeleton className="h-3.5 w-20" />
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
