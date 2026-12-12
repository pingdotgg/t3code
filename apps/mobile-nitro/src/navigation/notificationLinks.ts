import { type AppLink, parseAppLink } from "./appLinks.ts";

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
