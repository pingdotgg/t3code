import { findPluginById, findPluginPanel } from "@t3tools/client-runtime/plugins";
import { EnvironmentId, PluginId, PluginPanelId, type PluginDescriptor } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Settings2Icon } from "lucide-react";
import { T, useGT, Var } from "gt-react";

import { useNavigateToMainApp } from "~/components/sidebar/mainAppLocation";
import { Button } from "~/components/ui/button";
import { SidebarInset } from "~/components/ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";

import { PluginFrame } from "./PluginFrame";
import { PluginPanelIcon } from "./PluginPanelIcon";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodePluginId = Schema.decodeUnknownOption(PluginId);
const decodePluginPanelId = Schema.decodeUnknownOption(PluginPanelId);

const EMPTY_PLUGINS_CATALOG_ATOM = Atom.make<ReadonlyArray<PluginDescriptor>>([]).pipe(
  Atom.withLabel("plugin-page:empty-catalog"),
);

export function PluginPage({
  environmentId: rawEnvironmentId,
  pluginId: rawPluginId,
  panelId: rawPanelId,
}: {
  readonly environmentId: string;
  readonly pluginId: string;
  readonly panelId: string;
}) {
  const gt = useGT();
  const navigateToMainApp = useNavigateToMainApp();
  const environmentId = Option.getOrNull(decodeEnvironmentId(rawEnvironmentId));
  const environment = useEnvironment(environmentId);
  const catalog = useAtomValue(
    environmentId !== null
      ? serverEnvironment.pluginsValueAtom(environmentId)
      : EMPTY_PLUGINS_CATALOG_ATOM,
  );

  const pluginId = Option.getOrNull(decodePluginId(rawPluginId));
  const panelId = Option.getOrNull(decodePluginPanelId(rawPanelId));
  const matchedEntry =
    catalog && pluginId !== null && panelId !== null
      ? findPluginPanel(catalog, pluginId, panelId)
      : undefined;
  const matchedPlugin =
    matchedEntry?.plugin ??
    (catalog && pluginId !== null ? findPluginById(catalog, pluginId) : undefined);
  const matchedPanel = matchedEntry?.panel;
  const isAvailable =
    environmentId !== null &&
    matchedPlugin !== undefined &&
    matchedPlugin.enabled &&
    matchedPanel !== undefined &&
    matchedPanel.location === "sidebar";

  return (
    <SidebarInset
      {...workspaceAreaProps("plugin", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Plugin breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem>
              <Link
                to="/settings/plugins"
                className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <WorkspaceBreadcrumbText>
                  <T>Plugins</T>
                </WorkspaceBreadcrumbText>
              </Link>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem current>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <PluginPanelIcon
                  environmentId={isAvailable ? environmentId : null}
                  pluginId={isAvailable ? matchedPlugin.id : null}
                  iconRelativePath={isAvailable ? matchedPanel.iconRelativePath : undefined}
                  className="size-3.5"
                />
                <h1 className="truncate">{matchedPanel?.title ?? rawPanelId}</h1>
              </span>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
            {environment ? (
              <span className="hidden text-muted-foreground text-xs sm:inline">
                {environment.label}
              </span>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              render={<Link to="/settings/plugins" />}
              aria-label={gt`Plugin settings`}
            >
              <Settings2Icon className="size-3.5" />
            </Button>
          </div>
        </WorkspacePageHeader>

        {environmentId !== null && environment === null ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-muted-foreground text-sm">
              <T>Connect the environment to open this plugin.</T>
            </p>
            <Button size="sm" variant="outline" onClick={() => void navigateToMainApp()}>
              <T>Return to threads</T>
            </Button>
          </div>
        ) : !isAvailable ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-muted-foreground text-sm">
              {matchedPlugin !== undefined && !matchedPlugin.enabled ? (
                <T>
                  Plugin <Var>{matchedPlugin.name}</Var> is currently disabled.
                </T>
              ) : (
                <T>This plugin panel is unavailable.</T>
              )}
            </p>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <T>Manage plugins</T>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void navigateToMainApp()}>
                <T>Return to threads</T>
              </Button>
            </div>
          </div>
        ) : (
          <PluginFrame
            key={`${environmentId}:${matchedPlugin.id}:${matchedPanel.id}`}
            environmentId={environmentId}
            plugin={matchedPlugin}
            panel={matchedPanel}
            className="min-h-0 flex-1"
          />
        )}
      </div>
    </SidebarInset>
  );
}
