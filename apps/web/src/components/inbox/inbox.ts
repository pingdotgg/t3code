import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { InboxEntry, InboxListResult } from "@t3tools/contracts/inbox";
import * as Schema from "effect/Schema";

const InboxGroupSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  notify: Schema.Boolean,
  count: Schema.Boolean,
});
export type InboxGroup = typeof InboxGroupSchema.Type;
const Condition = Schema.Struct({
  kind: Schema.Literals(["org", "repo", "type", "state", "review", "author", "ping", "newPing"]),
  values: Schema.Array(Schema.String),
});
export type InboxCondition = typeof Condition.Type;
export type InboxConditionKind = InboxCondition["kind"];
const Rule = Schema.Struct({
  id: Schema.String,
  groupId: Schema.String,
  conditions: Schema.Array(Condition),
});
export type InboxRule = typeof Rule.Type;
export const InboxSettingsSchema = Schema.Struct({
  groups: Schema.Array(InboxGroupSchema).check(Schema.isMinLength(1)),
  rules: Schema.Array(Rule),
  fallbackGroupId: Schema.String,
  ownPullRequests: Schema.Boolean,
  ownIssues: Schema.Boolean,
  backgroundSync: Schema.Boolean,
  savePreviews: Schema.optional(Schema.Boolean),
});
export type InboxSettings = typeof InboxSettingsSchema.Type;

const Ping = Schema.Literals(["mention", "reviewRequest"]);
type Ping = typeof Ping.Type;
const PriorState = Schema.Struct({
  doneAt: Schema.optional(Schema.String),
  doneHead: Schema.optional(Schema.String),
  edits: Schema.optional(Schema.Array(Schema.Number)),
  laterAt: Schema.optional(Schema.String),
  pings: Schema.Array(Ping),
  unhandled: Schema.optional(Schema.Array(Ping)),
});
const ItemState = Schema.Struct({
  ...PriorState.fields,
  previous: Schema.optional(PriorState),
  server: Schema.optional(Schema.String),
});
export const InboxHistory = Schema.Record(Schema.String, ItemState);
export type InboxHistory = typeof InboxHistory.Type;

export interface InboxItem extends Omit<InboxEntry, "projectId" | "doneAt"> {
  readonly id: string;
  readonly accountId: string;
  readonly viewer: string;
  readonly doneAt: string | undefined;
  readonly doneHead: string | undefined;
  readonly edits: readonly number[] | undefined;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly host: string;
  readonly later: boolean;
  readonly pings: readonly Ping[];
  readonly newPings: readonly Ping[];
  /** A team mention notification names no team, so this stays true even when `mentionedTeams` is unknown. */
  readonly teamMention: boolean;
}

/**
 * A ping condition value is `<target>:<kind>` where target is `anyTeam` or `org/team`. A bare
 * kind (`mention`, `reviewRequest`) is the original format and means the viewer personally.
 */
export function parsePingValue(value: string) {
  const split = value.lastIndexOf(":");
  const kind = split === -1 ? value : value.slice(split + 1);
  if (kind !== "mention" && kind !== "reviewRequest") return null;
  return { target: split === -1 ? "me" : value.slice(0, split), kind } as const;
}

/** Specific teams that saved ping conditions ask about; the server only searches these. */
export function mentionedTeamTargets(settings: InboxSettings) {
  const teams = new Set<string>();
  for (const rule of settings.rules) {
    for (const condition of rule.conditions) {
      if (condition.kind !== "ping" && condition.kind !== "newPing") continue;
      for (const value of condition.values) {
        const ping = parsePingValue(value);
        if (ping?.kind === "mention" && ping.target !== "me" && ping.target !== "anyTeam") {
          teams.add(ping.target.toLowerCase());
        }
      }
    }
  }
  return [...teams].sort().slice(0, 20);
}

function matchesPing(item: InboxItem, fresh: boolean, values: readonly string[]) {
  const pings = fresh ? item.newPings : item.pings;
  return values.some((value) => {
    const ping = parsePingValue(value);
    if (!ping) return false;
    const { target, kind } = ping;
    if (target === "me") {
      // GitHub reports one reason, so a team mention without a direct @mention is not the viewer's.
      return pings.includes(kind) && !(kind === "mention" && item.teamMention && !item.mentionedAt);
    }
    // Team data is only about the item's current state, so "new" also needs a fresh ping of this kind.
    if (fresh && !item.newPings.includes(kind)) return false;
    const named = (kind === "mention" ? item.mentionedTeams : item.reviewRequestedTeams) ?? [];
    if (target === "anyTeam") {
      return kind === "mention" ? item.teamMention || named.length > 0 : named.length > 0;
    }
    return named.some((team) => team.toLowerCase() === target.toLowerCase());
  });
}

function matchesCondition(item: InboxItem, condition: InboxCondition) {
  const { kind, values } = condition;
  if (kind === "ping" || kind === "newPing") {
    return matchesPing(item, kind === "newPing", values);
  }
  if (kind === "state" || kind === "review") {
    const actual = kind === "state" ? item.state : item.reviewDecision;
    return actual !== undefined && values.includes(actual);
  }
  if (kind === "type") {
    // A saved "notification" keeps meaning every notification that is not a pull request or issue.
    const subject = item.subjectType?.toLowerCase();
    return values.some((value) => {
      const wanted = value.trim().toLowerCase();
      return wanted === item.type.toLowerCase() || (subject !== undefined && wanted === subject);
    });
  }
  const text =
    kind === "org" ? item.repository.split("/")[0] : kind === "repo" ? item.repository : item[kind];
  return !!text && values.some((value) => value.trim().toLowerCase() === text.toLowerCase());
}

export function groupInboxItems(settings: InboxSettings, items: readonly InboxItem[]) {
  const groups = settings.groups.map((group) => ({ group, items: [] as InboxItem[] }));
  const byId = new Map(groups.map((section) => [section.group.id, section]));
  const fallback = byId.get(settings.fallbackGroupId) ?? groups[0];
  for (const item of items) {
    const rule = settings.rules.find(
      ({ conditions, groupId }) =>
        byId.has(groupId) &&
        conditions.length > 0 &&
        conditions.every((condition) => matchesCondition(item, condition)),
    );
    const target = rule ? byId.get(rule.groupId) : fallback;
    target?.items.push(item);
  }
  let count = 0;
  const counts = new Map<string, number>();
  for (const section of groups) {
    section.items.sort(
      (a, b) =>
        Number(a.later) - Number(b.later) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    counts.set(section.group.id, section.items.length);
    if (section.group.count) count += section.items.length;
  }
  return { groups, count, counts };
}

function notificationPings(reason: string | null): readonly Ping[] {
  if (reason === "mention" || reason === "team_mention") return ["mention"];
  if (reason === "review_requested") return ["reviewRequest"];
  return [];
}

export function inboxItemId(
  accountId: string,
  repository: string,
  number: number,
  threadId: string | null,
) {
  return JSON.stringify(
    number === 0
      ? [accountId, "notification", threadId]
      : [accountId, repository.toLowerCase(), number],
  );
}

export function undoInboxDone(history: InboxHistory, id: string, updatedAt: string): InboxHistory {
  const state = history[id];
  if (!state?.previous || state.doneAt !== updatedAt) return history;
  return { ...history, [id]: state.previous };
}

function union(
  key: "mentionedTeams" | "reviewRequestedTeams",
  current: InboxItem | undefined,
  entry: InboxEntry,
) {
  const all = [...new Set([...(current?.[key] ?? []), ...(entry[key] ?? [])])];
  return all.length > 0 ? { [key]: all } : {};
}

export function inboxItems(
  pages: ReadonlyArray<readonly [EnvironmentId, InboxListResult]>,
  history: InboxHistory,
) {
  const items = new Map<string, InboxItem>();
  for (const [environmentId, { accountId, viewer, projectId, entries }] of pages) {
    for (const entry of entries) {
      // A GitHub account can be connected to more than one T3 environment.
      const id = inboxItemId(accountId, entry.repository, entry.number, entry.threadId);
      const state = history[id];
      // A matching row reappears after Discard on another client. The server suppresses all pending and completed versions.
      const local =
        state?.server === environmentId && state.previous && state.doneAt !== entry.doneAt
          ? state.previous
          : state;
      const previous =
        entry.doneAt && (!local?.doneAt || Date.parse(entry.doneAt) > Date.parse(local.doneAt))
          ? { doneAt: entry.doneAt, pings: local?.pings ?? [] }
          : local;
      if (previous?.doneAt && Date.parse(previous.doneAt) >= Date.parse(entry.updatedAt)) continue;
      const current = items.get(id);
      const newer = !current || Date.parse(entry.updatedAt) > Date.parse(current.updatedAt);
      // Prefer the notification for Done, but use the newest timestamp from either source.
      const updatedAt = newer ? entry.updatedAt : current.updatedAt;
      const preferEntry =
        !current ||
        (entry.threadId && !current.threadId) ||
        (!!entry.threadId === !!current.threadId && newer);
      const source = preferEntry
        ? { ...entry, environmentId, projectId: entry.projectId ?? projectId }
        : current;
      const since = previous?.doneAt ? Date.parse(previous.doneAt) : 0;
      const known: Ping[] = [];
      const recent: Ping[] = [];
      const observe = (kind: Ping, at: string | undefined) => {
        if (at) known.push(kind);
        if (at ? Date.parse(at) > since : notificationPings(entry.reason).includes(kind))
          recent.push(kind);
      };
      observe("mention", entry.mentionedAt);
      observe("reviewRequest", entry.reviewRequestedAt);
      const newPings = [
        ...new Set([...(current?.newPings ?? previous?.unhandled ?? []), ...recent]),
      ];
      items.set(id, {
        ...source,
        id,
        accountId,
        viewer,
        doneAt: previous?.doneAt,
        doneHead: previous?.doneHead,
        edits: previous?.edits,
        updatedAt,
        host: "github.com",
        author: source.author ?? entry.author ?? current?.author ?? null,
        later: previous?.laterAt === updatedAt,
        pings: [...new Set([...(current?.pings ?? previous?.pings ?? []), ...known, ...newPings])],
        newPings,
        teamMention: current?.teamMention === true || entry.reason === "team_mention",
        ...union("mentionedTeams", current, entry),
        ...union("reviewRequestedTeams", current, entry),
      });
    }
  }
  return [...items.values()];
}

// GitHub exposes a single reason. Keep observed pings through later comments until Done.
export function rememberInboxPings(
  history: InboxHistory,
  items: readonly InboxItem[],
): InboxHistory {
  const changed = items.filter((item) =>
    item.newPings.some((ping) => !history[item.id]?.unhandled?.includes(ping)),
  );
  if (!changed.length) return history;
  const next = { ...history };
  for (const item of changed) {
    const state = next[item.id];
    if (state?.doneAt && Date.parse(state.doneAt) >= Date.parse(item.updatedAt)) continue;
    delete next[item.id];
    next[item.id] = { ...state, pings: item.pings, unhandled: item.newPings };
  }
  return Object.fromEntries(Object.entries(next).slice(-5000));
}

export function updateInboxHistory(
  history: InboxHistory,
  item: InboxItem,
  action: "done" | "later",
  server?: string,
): InboxHistory {
  const state = history[item.id];
  const next = { ...history };
  delete next[item.id];
  next[item.id] =
    action === "done"
      ? {
          server,
          doneAt: item.updatedAt,
          doneHead: item.headOid,
          pings: item.pings,
          previous: {
            doneAt: item.doneAt,
            doneHead: item.doneHead,
            edits: item.edits,
            laterAt: state?.laterAt,
            pings: item.pings,
            unhandled: item.newPings,
          },
        }
      : { ...state, pings: item.pings, laterAt: item.later ? undefined : item.updatedAt };
  return Object.fromEntries(Object.entries(next).slice(-5000));
}

// Retain only edit fingerprints, never repository contents. Evict old comparisons
// independently of Done history, which also prevents older notifications resurfacing.
export function rememberInboxEdits(
  history: InboxHistory,
  item: InboxItem,
  edits: readonly number[],
) {
  const current = history[item.id];
  if (current?.doneAt !== item.updatedAt || current.doneHead !== item.headOid) return history;
  const next = { ...history, [item.id]: { ...current, edits } };
  let remaining = 16_384;
  for (const key of Object.keys(next).reverse()) {
    const state = next[key];
    if (state?.previous?.edits) {
      remaining -= state.previous.edits.length;
      if (remaining < 0)
        next[key] = { ...state, previous: { ...state.previous, edits: undefined } };
    }
    if (!state?.edits) continue;
    remaining -= state.edits.length;
    if (remaining < 0) next[key] = { ...next[key]!, edits: undefined };
  }
  return next;
}
