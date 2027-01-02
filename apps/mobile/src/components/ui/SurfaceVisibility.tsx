import { NavigationRouteContext } from "@react-navigation/native";
import { createContext, use, useEffect, useState, type ReactNode } from "react";

import { WorkspaceVisibleRouteContext } from "../../features/layout/workspace-presentation-context";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { usePaneRole } from "./Pane";

const SurfaceVisibleContext = createContext(true);

/** Marks a surface that stays mounted while hidden. Everything inside a hidden one is hidden too. */
export function SurfaceVisibility(props: {
  readonly visible: boolean;
  readonly children: ReactNode;
}) {
  const enclosing = use(SurfaceVisibleContext);
  return (
    <SurfaceVisibleContext value={enclosing && props.visible}>
      {props.children}
    </SurfaceVisibleContext>
  );
}

function useWorkspaceRouteCovered(): boolean {
  const inSidebar = usePaneRole() === "sidebar";
  const routeKey = use(NavigationRouteContext)?.key;
  const visibleRouteKey = use(WorkspaceVisibleRouteContext);
  return (
    !inSidebar && routeKey !== undefined && visibleRouteKey !== null && routeKey !== visibleRouteKey
  );
}

/**
 * Isolates an independent navigator from the enclosing workspace's route-key comparison while
 * carrying forward whether the enclosing route itself is covered.
 */
export function IndependentNavigationSurfaceScope(props: { readonly children: ReactNode }) {
  const covered = useWorkspaceRouteCovered();
  return (
    <SurfaceVisibility visible={!covered}>
      <WorkspaceVisibleRouteContext value={null}>{props.children}</WorkspaceVisibleRouteContext>
    </SurfaceVisibility>
  );
}

/**
 * Whether this surface is the one showing. Focus is the wrong test: a route under a sheet and the
 * sidebar's route are both unfocused in plain view.
 */
export function useSurfaceVisible(): boolean {
  const surfaceVisible = use(SurfaceVisibleContext);
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const covered = useWorkspaceRouteCovered();
  return surfaceVisible && tabActive && !covered;
}

// Longer than any route, tab or pane transition, so nothing stops while it is still sliding away.
const HIDE_DELAY_MS = 1_000;

/**
 * Whether a native loop should be mounted: `useSurfaceVisible`, held until the exit transition is
 * over. Call it only where a loop would run, since each hidden caller waits on a timer.
 */
export function useSurfaceLoopActive(): boolean {
  const visible = useSurfaceVisible();
  const [stopped, setStopped] = useState(!visible);
  if (visible && stopped) setStopped(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits out the native exit transition on a timer before stopping the loop
  useEffect(() => {
    if (visible || stopped) return;
    const timer = setTimeout(() => setStopped(true), HIDE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [stopped, visible]);
  return visible || !stopped;
}
