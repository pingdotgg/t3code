import { pluginApiRoutePath } from "@t3tools/contracts";
import { T } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { pluginFetch, recordPluginRenderError, usePluginHostSnapshot } from "./pluginHostStore";
import type { LoadedPluginEntry } from "./types";

let mountedPluginIds: ReadonlyArray<string> = [];
let parkingHost: HTMLDivElement | null = null;
let keepAliveHostCount = 0;
const containers = new Map<string, HTMLDivElement>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function getParkingHost(): HTMLDivElement {
  if (parkingHost === null) {
    parkingHost = document.createElement("div");
    parkingHost.hidden = true;
    parkingHost.dataset.refreshPluginParking = "true";
    document.body.append(parkingHost);
  }
  return parkingHost;
}

function getOrCreatePluginMainContainer(pluginId: string): HTMLDivElement {
  let element = containers.get(pluginId);
  if (element === undefined) {
    element = document.createElement("div");
    element.className = "flex h-full min-h-0 flex-1 flex-col";
    element.dataset.pluginMainContainer = pluginId;
    containers.set(pluginId, element);
  }
  return element;
}

export function activatePluginMainKeepAlive(pluginId: string): HTMLDivElement {
  const element = getOrCreatePluginMainContainer(pluginId);
  if (!mountedPluginIds.includes(pluginId)) {
    mountedPluginIds = [...mountedPluginIds, pluginId];
    emit();
  }
  return element;
}

export function parkPluginMainContainer(pluginId: string): void {
  const element = containers.get(pluginId);
  if (element !== undefined) {
    getParkingHost().append(element);
  }
}

export function isPluginKeepAliveHostMounted(): boolean {
  return keepAliveHostCount > 0;
}

function subscribeKeepAlive(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getMountedPluginIds(): ReadonlyArray<string> {
  return mountedPluginIds;
}

export function resetPluginKeepAliveForTests(): void {
  mountedPluginIds = [];
  for (const element of containers.values()) {
    element.remove();
  }
  containers.clear();
  if (parkingHost !== null) {
    parkingHost.remove();
    parkingHost = null;
  }
  emit();
}

export function PluginMainSlotContent({ plugin }: { readonly plugin: LoadedPluginEntry }) {
  const MainSlot = plugin.module?.slots?.main;
  const apiBaseUrl = pluginApiRoutePath(plugin.pluginId);
  return (
    <PluginErrorBoundary
      pluginId={plugin.pluginId}
      slot="main"
      onError={(error) => recordPluginRenderError(plugin, error)}
    >
      {MainSlot !== undefined ? (
        <MainSlot
          pluginId={plugin.pluginId}
          title={plugin.title}
          apiBaseUrl={apiBaseUrl}
          fetch={pluginFetch(plugin.pluginId)}
        />
      ) : (
        <div
          data-plugin-main-empty={plugin.pluginId}
          className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground"
        >
          <T>This plugin does not render custom main view content.</T>
        </div>
      )}
    </PluginErrorBoundary>
  );
}

/**
 * Keeps visited plugin main views mounted in stable portal containers while the user navigates
 * away to threads, settings, or other plugins.
 */
export function PluginKeepAliveHost() {
  const ids = useSyncExternalStore(subscribeKeepAlive, getMountedPluginIds, getMountedPluginIds);
  const { plugins } = usePluginHostSnapshot();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mounted host lifetime for standalone route fallback
  useEffect(() => {
    keepAliveHostCount += 1;
    return () => {
      keepAliveHostCount = Math.max(0, keepAliveHostCount - 1);
    };
  }, []);

  const activePlugins = ids.flatMap((pluginId) => {
    const entry = plugins.find(
      (plugin) =>
        plugin.pluginId === pluginId &&
        plugin.status === "enabled" &&
        plugin.loadState === "loaded" &&
        plugin.renderError === undefined &&
        plugin.slots.includes("main"),
    );
    return entry !== undefined ? [entry] : [];
  });

  return (
    <>
      {activePlugins.map((plugin) =>
        createPortal(
          <PluginMainSlotContent key={plugin.pluginId} plugin={plugin} />,
          getOrCreatePluginMainContainer(plugin.pluginId),
          plugin.pluginId,
        ),
      )}
    </>
  );
}
