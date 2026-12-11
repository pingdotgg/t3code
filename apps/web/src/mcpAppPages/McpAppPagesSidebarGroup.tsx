import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useMatchRoute, useSearch } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AppWindowIcon, SlidersHorizontalIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { ManagedControl } from "../components/ManagedPolicy";
import { Button, InlineButton } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { Skeleton } from "../components/ui/skeleton";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../components/ui/sidebar";
import { Switch } from "../components/ui/switch";
import { useManagedPolicy } from "../state/managedPolicy";
import { useEnvironmentQuery } from "../state/query";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { formatAppHeading, formatAppPageTitle } from "./pageLabels";
import { mcpAppPages } from "./state";

const NO_HIDDEN_APPS: ReadonlyArray<string> = [];

/** Row-shaped placeholders while the pages server answers, which can take half a minute. */
function AppPagesSkeleton(): ReactNode {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Loading apps`}
      className="mt-0.5 ml-3 space-y-0.5 border-border border-l pl-2"
    >
      <div className="flex h-7 items-center px-2">
        <Skeleton shape="pill" className="h-2.5 w-3/5" />
      </div>
      <div className="flex h-7 items-center px-2">
        <Skeleton shape="pill" className="h-2.5 w-4/5" />
      </div>
      <div className="flex h-7 items-center px-2">
        <Skeleton shape="pill" className="h-2.5 w-1/2" />
      </div>
    </div>
  );
}

function AppPagesNotice(props: {
  readonly children: ReactNode;
  readonly onRetry?: () => void;
}): ReactNode {
  return (
    <p className="flex flex-wrap items-baseline gap-x-1.5 px-2 py-1 text-muted-foreground text-xs">
      <span>{props.children}</span>
      {props.onRetry === undefined ? null : (
        <InlineButton tone="muted" onClick={props.onRetry}>
          <T>Retry</T>
        </InlineButton>
      )}
    </p>
  );
}

function AppPagesGroup(props: {
  readonly environmentId: EnvironmentId;
  readonly onNavigate: () => void;
}): ReactNode {
  const { environmentId } = props;
  const gt = useGT();
  const matchRoute = useMatchRoute();
  const openRow = useSearch({ strict: false }).row ?? null;
  useAtomValue(mcpAppPages.pagesChangedListener(environmentId));
  const query = useEnvironmentQuery(mcpAppPages.pages({ environmentId, input: {} }));
  const state = query.data;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const hidden = settings?.mcpAppPages.hidden ?? NO_HIDDEN_APPS;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canOpenPages = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  // Settings say whether pages are on before the server answers, so only a pages user sees loading.
  const configured = (settings?.mcpAppPages.server ?? "") !== "";
  if (state === null ? !configured : state._tag === "off") return null;

  const apps = state?._tag === "ready" ? state.apps : [];
  const isShown = (app: (typeof apps)[number]) => !hidden.includes(app.id);
  const shownApps = apps.filter(isShown);
  const shownEntryCount = shownApps.reduce(
    (count, app) => count + app.pages.filter((page) => page.sidebar).length + app.rows.length,
    0,
  );
  const lockedReason = isManagedSettingPath(policy, "mcpAppPages.hidden")
    ? gt`Managed by ${{ organization: policy?.organization ?? "" }}.`
    : !canWriteSettings
      ? gt`This connection lacks permission to change settings on this environment.`
      : undefined;
  const isOpen = (pageTool: string, rowId: string | null) =>
    openRow === rowId &&
    matchRoute({ to: "/$environmentId/pages/$pageTool", params: { environmentId, pageTool } }) !==
      false;
  const setShown = (appId: string, shown: boolean) => {
    const others = hidden.filter((id) => id !== appId);
    void save({
      environmentId,
      input: { patch: { mcpAppPages: { hidden: shown ? others : [...others, appId] } } },
    });
  };

  return (
    <SidebarGroup>
      <div className="flex items-center justify-between px-2 py-1">
        <h2 className="font-medium text-muted-foreground text-xs">
          <T>Apps</T>
        </h2>
        {state?._tag === "ready" && apps.length > 0 ? (
          <Popover>
            <PopoverTrigger
              render={<Button aria-label={gt`Manage apps`} size="icon-xs" variant="ghost" />}
            >
              <SlidersHorizontalIcon className="size-3.5" />
            </PopoverTrigger>
            <PopoverPopup align="start" side="right" width="md" padding="compact">
              <div className="flex flex-col gap-1.5">
                <p className="font-semibold text-foreground text-xs">
                  <T>
                    Apps from <Var>{state.server}</Var>
                  </T>
                </p>
                {apps.map((app) => (
                  <label
                    key={app.id}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-muted/60"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-foreground text-xs">
                        {formatAppHeading(app.id)}
                      </span>
                      <span className="block truncate text-muted-foreground text-xs">
                        {app.pages
                          .map((page) => formatAppPageTitle(page.title, page.pageTool))
                          .join(", ")}
                      </span>
                    </span>
                    <ManagedControl reason={lockedReason}>
                      <Switch
                        size="sm"
                        checked={isShown(app)}
                        disabled={lockedReason !== undefined}
                        onCheckedChange={(checked) => setShown(app.id, checked)}
                      />
                    </ManagedControl>
                  </label>
                ))}
              </div>
            </PopoverPopup>
          </Popover>
        ) : null}
      </div>
      {/* A retry keeps the failed answer until the new one lands, so it loads like the first ask. */}
      {(state === null && query.error === null) || (query.isPending && state?._tag !== "ready") ? (
        <AppPagesSkeleton />
      ) : state === null ? (
        <AppPagesNotice onRetry={query.refresh}>
          <T>Apps could not be loaded.</T>
        </AppPagesNotice>
      ) : state._tag === "denied" ? (
        <AppPagesNotice onRetry={query.refresh}>
          <T>
            <Var>{state.server}</Var> refused access.
          </T>
        </AppPagesNotice>
      ) : state._tag === "unreachable" ? (
        <AppPagesNotice onRetry={query.refresh}>
          <T>
            <Var>{state.server}</Var> could not be reached.
          </T>
        </AppPagesNotice>
      ) : state._tag !== "ready" || shownEntryCount > 0 ? null : (
        <AppPagesNotice>
          {apps.length > 0 && shownApps.length === 0 ? (
            <T>All apps are hidden.</T>
          ) : (
            <T>
              <Var>{state.server}</Var> has no pages yet.
            </T>
          )}
        </AppPagesNotice>
      )}
      <SidebarMenu>
        {shownApps.map((app) => {
          const sidebarPages = app.pages.filter((page) => page.sidebar);
          const showRowsHeading = app.rows.length > 0 && sidebarPages.length !== 1;
          return (
            <Fragment key={app.id}>
              {sidebarPages.map((page) => (
                <SidebarMenuItem key={page.pageTool}>
                  <SidebarMenuButton
                    disabled={!canOpenPages}
                    isActive={isOpen(page.pageTool, null)}
                    {...(canOpenPages
                      ? {
                          render: (
                            <Link
                              to="/$environmentId/pages/$pageTool"
                              params={{ environmentId, pageTool: page.pageTool }}
                              onClick={props.onNavigate}
                            />
                          ),
                        }
                      : {})}
                  >
                    <AppWindowIcon className="size-4" />
                    <span className="flex-1 truncate">
                      {formatAppPageTitle(page.title, page.pageTool)}
                    </span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
              {showRowsHeading ? (
                <div className="mt-1 flex items-center gap-2 px-2 py-1 text-muted-foreground text-xs font-medium">
                  <AppWindowIcon className="size-3.5 shrink-0" />
                  <span className="truncate">{formatAppHeading(app.id)}</span>
                </div>
              ) : null}
              {app.rows.length === 0 ? null : (
                <div className="mt-0.5 ml-3 space-y-0.5 border-border border-l pl-2">
                  {app.rows.map((row) => (
                    <SidebarMenuItem key={row.id}>
                      <SidebarMenuButton
                        size="sm"
                        disabled={!canOpenPages}
                        isActive={isOpen(row.pageTool, row.id)}
                        {...(canOpenPages
                          ? {
                              render: (
                                <Link
                                  to="/$environmentId/pages/$pageTool"
                                  params={{ environmentId, pageTool: row.pageTool }}
                                  search={{ row: row.id }}
                                  onClick={props.onNavigate}
                                />
                              ),
                            }
                          : {})}
                      >
                        <span className="max-w-full shrink-0 truncate">{row.title}</span>
                        {row.subtitle === undefined ? null : (
                          <span className="min-w-0 flex-1 truncate text-right text-muted-foreground text-xs">
                            {row.subtitle}
                          </span>
                        )}
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </div>
              )}
            </Fragment>
          );
        })}
      </SidebarMenu>
    </SidebarGroup>
  );
}

/** App pages of the primary environment, or of the connected one in the hosted app. */
export function McpAppPagesSidebarGroup(props: { readonly onNavigate: () => void }): ReactNode {
  const environmentId = useAtomValue(globalEnvironmentIdAtom);
  return environmentId === null ? null : (
    <AppPagesGroup environmentId={environmentId} onNavigate={props.onNavigate} />
  );
}
