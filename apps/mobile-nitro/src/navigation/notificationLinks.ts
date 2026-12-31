import { type AppLink, parseAppLink } from "./appLinks.ts";
import { isPresentedRoute } from "./routePresentations.ts";

/**
 * The thread a tapped notification opens, from the relay's `{ environmentId, threadId, deepLink }`
 * body (apps/mobile's extractAgentNotificationDeepLink). Only thread links are followed.
 */
export function notificationLinkFromBody(body: string): AppLink | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const { deepLink, environmentId, threadId } = data as Readonly<Record<string, unknown>>;
  if (typeof deepLink === "string" && !/[?#]/.test(deepLink)) {
    const link = parseAppLink(deepLink);
    if (link?.kind === "thread") return link;
  }
  if (
    typeof environmentId === "string" &&
    environmentId.length > 0 &&
    typeof threadId === "string" &&
    threadId.length > 0
  ) {
    return { kind: "thread", environmentId, threadId };
  }
  return null;
}

/**
 * The deep link of the thread a tab's stack shows, on its chat or a page such as its files. A sheet
 * or modal counts as the page under it: a thread's sheet can also open over the thread list.
 */
export function threadDeepLinkOnScreen(
  routes: ReadonlyArray<{ readonly name: string; readonly params?: object | undefined }>,
): string | undefined {
  const page = routes.findLast((route) => !isPresentedRoute(route.name));
  const { environmentId, threadId } = (page?.params ?? {}) as Readonly<Record<string, unknown>>;
  return typeof environmentId === "string" && typeof threadId === "string"
    ? `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`
    : undefined;
}
