import type { EnvironmentId } from "@t3tools/contracts";
import {
  parseThreadLinkHref,
  THREAD_LINK_PROTOCOL,
  threadLinkCandidates,
} from "@t3tools/shared/threadLinks";
import type { useNavigate } from "@tanstack/react-router";

import { readThreadShell } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { resolveThreadOpenRoute } from "./sideChatPane";

/**
 * Opens a page's `t3-thread://` link as its chat chip would, read in the environment of the thread
 * that shows the page. Returns false for any other URL; hosted `https` thread links stay web links.
 */
export function openThreadLink(
  url: string,
  environmentId: EnvironmentId,
  navigate: ReturnType<typeof useNavigate>,
): boolean {
  const link = url.startsWith(`${THREAD_LINK_PROTOCOL}:`) ? parseThreadLinkHref(url) : null;
  if (link === null) return false;
  const candidates = threadLinkCandidates(link, environmentId);
  const [written] = candidates;
  const ref = candidates.find((candidate) => readThreadShell(candidate) !== null) ?? written;
  if (ref === undefined) return false;
  void navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(resolveThreadOpenRoute(ref, readThreadShell(ref))),
  });
  return true;
}
