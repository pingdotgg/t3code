import type { ServerConfig } from "@t3tools/contracts/server";
import type { AnyRouter } from "@tanstack/react-router";

import { activateSidebarMode, useSidebarModeStore } from "~/sidebarModeStore";
import { usePingSidebarStore } from "./pingSidebarStore";
import { pingViewsOn, type PingShortcut } from "./pingViews";

/** Opens the page that took over one of the sidebar's shortcuts, or else that shortcut's list. */
export function jumpToPing(
  shortcut: PingShortcut,
  config: Pick<ServerConfig, "settings"> | null | undefined,
  router: Pick<AnyRouter, "navigate">,
) {
  const page = pingViewsOn(config).views.find((view) => view.replaces === shortcut);
  // A search left in the sidebar would show in place of what was asked for.
  useSidebarModeStore.getState().setSearchQuery("messaging", "");
  activateSidebarMode("messaging", { openSidebar: true });
  if (page) void router.navigate({ to: page.to });
  else usePingSidebarStore.getState().requestView(shortcut);
}
