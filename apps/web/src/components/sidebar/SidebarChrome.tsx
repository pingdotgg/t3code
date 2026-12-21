import { useUiTranslation } from "../../hooks/useUiTranslation";
import {
  DEFAULT_BOT_ICON,
  effectiveBotName,
  isMeituanServiceEnabled,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import {
  ArchiveIcon,
  ChartNoAxesColumnIcon,
  CheckIcon,
  ClipboardListIcon,
  SettingsIcon,
  EllipsisIcon,
  ChevronDownIcon,
  EyeOffIcon,
  MonitorIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import type { ComponentProps, ReactNode } from "react";
import { lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { useClientSettings, useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useAtomValue } from "@effect/atom-react";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { cn } from "../../lib/utils";
import { setPrivacyModeEnabled, usePrivacyModeEnabled } from "../../privacy/privacyMode";
import {
  useConnectedEnvironmentIds,
  usePrimaryEnvironmentId,
  usePullRequestsSupported,
} from "../../state/environments";
import { useServerConfigs, useQuietThreadShells } from "../../state/entities";
import { resolveBotIndicatorState, resolveBotTarget, summarizeBotStatus } from "../../lib/bot";
import { BOT_ICON_COMPONENTS } from "../bot/BotPetIcon";
import { prefetchRequirementIssues } from "@t3tools/client-runtime/state/requirement-board";
import { serverEnvironment } from "../../state/server";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { issueEnvironment } from "../../state/issues";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { SidebarShortcut, type SidebarShortcutIndicator } from "./SidebarShortcut";
import { computeVisibleSidebarShortcutCount, useSidebarPreferences } from "./sidebarPreferences";
import { useNavigateToMainApp } from "./mainAppLocation";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuRadioGroup, MenuRadioItem } from "../ui/menu";
import { NavigationHistoryControls } from "../NavigationHistoryControls";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { useEnvironmentFilterLabel } from "./SidebarEnvironmentFilter";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ConnectionStatusDot } from "../ConnectionStatusDot";

const T3ConnectMainSidebarNotice = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectMainSidebarNotice,
  })),
);

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
  environmentFilter,
}: {
  isElectron: boolean;
  environmentFilter: ReactNode;
}) {
  const t = useUiTranslation();
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <>
      <div
        className={cn(
          "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-2",
          isElectron && "drag-region",
        )}
      >
        {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
        <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)+1px-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
          <SidebarTrigger
            variant={backdropVariant ? "media-navigation" : "ghost"}
            className="relative top-auto translate-y-0"
            aria-label={t("Toggle main sidebar")}
          />
        </div>
        <div className="relative z-10 flex min-w-0 flex-1 items-center gap-2 md:ml-[var(--workspace-titlebar-content-left)]">
          <NavigationHistoryControls onBackdrop={backdropVariant !== null} />
          <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
            <div className="[-webkit-app-region:no-drag] flex min-w-0 items-center">
              {environmentFilter}
            </div>
            {pillLabel ? (
              <div className="ml-1 flex h-7 shrink-0 items-center">
                <Badge data-environment-identification="pill" size="sm" variant="secondary">
                  {pillLabel}
                </Badge>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
});

const EMPTY_EXCLUDED_ENVIRONMENT_IDS: ReadonlySet<EnvironmentId> = new Set();

export function SidebarEnvironmentPicker({
  environments,
  selectedId,
  excludedEnvironmentIds,
  onSelect,
  onBackdrop,
}: {
  environments: readonly { environmentId: EnvironmentId; label: string }[];
  selectedId: EnvironmentId | null;
  excludedEnvironmentIds?: ReadonlySet<EnvironmentId>;
  onSelect: (id: EnvironmentId | null) => void;
  onBackdrop?: boolean;
}) {
  const t = useUiTranslation();
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const effectiveOnBackdrop =
    onBackdrop ??
    resolveSidebarStageBackdropVariant(stageLabel, environmentIdentificationMode) !== null;
  const connectedEnvironmentIds = new Set(useConnectedEnvironmentIds());
  const all = t("All environments");
  const selectedEnvironment = environments.find(
    (environment) => environment.environmentId === selectedId,
  );
  const multiFilter = useEnvironmentFilterLabel(
    environments,
    excludedEnvironmentIds ?? EMPTY_EXCLUDED_ENVIRONMENT_IDS,
  );
  const hasMultiFilter = selectedId === null && multiFilter.filtered;
  const label = selectedEnvironment?.label ?? (hasMultiFilter ? multiFilter.label : all);
  const privacyScoped =
    selectedEnvironment !== undefined || (hasMultiFilter && multiFilter.selected.length === 1);
  return (
    <Menu>
      <MenuTrigger
        render={
          <SidebarScopeTrigger
            aria-label={t("Filter by environment: {environment}", { environment: label })}
            icon={<MonitorIcon />}
            onBackdrop={effectiveOnBackdrop}
          >
            {privacyScoped ? <span data-privacy="project">{label}</span> : label}
          </SidebarScopeTrigger>
        }
      />
      <MenuPopup align="end">
        <MenuRadioGroup value={selectedId ?? (hasMultiFilter ? null : "")}>
          <MenuRadioItem value="" closeOnClick onClick={() => onSelect(null)}>
            {all}
          </MenuRadioItem>
          {environments.map(({ environmentId, label }) => {
            const connected = connectedEnvironmentIds.has(environmentId);
            const status = t(connected ? "Connected" : "Offline");
            return (
              <MenuRadioItem
                key={environmentId}
                value={environmentId}
                closeOnClick
                onClick={() => onSelect(environmentId)}
              >
                <span className="flex min-w-0 items-center gap-3">
                  <span data-privacy="project" className="min-w-0 max-w-40 flex-1 truncate">
                    {label}
                  </span>
                  <SharedTooltipTrigger
                    render={<span role="img" aria-label={status} />}
                    label={status}
                  >
                    <ConnectionStatusDot
                      dotClassName={connected ? "bg-success" : "bg-destructive"}
                    />
                  </SharedTooltipTrigger>
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

export function SidebarScopeTrigger({
  icon,
  children,
  onBackdrop = false,
  ...props
}: ComponentProps<typeof Button> & { icon: ReactNode; onBackdrop?: boolean }) {
  return (
    <Button
      {...props}
      variant={onBackdrop ? "media-navigation" : "ghost"}
      size="sm"
      className={cn(
        "min-w-0 max-w-full justify-start",
        onBackdrop && "relative top-auto translate-y-0",
      )}
    >
      {icon}
      <span className="min-w-0 truncate">{children}</span>
      <ChevronDownIcon className={onBackdrop ? "text-white/75" : "text-muted-foreground"} />
    </Button>
  );
}

export function SidebarBrandWidthProbe({
  onWidthChange,
}: {
  onWidthChange: (width: number) => void;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      inert
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-2"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex items-center gap-2">
        <NavigationHistoryControls />
        <div className="flex items-center gap-1">
          <span className="w-24 shrink-0" />
          {pillLabel ? (
            <div className="ml-1 flex h-7 shrink-0 items-center">
              <Badge size="sm" variant="secondary">
                {pillLabel}
              </Badge>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

type SidebarShortcutId =
  | "settings"
  | "bot"
  | "pullRequests"
  | "requirements"
  | "usage"
  | "archived";

interface SidebarShortcutItem {
  readonly id: SidebarShortcutId;
  readonly icon: ReactNode;
  readonly label: string;
  readonly current: boolean;
  readonly indicator?: SidebarShortcutIndicator | undefined;
  readonly onClick: () => void;
  readonly onIntent?: (() => void) | undefined;
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu({
  archivedActive = false,
  onToggleArchived,
}: {
  archivedActive?: boolean;
  onToggleArchived?: (() => void) | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const privacyModeEnabled = usePrivacyModeEnabled();
  const interfaceFontSize = useClientSettings((settings) => settings.fontSizeInterface);
  const footerRowRef = useRef<HTMLDivElement>(null);
  const trailingRef = useRef<HTMLDivElement>(null);
  // The active privacy button disappears when the mode turns off; keep focus inside the footer.
  const shortcutsMenuButtonRef = useRef<HTMLButtonElement>(null);
  const [shortcutRowMetrics, setShortcutRowMetrics] = useState<{
    readonly availableWidth: number;
    readonly slotWidth: number;
    readonly gap: number;
  } | null>(null);
  const [preferences, setPreferences] = useSidebarPreferences();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: ["Space"], end: ["Space"], cancel: ["Escape"] },
    }),
  );
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const pathname = useLocation({ select: (location) => location.pathname });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const pullRequestsSupported = usePullRequestsSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const environmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  const visibleThreads = useQuietThreadShells();
  const botTarget = resolveBotTarget({
    connectedEnvironmentIds: environmentIds,
    serverConfigs,
    preferredEnvironmentId: preferences.environmentId ?? primaryEnvironmentId,
  });
  const botIndicator =
    botTarget !== null
      ? resolveBotIndicatorState(
          summarizeBotStatus({
            environmentId: botTarget.environmentId,
            settings: botTarget.settings,
            threads: visibleThreads,
          }),
        )
      : "idle";
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handleBotClick = () => {
    closeMobileSidebar();
    if (pathname === "/bot") {
      void navigateToMainApp();
      return;
    }
    void navigate({
      to: "/bot",
      search: botTarget ? { env: botTarget.environmentId } : {},
    });
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleUsageClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  };

  const BotShortcutIcon = BOT_ICON_COMPONENTS[botTarget?.settings.botIcon ?? DEFAULT_BOT_ICON];
  const botShortcutIndicator: SidebarShortcutIndicator | undefined =
    botIndicator === "attention" ? "warning" : botIndicator === "working" ? "primary" : undefined;
  const shortcuts: SidebarShortcutItem[] = [
    {
      id: "settings",
      icon: <SettingsIcon />,
      label: t("Settings"),
      current: pathname.startsWith("/settings"),
      indicator: hasMcpFailures ? "warning" : undefined,
      onClick: handleSettingsClick,
    },
  ];
  if (
    botTarget !== null &&
    botTarget.settings.botEntryPlacement === "sidebar_footer" &&
    !hiddenEntries.includes("bot")
  ) {
    shortcuts.push({
      id: "bot",
      icon: <BotShortcutIcon />,
      label: effectiveBotName(botTarget.settings.botName),
      current: pathname === "/bot",
      indicator: botShortcutIndicator,
      onClick: handleBotClick,
    });
  }
  if (pullRequestsSupported && !hiddenEntries.includes("pullRequests")) {
    shortcuts.push({
      id: "pullRequests",
      icon: <PullRequestGlyph.pullRequest />,
      label: t("Pull requests"),
      current: pathname === "/pull-requests",
      onClick: handlePullRequestsClick,
    });
  }
  if (!hiddenEntries.includes("issues") && botTarget === null) {
    shortcuts.push({
      id: "requirements",
      icon: <ClipboardListIcon />,
      label: t("Requirements board"),
      current: pathname === "/requirements" || pathname === "/issues",
      onClick: () => {
        closeMobileSidebar();
        void navigate({ to: "/requirements" });
      },
      onIntent: () => {
        void prefetchRequirementIssues(
          appAtomRegistry,
          sourceControlEnvironment.issues,
          environmentIds,
          undefined,
          (id) =>
            isMeituanServiceEnabled(
              appAtomRegistry.get(serverEnvironment.settingsValueAtom(id)),
              "requirements",
            ),
          (id) =>
            appAtomRegistry.get(serverEnvironment.configValueAtom(id))?.requirementIssueTrackers
              ? issueEnvironment.list
              : undefined,
        );
      },
    });
  }
  if (!hiddenEntries.includes("usage")) {
    shortcuts.push({
      id: "usage",
      icon: <ChartNoAxesColumnIcon />,
      label: t("Usage"),
      current: pathname === "/usage",
      onClick: handleUsageClick,
    });
  }
  shortcuts.push({
    id: "archived",
    icon: <ArchiveIcon />,
    label: t("Archived"),
    current: archivedActive,
    onClick: () => onToggleArchived?.(),
  });
  const orderedShortcuts = [
    ...preferences.shortcuts.flatMap((id) => shortcuts.find((item) => item.id === id) ?? []),
    ...shortcuts.filter((item) => !preferences.shortcuts.includes(item.id)),
  ];
  const shortcutLabel = (id: string | number) =>
    shortcuts.find((item) => item.id === id)?.label ?? "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures footer row and trailing controls via ResizeObserver/MutationObserver to overflow excess shortcuts into the menu
  useEffect(() => {
    const row = footerRowRef.current;
    const trailing = trailingRef.current;
    if (!row || !trailing) return;
    const measure = () => {
      const rowWidth = row.clientWidth;
      if (rowWidth <= 0) return;
      const rootFontSize =
        Number.parseFloat(getComputedStyle(row.ownerDocument.documentElement).fontSize) ||
        interfaceFontSize;
      const slotWidth = Math.ceil(rootFontSize * 2);
      const gap = Math.ceil(rootFontSize * 0.25);
      let trailingWidth = 0;
      let trailingCount = 0;
      for (const child of Array.from(trailing.children)) {
        if (!(child instanceof HTMLElement)) continue;
        const rectWidth = child.getBoundingClientRect().width;
        if (rectWidth <= 0) continue;
        // Reserve only the collapsed slot for an expanding update capsule so it fills leftover space.
        const reserved = child.hasAttribute("data-sidebar-update-capsule")
          ? slotWidth
          : Math.ceil(rectWidth);
        trailingWidth += reserved;
        trailingCount += 1;
      }
      const trailingGap = trailingCount > 0 ? trailingCount * gap : 0;
      const availableWidth = Math.max(0, Math.floor(rowWidth - trailingWidth - trailingGap));
      setShortcutRowMetrics((current) =>
        current !== null &&
        current.availableWidth === availableWidth &&
        current.slotWidth === slotWidth &&
        current.gap === gap
          ? current
          : { availableWidth, slotWidth, gap },
      );
    };
    measure();
    const stopResize = observeResize(row, measure);
    const observer = new MutationObserver(measure);
    observer.observe(trailing, { childList: true });
    return () => {
      stopResize();
      observer.disconnect();
    };
  }, [interfaceFontSize]);

  const visibleCount =
    shortcutRowMetrics === null
      ? orderedShortcuts.length
      : computeVisibleSidebarShortcutCount({
          totalCount: orderedShortcuts.length,
          availableWidth: shortcutRowMetrics.availableWidth,
          slotWidth: shortcutRowMetrics.slotWidth,
          gap: shortcutRowMetrics.gap,
        });
  const visibleShortcuts = orderedShortcuts.slice(0, visibleCount);
  const overflowShortcuts = orderedShortcuts.slice(visibleCount);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      accessibility={{
        screenReaderInstructions: {
          draggable: t(
            "Press Space to reorder, arrow keys to move, Space to save, or Escape to cancel. Press Enter to open.",
          ),
        },
        announcements: {
          onDragStart: ({ active }) =>
            t("Reordering {shortcut}", { shortcut: shortcutLabel(active.id) }),
          onDragOver: ({ active, over }) =>
            over
              ? t("Move {shortcut} to position {position}", {
                  shortcut: shortcutLabel(active.id),
                  position: visibleShortcuts.findIndex((item) => item.id === over.id) + 1,
                })
              : undefined,
          onDragEnd: () => t("Shortcut order saved"),
          onDragCancel: () => t("Reordering cancelled"),
        },
      }}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id) return;
        setPreferences((current) => {
          const orderedIds = [
            ...current.shortcuts,
            ...shortcuts.map((item) => item.id).filter((id) => !current.shortcuts.includes(id)),
          ];
          const from = orderedIds.findIndex((id) => id === active.id);
          const to = orderedIds.findIndex((id) => id === over.id);
          return from < 0 || to < 0
            ? current
            : {
                ...current,
                shortcuts: arrayMove(orderedIds, from, to),
              };
        });
      }}
    >
      <div ref={footerRowRef} className="flex min-w-0 items-center gap-1">
        {visibleShortcuts.length > 0 ? (
          <SortableContext
            items={visibleShortcuts.map((item) => item.id)}
            strategy={horizontalListSortingStrategy}
          >
            <SidebarMenu
              aria-label={t("Sidebar shortcuts")}
              className="w-auto min-w-0 shrink-0 flex-row flex-nowrap items-center"
            >
              {visibleShortcuts.map((item) => (
                <SidebarShortcut
                  key={item.id}
                  id={item.id}
                  label={item.label}
                  current={item.current}
                  indicator={item.indicator}
                  onClick={item.onClick}
                  onIntent={item.onIntent}
                >
                  {item.icon}
                </SidebarShortcut>
              ))}
            </SidebarMenu>
          </SortableContext>
        ) : null}
        {overflowShortcuts.length > 0 ? (
          <Menu>
            <SharedTooltipTrigger
              label={gt`More sidebar shortcuts`}
              render={
                <MenuTrigger
                  render={
                    <SidebarMenuButton
                      aria-label={gt`More sidebar shortcuts`}
                      ref={shortcutsMenuButtonRef}
                      size="icon"
                    />
                  }
                />
              }
            >
              <EllipsisIcon />
            </SharedTooltipTrigger>
            <MenuPopup align="end" side="top">
              {overflowShortcuts.map((item) => (
                <MenuItem
                  key={item.id}
                  aria-current={item.id === "archived" && item.current ? "true" : undefined}
                  onClick={item.onClick}
                >
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                  {item.indicator ? (
                    <span
                      aria-hidden="true"
                      data-shortcut-indicator={item.indicator}
                      className={cn(
                        "ms-auto size-2 shrink-0 rounded-full",
                        item.indicator === "warning" ? "bg-warning" : "bg-primary",
                      )}
                    />
                  ) : null}
                  {item.id === "archived" && item.current ? (
                    <CheckIcon aria-hidden className="ms-auto shrink-0" />
                  ) : null}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
        <div
          ref={trailingRef}
          className="ms-auto flex min-w-0 flex-1 items-center justify-end gap-1 empty:hidden"
        >
          <SidebarUpdatePill placement="footer" />
          <SidebarHostPressureWarning />
          {privacyModeEnabled ? (
            <SharedTooltipTrigger
              label={t("Turn off privacy mode")}
              render={
                <SidebarMenuButton
                  aria-label={t("Turn off privacy mode")}
                  aria-pressed
                  isActive
                  onClick={() => {
                    setPrivacyModeEnabled(false);
                    // The icon unmounts with the mode; avoid dropping keyboard focus to the body.
                    const fallbackTarget =
                      shortcutsMenuButtonRef.current ??
                      footerRowRef.current?.querySelector<HTMLButtonElement>(
                        '[data-sidebar="menu-button"]:not([aria-pressed="true"])',
                      );
                    fallbackTarget?.focus();
                  }}
                  size="icon"
                />
              }
            >
              <EyeOffIcon />
            </SharedTooltipTrigger>
          ) : null}
        </div>
      </div>
    </DndContext>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  archivedActive,
  onToggleArchived,
  isElectron,
}: {
  archivedActive?: boolean;
  onToggleArchived?: (() => void) | undefined;
  isElectron?: boolean;
}) {
  return (
    <SidebarFooter className="@container">
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        {hasCloudPublicConfig() ? (
          <Suspense fallback={null}>
            <T3ConnectMainSidebarNotice />
          </Suspense>
        ) : null}
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
        <SidebarThreadUndoNotice inSidebar />
      </div>
      <div className={cn(isElectron && "drag-region")}>
        <SidebarUtilityMenu
          archivedActive={archivedActive ?? false}
          onToggleArchived={onToggleArchived}
        />
      </div>
    </SidebarFooter>
  );
});
