// oxlint-disable effecttsgo/global-date -- Search days follow the viewer's local calendar, including DST.
import type {
  TeamRelayChatOverview,
  TeamRelayChatSearchInput,
} from "@t3tools/contracts/teamRelayChat";
import { messagingSections } from "./teamRelayMessaging.ts";
import { sharedThreadRows } from "./teamRelaySharedThreads.ts";

export interface PingChoice {
  id: string;
  name: string;
}
export type PingFilter = "from" | "in" | "on" | "after" | "before" | "has" | "is";
type Has = NonNullable<TeamRelayChatSearchInput["has"]>[number];
const hasChoices: readonly Has[] = ["file", "link", "reaction"];

export function pingConversations(overview: TeamRelayChatOverview) {
  return [
    ...messagingSections(overview)
      .flatMap((s) => s.rows)
      .filter((r) => r.joined || r.kind === "public"),
    ...sharedThreadRows(overview).map((row) => ({ ...row, kind: "t3_thread" as const })),
  ].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

/** A one-to-one DM already jumps to that person. Keep group and confidential DMs separate. */
export function pingSwitcherPeople(overview: TeamRelayChatOverview) {
  const direct = new Set(
    overview.channels.flatMap((channel) =>
      channel.member && !channel.archived && channel.kind === "dm" && channel.members.length === 2
        ? channel.members
        : [],
    ),
  );
  return overview.people.filter(
    (person) => !person.sameAs && person.pubkey !== overview.me && !direct.has(person.pubkey),
  );
}

export function pingSearchChoices(overview: TeamRelayChatOverview) {
  return {
    from: overview.people
      .filter((p) => !p.sameAs)
      .map((p) => ({ id: p.pubkey, name: p.displayName })),
    in: pingConversations(overview).flatMap((r) =>
      r.key.startsWith("g:") && r.kind !== "t3_thread"
        ? [{ id: r.key.slice(2), name: r.title }]
        : [],
    ),
  };
}
export type PingChoices = ReturnType<typeof pingSearchChoices>;

const lower = (value: string) => value.toLowerCase();
function resolve(choices: readonly PingChoice[], value: string) {
  const exact = choices.filter((c) => lower(c.name) === lower(value));
  if (exact.length === 1) return exact[0];
  const byId = choices.find((c) => c.id === value);
  const suffix = /^(.*) · ([a-z0-9]+)$/iu.exec(value);
  if (suffix) {
    const named = choices.filter(
      (c) => lower(c.name) === lower(suffix[1]!) && c.id.startsWith(suffix[2]!),
    );
    if (named.length === 1) return named[0];
  }
  if (byId) return byId;
  const first = choices.filter((c) => lower(c.name.split(/\s+/u)[0]!) === lower(value));
  return first.length === 1 ? first[0] : undefined;
}
export function pingChoiceLabels(choices: readonly PingChoice[]) {
  const byName = new Map<string, PingChoice[]>();
  for (const c of choices) {
    const key = lower(c.name);
    const list = byName.get(key) ?? [];
    list.push(c);
    byName.set(key, list);
  }
  const labels = new Map<string, string>();
  for (const group of byName.values()) {
    for (const c of group) {
      let size = 8;
      while (
        size < c.id.length &&
        group.some((other) => other.id !== c.id && other.id.startsWith(c.id.slice(0, size)))
      )
        size++;
      labels.set(c.id, group.length === 1 ? c.name : c.name + " · " + c.id.slice(0, size));
    }
  }
  return labels;
}

export function pingChoiceToken(
  key: "from" | "in",
  choices: readonly PingChoice[],
  choice: PingChoice,
) {
  const value = choice.name.includes('"')
    ? choice.id
    : (pingChoiceLabels(choices).get(choice.id) ?? choice.id);
  return key + ":" + (key === "from" ? "@" : "#") + (/\s/u.test(value) ? '"' + value + '"' : value);
}

function day(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const date = new Date(value + "T00:00:00");
  const start = date.getTime() / 1000;
  if (!Number.isFinite(start) || start < 0 || date.getDate() !== Number(value.slice(-2)))
    return null;
  return {
    start,
    end: new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime() / 1000 - 1,
  };
}

interface Chip {
  key: PingFilter;
  value: string;
  raw: string;
  start: number;
  valid: boolean;
}
export function parsePingSearch(text: string, choices: PingChoices) {
  const chips: Chip[] = [];
  const has = new Set<Has>();
  const authors = new Set<string>();
  const groupIds = new Set<string>();
  let since = 0,
    until = Infinity,
    thread = false;
  const query = text
    .replace(
      /(?<!\S)"[^"]*"|(?<!\S)(from|in|before|after|on|has|is):([@#]?(?:"[^"]*"?|[^\s]*))/giu,
      (raw: string, keyword: string | undefined, token: string, start: number) => {
        if (!keyword || !token) return raw;
        const key = lower(keyword) as PingFilter;
        let value = token.replace(/^[@#]/u, "").replace(/^"|"$/gu, "");
        let valid = true;
        if (key === "from" || key === "in") {
          const match = resolve(choices[key], value);
          if (!match && key === "in" && !token.startsWith("#") && !token.includes('"')) return raw;
          if (!match || (token.includes('"') && !token.endsWith('"'))) valid = false;
          else {
            value = match.id;
            (key === "from" ? authors : groupIds).add(value);
          }
        } else if (key === "has") {
          const type = hasChoices.find((t) => t === lower(value));
          if (type) {
            has.add(type);
            value = type;
          } else valid = false;
        } else if (key === "is") {
          valid = lower(value) === "thread";
          if (valid) thread = true;
        } else {
          const range = day(value);
          if (!range) valid = false;
          else if (key === "on") {
            since = Math.max(since, range.start);
            until = Math.min(until, range.end);
          } else if (key === "after") since = Math.max(since, range.end + 1);
          else until = Math.min(until, range.start - 1);
        }
        chips.push({ key, value, raw, start, valid });
        return "";
      },
    )
    .trim()
    .replace(/\s+/gu, " ");
  const invalid = chips.some((c) => !c.valid) || since > until || query.length > 256;
  const input: TeamRelayChatSearchInput | null =
    invalid || (!query && !chips.length)
      ? null
      : {
          query,
          advanced: true,
          limit: has.size || thread ? 200 : 50,
          ...(authors.size ? { authors: [...authors] } : {}),
          ...(groupIds.size ? { groupIds: [...groupIds] } : {}),
          ...(since ? { since } : {}),
          ...(Number.isFinite(until) ? { until } : {}),
          ...(has.size ? { has: [...has] } : {}),
          ...(thread ? { thread } : {}),
        };
  return { query, input, invalid, chips };
}

export function replacePingChips(text: string, chips: readonly Chip[], token = "") {
  let next = text;
  for (const chip of [...chips].reverse())
    next = next.slice(0, chip.start) + next.slice(chip.start + chip.raw.length);
  return [next.trim(), token].filter(Boolean).join(" ") + (token ? " " : "");
}

export function pingSuggestions(
  text: string,
  choices: PingChoices,
  chips: readonly Chip[],
  today: string,
) {
  const last = chips.at(-1);
  const chip = last && last.start + last.raw.length === text.length ? last : null;
  const fragment = chip?.raw ?? text.match(/\S+$/u)?.[0];
  if (!fragment) return [];
  const prefix = text.slice(0, -fragment.length);
  const key = chip?.key;
  const partial = lower(
    fragment
      .slice(fragment.indexOf(":") + 1)
      .replace(/^[@#]/u, "")
      .replaceAll('"', ""),
  );
  if (key === "from" || key === "in") {
    return choices[key]
      .filter((c) => lower(c.name).includes(partial))
      .slice(0, 6)
      .map((c) => {
        const token = pingChoiceToken(key, choices[key], c);
        return {
          label: token.includes(c.id) ? c.name + " · " + c.id.slice(0, 8) : token,
          text: prefix + token + " ",
        };
      });
  }
  const tokens = [
    "from:@",
    "in:#",
    ...hasChoices.map((c) => "has:" + c),
    "is:thread",
    ...["on", "before", "after"].map((k) => k + ":" + today),
  ];
  return tokens
    .filter((t) => t.startsWith(lower(fragment)) && t !== fragment)
    .map((label) => ({ label, text: prefix + label + (/[@#]$/u.test(label) ? "" : " ") }));
}

// One insertion, deletion, substitution or adjacent transposition in a word prefix.
function near(word: string, query: string) {
  let i = 0;
  while (i < query.length && word[i] === query[i]) i++;
  if (i === query.length) return true;
  const tail = query.slice(i + 1);
  return (
    word.startsWith(tail, i + 1) ||
    word.startsWith(tail, i) ||
    word.startsWith(query.slice(i), i + 1) ||
    (word[i] === query[i + 1] &&
      word[i + 1] === query[i] &&
      word.startsWith(query.slice(i + 2), i + 2))
  );
}

export function rankPingTargets<T extends { key: string; title: string }>(
  items: readonly T[],
  text: string,
  recent: readonly string[],
) {
  const query = lower(text.trim().replace(/^[@#]/u, ""));
  const terms = query.split(/[\s._-]+/u).filter(Boolean);
  return items
    .flatMap((item) => {
      const title = lower(item.title);
      const words = title.split(/[\s._-]+/u);
      const rank =
        title === query
          ? 0
          : title.startsWith(query)
            ? 1
            : title.includes(query)
              ? 2
              : terms.length > 0 &&
                  terms.every((term) =>
                    words.some((word) =>
                      term.length >= 3 ? near(word, term) : word.startsWith(term),
                    ),
                  )
                ? 3
                : 4;
      const index = recent.indexOf(item.key);
      return rank === 4 ? [] : [{ item, rank, index: index < 0 ? recent.length : index }];
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((r) => r.item);
}
