import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { PuzzleIcon, SettingsIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { SidebarInset, SidebarTrigger } from "../components/ui/sidebar";
import {
  activatePluginMainKeepAlive,
  isPluginKeepAliveHostMounted,
  parkPluginMainContainer,
  PluginMainSlotContent,
} from "./keepAlive";
import { PluginErrorDetails, PluginSafeModeMessage } from "./PluginErrorDetails";
import { useLoadPluginHost, usePluginHostSnapshot } from "./pluginHostStore";

export function PluginMainPage({ pluginId }: { readonly pluginId: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const hostRef = useRef<HTMLDivElement>(null);
  const { status, plugins, fetchError } = usePluginHostSnapshot();

  useLoadPluginHost();

  const plugin = plugins.find((entry) => entry.pluginId === pluginId);
  const canRenderKeepAlive =
    plugin !== undefined &&
    plugin.status === "enabled" &&
    plugin.loadState === "loaded" &&
    plugin.renderError === undefined &&
    plugin.slots.includes("main");
  const usePortalHost = canRenderKeepAlive && isPluginKeepAliveHostMounted();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the persistent plugin DOM container to this route and parks it on unmount
  useLayoutEffect(() => {
    if (!usePortalHost) return;
    const target = hostRef.current;
    if (target === null) return;
    const container = activatePluginMainKeepAlive(pluginId);
    target.append(container);
    return () => {
      parkPluginMainContainer(pluginId);
    };
  }, [pluginId, usePortalHost]);

  return (
    <SidebarInset className="flex h-dvh min-w-0 flex-col">
      <header className="flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4">
        <div className="flex min-w-0 items-center gap-2">
          <div className="md:hidden">
            <SidebarTrigger aria-label={gt`Toggle main sidebar`} variant="ghost" />
          </div>
          <PuzzleIcon className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="truncate text-sm font-medium">{plugin?.title ?? pluginId}</h1>
          <span className="truncate font-mono text-2xs text-muted-foreground">{pluginId}</span>
          {plugin?.status === "safe_disabled" && plugin.renderError === undefined ? (
            <Badge size="sm" variant="warning">
              <T>Safe disabled</T>
            </Badge>
          ) : null}
          {plugin?.loadState === "rejected" || plugin?.loadState === "error" ? (
            <Badge size="sm" variant="error">
              <T>Load error</T>
            </Badge>
          ) : null}
          {plugin?.renderError !== undefined ? (
            <Badge size="sm" variant="error">
              <T>Render error</T>
            </Badge>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void navigate({ to: "/settings/plugins" })}
        >
          <SettingsIcon className="size-3.5" />
          <T>Plugin settings</T>
        </Button>
      </header>
      <div
        data-plugin-main-route={pluginId}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {status === "idle" || status === "loading" ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            <T>Loading plugin…</T>
          </div>
        ) : fetchError !== null ? (
          <div className="p-6">
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/8 p-4 text-sm text-destructive-foreground"
            >
              <p className="font-medium">
                <T>Could not load plugins</T>
              </p>
              <p className="mt-1 font-mono text-xs opacity-90">{fetchError}</p>
            </div>
          </div>
        ) : plugin === undefined ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm font-medium">
              <T>Plugin not found</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>No installed plugin matches this identifier.</T>
            </p>
          </div>
        ) : plugin.status === "safe_disabled" && plugin.renderError === undefined ? (
          <div className="p-6">
            <div
              role="alert"
              className="rounded-lg border border-warning/30 bg-warning/8 p-4 text-sm text-warning-foreground"
            >
              <p className="font-medium">
                <T>Plugin paused</T>
              </p>
              <p className="mt-1 text-xs opacity-90">
                <PluginSafeModeMessage stage={plugin.safeModeStage} />
              </p>
              {plugin.lastError !== undefined ? (
                <PluginErrorDetails error={plugin.lastError} />
              ) : null}
            </div>
          </div>
        ) : plugin.loadState === "rejected" || plugin.loadState === "error" ? (
          <div className="p-6">
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/8 p-4 text-sm text-destructive-foreground"
            >
              <p className="font-medium">
                <T>Plugin failed to load</T>
              </p>
              {plugin.loadError !== undefined ? (
                <PluginErrorDetails error={plugin.loadError} />
              ) : null}
            </div>
          </div>
        ) : plugin.renderError !== undefined ? (
          <div className="p-6">
            <div
              role="alert"
              data-plugin-error-boundary={`${plugin.pluginId}:main`}
              className="rounded-lg border border-destructive/30 bg-destructive/8 p-4 text-sm text-destructive-foreground"
            >
              <p className="font-medium">
                <T>Plugin render failed</T>
              </p>
              <p className="mt-1 text-xs opacity-90">
                <T>
                  This plugin ran into a display error and was hidden from the sidebar so Refresh
                  stays usable.
                </T>
              </p>
              <PluginErrorDetails error={plugin.renderError} />
            </div>
          </div>
        ) : plugin.status === "disabled" ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            <T>This plugin is currently disabled.</T>
          </div>
        ) : !plugin.slots.includes("main") ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            <T>This plugin does not declare a main view slot.</T>
          </div>
        ) : plugin.loadState === "loading" ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            <T>Loading plugin module…</T>
          </div>
        ) : usePortalHost ? (
          <div ref={hostRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto" />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <PluginMainSlotContent plugin={plugin} />
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
