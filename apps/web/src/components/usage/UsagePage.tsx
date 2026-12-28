import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Atom from "effect/reactivity/Atom";
import {
  USAGE_CONTRACT_VERSION,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import {
  BotIcon,
  CircleAlertIcon,
  ChartNoAxesColumnIcon,
  PercentIcon,
  ChevronDownIcon,
  ServerIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { T, useGT, useMessages, plural, part } from "gt-react";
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

import { isCompatibleUsageContractVersion, type MergedUsage } from "@t3tools/shared/usageMerge";

import { cn } from "../../lib/utils";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { shortcutLabelForCommand } from "../../keybindings";
import { PanelLayoutControls } from "../chat/PanelLayoutControls";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { useUsage } from "../../state/usage";
import { useAtomCommand } from "../../state/use-atom-command";
import { enumerateDays, enumerateHourStarts, makeWindow } from "@t3tools/shared/usageFormat";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import { Button } from "../ui/button";
import { ProjectPinButton } from "../ProjectPinButton";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { UsageAccessQuestion } from "./UsageAccessDialog";
import { LimitProviderFilter, LimitViewMenu } from "./UsageLimitControls";
import { UsageLimitsSection } from "./UsageLimits";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { UsageModelDialog } from "./UsageModelDialog";
import { makeRangeWindow, UsageDateRangePicker, type UsageDayRange } from "./UsageDateRangePicker";
import { UsageBreakdown } from "./UsageBreakdownTable";
import { UsageProviderMark } from "./UsageProviderMark";
import { UsageSkeleton } from "./UsageSkeleton";
import { UsageSummary } from "./UsageSummary";
import { UsageTotals } from "./UsageTotals";
import {
  METRIC_OPTIONS,
  WINDOW_OPTIONS,
  resolveUsageShortcut,
  steppedMetric,
  usageEscapeCloses,
  usageShortcutBlocked,
  windowOptionForDigit,
  type UsageMetric,
} from "./usageShortcuts";
import {
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";
import {
  DEFAULT_LIMITS_VIEW,
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsageChartView,
  type UsagePagePreferences,
} from "./usagePagePreferences";

function isUsageMetric(value: string | null | undefined): value is UsageMetric {
  return METRIC_OPTIONS.some((option) => option.value === value);
}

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
  const gt = useGT();
  const m = useMessages();
  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? gt`${{ label: m(option.label) }} (${{ shortcut }})` : m(option.label);
  };
  const [windowSelection, setWindowSelection] = useState<{
    /** The preset in use, or null for a custom range. */
    readonly days: number | null;
    readonly range: UsageDayRange | null;
    readonly window: UsageSummaryInput;
  }>(() => ({
    days: preferences.windowDays,
    range: null,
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
  const navigateToMainApp = useNavigateToMainApp();
  const [pinned, setPinned] = useState<UsageProviderKind | null>(null);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const [limitProvider, setLimitProvider] = useState<ProviderDriverKind | null>(null);
  const hiddenProviders = new Set(preferences.hiddenProviders);
  const { days: windowDays, range: customRange, window } = windowSelection;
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
  const limitPresentations = new Map(
    [...presentationsWithProviders].filter(
      ([id]) => selectedEnvironmentIds === null || selectedEnvironmentIds.has(id),
    ),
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

  const limitsDetail = preferences.limitsDetail ?? "simple";
  const limitsView = preferences.limits ?? DEFAULT_LIMITS_VIEW;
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
      range: null,
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };
  // A custom range is not saved: the page reopens on the last preset.
  const selectRange = (range: UsageDayRange) =>
    setWindowSelection({ days: null, range, window: makeRangeWindow(range) });
  const selectMetric = (nextMetric: UsageMetric) => {
    if (nextMetric === "limits") {
      setPinned(null);
      setLimitsNow(Date.now());
    }
    updatePreferences({ metric: nextMetric });
  };
  const refreshLimits = (automatic = false) =>
    // Settled so the timestamp still advances when a refresh throws.
    settlePromise(() =>
      Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) return;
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
    if (pinned !== null && usageEscapeCloses(event)) {
      event.preventDefault();
      event.stopPropagation();
      setPinned(null);
      return;
    }
    // Escape leaves the page like pressing its toggle shortcut again.
    if (command === "usage.open" || usageEscapeCloses(event)) {
      event.preventDefault();
      event.stopPropagation();
      void navigateToMainApp();
      return;
    }
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption =
      WINDOW_OPTIONS.find((option) => option.command === command) ??
      (usageShortcutBlocked(event.target) ? undefined : windowOptionForDigit(event));
    // A shortcut someone bound to these keys wins over stepping through the tabs.
    const nextMetric =
      metricOption?.value ??
      (command !== null || usageShortcutBlocked(event.target)
        ? undefined
        : steppedMetric(event, metric));
    if (!nextMetric && !periodOption) return;

    event.preventDefault();
    event.stopPropagation();
    if (nextMetric) selectMetric(nextMetric);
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
    const nextWindow =
      customRange !== null || windowDays === null
        ? makeRangeWindow(customRange ?? { sinceDay: window.sinceDay, untilDay: window.untilDay })
        : makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ days: windowDays, range: customRange, window: nextWindow });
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
        ([environmentId, presentation]) =>
          presentation.connection.phase === "connected" &&
          presentation.serverConfig !== null &&
          (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)),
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

  const refreshButton = (
    <Button
      onClick={refreshWindow}
      aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
      aria-busy={isRefreshing}
      disabled={isRefreshing || (!showingLimits && !canReadDiagnostics)}
      size="icon"
      variant="outline"
    >
      <RefreshIcon size="md" refreshing={isRefreshing} />
    </Button>
  );
  const showChartView =
    !showingLimits &&
    shown !== null &&
    canReadDiagnostics &&
    accessPrompts.length === 0 &&
    merged.providers.filter(
      (entry) =>
        !hiddenProviders.has(entry.provider) &&
        (metric === "cost" ? entry.costUsd : entry.totalTokens) > 0,
    ).length > 1;
  const toolbar = (
    <div className="flex flex-wrap items-center gap-2">
      <ToggleGroup
        className="flex-auto @xl/usage-page:flex-none"
        aria-label={gt`Usage metric`}
        variant="segmented"
        size="toolbar"
        value={[metric]}
        onValueChange={(next) => {
          const value = next[0];
          if (isUsageMetric(value)) selectMetric(value);
        }}
      >
        {METRIC_OPTIONS.map((option) => (
          <Toggle
            key={option.value}
            value={option.value}
            title={shortcutTitle(option)}
            className="flex-1 @xl/usage-page:flex-none"
          >
            {m(option.label)}
          </Toggle>
        ))}
      </ToggleGroup>
      <div className="ms-auto flex min-w-0 basis-full flex-wrap items-center justify-end gap-2 @xl/usage-page:basis-auto">
        {showingLimits ? (
          <LimitViewMenu
            detail={limitsDetail}
            onDetailChange={(next) => updatePreferences({ limitsDetail: next })}
            view={limitsView}
            onViewChange={(limits) => updatePreferences({ limits })}
          />
        ) : (
          <UsageDateRangePicker
            presetDays={windowDays}
            window={shownWindow}
            keybindings={keybindings}
            onSelectPreset={selectWindow}
            onSelectRange={selectRange}
          />
        )}
        <UsageEnvironmentFilter
          environments={environments}
          selectedEnvironments={selectedEnvironments}
          selectedEnvironmentIds={selectedEnvironmentIds}
          onSelectionChange={(ids) => {
            setPinned(null);
            setSelectedEnvironmentIds(ids);
          }}
          showUsageStatus={!showingLimits}
          refreshing={refreshingUsage}
          isPartial={isPartial}
          duplicateSources={merged.duplicateSources}
          contractMismatches={merged.contractMismatches}
          onOpenModelPrices={() => setPriceDialog({})}
        />
        {showingLimits ? (
          <LimitProviderFilter
            presentations={limitPresentations}
            now={limitsNow}
            selected={limitProvider}
            onSelect={setLimitProvider}
          />
        ) : (
          <UsageProviderFilter
            onOpenModelPrices={() => setPriceDialog({})}
            hiddenProviders={hiddenProviders}
            onChange={(next) => {
              setPinned(null);
              updatePreferences({ hiddenProviders: next });
            }}
          />
        )}
        {showChartView ? (
          <ToggleGroup
            variant="segmented"
            size="toolbar"
            className="shrink-0"
            aria-label={gt`Chart view`}
            value={[preferences.chartView ?? "daily"]}
            onValueChange={(next) => {
              const chartView = next[0];
              if (chartView === "share" || chartView === "daily") updatePreferences({ chartView });
            }}
          >
            <Toggle value="share" aria-label={gt`Share`} title={gt`Share`}>
              <PercentIcon aria-hidden />
            </Toggle>
            <Toggle value="daily" aria-label={gt`Amount`} title={gt`Amount`}>
              <ChartNoAxesColumnIcon aria-hidden />
            </Toggle>
          </ToggleGroup>
        ) : null}
        {refreshButton}
      </div>
    </div>
  );

  return (
    // Laid out like the pull requests page: a full page in the workspace, not a modal.
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="relative flex min-h-0 flex-1">
        <div
          {...workspaceAreaProps("usage", 1, gt`Usage`)}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background"
        >
          <WorkspacePageHeader electron={isElectron} className="relative bg-background">
            <WorkspaceBreadcrumb ariaLabel={gt`Usage breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">
                  <T>Usage</T>
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            <div className="min-w-0 flex-1" />
            {/* The right panel button, where the pull request and issue pages put it. Usage has no
                side panel, so it shows muted, as theirs do before anything is selected. */}
            <div
              className="fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] z-50 mr-px flex h-[var(--workspace-topbar-height)] items-center gap-1 [-webkit-app-region:no-drag]"
              data-workspace-titlebar-controls
            >
              <PanelLayoutControls
                showTerminalControl={false}
                showThreadPanelControl={false}
                terminalAvailable={false}
                terminalOpen={false}
                terminalShortcutLabel={null}
                threadPanelOpen={false}
                threadPanelPresentation="inline"
                threadPanelShortcutLabel={null}
                onToggleThreadPanel={() => undefined}
                rightPanelAvailable={false}
                rightPanelOpen={false}
                rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
                rightPanelUnavailableLabel={gt`Usage has no side panel`}
                onToggleTerminal={() => undefined}
                onToggleRightPanel={() => undefined}
              />
            </div>
          </WorkspacePageHeader>

          <div className="@container/usage-page topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
            <WorkspacePageContainer width="expanded" className="min-h-full gap-8">
              {toolbar}
              {accessPrompts.length > 0 ? (
                <UsageAccessQuestion prompts={accessPrompts} />
              ) : selectedEnvironments.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {environments.length === 0
                    ? showingLimits
                      ? gt`Connect an environment to see limits.`
                      : gt`Connect an environment to see usage.`
                    : showingLimits
                      ? gt`Select an environment to see limits.`
                      : gt`Select an environment to see usage.`}
                </p>
              ) : showingLimits ? (
                <UsageLimitsSection
                  presentations={limitPresentations}
                  selectedEnvironmentIds={selectedEnvironmentIds}
                  provider={limitProvider}
                  now={limitsNow}
                  view={limitsView}
                  simple={limitsDetail === "simple"}
                />
              ) : shown === null ? (
                <UsageSkeleton />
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
                  pinned={pinned}
                  setPinned={setPinned}
                  chartView={preferences.chartView ?? "daily"}
                  merged={merged}
                  shownWindow={shownWindow}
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
          </div>
        </div>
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
    </SidebarInset>
  );
}

function UsageOverview({
  pinned,
  setPinned,
  chartView,
  merged,
  shownWindow,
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
  readonly chartView: UsageChartView;
  readonly merged: MergedUsage;
  readonly shownWindow: UsageSummaryInput;
  readonly hour12: boolean;
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly showingKept: boolean;
  readonly metric: "tokens" | "cost";
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly refreshingUsage: boolean;
  readonly showChatGptSharing: boolean;
  readonly pinned: UsageProviderKind | null;
  readonly setPinned: (value: UsageProviderKind | null) => void;
  readonly onSelectModel: (key: string) => void;
}) {
  const m = useMessages();
  const loading = usageLoading(showingKept, selectedEnvironments, refreshingUsage, hiddenProviders);
  // Copy the primitive; JSX reads of loading.partial would merge all derivations into one compiler cache
  // scope.
  const loadingPartial = loading.partial === true;
  const loadingProviders = new Set(
    PROVIDER_ORDER.filter((provider) => loading.everyProvider || loading.providers.has(provider)),
  );
  const providersWithData = new Set(providersWithUsage(merged.providers));
  // Only loading.providers excludes hidden providers without data. Filter a fresh array so the compiler can
  // cache independently.
  const activeProviders = [...PROVIDER_ORDER].filter(
    (provider) => providersWithData.has(provider) || loading.providers.has(provider),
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

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-10">
      <UsageSummary
        pinned={pinned}
        setPinned={setPinned}
        chartView={chartView}
        sourceMessages={sourceMessages}
        merged={merged}
        metric={metric}
        shownWindow={shownWindow}
        days={days}
        hours={hours}
        hour12={hour12}
        activeProviders={activeProviders}
        providersWithData={providersWithData}
        loadingProviders={loadingProviders}
        loading={loadingPartial}
        showChatGptSharing={showChatGptSharing}
      />
      {merged.totalTokens > 0 ? (
        <UsageTotals merged={merged} metric={metric} loading={loadingPartial} />
      ) : null}
      <UsageBreakdown
        merged={merged}
        metric={metric}
        shownWindow={shownWindow}
        hours={hours}
        hour12={hour12}
        activeProviders={rankProvidersByMetric(activeProviders, merged.providers, metric)}
        loadingProviders={loadingProviders}
        loading={loadingPartial}
        onSelectModel={onSelectModel}
      />
    </div>
  );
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
  showUsageStatus,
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
  readonly showUsageStatus: boolean;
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

  if (
    environments.length <= 1 &&
    (allSelected || selectedEnvironments.length === environments.length)
  ) {
    if (!showUsageStatus) return null;
    if (!hasIssue && !isPartial && duplicateSources.length === 0) return null;
    return (
      <Menu>
        <MenuTrigger
          render={<Button variant="outline" size="icon" aria-label={gt`Usage details`} />}
        >
          <CircleAlertIcon className="text-warning-foreground" />
        </MenuTrigger>
        <MenuPopup align="end" className="max-w-xs">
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
        </MenuPopup>
      </Menu>
    );
  }
  return (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      {/* On a narrow page the trigger keeps its icon only; a dot says a filter is on. */}
      <MenuTrigger
        render={<Button variant="outline" />}
        aria-label={gt`Environments: ${{ label }}`}
        className="min-w-0 max-w-60"
      >
        <ServerIcon aria-hidden className="size-4" />
        {allSelected ? null : (
          <span
            aria-hidden
            className="size-1.5 rounded-full bg-foreground @4xl/usage-page:hidden"
          />
        )}
        <span className="hidden min-w-0 truncate @4xl/usage-page:inline">{label}</span>
        {showUsageStatus && hasIssue ? (
          <CircleAlertIcon
            className="size-3.5 shrink-0 text-warning-foreground"
            aria-label={gt`Some environments could not report usage`}
          />
        ) : (
          <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
        )}
      </MenuTrigger>
      <MenuPopup
        align="end"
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
                  {showUsageStatus ? (
                    <span
                      className={cn(
                        "shrink-0 text-xs text-muted-foreground",
                        environment.error !== null && "text-destructive",
                      )}
                    >
                      {status}
                    </span>
                  ) : null}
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
        {showUsageStatus && isPartial ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>Totals are partial while selected environments scan.</T>
          </p>
        ) : null}
        {showUsageStatus ? (
          <UsageCoverageNotice
            environments={selectedEnvironments}
            duplicateSources={duplicateSources}
            contractMismatches={contractMismatches}
          />
        ) : null}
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
  onOpenModelPrices,
  hiddenProviders,
  onChange,
}: {
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onOpenModelPrices: () => void;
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
        render={<Button variant="outline" />}
        aria-label={gt`Providers: ${{ label }}`}
        className="min-w-0 max-w-60"
      >
        <BotIcon aria-hidden className="size-4" />
        {hiddenProviders.size === 0 ? null : (
          <span
            aria-hidden
            className="size-1.5 rounded-full bg-foreground @4xl/usage-page:hidden"
          />
        )}
        <span className="hidden min-w-0 truncate @4xl/usage-page:inline">{label}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
      </MenuTrigger>
      <MenuPopup align="end">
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
              <UsageProviderMark provider={provider} className="size-3.5" />
              <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
        <MenuSeparator />
        <MenuItem onClick={onOpenModelPrices}>
          <SlidersHorizontalIcon aria-hidden />
          <T>Model prices</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
