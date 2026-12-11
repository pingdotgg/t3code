import { workspaceAreaProps } from "../lib/workspaceFocus";
import {
  Navigate,
  Outlet,
  createFileRoute,
  redirect,
  useLocation,
  useRouter,
} from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { globalUiPolicyAtom } from "../state/server";
import { usePrimaryUiSurfaces } from "../uiSurfaces";
import { useState, type ReactNode } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { Button } from "../components/ui/button";
import { useSettingsRestore } from "../components/settings/SettingsPanels";
import { useManagedPolicyEditor } from "../components/settings/managedPolicyEdit";
import {
  CompanyPolicyBanner,
  CompanyPolicyEditButton,
  CompanyPolicyEditingProvider,
} from "../plana/CompanyPolicyEditing";

import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { SettingsBreadcrumb } from "../components/settings/SettingsBreadcrumb";
import {
  SETTINGS_DETAIL_PAGE_PARENTS,
  SettingsSidebarNav,
} from "../components/settings/SettingsSidebarNav";
import {
  SettingsScopeProvider,
  useSettingsScope,
} from "../components/settings/SettingsScopeContext";
import { useEnvironments } from "../state/environments";
import { SettingsScopeNotice } from "../components/settings/SettingsScopeNotice";
import { SETTINGS_DEVICE_ONLY_PATHS } from "../components/settings/SettingsScopeSentence";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { useRenderedSettingsPathname } from "../components/settings/useRenderedSettingsPathname";
import { useHasSecretProvidersEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import {
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "../components/settings/settingsScopeNavigation";
import {
  firstOpenableSettingsSection,
  getSettingsSearchTargetScope,
  getThreadAutoSettlementSearchAvailability,
  isSettingsSearchScopeAvailable,
  movedSettingsPath,
} from "../components/settings/settingsSearch";

function RestoreDeviceDefaultsButton({ onRestored }: { onRestored: () => void }) {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(onRestored);
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={changedSettingLabels.length === 0}
      onClick={() => void restoreDefaults()}
    >
      <RotateCcwIcon className="size-3.5" />
      <span className="max-sm:sr-only">
        <T>Restore device defaults</T>
      </span>
    </Button>
  );
}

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
  const agentFeedbackAvailability = searchTarget?.agentFeedbackOnly
    ? {
        eligibleEnvironmentIds: environments
          .filter(
            (environment) =>
              environment.connection.phase === "connected" &&
              environment.serverConfig?.environment.capabilities.agentFeedback === true,
          )
          .map((environment) => environment.environmentId),
        isTargetAvailable:
          connectedEnvironments.length > 0 &&
          connectedEnvironments.every(
            (environment) =>
              environment.serverConfig?.environment.capabilities.agentFeedback === true,
          ),
      }
    : null;
  const targetAvailability =
    agentFeedbackAvailability ??
    (searchTarget?.requiresThreadAutoSettlement
      ? getThreadAutoSettlementSearchAvailability(environments, scope)
      : null);
  if (
    scope.kind !== "unavailable" &&
    searchTarget &&
    targetAvailability &&
    !targetAvailability.isTargetAvailable
  ) {
    return (
      <SettingsScopeNotice
        target="environment"
        targetId={hash}
        eligibleEnvironmentIds={targetAvailability.eligibleEnvironmentIds}
      >
        {targetAvailability.eligibleEnvironmentIds.length > 0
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
  if (SETTINGS_DEVICE_ONLY_PATHS.has(pathname) || pathname === "/settings/projects") {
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

function SettingsContentLayout() {
  const gt = useGT();
  const contentArea = workspaceAreaProps("settings", 1, gt`Settings content`);
  const navPathname = useLocation({ select: (location) => location.pathname });
  const pathname = useRenderedSettingsPathname();
  const { search, environment } = useSettingsScope();
  const contentScopeKey =
    pathname === "/settings/diagnostics" ||
    pathname === "/settings/providers" ||
    pathname === "/settings/tools"
      ? environment?.environmentId
      : JSON.stringify(search);
  const [restoreSignal, setRestoreSignal] = useState(0);
  const { settingsSectionVisible } = usePrimaryUiSurfaces();
  const hasSecretProvidersEnvironment = useHasSecretProvidersEnvironment();
  const allowedSections = useAtomValue(globalUiPolicyAtom)?.settingsSections;
  const policyEditing = useManagedPolicyEditor() !== null;
  // An admin editing the policy sees every section, whatever the policy shows its users.
  const blocked =
    !policyEditing &&
    allowedSections !== undefined &&
    navPathname.startsWith("/settings") &&
    !settingsSectionVisible(SETTINGS_DETAIL_PAGE_PARENTS[navPathname] ?? navPathname);
  const target = blocked
    ? firstOpenableSettingsSection(allowedSections, hasSecretProvidersEnvironment)
    : null;
  if (target !== null && target !== navPathname) return <Navigate replace to={target} />;

  return (
    <AppRouteModal label={gt`Settings`}>
      <div className="relative flex min-h-0 flex-1">
        <SettingsSidebarNav pathname={navPathname} />
        <div {...contentArea} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2">
            <SettingsBreadcrumb pathname={pathname} />
            <div className="ms-auto flex shrink-0 items-center gap-1">
              <CompanyPolicyEditButton />
              {pathname === "/settings/general" && !blocked && !policyEditing ? (
                <RestoreDeviceDefaultsButton
                  onRestored={() => setRestoreSignal((value) => value + 1)}
                />
              ) : null}
              <AppRouteModalClose />
            </div>
          </header>
          <CompanyPolicyBanner />
          <div key={`${contentScopeKey}:${restoreSignal}`} className="min-h-0 flex flex-1 flex-col">
            {blocked ? (
              <SettingsPageContainer>
                <p className="text-sm text-muted-foreground">
                  <T>Your organization has not made any settings pages available here.</T>
                </p>
              </SettingsPageContainer>
            ) : (
              <SettingsScopeBoundary pathname={pathname}>
                <Outlet />
              </SettingsScopeBoundary>
            )}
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
        pathname === "/settings/providers" ||
        pathname === "/settings/secrets" ||
        pathname === "/settings/tools"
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
      <CompanyPolicyEditingProvider>
        <SettingsContentLayout />
      </CompanyPolicyEditingProvider>
    </SettingsScopeProvider>
  );
}

export const Route = createFileRoute("/_chat/settings")({
  validateSearch: validateSettingsRouteSearch,
  search: { middlewares: [retainSettingsScope] },
  beforeLoad: async ({ location }) => {
    if (location.pathname === "/settings") {
      throw redirect({ to: "/settings/general", replace: true });
    }
    const moved = movedSettingsPath(location.pathname, location.hash);
    if (moved) throw redirect({ to: moved, search: true, hash: true, replace: true });
  },
  component: SettingsRouteLayout,
});
