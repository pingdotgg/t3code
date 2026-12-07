import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useMatchRoute } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AppWindowIcon, SlidersHorizontalIcon } from "lucide-react";
import type { ReactNode } from "react";

import { ManagedControl } from "../components/ManagedPolicy";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../components/ui/sidebar";
import { Switch } from "../components/ui/switch";
import { useManagedPolicy } from "../state/managedPolicy";
import { mcpAppEnvironment } from "../state/mcpApps";
import { useEnvironmentQuery } from "../state/query";
import { globalEnvironmentIdAtom, serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

const NO_HIDDEN_APPS: ReadonlyArray<string> = [];

function AppPagesGroup(props: {
  readonly environmentId: EnvironmentId;
  readonly onNavigate: () => void;
}): ReactNode {
  const { environmentId } = props;
  const gt = useGT();
  const matchRoute = useMatchRoute();
  const state = useEnvironmentQuery(mcpAppEnvironment.pages({ environmentId, input: {} })).data;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const hidden = settings?.mcpAppPages.hidden ?? NO_HIDDEN_APPS;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  if (state === null || state._tag === "off") return null;

  const apps = state._tag === "ready" ? state.apps : [];
  const isShown = (app: (typeof apps)[number]) => !app.hidden && !hidden.includes(app.id);
  const lockedReason = isManagedSettingPath(policy, "mcpAppPages.hidden")
    ? gt`Managed by ${{ organization: policy?.organization ?? "" }}.`
    : !canWriteSettings
      ? gt`This connection lacks permission to change settings on this environment.`
      : undefined;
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
        {apps.length > 0 ? (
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
                        {app.id}
                      </span>
                      <span className="block truncate text-muted-foreground text-xs">
                        {app.pages.map((page) => page.title).join(", ")}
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
      {state._tag === "ready" ? null : (
        <p className="px-2 py-1 text-muted-foreground text-xs">
          {state._tag === "denied" ? (
            <T>
              <Var>{state.server}</Var> refused access.
            </T>
          ) : (
            <T>
              <Var>{state.server}</Var> could not be reached.
            </T>
          )}
        </p>
      )}
      <SidebarMenu>
        {apps.filter(isShown).flatMap((app) =>
          app.pages
            .filter((page) => page.sidebar)
            .map((page) => {
              const params = { environmentId, pageTool: page.pageTool };
              return (
                <SidebarMenuItem key={page.pageTool}>
                  <SidebarMenuButton
                    isActive={
                      matchRoute({ to: "/$environmentId/pages/$pageTool", params }) !== false
                    }
                    render={
                      <Link
                        to="/$environmentId/pages/$pageTool"
                        params={params}
                        onClick={props.onNavigate}
                      />
                    }
                  >
                    <AppWindowIcon className="size-4" />
                    <span className="flex-1 truncate">{page.title}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              );
            }),
        )}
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
