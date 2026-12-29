import type { RoutinePauseRecord, RoutineSystemPauseReason } from "@t3tools/contracts/bots";
import type { TeamRelayOrgRole, TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import type { ExtensionVisibility } from "@t3tools/extension-api/web";
import { mSource, msg, type M } from "gt-react";

export type CommsTab = "chat" | "bots" | "people" | "org" | "compliance";

/** Org team bots live with the other bots; the rest is Ping. */
export const COMMS_TAB_PATHS = {
  chat: "/ping/chat",
  bots: "/bots/org",
  people: "/ping/people",
  org: "/ping/org",
  compliance: "/ping/compliance",
} as const satisfies Record<CommsTab, string>;

/** Where an old `/comms…` bookmark lands now. Unknown sections fall back to Chat. */
export function messagingPathForLegacyCommsPath(
  pathname: string,
): (typeof COMMS_TAB_PATHS)[CommsTab] {
  const section = pathname.replace(/^\/comms\/?/, "").split("/", 1)[0] ?? "";
  return isCommsTab(section) ? COMMS_TAB_PATHS[section] : COMMS_TAB_PATHS.chat;
}

/** Where an old `/messaging…` link lands now. Unknown sections fall back to Chat. */
export function pingPathForLegacyMessagingPath(
  pathname: string,
): (typeof COMMS_TAB_PATHS)[CommsTab] {
  const section = pathname.replace(/^\/messaging\/?/, "").split("/", 1)[0] ?? "";
  return isCommsTab(section) ? COMMS_TAB_PATHS[section] : COMMS_TAB_PATHS.chat;
}

const isCommsTab = (value: string): value is CommsTab => Object.hasOwn(COMMS_TAB_PATHS, value);

export const isRelayAdminRole = (role: TeamRelayOrgRole | null) =>
  role === "super_admin" || role === "admin";

/**
 * The org bot tools this person sees. The relay enforces them; where the extension's service also
 * holds the permission, both must allow it.
 */
export function orgBotAccess(visible: ExtensionVisibility | null, role: TeamRelayOrgRole | null) {
  return {
    fleetTools: visible?.hostPage("bots.fleet") !== false,
    approvals: isRelayAdminRole(role) && visible?.hostPage("bots.approvals") !== false,
  };
}

/**
 * The Messaging tabs this person sees. The relay decides every call; tabs only hide what it would
 * refuse. People also serves a Member who may invite, and Compliance follows the officer grant,
 * not the role.
 */
export function visibleCommsTabs(input: {
  readonly botsEnabled: boolean;
  readonly status: TeamRelayStatus | null;
}): ReadonlyArray<CommsTab> {
  const { status } = input;
  const role = status?.state === "connected" ? (status.identity?.orgRole ?? null) : null;
  const admin = isRelayAdminRole(role);
  const invites = status?.permissions?.invites ?? "none";
  const officer = status?.permissions?.complianceOfficer === true;
  const tabs: CommsTab[] = ["chat"];
  if (input.botsEnabled) tabs.push("bots");
  if (admin || (role === "member" && invites !== "none")) tabs.push("people");
  if (admin) tabs.push("org");
  if (role !== null && officer) tabs.push("compliance");
  return tabs;
}

const SYSTEM_PAUSE_REASONS = {
  budget: msg("the daily budget is spent"),
  auth_failed: msg("a connector refused the bot's credentials"),
  repeated_failures: msg("failed three times in a row"),
  loop_guard: msg("the loop guard stopped it"),
  owner_disabled: msg("its owner turned it off"),
} as const satisfies Record<RoutineSystemPauseReason, string>;

const isSystemReason = (reason: string): reason is RoutineSystemPauseReason =>
  Object.hasOwn(SYSTEM_PAUSE_REASONS, reason);

/** Who paused a routine or bot, and why: system reasons in words, others in their own. */
export function routinePauseText(pause: RoutinePauseRecord, resolve: M = mSource): string {
  if (pause.reason === "disabled") {
    return pause.by === "bot"
      ? resolve(msg("Turned off by the bot"))
      : pause.by === "system"
        ? resolve(msg("Turned off by the system"))
        : resolve(msg("Turned off by a person"));
  }
  const reason = isSystemReason(pause.reason)
    ? resolve(SYSTEM_PAUSE_REASONS[pause.reason])
    : pause.reason;
  return pause.by === "bot"
    ? resolve(msg`Paused by the bot: ${{ reason }}`)
    : pause.by === "system"
      ? resolve(msg`Paused by the system: ${{ reason }}`)
      : resolve(msg`Paused by a person: ${{ reason }}`);
}

const usd = (amount: number) => `$${amount.toFixed(2)}`;

/** Today's estimated spend, against its budget when there is one. */
export function spendText(spent: number, budget: number | null, resolve: M = mSource): string {
  const amount = usd(spent);
  return budget === null
    ? resolve(msg`${{ amount }} today`)
    : resolve(msg`${{ amount }} of ${{ budget: usd(budget) }} today`);
}
