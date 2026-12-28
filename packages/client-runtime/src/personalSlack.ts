import type { Bot } from "@t3tools/contracts/bots";
import type { PersonalSlackResult, PersonalSlackStatus } from "@t3tools/contracts/teamRelay";

const PERSONAL_SLACK_REQUIRED_READ_SCOPES = [
  "im:read",
  "im:history",
  "mpim:read",
  "mpim:history",
  "channels:read",
  "channels:history",
  "groups:read",
  "groups:history",
] as const;

export function parseSafePersonalSlackAuthorizeUrl(raw: string): string | null {
  const url = URL.parse(raw);
  if (url?.protocol !== "https:" || url.username || url.password) return null;
  return url.href;
}

export function isPersonalSlackStatus(result: PersonalSlackResult): result is PersonalSlackStatus {
  return "connected" in result;
}

export function isPersonalSlackAuthorizeResult(
  result: PersonalSlackResult,
): result is { readonly authorizeUrl: string } {
  return "authorizeUrl" in result;
}

export function hasPersonalSlackSearchScope(status: PersonalSlackStatus | null): boolean {
  return status?.connected === true && (status.scopes?.includes("search:read") ?? false);
}

export function hasPersonalSlackSendScope(status: PersonalSlackStatus | null): boolean {
  return status?.connected === true && (status.scopes?.includes("chat:write") ?? false);
}

export function needsPersonalSlackScopeReconnect(status: PersonalSlackStatus | null): boolean {
  if (!status?.connected) return false;
  const scopes = status.scopes;
  if (!scopes || scopes.length === 0) return false;
  return PERSONAL_SLACK_REQUIRED_READ_SCOPES.some((scope) => !scopes.includes(scope));
}

export function isPersonalSlackRoutineEnabled(
  status: PersonalSlackStatus | null,
  botId: string,
): boolean {
  return status?.connected === true && (status.routineBotIds?.includes(botId) ?? false);
}

export function withPersonalSlackRoutineBotIds(
  status: PersonalSlackStatus | null,
  routineBotIds: ReadonlyArray<string>,
): PersonalSlackStatus | null {
  return status === null ? null : { ...status, routineBotIds: [...routineBotIds] };
}

/** Only the owner's own personal bots can ever get a routine Slack switch. */
export function eligiblePersonalSlackBots(bots: ReadonlyArray<Bot>): ReadonlyArray<Bot> {
  return bots
    .filter((bot) => bot.kind === "personal")
    .sort((left, right) => left.name.localeCompare(right.name));
}
