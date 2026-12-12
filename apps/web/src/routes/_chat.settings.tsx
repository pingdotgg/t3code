import { t } from "~/i18n";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { Link, Outlet, createFileRoute, useLocation, useRouter } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";

import { ResetPageButton } from "../components/settings/ResetPageButton";
import { hasRestorableSettings } from "../components/settings/SettingsPanels.logic";
import { resolveProvidersSettingsTab } from "../components/settings/providersSettingsTab";

import { isElectron } from "../env";
import { SidebarInset } from "../components/ui/sidebar";
import { Button } from "../components/ui/button";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { SettingsBreadcrumb } from "../components/settings/SettingsBreadcrumb";
import { SettingsSidebarNav } from "../components/settings/SettingsSidebarNav";
import { useSidebarPanel } from "../components/sidebar/mainAppLocation";
import {
  SettingsScopeProvider,
  useSettingsScope,
} from "../components/settings/SettingsScopeContext";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { useRenderedSettingsPathname } from "../components/settings/useRenderedSettingsPathname";
import {
  redirectMovedSettingsLocation,
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "../components/settings/settingsScopeNavigation";
import type { SettingsScopeSearch } from "../components/settings/settingsScope";

function useProvidersTab() {
  return useLocation({
    select: (location) =>
      resolveProvidersSettingsTab((location.search as { tab?: unknown }).tab, location.hash),
  });
}

/** Providers lists one machine's instances (its Models tab can span machines); Secrets and Diagnostics also act on one. */
function useSingleEnvironmentSettingsPage(pathname: string) {
  const providersTab = useProvidersTab();
  return (
    (pathname === "/settings/providers" && providersTab === "providers") ||
    pathname === "/settings/secrets" ||
    pathname === "/settings/diagnostics"
  );
}

/** Pages that show things for a machine or project; every other page's rows pick their own scope. */
function useSettingsViewFilter(pathname: string) {
  const providersTab = useProvidersTab();
  if (pathname === "/settings/keybindings" || pathname === "/settings/diagnostics") {
    return "machine";
  }
  if (
    pathname === "/settings/secrets" ||
    (pathname === "/settings/providers" && providersTab === "providers")
  ) {
    return "project-and-machine";
  }
  return null;
}

function SettingsScopeBoundary({ children }: { children: ReactNode }) {
  const { scope, connectedEnvironments, viewFilter } = useSettingsScope();
  if (viewFilter === null) return children;
  if (
    scope.kind === "unavailable" ||
    (scope.kind === "environment" && connectedEnvironments.length === 0)
  ) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          {scope.kind === "unavailable"
            ? scope.message
            : t("Reconnect {label} to change its settings.", { label: scope.label })}
        </p>
        <div>
          <Button size="sm" variant="outline" render={<Link to="/settings/connections" />}>
            {t("Machines & access")}
          </Button>
        </div>
      </SettingsPageContainer>
    );
  }
  return children;
}

function SettingsContentLayout() {
  const contentArea = workspaceAreaProps("settings", 1, t("Settings content"));
  const location = useLocation();
  const pathname = useRenderedSettingsPathname();
  const { search, environment } = useSettingsScope();
  const singleEnvironmentPage = useSingleEnvironmentSettingsPage(pathname);
  const contentScopeKey = singleEnvironmentPage
    ? environment?.environmentId
    : JSON.stringify(search);
  const [restoreSignal, setRestoreSignal] = useState(0);
  // The providers reset covers Models-tab rows only.
  const showReset =
    hasRestorableSettings(pathname) &&
    (pathname !== "/settings/providers" ||
      resolveProvidersSettingsTab((location.search as { tab?: unknown }).tab, location.hash) ===
        "models");
  const settingsNavInSidebar = useSidebarPanel() === "settings";

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <SettingsBreadcrumb pathname={pathname} />
        {showReset ? (
          <div className="ms-auto flex shrink-0 items-center">
            <ResetPageButton
              page={pathname}
              onRestored={() => setRestoreSignal((value) => value + 1)}
            />
          </div>
        ) : null}
      </WorkspacePageHeader>
      <div className="relative flex min-h-0 flex-1">
        {settingsNavInSidebar ? null : <SettingsSidebarNav pathname={location.pathname} />}
        <div
          {...contentArea}
          key={`${contentScopeKey}:${restoreSignal}`}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <SettingsScopeBoundary>
            <Outlet />
          </SettingsScopeBoundary>
        </div>
      </div>
    </SidebarInset>
  );
}

const EVERY_MACHINE_SEARCH: SettingsScopeSearch = {};

function SettingsRouteLayout() {
  const rawSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const pathname = useRenderedSettingsPathname();
  const hash = useLocation({ select: (location) => location.hash });
  const singleEnvironment = useSingleEnvironmentSettingsPage(pathname);
  const router = useRouter();
  const viewFilter = useSettingsViewFilter(pathname);
  return (
    <SettingsScopeProvider
      search={viewFilter !== null ? rawSearch : EVERY_MACHINE_SEARCH}
      singleEnvironment={singleEnvironment}
      viewFilter={viewFilter}
      onChange={(next) => {
        // Send every axis so retain middleware recognizes "all" as an explicit target.
        void navigate({
          to: router.state.location.pathname,
          search: (previous) => ({
            project: next.project,
            machine: next.machine,
            checkout: next.checkout,
            // The Models tab is part of the page, not of the scope; resolve it like the page does.
            ...(pathname === "/settings/providers" &&
            resolveProvidersSettingsTab((previous as { tab?: unknown }).tab, hash) === "models"
              ? { tab: "models" as const }
              : {}),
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
  beforeLoad: ({ location }) => redirectMovedSettingsLocation(location),
  component: SettingsRouteLayout,
});
