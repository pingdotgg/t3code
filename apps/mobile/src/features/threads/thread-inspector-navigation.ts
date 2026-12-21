import { StackActions, useNavigation, type NavigationState } from "@react-navigation/native";
import { PluginId, PluginPanelId } from "@t3tools/contracts";
import { createContext, use } from "react";

import { resolveMobileSideThreadPresentation } from "@t3tools/client-runtime/side-thread";

import { useWorkspacePaneState } from "../layout/AdaptiveWorkspaceLayout";

export type ThreadInspectorMode =
  | "route"
  | "git"
  | "files"
  | "agents"
  | "preview"
  | `plugin:${string}:${string}`;

export function pluginInspectorMode(
  pluginId: PluginId,
  panelId: PluginPanelId,
): ThreadInspectorMode {
  return `plugin:${encodeURIComponent(pluginId)}:${encodeURIComponent(panelId)}`;
}

export function parsePluginInspectorMode(
  mode: ThreadInspectorMode | null,
): { readonly pluginId: PluginId; readonly panelId: PluginPanelId } | null {
  if (mode === null || !mode.startsWith("plugin:")) return null;
  const rest = mode.slice("plugin:".length);
  const separator = rest.indexOf(":");
  if (separator <= 0 || separator === rest.length - 1) return null;
  try {
    return {
      pluginId: PluginId.make(decodeURIComponent(rest.slice(0, separator))),
      panelId: PluginPanelId.make(decodeURIComponent(rest.slice(separator + 1))),
    };
  } catch {
    return null;
  }
}

export type ThreadInspectorTarget = {
  /** "linkedThread" is a thread on a linked environment, read through `linked.viaEnvironmentId`. */
  readonly type: "thread" | "linkedThread" | "device" | "localPreview";
  readonly environmentId: string;
  readonly threadId: string;
  /** Opened from the Agents inspector pane, so the preview header offers a Back button to Agents. */
  readonly fromAgents?: boolean;
  readonly linked?: {
    readonly viaEnvironmentId: string;
    readonly label: string;
    readonly title?: string;
  };
  readonly deviceKey?: string;
  /** The environment's localhost page a "localPreview" shows. */
  readonly url?: string;
};

export const ThreadInspectorNavigationContext = createContext<
  ((target: ThreadInspectorTarget) => void) | null
>(null);

export function useOpenThreadInspector() {
  const navigation = useNavigation();
  const { fileInspector } = useWorkspacePaneState();
  const openInInspector = use(ThreadInspectorNavigationContext);
  return (
    source: { readonly environmentId: string; readonly threadId: string },
    target: ThreadInspectorTarget,
  ) => {
    const presentation = resolveMobileSideThreadPresentation({
      inspectorAvailable: fileInspector.supported,
    });
    if (presentation === "full-screen") return false;
    if (openInInspector) openInInspector(target);
    else {
      if (!isNearestThreadRoute(navigation.getState(), source)) return false;
      navigation.dispatch(
        StackActions.popTo("Thread", { ...source, inspector: target }, { merge: true }),
      );
    }
    return true;
  };
}

/** Return to the chat under the file stack, whether it opened the file directly or in its inspector. */
export function fileReturnToThread(
  state: NavigationState | undefined,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  if (state) {
    let index = state.index;
    while (state.routes[index]?.name === "ThreadFile") index--;
    const host = state.routes[index];
    if (host?.name === "Thread" && index < state.index) {
      const { inspector } = (host.params ?? {}) as { inspector?: ThreadInspectorTarget };
      const revealInspector = inspector?.type === "thread" && matchesThread(inspector, thread);
      if (revealInspector || matchesThread(host.params, thread)) {
        // The file screen's text-selection guard swallows POP but re-dispatches POP_TO.
        return {
          action: StackActions.popTo("Thread", undefined, { merge: true }),
          revealInspector,
        };
      }
    }
  }
  return { action: StackActions.replace("Thread", thread), revealInspector: false };
}

/** Closes the screens above `thread`, or opens it when the nearest thread route is another one. */
export function useReturnToThread() {
  const navigation = useNavigation();
  return (thread: { readonly environmentId: string; readonly threadId: string }) =>
    navigation.dispatch(
      isNearestThreadRoute(navigation.getState(), thread)
        ? StackActions.popTo("Thread", thread, { merge: true })
        : StackActions.replace("Thread", thread),
    );
}

/** Goes back to `thread` when it is the nearest thread route, so it is not stacked twice. */
export function useOpenThread() {
  const navigation = useNavigation();
  return (thread: { readonly environmentId: string; readonly threadId: string }) =>
    navigation.dispatch(
      isNearestThreadRoute(navigation.getState(), thread)
        ? StackActions.popTo("Thread", thread, { merge: true })
        : StackActions.push("Thread", thread),
    );
}

// `Thread` has no `getId`, so `popTo("Thread")` lands on the nearest one whatever thread it shows.
function isNearestThreadRoute(
  state:
    | { readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }> }
    | undefined,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  const params = state?.routes.findLast((route) => route.name === "Thread")?.params;
  return matchesThread(params, thread);
}

function matchesThread(
  params: object | undefined,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  return (
    params !== undefined &&
    "environmentId" in params &&
    params.environmentId === thread.environmentId &&
    "threadId" in params &&
    params.threadId === thread.threadId
  );
}
