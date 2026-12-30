import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Bot } from "@t3tools/contracts/bots";
import type {
  PersonalSlackResult,
  PersonalSlackStatus,
  TeamRelayStatus,
} from "@t3tools/contracts/teamRelay";

export const PERSONAL_SLACK_REQUIRED_SCOPES = [
  "im:read",
  "im:history",
  "mpim:read",
  "mpim:history",
  "channels:read",
  "channels:history",
  "groups:read",
  "groups:history",
  "search:read",
  "chat:write",
  "users:read",
] as const;

export type PersonalSlackPrompt =
  | { readonly kind: "hidden" }
  | { readonly kind: "connect"; readonly environmentId: EnvironmentId }
  | { readonly kind: "reconnect"; readonly environmentId: EnvironmentId };

const HIDDEN_PROMPT: PersonalSlackPrompt = { kind: "hidden" };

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
  if (!scopes) return false;
  return PERSONAL_SLACK_REQUIRED_SCOPES.some((scope) => !scopes.includes(scope));
}

export function isPersonalSlackRelayReady(relayStatus: TeamRelayStatus | null): boolean {
  return (
    relayStatus?.state === "connected" &&
    relayStatus.truSphereBinding?.state === "bound" &&
    Boolean(relayStatus.identity?.personId.trim()) &&
    Boolean(relayStatus.identity?.email.trim())
  );
}

/**
 * Decides whether to prompt the user to connect or reconnect personal Slack.
 * Stays quiet until Ping/TruSphere is bound and TruSphere reports a reachable status, so users
 * without the Slack connector enabled never see a nag card.
 */
export function personalSlackPrompt(input: {
  readonly environmentId: EnvironmentId | null;
  readonly allowed: boolean;
  readonly relayStatus: TeamRelayStatus | null;
  readonly slackStatus: PersonalSlackStatus | null;
}): PersonalSlackPrompt {
  if (!input.environmentId || !input.allowed) return HIDDEN_PROMPT;
  if (!isPersonalSlackRelayReady(input.relayStatus)) return HIDDEN_PROMPT;
  if (input.slackStatus === null) return HIDDEN_PROMPT;
  if (!input.slackStatus.connected) {
    return { kind: "connect", environmentId: input.environmentId };
  }
  if (needsPersonalSlackScopeReconnect(input.slackStatus)) {
    return { kind: "reconnect", environmentId: input.environmentId };
  }
  return HIDDEN_PROMPT;
}

export interface PersonalSlackDismissalStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly get: () => boolean;
  readonly dismiss: () => void;
  readonly clear: () => void;
}

interface SessionKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PROMPT_DISMISSED_KEY = "trucode:personal-slack-prompt-dismissed:v1";

/**
 * Session-scoped dismissal for the Connect Slack prompt. Uses sessionStorage when provided
 * (web/desktop) and falls back to in-memory per-launch state (mobile).
 */
export function createPersonalSlackPromptDismissal(
  storage?: () => SessionKeyValueStorage | null,
): PersonalSlackDismissalStore {
  let memoryDismissed = false;
  const listeners = new Set<() => void>();

  const read = (): boolean => {
    try {
      const store = storage?.();
      if (store) return store.getItem(PROMPT_DISMISSED_KEY) === "1";
    } catch {
      // Storage unavailable; fall back to in-memory dismissal.
    }
    return memoryDismissed;
  };

  const write = (dismissed: boolean) => {
    memoryDismissed = dismissed;
    try {
      const store = storage?.();
      if (store) {
        if (dismissed) store.setItem(PROMPT_DISMISSED_KEY, "1");
        else store.removeItem(PROMPT_DISMISSED_KEY);
      }
    } catch {
      // Storage unavailable; in-memory state still tracks this session.
    }
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: read,
    dismiss: () => write(true),
    clear: () => {
      if (read()) write(false);
    },
  };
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
