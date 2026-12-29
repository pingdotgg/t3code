import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import {
  guessThreadLinkRef,
  parseThreadLinkHref,
  type ThreadLink,
  threadLinkCandidates,
} from "@t3tools/shared/threadLinks";
import { parseWorkflowRunHref, type WorkflowRunLink } from "@t3tools/shared/workflowRunLinks";

import { loopbackUrlForDevice } from "../browser/browserTabs.ts";

const WEB_URL = /^(?:https?:)?\/\//i;
const EXTERNAL_URL = /^(?:mailto|tel):/i;

/** What a link in a thread's markdown opens, in the order apps/mobile's message links try them. */
export type MessageLinkTarget =
  | { readonly kind: "thread"; readonly link: ThreadLink }
  /** The web app's relative workflow run route, which opens the run screen. */
  | { readonly kind: "workflowRun"; readonly run: WorkflowRunLink }
  /** One of the environment's own localhost pages, which this device reaches through the tunnel. */
  | { readonly kind: "loopback"; readonly url: string }
  /** A web page: a change request opens its PR screen, anything else the browser. */
  | { readonly kind: "web"; readonly url: string }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "file"; readonly path: string; readonly line?: number }
  | { readonly kind: "none" };

/**
 * `tunnelOff`: the environment's preview tunnel is disabled, so its localhost pages open as web.
 * `appOrigins`: the environment's own server, whose thread routes open in the app.
 */
export function messageLinkTarget(
  href: string,
  tunnelOff = false,
  appOrigins: ReadonlyArray<string> = [],
): MessageLinkTarget {
  const url = normalizeMarkdownLinkDestination(href);
  // Before web links: a hosted thread link is an https URL that opens the thread in the app.
  const link = parseThreadLinkHref(url, appOrigins);
  if (link !== null) return { kind: "thread", link };
  const run = parseWorkflowRunHref(url);
  if (run !== null) return { kind: "workflowRun", run };
  if (WEB_URL.test(url)) {
    const web = url.startsWith("//") ? `https:${url}` : url;
    const loopback = tunnelOff ? null : loopbackUrlForDevice(web);
    return loopback === null ? { kind: "web", url: web } : { kind: "loopback", url: loopback };
  }
  if (EXTERNAL_URL.test(url)) return { kind: "external", url };
  const file = parseMarkdownFileLink(url);
  if (file === null) return { kind: "none" };
  return file.line === undefined
    ? { kind: "file", path: file.path }
    : { kind: "file", path: file.path, line: file.line };
}

/**
 * The thread a link names. A v2 link names its environment; a v1 link names none, so it is the
 * message's own thread of that id, else the only thread of that id anywhere, else assumed to be
 * the message's.
 */
export function threadLinkRef(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
  known: {
    readonly has: (ref: ScopedThreadRef) => boolean;
    readonly refs: () => ReadonlyArray<ScopedThreadRef>;
  },
): ScopedThreadRef {
  const candidates = threadLinkCandidates(link, messageEnvironmentId);
  return candidates.find(known.has) ?? guessThreadLinkRef(link, known.refs()) ?? candidates[0]!;
}

interface StackRoute {
  readonly name: string;
  readonly params?: object | undefined;
}

/** The screens that show a thread itself; its other screens, such as a review comment, can hold unsent text. */
const THREAD_PAGES = ["Thread", "ThreadFiles", "ThreadFile"];

function isThreadRoute(
  route: StackRoute | undefined,
  ref: ScopedThreadRef,
  names: ReadonlyArray<string> = ["Thread"],
): boolean {
  if (!route || !names.includes(route.name)) return false;
  const params = (route.params ?? {}) as Partial<ScopedThreadRef>;
  return params.environmentId === ref.environmentId && params.threadId === ref.threadId;
}

/**
 * How a stack reaches a linked thread: nothing to do when it is the screen on top, Back when it
 * is the screen below (so two threads linking each other do not stack without end), else a push.
 */
export function threadLinkStep(
  routes: ReadonlyArray<StackRoute>,
  index: number,
  ref: ScopedThreadRef,
): "stay" | "pop" | "push" {
  if (isThreadRoute(routes[index], ref)) return "stay";
  return isThreadRoute(routes[index - 1], ref) ? "pop" : "push";
}

/** How many screens on top of a stack show the thread, which can be over itself or under its files. */
export function threadScreensOnTop(
  routes: ReadonlyArray<StackRoute>,
  index: number,
  ref: ScopedThreadRef,
): number {
  let count = 0;
  while (isThreadRoute(routes[index - count], ref, THREAD_PAGES)) count += 1;
  return count;
}

/** The ids of a link's own long-press menu items; a link without any keeps Open, Copy and Share. */
export type MessageLinkMenuItemId =
  | "open-thread"
  | "copy-thread-link"
  | "open-on-device"
  | "copy-link"
  | "copy-full-path"
  | "copy-relative-path"
  | "open-in-diff"
  | "open-file"
  | "save";

/** apps/mobile's long-press menus for the links that are not plain web links. */
export function messageLinkMenuItems(
  target: MessageLinkTarget,
  file: {
    readonly fullPath: string | null;
    readonly relativePath: string | null;
    /** Whether the file is a kind the app can hand to the share sheet. */
    readonly shareable?: boolean;
    /** Whether a turn of the thread changed the file, so its diff can open at it. */
    readonly changed?: boolean;
  } | null,
): ReadonlyArray<MessageLinkMenuItemId> {
  switch (target.kind) {
    case "thread":
      return ["open-thread", "copy-thread-link"];
    case "loopback":
      return ["open-on-device", "copy-link"];
    case "file":
      // A path that does not resolve has nothing to open or copy, so it keeps the default menu.
      if (file === null) return [];
      return [
        ...(file.changed ? (["open-in-diff"] as const) : []),
        ...(file?.fullPath ? (["copy-full-path"] as const) : []),
        ...(file?.relativePath ? (["copy-relative-path"] as const) : []),
        "open-file",
        ...(file?.shareable ? (["save"] as const) : []),
      ];
    default:
      return [];
  }
}
