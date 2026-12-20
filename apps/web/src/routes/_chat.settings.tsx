import { workspaceAreaProps } from "../lib/workspaceFocus";
import {
  Outlet,
  createFileRoute,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { useRef, useState, type ReactNode } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";

import { AppRouteModal } from "../components/AppRouteModal";
import { useCloseAppModal } from "../components/sidebar/mainAppLocation";
import { Button } from "../components/ui/button";
import { SettingsBreadcrumb } from "../components/settings/SettingsBreadcrumb";
import { SettingsSidebarNav } from "../components/settings/SettingsSidebarNav";
import {
  SettingsScopeProvider,
  useSettingsScope,
} from "../components/settings/SettingsScopeContext";
import { useEnvironments } from "../state/environments";
import { SINGLE_ENVIRONMENT_SETTINGS_PATHS } from "../components/settings/settingsScopeAxis";
import { SettingsScopeNotice } from "../components/settings/SettingsScopeNotice";
import {
  SETTINGS_DEVICE_ONLY_PATHS,
  SettingsScopeSentence,
} from "../components/settings/SettingsScopeSentence";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { useRenderedSettingsPathname } from "../components/settings/useRenderedSettingsPathname";
import {
  redirectSettingsEntry,
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "../components/settings/settingsScopeNavigation";
import {
  getSettingsSearchTargetScope,
  getSettingsSubtabsForPath,
  getThreadAutoSettlementSearchAvailability,
  isSettingsSearchScopeAvailable,
  SETTINGS_SECTION_LABELS,
} from "../components/settings/settingsSearch";
import { useUiTranslation } from "../hooks/useUiTranslation";
import { cn } from "../lib/utils";

function SettingsScopeBoundary({ pathname, children }: { pathname: string; children: ReactNode }) {
  const { scope, connectedEnvironments } = useSettingsScope();
  const { environments } = useEnvironments();
  const gt = useGT();
  const m = useMessages();
  // A pending navigation's hash targets the page still loading, not the one on screen.
  const hash = useLocation({
    select: (location) => (location.pathname === pathname ? location.hash : ""),
  });
  const searchTarget = getSettingsSearchTargetScope(hash);
  const autoSettlementAvailability = searchTarget?.requiresThreadAutoSettlement
    ? getThreadAutoSettlementSearchAvailability(environments, scope)
    : null;
  if (
    scope.kind !== "unavailable" &&
    searchTarget &&
    autoSettlementAvailability &&
    !autoSettlementAvailability.isTargetAvailable
  ) {
    return (
      <SettingsScopeNotice
        target="environment"
        targetId={hash}
        eligibleEnvironmentIds={autoSettlementAvailability.eligibleEnvironmentIds}
      >
        {autoSettlementAvailability.eligibleEnvironmentIds.length > 0
          ? gt`${{ title: m(searchTarget.title) }} requires a supporting environment. Choose one to continue.`
          : gt`${{ title: m(searchTarget.title) }} requires a supporting environment. Connect or update an environment to continue.`}
      </SettingsScopeNotice>
    );
  }
  if (
    scope.kind !== "unavailable" &&
    searchTarget &&
    !isSettingsSearchScopeAvailable(searchTarget.scope, scope.kind)
  ) {
    const target =
      searchTarget.scope === "environment" ||
      searchTarget.scope === "project" ||
      searchTarget.scope === "checkout"
        ? searchTarget.scope
        : "all";
    return (
      <SettingsScopeNotice target={target} targetId={hash}>
        {gt`${{ title: m(searchTarget.title) }} is not available for the selected target. Choose its owning scope to continue.`}
      </SettingsScopeNotice>
    );
  }
  // Scheduled tasks shows disconnected machines itself and must keep an open editor's draft.
  if (
    SETTINGS_DEVICE_ONLY_PATHS.has(pathname) ||
    pathname === "/settings/projects" ||
    pathname === "/settings/scheduled-tasks"
  ) {
    return children;
  }
  if (scope.kind === "unavailable")
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">{scope.message}</p>
      </SettingsPageContainer>
    );
  if (scope.kind === "environment" && connectedEnvironments.length === 0) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          <T>
            Reconnect <Var>{scope.label}</Var> to change its settings.
          </T>
        </p>
      </SettingsPageContainer>
    );
  }
  return children;
}

function SettingsSubTabs({ pathname }: { pathname: string }) {
  const t = useUiTranslation();
  const m = useMessages();
  const navigate = useNavigate();
  const tabs = getSettingsSubtabsForPath(pathname);
  if (!tabs || tabs.length < 2) return null;
  const normalized = pathname.replace(/\/+$/, "") || "/";
  return (
    <div
      role="tablist"
      aria-label={t("Settings")}
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 px-4 py-1.5 sm:px-6 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {tabs.map((tab) => {
        const isActive = normalized === tab || normalized.startsWith(`${tab}/`);
        return (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => {
              if (!isActive) {
                void navigate({ to: tab, hash: "", replace: true, hashScrollIntoView: false });
              }
            }}
            className={cn(
              "inline-flex h-8 shrink-0 cursor-pointer items-center rounded-lg px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              isActive
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            {t(m(SETTINGS_SECTION_LABELS[tab]))}
          </button>
        );
      })}
    </div>
  );
}

function SettingsContentLayout() {
  const gt = useGT();
  const t = useUiTranslation();
  const closeAppModal = useCloseAppModal();
  const contentArea = workspaceAreaProps("settings", 1, gt`Settings content`);
  const navPathname = useLocation({ select: (location) => location.pathname });
  const pathname = useRenderedSettingsPathname();
  const { search, environment } = useSettingsScope();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const escapeClearRef = useRef<(() => boolean) | null>(null);
  const contentScopeKey =
    pathname === "/settings/diagnostics" ||
    pathname === "/settings/providers" ||
    pathname === "/settings/tools" ||
    pathname === "/settings/bot"
      ? environment?.environmentId
      : pathname === "/settings/connections"
        ? "connections"
        : JSON.stringify(search);
  return (
    <AppRouteModal
      label={gt`Settings`}
      presentation="submode"
      onEscapeKey={() => {
        if (escapeClearRef.current?.()) return true;
        if (mobileMenuOpen) {
          setMobileMenuOpen(false);
          return true;
        }
        return false;
      }}
    >
      <div className="relative flex min-h-0 flex-1">
        <SettingsSidebarNav
          pathname={navPathname}
          onBack={() => void closeAppModal()}
          mobileOpen={mobileMenuOpen}
          onMobileSectionSelect={() => setMobileMenuOpen(false)}
          escapeClearRef={escapeClearRef}
        />
        <div
          {...contentArea}
          className={cn("flex min-h-0 min-w-0 flex-1 flex-col", mobileMenuOpen && "max-md:hidden")}
        >
          <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-border/70 px-4 py-2 sm:px-6">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="-ms-2 shrink-0 md:hidden"
                onClick={() => setMobileMenuOpen(true)}
              >
                <ArrowLeftIcon aria-hidden className="size-4" />
                <span>{t("Settings")}</span>
              </Button>
              <SettingsBreadcrumb pathname={pathname} />
            </div>
            <SettingsScopeSentence pathname={pathname} className="max-w-full" />
          </header>
          <SettingsSubTabs pathname={pathname} />
          <div key={contentScopeKey} className="min-h-0 flex flex-1 flex-col">
            <SettingsScopeBoundary pathname={pathname}>
              <Outlet />
            </SettingsScopeBoundary>
          </div>
        </div>
      </div>
    </AppRouteModal>
  );
}

function SettingsRouteLayout() {
  const rawSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const pathname = useRenderedSettingsPathname();
  return (
    <SettingsScopeProvider
      search={rawSearch}
      singleEnvironment={
        SINGLE_ENVIRONMENT_SETTINGS_PATHS.has(pathname) ||
        pathname === "/settings/tools" ||
        pathname === "/settings/bot"
      }
      deviceOnly={SETTINGS_DEVICE_ONLY_PATHS.has(pathname)}
      onChange={(next) => {
        // Send every axis so retain middleware recognizes "all" as an explicit target.
        void navigate({
          // Read at call time: subscribing would hand every scope consumer a new context value on
          // each click. A pending navigation's target wins over the page still on screen.
          to: router.state.location.pathname,
          search: () => ({
            project: next.project,
            machine: next.machine,
            checkout: next.checkout,
          }),
          hash: "",
          resetScroll: false,
        });
      }}
    >
      <SettingsContentLayout />
    </SettingsScopeProvider>
  );
}

export const Route = createFileRoute("/_chat/settings")({
  validateSearch: validateSettingsRouteSearch,
  search: { middlewares: [retainSettingsScope] },
  beforeLoad: redirectSettingsEntry,
  component: SettingsRouteLayout,
});
