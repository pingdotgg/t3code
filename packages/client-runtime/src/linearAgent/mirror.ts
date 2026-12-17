import type { LinearAgentStatus, ThreadId, ThreadIssueLink } from "@t3tools/contracts";

import { liveThreadIssueKey, type LinearAgentSessionIndex } from "./atoms.ts";

export interface LinearMirrorTarget {
  /** The issue's key in its team, such as `ENG-12`. */
  readonly identifier: string;
  readonly title: string;
  readonly url: string;
}

/**
 * The linked Linear issues a thread can be mirrored to: its team is enabled for the agent and the
 * thread has no live session there yet. Empty means the action is not offered. The server still
 * decides; this only keeps the action off threads where it would fail or do nothing.
 */
export function linearAgentMirrorTargets(input: {
  readonly threadId: ThreadId;
  readonly issues: ReadonlyArray<
    Pick<ThreadIssueLink, "tracker" | "key" | "displayKey" | "title" | "url" | "source">
  >;
  readonly sessions: Pick<LinearAgentSessionIndex, "liveThreadIssues"> | null;
  readonly status: Pick<LinearAgentStatus, "enabled" | "state" | "installs" | "routes"> | null;
}): ReadonlyArray<LinearMirrorTarget> {
  const { status, sessions } = input;
  if (status === null || sessions === null || !status.enabled) return [];
  if (status.state === "blocked" || status.state === "off" || status.state === "setup-needed") {
    return [];
  }
  const connected = new Set(
    status.installs
      .filter((install) => install.status === "connected")
      .map((i) => i.organizationId),
  );
  const enabledTeams = new Set(
    status.routes
      .filter(
        (route) => route.enabled && !route.accessRemoved && connected.has(route.organizationId),
      )
      .map((route) => route.teamKey.toLowerCase()),
  );
  const seen = new Set<string>();
  const targets: Array<LinearMirrorTarget> = [];
  for (const issue of input.issues) {
    // The agent's own link belongs to work it already mirrors, such as a pipeline step.
    if (issue.tracker !== "linear" || issue.source === "linear-agent") continue;
    const identifier = issue.key.trim();
    const team = identifier.slice(0, identifier.lastIndexOf("-")).toLowerCase();
    if (!enabledTeams.has(team) || seen.has(identifier.toLowerCase())) continue;
    if (sessions.liveThreadIssues.has(liveThreadIssueKey(input.threadId, identifier))) continue;
    seen.add(identifier.toLowerCase());
    targets.push({ identifier, title: issue.title, url: issue.url });
  }
  return targets;
}
