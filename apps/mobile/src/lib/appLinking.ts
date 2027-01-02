import type { NavigationState, PartialState } from "@react-navigation/native";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";

/** The URL prefixes of app links, besides the one this build's own scheme gives. */
export const APP_LINK_PREFIXES = [
  "t3code://",
  "t3code-dev://",
  "t3code-preview://",
  DEFAULT_HOSTED_APP_URL,
];

/** The path of a link to the thread screen. */
export const THREAD_LINK_PATH = "threads/:environmentId?/:threadId?";

/**
 * The Expo dev client launches the app via
 * <scheme>://expo-development-client/?url=<packager> — that URL addresses
 * the launcher, not app navigation. Without this filter it falls through
 * to the NotFound wildcard route on every dev launch.
 */
export function shouldHandleAppLink(url: string, cloudConfigured: boolean): boolean {
  // Only the route: a thread link's ?prompt= may mention either lifecycle URL.
  const route = url.split(/[?#]/)[0] ?? "";
  return (
    !route.includes("://expo-development-client") &&
    !route.includes("://expo-sharing") &&
    !/^t3code(-dev|-preview)?:\/*$/.test(url) &&
    (cloudConfigured || !CLOUD_ONLY_LINK_PATH.test(route))
  );
}

/**
 * Reads the initial app URL and consumes a handled link natively, so an in-process JS reload
 * cannot reopen it. Android clears the launch intent; iOS keeps returning the launch URL, so
 * there an already consumed one is dropped.
 */
export async function consumeInitialAppURL(input: {
  readonly getInitialURL: () => Promise<string | null>;
  readonly clearInitialURL?: () => void;
  readonly consumeNativeLaunchIntent: (url: string) => Promise<boolean> | boolean;
  readonly cloudConfigured: boolean;
  readonly isAndroid: boolean;
}): Promise<string | null> {
  const url = await input.getInitialURL();
  if (!url) return null;
  if (shouldHandleAppLink(url, input.cloudConfigured)) {
    if (input.isAndroid) {
      try {
        input.clearInitialURL?.();
      } catch (error) {
        console.warn("[app-linking] failed to clear initial URL", error);
      }
    }
    try {
      const consumed = await input.consumeNativeLaunchIntent(url);
      if (!consumed && !input.isAndroid) return null;
    } catch (error) {
      console.warn("[app-linking] failed to consume native launch intent", error);
    }
  }
  return url;
}

/**
 * Screens that only exist with T3 Connect configured. A build without it has
 * no entry points to them, so a link must not open one empty. Anchored to the
 * app-relative path (after `exp://host/--/` in Expo Go) so a file route whose
 * path merely ends in one of these names still opens.
 */
const CLOUD_ONLY_LINK_PATH =
  /^[a-z][\w+.-]*:\/*(?:[^/]*\/--\/)?(?:connect-onboarding|settings\/(?:auth|waitlist))\/*$/i;

/** Converts the cached Android notification URL to an app-relative thread path. */
export function takeCachedAndroidNotificationPath(
  linking: { getLinkingURL(): string | null; clearInitialURL(): void },
  receivedURL?: string,
): string | undefined {
  const url = linking.getLinkingURL();
  if (!url || (receivedURL !== undefined && receivedURL !== url)) return undefined;
  const path = /^t3code(?:-dev|-preview)?:\/\/(threads\/[^/?#]+\/[^/?#]+)$/.exec(url)?.[1];
  if (!path) return undefined;
  linking.clearInitialURL();
  try {
    decodeURI(path);
    return `/${path}`;
  } catch {
    return undefined;
  }
}

/**
 * A file path param spanning every remaining segment. React Navigation 7 has no `:param*`
 * wildcard; it reads that as a one-segment param named `path*`.
 */
export const FILE_PATH_LINK_PARAM = ":path(.+)";

const LINK_ROUTE_PREFIX = new RegExp(
  `^(?:${DEFAULT_HOSTED_APP_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/+|[a-z][\\w+.-]*:/*(?:[^/]+/--/+)?|/+)`,
  "i",
);
const ABSOLUTE_THREAD_FILE_ROUTE = /^(threads\/[^/]+\/[^/]+\/files)\/\/([^/])/;

/**
 * Encodes a single leading slash in thread file deep links before React Navigation collapses `//`
 * in `extractPathFromURL` and `getStateFromPath`. Only rewrites the pathname, never query or hash.
 */
export function preserveAbsoluteFileLinkPath(pathOrUrl: string): string {
  const suffixStart = pathOrUrl.search(/[?#]/);
  const pathname = suffixStart === -1 ? pathOrUrl : pathOrUrl.slice(0, suffixStart);
  const suffix = suffixStart === -1 ? "" : pathOrUrl.slice(suffixStart);
  const prefix = LINK_ROUTE_PREFIX.exec(pathname)?.[0] ?? "";
  const route = pathname.slice(prefix.length);
  const rewritten = route.replace(ABSOLUTE_THREAD_FILE_ROUTE, "$1/%2F$2");
  return rewritten === route ? pathOrUrl : `${prefix}${rewritten}${suffix}`;
}

/** Keep the published draft URLs while using the root thread screen. */
export function restoreDraftLinkState(
  state: PartialState<NavigationState> | undefined,
  path: string,
) {
  const pathname = path.split("?")[0]?.replace(/^\/+|\/+$/g, "");
  if (!state || !pathname || !/^new\/draft(?:\/|$)/.test(pathname)) return state;
  const target = state.routes.at(-1);
  if (!target) return state;
  // The draft screen checks out its branch on mount; the checkout comes from the draft, not the link.
  const {
    branch: _branch,
    worktreePath: _worktreePath,
    ...draft
  } = (target.params ?? {}) as {
    readonly [param: string]: unknown;
  };
  const routes = state.routes.slice(0, -1);
  routes.push({ name: "Thread", params: { draft } });
  if (pathname !== "new/draft") routes.push(target);
  return { ...state, index: routes.length - 1, routes };
}

type LinkState = PartialState<NavigationState>;
type LinkRoute = LinkState["routes"][number];

function isLinkState(value: unknown): value is LinkState {
  return typeof value === "object" && value !== null && Array.isArray((value as LinkState).routes);
}

/** The first route named one of `names`, at any nesting depth of a parsed link. */
export function findLinkedRoute(
  state: LinkState | undefined,
  names: ReadonlyArray<string>,
): LinkRoute | undefined {
  for (const route of state?.routes ?? []) {
    if (names.includes(route.name)) return route;
    const nested = isLinkState(route.state) ? findLinkedRoute(route.state, names) : undefined;
    if (nested) return nested;
  }
  return undefined;
}

/**
 * The last route named `name` (and accepted by `accept`, when given) at any depth of a live
 * navigation state, with the key of the navigator holding it, so an action can be dispatched as
 * that screen would. `focused` says whether it is that navigator's current route.
 */
export function findStackRoute(
  state: NavigationState | undefined,
  name: string,
  accept?: (params: Readonly<Record<string, unknown>> | undefined) => boolean,
):
  | { readonly navigatorKey: string; readonly routeKey: string; readonly focused: boolean }
  | undefined {
  if (!state) return undefined;
  for (let index = state.routes.length - 1; index >= 0; index -= 1) {
    const route = state.routes[index]!;
    if (
      route.name === name &&
      (accept === undefined ||
        accept(route.params as Readonly<Record<string, unknown>> | undefined))
    ) {
      return { navigatorKey: state.key, routeKey: route.key, focused: index === state.index };
    }
    const nested = route.state;
    // Mounted navigators always have keys; a partial state from a link has not been mounted yet.
    if (typeof nested?.key === "string") {
      const found = findStackRoute(nested as NavigationState, name, accept);
      if (found) return found;
    }
  }
  return undefined;
}

/** Rewrites the first route named one of `names`, keeping every untouched branch of the state. */
export function updateLinkedRoute(
  state: LinkState | undefined,
  names: ReadonlyArray<string>,
  update: (route: LinkRoute) => LinkRoute,
): LinkState | undefined {
  if (!state) return state;
  for (const [index, route] of state.routes.entries()) {
    let next: LinkRoute | undefined;
    if (names.includes(route.name)) next = update(route);
    else if (isLinkState(route.state)) {
      const nested = updateLinkedRoute(route.state, names, update);
      if (nested !== route.state) next = { ...route, state: nested };
    }
    if (next) {
      const routes = state.routes.slice();
      routes[index] = next;
      return { ...state, routes };
    }
  }
  return state;
}
