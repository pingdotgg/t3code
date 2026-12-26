import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, part, plural, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, CircleAlertIcon } from "lucide-react";
import { lazy, Suspense, type ReactNode } from "react";

import { SidebarChromeHeader } from "../sidebar/SidebarChrome";
import { isElectron } from "../../env";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../ui/sidebar";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { SettingsSearch } from "./SettingsSearchField";
import { SETTINGS_NAV_LABELS, settingsNavGroups, type SettingsPath } from "./settingsSearch";
import { SETTINGS_DETAIL_PAGE_PARENTS, SETTINGS_SECTION_ICONS } from "./settingsSectionIcons";
import { handleSettingsSectionKeyDown } from "./settingsSectionNavigation";
import { useHasSecretProvidersEnvironment } from "./useAvailableSettingsSearchItems";
import { useSettingsSectionPrefetch } from "./useSettingsSectionPrefetch";

const T3ConnectSidebarSignIn = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarSignIn,
  })),
);
const T3ConnectSidebarAvatar = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarAvatar,
  })),
);

/** The T3 Connect account, wherever the settings sections are listed. */
export function SettingsAccount() {
  return (
    <Suspense fallback={null}>
      <T3ConnectSidebarSignIn />
      <T3ConnectSidebarAvatar />
    </Suspense>
  );
}

/** Every settings page, with search. Shown beside the page, in the sidebar, or in a popover. */
export function SettingsSidebarNav({
  pathname,
  autoFocusSearch = false,
  footer,
  onNavigate,
}: {
  readonly pathname: string;
  readonly autoFocusSearch?: boolean;
  readonly footer?: ReactNode;
  readonly onNavigate?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const preloadSection = useSettingsSectionPrefetch();
  const activePath = SETTINGS_DETAIL_PAGE_PARENTS[pathname] ?? pathname;
  const navGroups = settingsNavGroups(useHasSecretProvidersEnvironment());
  const label = gt`Settings sections`;

  const openSection = (to: SettingsPath) => {
    onNavigate?.();
    void navigate({ to, hash: "", replace: true, hashScrollIntoView: false });
  };

  return (
    <nav
      aria-label={label}
      className="flex min-h-0 flex-1 flex-col text-sidebar-foreground outline-none"
    >
      <SettingsSearch pathname={pathname} autoFocus={autoFocusSearch} onNavigate={onNavigate}>
        <div onKeyDown={handleSettingsSectionKeyDown} className="flex flex-col gap-4">
          <SettingsAttention onNavigate={onNavigate} />
          {navGroups.map((group) => (
            <div key={group.id} className="flex flex-col gap-1">
              <h3
                id={`settings-nav-${group.id}`}
                className="px-(--sidebar-row-content-inset) text-xs font-medium text-sidebar-muted-foreground"
              >
                {m(group.heading)}
              </h3>
              {/* The heading stays outside the group it names so NVDA does not read the name twice. */}
              <div role="group" aria-labelledby={`settings-nav-${group.id}`}>
                <SidebarMenu>
                  {group.paths.map((to) => {
                    const Icon = SETTINGS_SECTION_ICONS[to];
                    const isActive = activePath === to || activePath.startsWith(`${to}/`);
                    return (
                      <SidebarMenuItem key={to}>
                        <SidebarMenuButton
                          data-settings-section={to}
                          aria-current={isActive ? "page" : undefined}
                          isActive={isActive}
                          onPointerEnter={() => preloadSection(to)}
                          onFocus={() => preloadSection(to)}
                          onClick={() => openSection(to)}
                        >
                          <Icon />
                          <span className="truncate">{m(SETTINGS_NAV_LABELS[to])}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </div>
            </div>
          ))}
        </div>
      </SettingsSearch>
      <SidebarFooter>
        <SettingsAccount />
        {footer}
      </SidebarFooter>
    </nav>
  );
}

/** What in settings needs a look, one row per machine. */
export function SettingsAttention({
  onNavigate,
}: {
  readonly onNavigate?: (() => void) | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const mcpIssues = useAtomValue(mcpFailuresByEnvironmentAtom);
  if (mcpIssues.length === 0) return null;
  return (
    <SidebarMenu>
      {mcpIssues.map(({ environmentId, label, failures }) => {
        const count = new Set(
          failures.map(({ definedBy, projectId, name }) =>
            JSON.stringify([definedBy, projectId, name]),
          ),
        ).size;
        const message = gt`${plural(
          { count },
          {
            one: part`${{ count }} MCP server needs attention`,
            other: part`${{ count }} MCP servers need attention`,
          },
        )}`;
        return (
          <SidebarMenuItem key={environmentId}>
            <SidebarMenuButton
              size="lg"
              aria-label={mcpIssues.length > 1 ? `${message} (${label})` : message}
              onClick={() => {
                onNavigate?.();
                void navigate({
                  to: "/settings/tools",
                  search: { machine: environmentId },
                  replace: true,
                });
              }}
            >
              <span className="shrink-0 text-warning">
                <CircleAlertIcon className="size-4" />
              </span>
              <span className="min-w-0 text-xs">
                <span className="block whitespace-normal leading-tight">{message}</span>
                {mcpIssues.length > 1 ? (
                  <span className="block truncate text-sidebar-muted-foreground">{label}</span>
                ) : null}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  );
}

/** The settings sections in the thread list's place, for the focus layout. */
export function SettingsSidebarTakeover({ pathname }: { readonly pathname: string }) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const onNavigate = () => {
    if (isMobile) setOpenMobile(false);
  };
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-sidebar">
      <SidebarChromeHeader isElectron={isElectron} />
      <SettingsSidebarNav
        pathname={pathname}
        onNavigate={onNavigate}
        footer={
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={() => {
                  onNavigate();
                  void navigateToMainApp();
                }}
              >
                <ArrowLeftIcon />
                <span>
                  <T>Back</T>
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        }
      />
    </div>
  );
}
