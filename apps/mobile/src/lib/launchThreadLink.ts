import { getStateFromPath } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { APP_LINK_PREFIXES, shouldHandleAppLink, THREAD_LINK_PATH } from "./appLinking";

const threadLinkConfig = { screens: { Thread: THREAD_LINK_PATH } };

/** What React Navigation's `extractPathFromURL`, which it keeps private, gives for these prefixes. */
function pathOfLink(url: string): string | undefined {
  const [route = "", ...search] = url.split("?");
  const normalized = route.replace(/\/+/g, "/");
  for (const prefix of APP_LINK_PREFIXES) {
    const start = prefix.replace(/\/+/g, "/");
    if (!normalized.startsWith(start)) continue;
    const path = normalized.slice(start.length);
    if (!start.endsWith("/") && path !== "" && !path.startsWith("/")) continue;
    return [path, ...search].join("?");
  }
  return undefined;
}

/** The thread that navigation opens for an app path such as `/threads/<environment>/<thread>`. */
export function threadOfAppPath(path: string): ScopedThreadRef | null {
  const params = getStateFromPath(path, threadLinkConfig)?.routes[0]?.params as
    | { readonly environmentId?: unknown; readonly threadId?: unknown }
    | undefined;
  const { environmentId, threadId } = params ?? {};
  // As the thread screen reads its params.
  if (typeof environmentId !== "string" || environmentId.trim() === "") return null;
  if (typeof threadId !== "string" || threadId.trim() === "") return null;
  return { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) };
}

/**
 * The thread that navigation will open for the URL that launched the app, read with navigation's
 * own parser before App loads. Null for any other link.
 */
export function threadOfLaunchURL(url: string): ScopedThreadRef | null {
  // No thread link needs T3 Connect.
  if (!shouldHandleAppLink(url, true)) return null;
  const path = pathOfLink(url);
  return path === undefined ? null : threadOfAppPath(path);
}
