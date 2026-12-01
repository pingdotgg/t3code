import {
  SlackChannelId,
  SlackError,
  SlackListTab,
  SlackTs,
  slackConversationKey,
  type EnvironmentId,
  type SlackConversationRef,
  type SlackRow,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export type SlackPageTab = "activity" | SlackListTab;

export interface SlackPageSearch {
  readonly tab?: SlackPageTab | undefined;
  readonly q?: string | undefined;
  readonly channel?: SlackChannelId | undefined;
  readonly thread?: SlackTs | undefined;
}

export const SLACK_SEARCH_QUERY_MAX_CHARS = 500;

const isListTab = Schema.is(SlackListTab);
const isChannelId = Schema.is(SlackChannelId);
const isSlackTs = Schema.is(SlackTs);
const isSlackError = Schema.is(SlackError);

// Own keys with undefined values replace raw parameters in the router's search merge.
export function slackPageSearchFromUrl(raw: Record<string, unknown>): SlackPageSearch {
  const { tab, q, channel, thread } = raw;
  const channelId = isChannelId(channel) ? channel : undefined;
  const threadTs = typeof thread === "number" ? String(thread) : thread;

  return {
    tab: tab === "activity" || isListTab(tab) ? tab : undefined,
    q:
      typeof q === "string" || typeof q === "number"
        ? (slackSearchQuery(String(q)) ?? undefined)
        : undefined,
    channel: channelId,
    thread: channelId !== undefined && isSlackTs(threadTs) ? threadTs : undefined,
  };
}

export function slackPageConversation(search: SlackPageSearch): SlackConversationRef | null {
  const { channel: channelId, thread: threadTs } = search;
  if (channelId === undefined) return null;
  return threadTs === undefined ? { channelId } : { channelId, threadTs };
}

export function slackSearchQuery(input: string): string | null {
  return input.trim().slice(0, SLACK_SEARCH_QUERY_MAX_CHARS).trim() || null;
}

export function slackPageListTab(
  tab: SlackPageTab,
  query: string | undefined,
): SlackListTab | null {
  return tab === "activity" || query !== undefined ? null : tab;
}

export function slackUnreadRowCount(rows: ReadonlyArray<SlackRow>): number {
  return rows.reduce((count, row) => count + Number(row.unread), 0);
}

export function slackKnownUnread(
  known: Readonly<Partial<Record<SlackListTab, number>>>,
  tab: SlackListTab,
  rows: ReadonlyArray<SlackRow>,
): Readonly<Partial<Record<SlackListTab, number>>> {
  const count = slackUnreadRowCount(rows);
  return known[tab] === count ? known : { ...known, [tab]: count };
}

/** Keys of the open conversation's rows that are unread now, so they stay under New once seen. */
export function slackHeldFreshKeys(
  rows: ReadonlyArray<SlackRow>,
  conversationKey: string | null,
): ReadonlySet<string> {
  if (conversationKey === null) return new Set();
  return new Set(
    rows
      .filter((row) => row.unread && slackConversationKey(row.ref) === conversationKey)
      .map((row) => row.key),
  );
}

export interface SlackHeldRows {
  readonly conversationKey: string | null;
  readonly rowKeys: ReadonlySet<string>;
}

/** Adds the selected conversation's newly arrived unread rows, and starts over when the selection changes. */
export function slackHoldFreshRows(
  held: SlackHeldRows,
  rows: ReadonlyArray<SlackRow>,
  conversationKey: string | null,
): SlackHeldRows {
  const fresh = slackHeldFreshKeys(rows, conversationKey);
  if (held.conversationKey !== conversationKey) return { conversationKey, rowKeys: fresh };
  if ([...fresh].every((key) => held.rowKeys.has(key))) return held;
  return { conversationKey, rowKeys: new Set([...held.rowKeys, ...fresh]) };
}

export function groupSlackActivityRows(
  rows: ReadonlyArray<SlackRow>,
  heldFreshKeys: ReadonlySet<string>,
): { readonly fresh: ReadonlyArray<SlackRow>; readonly earlier: ReadonlyArray<SlackRow> } {
  const isFresh = (row: SlackRow) => row.unread || heldFreshKeys.has(row.key);
  return {
    fresh: rows.filter(isFresh),
    earlier: rows.filter((row) => !isFresh(row)),
  };
}

export function groupSlackSearchRows(
  rows: ReadonlyArray<SlackRow>,
  now: Date,
): { readonly recent: ReadonlyArray<SlackRow>; readonly older: ReadonlyArray<SlackRow> } {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const boundarySeconds = yesterday.setHours(0, 0, 0, 0) / 1000;
  const recent: SlackRow[] = [];
  const older: SlackRow[] = [];
  for (const row of rows) {
    const group = Number.parseInt(row.ts, 10) >= boundarySeconds ? recent : older;
    group.push(row);
  }
  return { recent, older };
}

export function slackRateLimit(
  failure: unknown,
): { readonly retryAfterSeconds: number | undefined } | null {
  return isSlackError(failure) && failure.reason === "rate-limited"
    ? { retryAfterSeconds: failure.retryAfterSeconds }
    : null;
}

/**
 * An environment seen with a gateway keeps the choice while it is disconnected, so its URL state
 * and account are not handed to another environment. `undefined` is an older server, or one not
 * connected yet in this session: it never beats a `true` and resolves to the connected fallback.
 */
export function slackEnvironmentChoice(
  primary: EnvironmentId | null,
  known: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
    readonly slackGateway: boolean | undefined;
  }>,
): { readonly environmentId: EnvironmentId | null; readonly unavailable: boolean } {
  const hasGateway = known.filter((entry) => entry.slackGateway === true);
  const chosen =
    primary !== null && hasGateway.some((entry) => entry.environmentId === primary)
      ? primary
      : (hasGateway[0]?.environmentId ??
        primary ??
        known.find((entry) => entry.connected)?.environmentId ??
        null);
  return {
    environmentId: chosen,
    unavailable: hasGateway.some((entry) => entry.environmentId === chosen && !entry.connected),
  };
}

export function slackSettingsLink(environmentId: EnvironmentId) {
  return {
    to: "/settings/source-control" as const,
    hash: "slack",
    search: { machine: environmentId },
  };
}
