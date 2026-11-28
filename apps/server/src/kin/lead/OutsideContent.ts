import type { KinAgentId, KinOrgId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { sensitiveShown, turnSensitive } from "../work/sensitiveReads.ts";
import { LEAD_T3_TOOLS } from "./t3Tools.ts";
import { SALES_OUTSIDE_TOOLS } from "../sales/policies.ts";
import { ownerLevelSql } from "../people/KinAccess.ts";
import { ownTypedSql } from "../chat/keySent.ts";

type Turn = {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly wakeupId: string;
};
type Condition = (
  turn: Turn,
  args: unknown,
) => Effect.Effect<boolean, SqlError, SqlClient.SqlClient>;

/**
 * What a tool may do once its turn has read outside text (a connection's result, or an event an
 * outside-read turn made). Built like `SHARED_TOOLS`: the gate refuses any tool
 * without a line. Conditions read stored rows; arguments only name the subject.
 */
export type OutsideToolPolicy = "allowed" | "refused" | Condition;

/** The one line a tool refused after outside text answers with. */
export const OUTSIDE_REFUSAL =
  "This turn read text from a connected service, so it can't do this now. Offer it to the owner with kin_ask instead; their tap starts it in a fresh turn. Next time, start the work before you read it.";

/** What every tool but reading and answering here gets, once a shared turn read a repo. */
export const REPO_READ_REFUSAL = (name: string | undefined) =>
  name === undefined
    ? "This turn read a repo for this chat, so it can only answer here: do that. Anything else waits for the next message."
    : `This turn read a repo for ${name}, so it can only answer ${name} here: do that. Anything else waits for ${name}'s next message.`;

const field = (args: unknown, name: string) =>
  Predicate.hasProperty(args, name) ? args[name] : undefined;

/** A recipe's file is made by Kin in the call; a file the agent made, or a recipe it writes, is not. */
const recipeOnly: Condition = (_turn, args) =>
  Effect.succeed(
    typeof field(args, "recipe") === "string" && field(args, "writeRecipe") === undefined,
  );

const notAfterCodingAgent: Condition = (turn) =>
  Effect.map(followsCodingAgent(turn), (follows) => !follows);

const laterWords =
  /\b(?:every\s+(?:day|weekday|weekend|morning|afternoon|evening|night|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?|(?:once|twice)\s+(?:a|per)\s+(?:day|week|month)|daily|weekly|monthly|yearly|nightly|tomorrow|later\s+today|next\s+(?:week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/iu;
const atTime = /\s+at\s+(?:\d{1,2}(?::\d{2})?(?:\s*[ap]m)?|noon|midnight)$/iu;

const askWords =
  /^(?:(?:can|could|would|will) you\s+|i (?:want|need) you to\s+)?(?:please\s+)?(?:schedule|set up|add|run|check|look|send|tell|remind|make|review|watch|report|summari[sz]e|follow up)\b/iu;

// Clear timing in the person's own directive; anything ambiguous goes to the existing ask.
const asksForLater = (body: string) => {
  const words = body
    .split(/^\s*(?:[- ]*forwarded message\b|begin forwarded message\b|from:\s.+$)/imu)[0]!
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, "")
    .replace(/^\s*>.*$/gmu, "")
    .replace(/"[^"]*"|“[^”]*”|«[^»]*»|‘[^’]*’|(?<!\p{L})'[^']*'/gu, "");
  return words.split(/[\n.!?;]+/u).some((sentence) => {
    const clause = sentence
      .trim()
      .split(/\b(?:and|then)\b|:(?!\d)/iu)[0]!
      .trim();
    if (
      /\b(?:no|not|never|without|whether|if|what|why|how|said|says|asked|asks)\b|n['’]t\b/iu.test(
        clause,
      )
    )
      return false;
    const withoutTime = clause.replace(atTime, "").trimEnd();
    if (askWords.test(clause)) {
      const timing = laterWords.exec(withoutTime);
      return (
        (timing !== null && timing.index + timing[0].length === withoutTime.length) ||
        (/\b(?:schedule|set up|add)\b/iu.test(clause) && laterWords.test(clause)) ||
        withoutTime !== clause
      );
    }
    const comma = clause.indexOf(",");
    return (
      comma > 0 &&
      (laterWords.test(clause.slice(0, comma)) || atTime.test(` ${clause.slice(0, comma)}`)) &&
      askWords.test(clause.slice(comma + 1).trim())
    );
  });
};

const ownerAskedForSchedule: Condition = Effect.fn("KinOutsideContent.ownerAskedForSchedule")(
  function* (turn, args) {
    const eventId = field(args, "sourceEventId");
    if (typeof eventId !== "string") return false;
    const sql = yield* SqlClient.SqlClient;
    const [message] = yield* sql<{ body: string }>`SELECT m.body FROM kin_events e
      JOIN kin_messages m ON m.org_id = e.org_id
        AND m.chat_id = json_extract(e.json, '$.chatId')
        AND m.message_id = json_extract(e.json, '$.messageId')
      JOIN kin_people p ON p.org_id = m.org_id AND p.person_id = m.author_person_id
        AND p.removed_at IS NULL
      WHERE e.org_id = ${turn.orgId} AND e.agent_id = ${turn.agentId}
        AND e.wakeup_id = ${turn.wakeupId} AND e.event_id = ${eventId}
        AND e.tag = 'chat.message' AND e.state = 'claimed'
        AND json_extract(e.json, '$.origin') IS NULL
        AND json_extract(e.json, '$.provenance._tag') = 'human'
        AND json_extract(e.json, '$.provenance.personId') = m.author_person_id
        AND COALESCE(m.client_message_id, '') NOT LIKE 'send:private:%'
        AND ${sql.literal(ownTypedSql("m"))}
        AND ${sql.literal(ownerLevelSql("m.org_id", "m.author_person_id"))}`;
    return message !== undefined && asksForLater(message.body);
  },
);

// A reminder or start carries the read into its wake. A chase or an ask of someone else
// can reach a person at due time without going through that wake's tool gate.
const defersHere: Condition = (_turn, args) => {
  const onDue = field(args, "onDue");
  return Effect.succeed(
    field(args, "ask") === undefined &&
      (onDue === "remind" || onDue === "start" || onDue === "ask"),
  );
};

export const OUTSIDE_TOOLS = {
  kin_chat_post: "allowed",
  kin_widget_upsert: "allowed",
  kin_ask: "allowed",
  kin_ask_close: "allowed",
  // The question carries the turn's stamp, so the turn its answer wakes reads as outside.
  // A question to one person of the company, checked for what they may read; no action rides on it.
  kin_ask_person: "allowed",
  kin_react: "allowed",
  // Outside text could have it unsay what it said: it says what changed in a new message.
  message_withdraw: "refused",
  message_replace: "refused",
  kin_chart: "allowed",
  kin_visual: "allowed",
  kin_picture: "allowed",
  kin_chat_read: "allowed",
  kin_leads: "allowed",
  // Outside text could move an agent onto a costlier model.
  agent_update: "refused",
  kin_computer: "allowed",
  people_read: "allowed",
  // Outside text could rename someone or move their hours.
  people_update: "refused",
  // Only the speaker's own date (`setAway`): it holds lines to them alone, on their profile to clear.
  away_set: "allowed",
  // The event each makes carries the turn's stamp, so the turn it starts reads as outside.
  kin_hand_off: "allowed",
  // A discussion wakes every agent on its question: outside text doesn't get to set one.
  team_open: "refused",
  // A turn's words, as kin_chat_post; the turns it wakes act only inside the company.
  team_say: "allowed",
  // Carries only the person's stored message, never what the turn read.
  kin_take_private: "allowed",
  // Words to one person of the company, checked for what they may read.
  kin_relay: "allowed",
  kin_defer: defersHere,
  kin_schedule: ownerAskedForSchedule,
  kin_cancel: "allowed",
  memory_search: "allowed",
  memory_read: "allowed",
  // What it writes is the owner's alone: the outside read marks the turn sensitive.
  memory_write: "allowed",
  kin_journal: "allowed",
  kin_send: "allowed",
  kin_skip: "allowed",
  memory_label: "allowed",
  // Posts on its own only to the company's repos; anywhere else on the owner's Confirm.
  kin_github_review: "allowed",
  kin_github_comment: "allowed",
  // Reads only the diff of the pull request its review turn is for.
  kin_github_diff: "allowed",
  // Reads only; what it reads is outside text too (`readRepo` marks it). Not after a coding agent's
  // words, as kin_github_review_ask isn't: the key's ask doesn't open a repo.
  kin_github_read: notAfterCodingAgent,
  kin_github_link: "allowed",
  // Outside text could start reviews in a person's name.
  kin_github_review_ask: "refused",
  // Outside text could tell Kin to stop watching a repo.
  kin_github_watch: "refused",
  records_query: "allowed",
  record_get: "allowed",
  record_create: "allowed",
  record_update: "allowed",
  // Kin's own facts and the hold on one; nothing leaves the company.
  pulse_read: "allowed",
  pulse_handle: "allowed",
  pulse_nudge: "allowed",
  client_read: "allowed",
  touch_log: "allowed",
  record_assign: "allowed",
  record_hand_back: "allowed",
  record_comment: "allowed",
  record_link: "allowed",
  project_note: "allowed",
  doc_create: "allowed",
  doc_read: "allowed",
  doc_edit: "allowed",
  doc_rewrite: "allowed",
  doc_move: "allowed",
  doc_link: "allowed",
  docs_search: "allowed",
  doc_history: "allowed",
  doc_restore: "allowed",
  list_define: "allowed",
  // A bank's or anyone's text must not become money received; a person's tap records it.
  payment_record: "refused",
  deal_stages: "allowed",
  money_summary: "allowed",
  money_query: "allowed",
  money_in_check: "allowed",
  budget_set: "allowed",
  // Appends a sourced value for an existing number the lead keeps, without changing the definition.
  number_record: "allowed",
  numbers_read: "allowed",
  dates_query: "allowed",
  company_profile: "allowed",
  // Only a card: the owner's Confirm applies it, in their own tap.
  company_sections: "allowed",
  // A feed it proposes would fetch from a source outside text named, on a schedule.
  numbers_watch: "refused",
  statement_read: "allowed",
  statement_rows: "allowed",
  bills_add: "allowed",
  bills_list: "allowed",
  bill_set: "allowed",
  bill_recut: "allowed",
  bill_cut: "allowed",
  bill_read: "allowed",
  kin_document: recipeOnly,
  kin_recipes: "allowed",
  kin_issue: "allowed",
  kin_recipe_undo: "allowed",
  kin_receipt: "allowed",
  kin_connection_tools: "allowed",
  // `callOn` decides: a closed read runs, and anything that may reach the open world, whose
  // arguments could carry what the outside text asked for, becomes one Confirm card instead.
  kin_connection_call: "allowed",
  kin_connection_offer: "allowed",
  // Outside text could relabel which account is for what.
  kin_connection_note: "refused",
  mail_rule: "refused",
  // Drafts stay in Kin; only the owner's Confirm on a card Kin draws from them posts anything.
  social_read: "allowed",
  social_lookup: "allowed",
  social_draft: "allowed",
  social_week: "allowed",
  social_pack: "allowed",
  ...SALES_OUTSIDE_TOOLS,
  // A delegated task, clone or browser is work outside text could steer.
  ...(Object.fromEntries(LEAD_T3_TOOLS.map((name) => [name, "refused" as const])) as Record<
    (typeof LEAD_T3_TOOLS)[number],
    "refused"
  >),
} satisfies Record<string, OutsideToolPolicy>;

// A stamp is its key (what cards and checks read), then a tab and its reads as JSON (`{"r":[…]}`):
// each read's kind, the connection it came through and its readable parts, rendered per reader.
const READABLE = "\t";
const READS_MAX = 8;
const PART_MAX = 120;
const RENDERED_MAX = 300;

/**
 * One outside read: its kind, the connection (`id`) or account it came through, and its parts.
 * `own`: read from that person's own mailbox, whose detail is theirs alone (`renderSource`).
 */
export type OutsideReadItem = { readonly id?: string; readonly own?: string } & (
  | {
      readonly k: "mail" | "check-in";
      readonly account?: string;
      readonly from?: string;
      readonly subject?: string;
      readonly more?: number;
    }
  | { readonly k: "calendar"; readonly account?: string }
  | { readonly k: "service"; readonly label?: string; readonly tool?: string }
  | { readonly k: "web"; readonly host?: string }
  | { readonly k: "social"; readonly handle?: string }
  | { readonly k: "github" }
  /** A repo `kin_github_read` read in a shared turn (`name`), for the person asking (`for`). */
  | { readonly k: "repo"; readonly name?: string; readonly for?: string }
  | { readonly k: "coding-agent"; readonly name?: string }
);

/**
 * A stamp's key: a connection id, `web:<host>`, `social:@<name>`, `check-in`, `mail-rule`,
 * `github`, ….
 */
export const stampKey = (stamp: string) => stamp.split(READABLE, 1)[0]!;

const CODING_AGENT_SOURCE = "coding-agent:";
/** The read a bare key names, as stamps before reads were stored carry it. */
const keyRead = (key: string): OutsideReadItem => {
  if (key === "check-in") return { k: "check-in" };
  if (key === "mail-rule") return { k: "mail" };
  if (key === "github") return { k: "github" };
  if (key === "web search") return { k: "web" };
  if (key.startsWith("web:")) return { k: "web", host: key.slice("web:".length) };
  if (key.startsWith("social:")) return { k: "social", handle: key.slice("social:".length) };
  if (key.startsWith(CODING_AGENT_SOURCE))
    return { k: "coding-agent", name: key.slice(CODING_AGENT_SOURCE.length) };
  return { k: "service", id: key };
};
const KINDS = new Set([
  "mail",
  "check-in",
  "calendar",
  "service",
  "web",
  "social",
  "github",
  "repo",
  "coding-agent",
]);
const part = (value: unknown) =>
  typeof value === "string" && value.trim() !== ""
    ? value.replace(/\s+/g, " ").trim().slice(0, PART_MAX)
    : undefined;
/** One read as stored, its parts bounded; anything else is dropped. */
const cleanRead = (value: unknown): OutsideReadItem | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.k !== "string" || !KINDS.has(raw.k)) return undefined;
  const fields = Object.fromEntries(
    [
      "id",
      "own",
      "account",
      "from",
      "subject",
      "label",
      "tool",
      "host",
      "handle",
      "name",
      "for",
    ].flatMap((name) => {
      const text = part(raw[name]);
      return text === undefined ? [] : [[name, text]];
    }),
  );
  const more = typeof raw.more === "number" && raw.more > 0 ? { more: Math.floor(raw.more) } : {};
  return { k: raw.k, ...fields, ...more } as OutsideReadItem;
};

/** A stamp's reads, oldest first; a bare key, or one stored before reads were, is its key's read. */
export const stampReads = (stamp: string): ReadonlyArray<OutsideReadItem> => {
  const tab = stamp.indexOf(READABLE);
  if (tab >= 0) {
    try {
      const stored: unknown = JSON.parse(stamp.slice(tab + 1));
      const reads =
        typeof stored === "object" &&
        stored !== null &&
        Array.isArray((stored as { r?: unknown }).r)
          ? ((stored as { r: ReadonlyArray<unknown> }).r
              .map(cleanRead)
              .filter((read) => read !== undefined) as ReadonlyArray<OutsideReadItem>)
          : [];
      if (reads.length > 0) return reads;
    } catch {
      // An unreadable tail is read by its key, which never says more than the key does.
    }
  }
  return [keyRead(stampKey(stamp))];
};

const readKey = (read: OutsideReadItem) => JSON.stringify(read);
/** A stamp from its key and reads, each read once, at most `READS_MAX`. */
export const outsideSource = (key: string, reads: ReadonlyArray<OutsideReadItem>) => {
  const seen = new Set<string>();
  const kept = reads.flatMap((read) => {
    const clean = cleanRead(read);
    if (clean === undefined || seen.has(readKey(clean))) return [];
    seen.add(readKey(clean));
    return [clean];
  });
  // A repo read is kept past the cap: it is what holds the turn to reading and answering.
  const held = kept.filter((read, index) => index < READS_MAX || read.k === "repo");
  return `${stampKey(key)}${READABLE}${JSON.stringify({ r: held })}`;
};

const more = (count: number | undefined) => (count === undefined ? "" : `, and ${count} more`);
/** A read as someone who may see where it came from reads it. */
const detailOf = (read: OutsideReadItem): string => {
  switch (read.k) {
    case "mail":
    case "check-in":
      return read.from === undefined
        ? read.k === "check-in"
          ? "outside text in a check-in"
          : read.account === undefined
            ? "a mail"
            : `mail in ${read.account}`
        : `mail from ${read.from}${read.subject === undefined ? "" : `: ${read.subject}`}${more(read.more)}`;
    case "calendar":
      return read.account === undefined ? "a calendar" : `the calendar of ${read.account}`;
    case "service":
      return read.label === undefined
        ? "text from a connected service"
        : read.tool === undefined
          ? `${read.label}'s tools`
          : `${read.label} (${read.tool})`;
    case "web":
      return read.host === undefined ? "a web search" : `the web page ${read.host}`;
    case "social":
      return read.handle === undefined ? "social posts" : `posts by ${read.handle}`;
    case "github":
      return "text from GitHub";
    case "repo":
      return read.name === undefined ? "a repo on GitHub" : `the repo ${read.name}`;
    case "coding-agent":
      return read.name === undefined ? "a coding agent" : `${read.name}, a coding agent`;
  }
};
/** A read as anyone may read it: its kind, with no sender, subject, account or connection. */
const neutralOf = (read: OutsideReadItem): string => {
  switch (read.k) {
    case "mail":
      return "a mail";
    case "check-in":
      return read.from === undefined ? "outside text in a check-in" : "a mail";
    case "calendar":
      return "a calendar";
    case "service":
      return "a connected service";
    case "web":
      return read.host === undefined ? "a web search" : "a web page";
    case "social":
      return "social posts";
    case "github":
    case "repo":
      return "text from GitHub";
    case "coding-agent":
      return "a coding agent";
  }
};

/**
 * What a reader reads for a stamp. `detailed` only for an owner-level person or a turn only the
 * owner side reads: connections are theirs alone, so anyone else gets each read's kind. A read
 * from a person's own mailbox is detailed only for `reader` that person, the owner included.
 */
export const renderSource = (stamp: string, detailed: boolean, reader?: string) => {
  const text = [
    ...new Set(
      stampReads(stamp).map((read) =>
        (read.own === undefined ? detailed : read.own === reader)
          ? detailOf(read)
          : neutralOf(read),
      ),
    ),
  ].join("; ");
  return text.length <= RENDERED_MAX ? text : `${text.slice(0, RENDERED_MAX - 1)}…`;
};

/**
 * Where the turn's outside text came from, or `undefined` while it has read none. Sticky: once
 * read, it stays read until the turn ends. Events the turn makes carry it as their stamp.
 */
export const outsideStamp = Effect.fn("KinOutsideContent.stamp")(function* (
  turn: Pick<Turn, "orgId" | "wakeupId">,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ source: string }>`SELECT source FROM kin_wakeup_outside_reads
    WHERE org_id = ${turn.orgId} AND wakeup_id = ${turn.wakeupId}`;
  return row?.source;
});

/** Whether the turn follows words a person's coding agent sent or wrote through its key. */
export const followsCodingAgent = Effect.fn("KinOutsideContent.followsCodingAgent")(function* (
  turn: Pick<Turn, "orgId" | "wakeupId">,
) {
  const stamp = yield* outsideStamp(turn);
  return stamp !== undefined && stampReads(stamp).some((read) => read.k === "coding-agent");
});

/** Whether the turn has read outside text. */
export const outsideRead = (turn: Pick<Turn, "orgId" | "wakeupId">) =>
  outsideStamp(turn).pipe(Effect.map((source) => source !== undefined));

export type OutsideMark = {
  readonly turn: Pick<Turn, "orgId" | "wakeupId">;
  readonly source: string;
  readonly reads: ReadonlyArray<OutsideReadItem> | undefined;
  readonly scope: "wakeup" | "wakeup-and-events";
};
/** Set while a read tool runs on a reader (`mcp/readTools.ts`), which writes these after it. */
export const heldOutsideMarks = Context.Reference<Array<OutsideMark> | undefined>(
  "t3/kin/lead/OutsideContent/heldOutsideMarks",
  { defaultValue: () => undefined },
);

/**
 * Marks the turn outside-read, before the outside text reaches it. The events it claimed carry
 * the stamp too, so a retry that requeues them starts marked. `source` is a key or a whole stamp.
 */
export const markOutside = Effect.fn("KinOutsideContent.mark")(function* (
  turn: Pick<Turn, "orgId" | "wakeupId">,
  source: string,
  /** What was read; the source's own reads when left out. */
  reads?: ReadonlyArray<OutsideReadItem>,
  scope: "wakeup" | "wakeup-and-events" = "wakeup-and-events",
) {
  const held = yield* heldOutsideMarks;
  if (held !== undefined) {
    held.push({ turn: { orgId: turn.orgId, wakeupId: turn.wakeupId }, source, reads, scope });
    return;
  }
  const sql = yield* SqlClient.SqlClient;
  const at = yield* Clock.currentTimeMillis;
  yield* Effect.gen(function* () {
    const before = yield* outsideStamp(turn);
    // The first read keeps the key; each later one is named once more, while the list stays short.
    const stamp = outsideSource(before === undefined ? source : stampKey(before), [
      ...(before === undefined ? [] : stampReads(before)),
      ...(reads ?? stampReads(source)),
    ]);
    yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
      VALUES (${turn.orgId}, ${turn.wakeupId}, ${at}, ${stamp})
      ON CONFLICT (org_id, wakeup_id) DO UPDATE SET source = excluded.source`;
    if (scope === "wakeup-and-events")
      yield* sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from)
        SELECT org_id, event_id, ${stamp} FROM kin_events
        WHERE org_id = ${turn.orgId} AND wakeup_id = ${turn.wakeupId}
        ON CONFLICT (org_id, event_id) DO UPDATE SET outside_from = excluded.outside_from`;
  }).pipe(sql.withTransaction);
});

export const inheritSession = Effect.fn("KinOutsideContent.inheritSession")(function* (input: {
  readonly orgId: KinOrgId;
  readonly wakeupId: string;
  readonly fromWakeupIds: ReadonlyArray<string>;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const wakeupId of input.fromWakeupIds) {
        const stamp = yield* outsideStamp({ orgId: input.orgId, wakeupId });
        if (stamp !== undefined) yield* markOutside(input, stamp, undefined, "wakeup");
        if (yield* turnSensitive(input.orgId, wakeupId)) yield* sensitiveShown(input);
      }
    }),
  );
});

/** The stamp for text a person's coding agent wrote through its key, by the key's name. */
export const codingAgentSource = (name: string) => `${CODING_AGENT_SOURCE}${name}`;

/**
 * The turn is shown what a person's coding agent wrote: outside-read and sensitive-shown at once,
 * so the two marks never differ. Before the text reaches the turn.
 */
export const codingAgentTextShown = Effect.fn("KinOutsideContent.codingAgentTextShown")(function* (
  turn: Pick<Turn, "orgId" | "wakeupId">,
  source: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.all([markOutside(turn, source), sensitiveShown(turn)], { discard: true }).pipe(
    sql.withTransaction,
  );
});

/** An event an outside-read turn made carries its stamp; a retry or a requeue keeps it. */
export const stampEvent = Effect.fn("KinOutsideContent.stampEvent")(function* (
  orgId: KinOrgId,
  eventId: string,
  source: string | undefined,
) {
  if (source === undefined) return;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from)
    VALUES (${orgId}, ${eventId}, ${source}) ON CONFLICT (org_id, event_id) DO NOTHING`;
});

/** Where an entry's change stores its turn's stamp (`KinRecords.logChange`). */
export const changeStampKey = (recordId: string, seq: number) => `record-change:${recordId}:${seq}`;

export const firstOutsideChange = Effect.fn("KinOutsideContent.firstOutsideChange")(function* (
  orgId: KinOrgId,
  recordId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [first] = yield* sql<{
    kind: string;
    source: string;
  }>`SELECT c.kind, o.outside_from AS source
    FROM kin_record_changes c JOIN kin_event_outside o ON o.org_id = c.org_id
      AND o.event_id = 'record-change:' || c.record_id || ':' || c.seq
    WHERE c.org_id = ${orgId} AND c.record_id = ${recordId} AND c.actor_kind = 'agent'
    ORDER BY c.seq LIMIT 1`;
  return first;
});

/** The first change an agent made after an outside read, as a person reads it. */
export const entryAfterReading = Effect.fn("KinOutsideContent.entryAfterReading")(function* (
  orgId: KinOrgId,
  recordId: string,
  detailed = false,
) {
  const first = yield* firstOutsideChange(orgId, recordId);
  return first === undefined
    ? undefined
    : { made: first.kind === "created", source: renderSource(first.source, detailed) };
});

/** The stamp stored under `key`: an event's, or a question's an outside-read turn asked. */
export const storedStamp = Effect.fn("KinOutsideContent.storedStamp")(function* (
  orgId: KinOrgId,
  key: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ source: string }>`SELECT outside_from AS source
    FROM kin_event_outside WHERE org_id = ${orgId} AND event_id = ${key}`;
  return row?.source;
});

/** Where a schedule or deferral keeps the stamp that applied when it was made. */
const itemSourceKey = (itemId: string) => `memory-item:${itemId}`;

/**
 * Keeps the stamp the making turn had when it made a schedule or deferral ('' for none), so a
 * read after it is never its source. A retry keeps the first; a replacement writes its own.
 */
export const snapshotSource = Effect.fn("KinOutsideContent.snapshotSource")(function* (
  turn: Pick<Turn, "orgId" | "wakeupId">,
  itemId: string,
  replaced = false,
) {
  const sql = yield* SqlClient.SqlClient;
  const stamp = (yield* outsideStamp(turn)) ?? "";
  yield* replaced
    ? sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from)
        VALUES (${turn.orgId}, ${itemSourceKey(itemId)}, ${stamp})
        ON CONFLICT (org_id, event_id) DO UPDATE SET outside_from = excluded.outside_from`
    : sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from)
        VALUES (${turn.orgId}, ${itemSourceKey(itemId)}, ${stamp})
        ON CONFLICT (org_id, event_id) DO NOTHING`;
});

/**
 * The stamp a schedule or deferral was made under: its own snapshot, or for one made before
 * snapshots, the stamp of the event that asked for it.
 */
export const itemSource = Effect.fn("KinOutsideContent.itemSource")(function* (
  orgId: KinOrgId,
  itemId: string,
  sourceEvent: string | undefined,
) {
  const snapshot = yield* storedStamp(orgId, itemSourceKey(itemId));
  if (snapshot !== undefined) return snapshot === "" ? undefined : snapshot;
  return sourceEvent === undefined ? undefined : yield* storedStamp(orgId, sourceEvent);
});

/**
 * A turn starts outside-read when it shows outside text itself, or when an event it shows, or the
 * event a reminder it shows was asked in, carries a stamp. Run before the prompt is sent; a failure stops the prompt.
 * Returns the stamp it took from an event, the read this turn follows; none for what it shows.
 */
export const inheritOutside = Effect.fn("KinOutsideContent.inherit")(function* (input: {
  readonly orgId: KinOrgId;
  readonly wakeupId: string;
  readonly eventIds: ReadonlyArray<string>;
  /** The prompt itself shows outside text, such as a check-in's mail lines, from here. */
  readonly shows?: string | undefined;
  /** What it shows, such as the check-in's first mail by sender and subject. */
  readonly showsReads?: ReadonlyArray<OutsideReadItem> | undefined;
  /** Schedules and deferrals it runs, each with the stamp it was made under (`itemSource`). */
  readonly items?: ReadonlyArray<{ readonly itemId: string; readonly sourceEvent?: string }>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const events =
    input.eventIds.length === 0
      ? []
      : yield* sql<{ source: string }>`SELECT outside_from AS source FROM kin_event_outside
          WHERE org_id = ${input.orgId} AND event_id IN ${sql.in(input.eventIds)}
            AND outside_from <> ''
          ORDER BY event_id`;
  const stamps = events.map((row) => row.source);
  for (const item of input.items ?? []) {
    const stamp = yield* itemSource(input.orgId, item.itemId, item.sourceEvent);
    if (stamp !== undefined) stamps.push(stamp);
  }
  const reads = stamps.flatMap((stamp) => stampReads(stamp));
  // What a person's coding agent wrote is shown as such, whatever else came in beside it.
  const fromCodingAgent = stamps.some((stamp) => stampKey(stamp).startsWith(CODING_AGENT_SOURCE));
  if (input.shows !== undefined) {
    // The events' own stamps ride with what the prompt shows, so a mixed wake keeps them.
    yield* markOutside(input, input.shows, [
      ...(input.showsReads ?? stampReads(input.shows)),
      ...reads,
    ]);
    if (fromCodingAgent) yield* sensitiveShown(input);
  }
  const first = stamps[0];
  if (first === undefined) return undefined;
  // Every event's reads, so a turn woken by two passed-on requests names both.
  const source = outsideSource(first, reads);
  if (input.shows === undefined)
    yield* fromCodingAgent ? codingAgentTextShown(input, source) : markOutside(input, source);
  yield* stampEvent(input.orgId, followsKey(input.wakeupId), source);
  return source;
});

const followsKey = (wakeupId: string) => `follows:${wakeupId}`;
/** Whether the turn started from an outside read it did not make itself (`inheritOutside`). */
export const followsOutsideRead = Effect.fn("KinOutsideContent.followsOutsideRead")(function* (
  orgId: KinOrgId,
  wakeupId: string,
) {
  return (yield* storedStamp(orgId, followsKey(wakeupId))) !== undefined;
});

const PAGES_TURNS = 200;
const PAGES_PER_TURN = 2_000;
/** Per wake-up, the page addresses it was given (`web_page`): the newest 200 turns, 2,000 each. */
const pagesSeen = new Map<string, Set<string>>();
const turnKey = (turn: Pick<Turn, "orgId" | "wakeupId">) => `${turn.orgId} ${turn.wakeupId}`;
const pageKey = (address: string) => {
  if (!URL.canParse(address)) return undefined;
  const url = new URL(address);
  url.hash = "";
  return url.href;
};

/** Pages the turn read, and the links they gave, which it may open after outside text. */
export const rememberPages = (
  turn: Pick<Turn, "orgId" | "wakeupId">,
  addresses: ReadonlyArray<string>,
) =>
  Effect.sync(() => {
    const key = turnKey(turn);
    const seen = pagesSeen.get(key) ?? new Set<string>();
    pagesSeen.delete(key);
    pagesSeen.set(key, seen);
    for (const address of addresses) {
      if (seen.size >= PAGES_PER_TURN) break;
      const page = pageKey(address);
      if (page !== undefined) seen.add(page);
    }
    for (const old of pagesSeen.keys()) {
      if (pagesSeen.size <= PAGES_TURNS) break;
      pagesSeen.delete(old);
    }
  });

/** Whether the turn read this page, or a page it read links to it. */
export const pageSeen = (turn: Pick<Turn, "orgId" | "wakeupId">, address: string) => {
  const page = pageKey(address);
  return page !== undefined && pagesSeen.get(turnKey(turn))?.has(page) === true;
};

/**
 * What a shared turn may still call once it read a repo (`kin_github_read` marks it): reading,
 * and answering in the chat the turn answers. Nothing here carries text to another person or
 * chat, writes what someone else sees, starts work, or posts to GitHub but the asked review.
 */
const REPO_READ_TOOLS: ReadonlySet<string> = new Set([
  // Only to the chat the turn answers (`SharedTools` inTurnChat).
  "kin_chat_post",
  // An emoji on a message there; no text.
  "kin_react",
  // Numbers the agent writes, drawn in the turn's own chat.
  "kin_chart",
  // Reads only, into this turn.
  "kin_github_read",
  "kin_chat_read",
  "kin_leads",
  "kin_computer",
  "people_read",
  "memory_search",
  "memory_read",
  "records_query",
  "record_get",
  "pulse_read",
  "doc_read",
  "docs_search",
  "doc_history",
  "dates_query",
  // Only the review someone asked for, on its pull request, whose repo is all the reader reads then.
  "kin_github_diff",
  "kin_github_review",
  "kin_github_comment",
]);

/** The refusal for `name` once the turn read a repo for someone, or undefined. */
export const repoReadRefusal = Effect.fn("KinOutsideContent.repoRead")(
  function* (turn: Pick<Turn, "orgId" | "wakeupId">, name: string) {
    const stamp = yield* outsideStamp(turn);
    const read =
      stamp === undefined ? undefined : stampReads(stamp).find((one) => one.k === "repo");
    if (read?.k !== "repo" || REPO_READ_TOOLS.has(name)) return undefined;
    return REPO_READ_REFUSAL(read.for);
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Kin repo-read check failed; refusing", { cause }).pipe(
      Effect.as<string | undefined>(REPO_READ_REFUSAL(undefined)),
    ),
  ),
);

/** Whether `name` may run with these arguments once the turn has read outside text. */
export const outsideToolAllowed = Effect.fn("KinOutsideContent.allowed")(
  function* (turn: Turn, name: string, args: unknown) {
    if (!(yield* outsideRead(turn))) return true;
    const policy: OutsideToolPolicy | undefined = Object.hasOwn(OUTSIDE_TOOLS, name)
      ? OUTSIDE_TOOLS[name as keyof typeof OUTSIDE_TOOLS]
      : undefined;
    if (policy === undefined || policy === "refused") return false;
    if (policy === "allowed") return true;
    return yield* policy(turn, args);
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Kin outside-content check failed; refusing", { cause }).pipe(
      Effect.as(false),
    ),
  ),
);
