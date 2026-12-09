import { pluginApiRoutePath } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { PuzzleIcon } from "lucide-react";

import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginKeepAliveHost } from "./keepAlive";
import {
  pluginFetch,
  useLoadPluginHost,
  recordPluginRenderError,
  usePluginHostSnapshot,
} from "./pluginHostStore";

export function SidebarPluginsSection() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { plugins } = usePluginHostSnapshot();

  useLoadPluginHost();

  const sidebarPlugins = plugins.filter(
    (plugin) =>
      plugin.status === "enabled" &&
      plugin.loadState !== "rejected" &&
      plugin.loadState !== "error" &&
      plugin.renderError === undefined &&
      plugin.slots.includes("sidebar"),
  );

  return (
    <>
      <PluginKeepAliveHost />
      {sidebarPlugins.length > 0 ? (
        <div data-sidebar-plugins="true" className="mt-2">
          <h3 className="px-2 pb-1 text-xs font-medium text-sidebar-muted-foreground/80">
            <T>Plugins</T>
          </h3>
          <SidebarMenu>
            {sidebarPlugins.map((plugin) => {
              const targetPath = `/plugins/${encodeURIComponent(plugin.pluginId)}`;
              const isActive =
                pathname === targetPath || pathname === `/plugins/${plugin.pluginId}`;
              const SidebarSlot = plugin.module?.slots?.sidebar;
              const apiBaseUrl = pluginApiRoutePath(plugin.pluginId);
              return (
                <SidebarMenuItem key={plugin.pluginId}>
                  <SidebarMenuButton
                    data-plugin-sidebar-entry={plugin.pluginId}
                    aria-label={gt`Open plugin ${{ title: plugin.title }}`}
                    aria-current={isActive ? "page" : undefined}
                    isActive={isActive}
                    onClick={() => {
                      if (isMobile) setOpenMobile(false);
                      void navigate({
                        to: "/plugins/$pluginId",
                        params: { pluginId: plugin.pluginId },
                      });
                    }}
                  >
                    <PuzzleIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
                    <span className="min-w-0 flex-1 truncate">{plugin.title}</span>
                    {SidebarSlot !== undefined ? (
                      <PluginErrorBoundary
                        pluginId={plugin.pluginId}
                        slot="sidebar"
                        fallback={null}
                        onError={(error) => recordPluginRenderError(plugin, error)}
                      >
                        <SidebarSlot
                          pluginId={plugin.pluginId}
                          title={plugin.title}
                          apiBaseUrl={apiBaseUrl}
                          fetch={pluginFetch(plugin.pluginId)}
                        />
                      </PluginErrorBoundary>
                    ) : null}
                  </SidebarMenuButton>
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
        </div>
      ) : null}
    </>
  );
}
