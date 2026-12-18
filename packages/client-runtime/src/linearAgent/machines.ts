import type {
  EnvironmentId,
  LinearAgentSessionLink,
  PeerLinkSummary,
  ThreadId,
} from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

/** A linked environment, as the "Machines that take Linear work" setting lists it. */
export interface LinearAgentMachineOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: PeerLinkSummary["status"];
  readonly selected: boolean;
  /** Why it cannot be picked: Linear work needs a link that may do anything there. */
  readonly blocked: "needs-full-access" | null;
}

/**
 * The linked environments, in the order of the list. A machine that is unreachable or whose link
 * expired can be picked and is shown with its status: it takes chats again once it answers. One
 * without a full-access link cannot be picked, even if an older choice still selects it.
 */
export function linearAgentMachineOptions(
  links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "label" | "status" | "access">>,
  selected: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<LinearAgentMachineOption> {
  return links.map((link) => ({
    environmentId: link.environmentId,
    label: link.label,
    status: link.status,
    selected: selected.includes(link.environmentId),
    blocked: link.access === "full-access" ? null : "needs-full-access",
  }));
}

/** The selection after one machine is switched on or off; the setting keeps the order picked. */
export function linearAgentToggleMachine(
  selected: ReadonlyArray<EnvironmentId>,
  environmentId: EnvironmentId,
  on: boolean,
): ReadonlyArray<EnvironmentId> {
  const without = selected.filter((id) => id !== environmentId);
  return on ? [...without, environmentId] : without;
}

export function linearAgentMachineBlockedText(
  blocked: NonNullable<LinearAgentMachineOption["blocked"]>,
  resolve: M = mFallback,
): string {
  switch (blocked) {
    case "needs-full-access":
      return resolve(msg("Needs a full-access link"));
  }
}

/** Only worth saying when a machine cannot take chats right now. */
export function linearAgentMachineStatusText(
  status: PeerLinkSummary["status"],
  resolve: M = mFallback,
): string | null {
  switch (status) {
    case "reachable":
      return null;
    case "unreachable":
      return resolve(msg("Not reachable"));
    case "expired":
      return resolve(msg("Link expired"));
  }
}

/** A session whose chat runs on a linked environment, with the thread to open there. */
export type LinearAgentRemoteSession = LinearAgentSessionLink & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

/** The sessions running on other machines, newest first, as the sessions stream lists them. */
export function linearAgentRemoteSessions(
  sessions: ReadonlyArray<LinearAgentSessionLink>,
): ReadonlyArray<LinearAgentRemoteSession> {
  return sessions.filter(
    (session): session is LinearAgentRemoteSession =>
      session.environmentId !== null && session.threadId !== null,
  );
}

/**
 * Whether the setting is offered: `offered` is false while a managed policy turns linked
 * environments off, and a host without links has no machine to pick.
 */
export function linearAgentMachinesOffered(input: {
  readonly offered: boolean;
  readonly links: ReadonlyArray<unknown>;
}): boolean {
  return input.offered && input.links.length > 0;
}
