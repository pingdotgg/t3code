import type { EnvironmentId } from "@t3tools/contracts";
import { parseThreadLinkHref, threadLinkCandidates } from "@t3tools/shared/threadLinks";
import type { useNavigate } from "@tanstack/react-router";

import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { readThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";

/**
 * Opens a thread link from an embedded page (an MCP app or an HTML render) on the main screen.
 * Only threads of the page's own environment open; returns false for any other link.
 */
export function openThreadLinkInApp(
  url: string,
  environmentId: EnvironmentId,
  navigate: ReturnType<typeof useNavigate>,
  fromPopout: boolean,
): boolean {
  const link = parseThreadLinkHref(url);
  if (link === null || (link.environmentId ?? environmentId) !== environmentId) return false;
  const candidates = threadLinkCandidates(link, environmentId);
  const ref = candidates.find((ref) => readThreadShell(ref) !== null) ?? candidates[0]!;
  void navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(resolveThreadOpenRoute(ref, readThreadShell(ref), fromPopout)),
  });
  return true;
}
