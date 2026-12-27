import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, part, plural, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ChevronRightIcon, CircleAlertIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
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
import { focusSettingsPageTitle } from "./settingsPageTitle";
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
const T3ConnectSidebarAccount = lazy(() =>
  import("../clerk/T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarAccount,
  })),
);

/** The T3 Connect account, wherever the settings sections are listed. */
export function SettingsAccount() {
  return (
    <Suspense fallback={null}>
      <T3ConnectSidebarSignIn />
      <T3ConnectSidebarAccount />
    </Suspense>
  );
}

const collapsedGroupsSchema = Schema.Array(Schema.String);

function revealCurrentSection(node: HTMLElement | null) {
  if (!node) return;
  const frame = requestAnimationFrame(() => {
    if (node.isConnected) node.scrollIntoView({ block: "nearest" });
  });
  return () => cancelAnimationFrame(frame);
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
  const preloadSection = useSettingsSectionPrefetch();
  const activePath = SETTINGS_DETAIL_PAGE_PARENTS[pathname] ?? pathname;
  const navGroups = settingsNavGroups(useHasSecretProvidersEnvironment());
  const label = gt`Settings sections`;
  const [collapsed, setCollapsed] = useLocalStorage(
    "t3.settings.collapsedGroups",
    [],
    collapsedGroupsSchema,
  );
  const openSection = (to: SettingsPath, byKeyboard: boolean) => {
    onNavigate?.();
    if (byKeyboard) focusSettingsPageTitle(to);
  };

  return (
    <nav
      aria-label={label}
      className="flex min-h-0 flex-1 flex-col text-sidebar-foreground outline-none"
    >
      <SettingsSearch pathname={pathname} autoFocus={autoFocusSearch} onNavigate={onNavigate}>
        <div onKeyDown={handleSettingsSectionKeyDown} className="flex flex-col gap-1">
          <SettingsAttention onNavigate={onNavigate} />
          {navGroups.map((group) => {
            const active = group.paths.find(
              (path) => activePath === path || activePath.startsWith(path + "/"),
            );
            const open = !collapsed.includes(group.id);
            return (
              <div key={group.id} className="flex flex-col gap-0.5">
                <h3 id={`settings-nav-${group.id}`}>
                  <button
                    type="button"
                    data-settings-group={group.id}
                    aria-expanded={open}
                    onClick={() => {
                      setCollapsed((current) =>
                        open ? [...current, group.id] : current.filter((id) => id !== group.id),
                      );
                    }}
                    className="group flex min-h-7 pointer-coarse:min-h-11 w-full items-center gap-2 hover:bg-sidebar-row-hover rounded-md px-(--sidebar-row-content-inset) text-xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring cursor-pointer"
                  >
                    <span className="shrink-0">{m(group.heading)}</span>
                    <span className="min-w-0 flex-1 truncate text-end text-xs font-normal">
                      {!open && active ? m(SETTINGS_NAV_LABELS[active]) : null}
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className={open ? "size-3.5 rotate-90 opacity-50" : "size-3.5"}
                    />
                  </button>
                </h3>
                {open ? (
                  <div role="group" aria-labelledby={`settings-nav-${group.id}`}>
                    <SidebarMenu>
                      {group.paths.map((to) => {
                        const Icon = SETTINGS_SECTION_ICONS[to];
                        const isActive = activePath === to || activePath.startsWith(`${to}/`);
                        return (
                          <SidebarMenuItem key={to}>
                            <SidebarMenuButton
                              variant="page"
                              // A link like the overview's, so it opens in a new tab and shows its address.
                              render={<Link to={to} hash="" replace hashScrollIntoView={false} />}
                              className="scroll-my-8 pointer-coarse:min-h-11"
                              data-settings-section={to}
                              ref={isActive ? revealCurrentSection : undefined}
                              aria-current={isActive ? "page" : undefined}
                              isActive={isActive}
                              onPointerEnter={() => preloadSection(to)}
                              onFocus={() => preloadSection(to)}
                              // A click the keyboard made has no click count.
                              onClick={(event) => openSection(to, event.detail === 0)}
                            >
                              <Icon />
                              <span className="truncate">{m(SETTINGS_NAV_LABELS[to])}</span>
                            </SidebarMenuButton>
                          </SidebarMenuItem>
                        );
                      })}
                    </SidebarMenu>
                  </div>
                ) : null}
              </div>
            );
          })}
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

/** Leaves settings for where the user was before. */
export function SettingsBackButton({ onNavigate }: { readonly onNavigate: () => void }) {
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          variant="page"
          className="pointer-coarse:min-h-11"
          onClick={(event) => {
            onNavigate();
            void navigateToMainApp({ fromKeyboard: event.detail === 0 });
          }}
        >
          <ArrowLeftIcon />
          <span>
            <T>Back</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

/** The settings sections in the thread list's place, for the focus layout. */
export function SettingsSidebarTakeover({ pathname }: { readonly pathname: string }) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const onNavigate = () => {
    if (isMobile) setOpenMobile(false);
  };
  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-sidebar surface-grain">
      <SidebarChromeHeader isElectron={isElectron} />
      <SettingsSidebarNav
        pathname={pathname}
        onNavigate={onNavigate}
        footer={<SettingsBackButton onNavigate={onNavigate} />}
      />
    </div>
  );
}
