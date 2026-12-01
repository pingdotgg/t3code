import type {
  KinConnection,
  KinConnectionId,
  KinConnectionPreset,
  KinConnectionReach,
  KinConnectionState,
  KinConnectionTool,
  KinConnectionToolDefinition,
  KinConnectionToolMode,
  KinMailAddress,
  KinOrgId,
} from "@t3tools/contracts";
import { KIN_CHOICE_CARD_TTL_MS } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

export type ConnectionRow = {
  readonly connectionId: KinConnectionId;
  readonly preset: KinConnectionPreset | null;
  readonly label: string;
  readonly kind: "remote" | "builtin";
  readonly url: string | null;
  readonly urlHost: string;
  readonly auth: "none" | "key" | "oauth";
  readonly authHeader: string | null;
  readonly reach: KinConnectionReach;
  readonly state: KinConnectionState;
  readonly accountLabel: string | null;
  /** Moves on a sign-in whose account Kin couldn't confirm; a send card keeps the one it saw. */
  readonly signInGen: number;
  readonly note: string | null;
  readonly sendAsJson: string | null;
  readonly protocolVersion: string | null;
  readonly instructionsText: string | null;
  readonly instructionsDigest: string | null;
  readonly instructionsAcceptedText: string | null;
  readonly instructionsAcceptedDigest: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly listedAt: number | null;
  readonly lastOkAt: number | null;
  readonly lastError: string | null;
  readonly pausedAt: number | null;
  readonly removedAt: number | null;
  /** Whose own mailbox this is; null is the company's. */
  readonly personId?: string | null;
};

export type ToolRow = {
  readonly connectionId: KinConnectionId;
  readonly name: string;
  readonly definitionJson: string;
  readonly acceptedJson: string | null;
  readonly pinDigest: string;
  readonly acceptedDigest: string | null;
  readonly mode: KinConnectionToolMode;
  readonly suggestedMode: KinConnectionToolMode;
  readonly openWorld: number;
  readonly firstSeenAt: number;
  readonly changedAt: number | null;
  readonly acceptedAt: number | null;
  readonly removedAt: number | null;
};

/** A call on a paused connection is refused, and logged, with this; Recommendations count by it. */
export const pausedRefusal = (label: string) =>
  `The owner paused ${label}. Only the owner can resume it.`;
/** Callable: on, not removed, and listed exactly as the owner accepted it. */
export const callable = (tool: ToolRow) =>
  tool.mode !== "off" && tool.removedAt === null && tool.pinDigest === tool.acceptedDigest;
/** Changed since the owner accepted it; a tool never accepted is new, not changed. */
export const changed = (tool: ToolRow) =>
  tool.removedAt === null && tool.acceptedDigest !== null && tool.pinDigest !== tool.acceptedDigest;

const connectionColumns = (sql: SqlClient.SqlClient) => sql`connection_id AS "connectionId",
  preset, label, kind, url, url_host AS "urlHost", auth, auth_header AS "authHeader", reach,
  state, account_label AS "accountLabel", sign_in_gen AS "signInGen", note, send_as_json AS "sendAsJson",
  protocol_version AS "protocolVersion",
  instructions_text AS "instructionsText", instructions_digest AS "instructionsDigest",
  instructions_accepted_text AS "instructionsAcceptedText",
  instructions_accepted_digest AS "instructionsAcceptedDigest", created_at AS "createdAt",
  updated_at AS "updatedAt", listed_at AS "listedAt", last_ok_at AS "lastOkAt",
  last_error AS "lastError", paused_at AS "pausedAt", removed_at AS "removedAt",
  person_id AS "personId"`;

const toolColumns = (sql: SqlClient.SqlClient) => sql`connection_id AS "connectionId",
  tool_name AS name, definition_json AS "definitionJson", accepted_json AS "acceptedJson",
  pin_digest AS "pinDigest", accepted_digest AS "acceptedDigest", mode,
  suggested_mode AS "suggestedMode", open_world AS "openWorld", first_seen_at AS "firstSeenAt",
  changed_at AS "changedAt", accepted_at AS "acceptedAt", removed_at AS "removedAt"`;

/** The company's live connections; a person's own mailbox is never among them. */
export const liveConnections = Effect.fn("KinConnectionRows.live")(function* (orgId: KinOrgId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ConnectionRow>`SELECT ${connectionColumns(sql)} FROM kin_connections
    WHERE org_id = ${orgId} AND removed_at IS NULL AND person_id IS NULL
    ORDER BY created_at, connection_id`;
});

/** `personId`'s own live mailbox connections, oldest first. */
export const personConnections = Effect.fn("KinConnectionRows.person")(function* (
  orgId: KinOrgId,
  personId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ConnectionRow>`SELECT ${connectionColumns(sql)} FROM kin_connections
    WHERE org_id = ${orgId} AND removed_at IS NULL AND person_id = ${personId}
    ORDER BY created_at, connection_id`;
});

/** Every person's own live mailbox, for the owner level's Connections page: whose and which. */
export const peopleMailboxes = Effect.fn("KinConnectionRows.peopleMailboxes")(function* (
  orgId: KinOrgId,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ConnectionRow>`SELECT ${connectionColumns(sql)} FROM kin_connections
    WHERE org_id = ${orgId} AND removed_at IS NULL AND person_id IS NOT NULL
    ORDER BY person_id, created_at, connection_id`;
});

export const connectionById = Effect.fn("KinConnectionRows.byId")(function* (
  orgId: KinOrgId,
  connectionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<ConnectionRow>`SELECT ${connectionColumns(sql)} FROM kin_connections
    WHERE org_id = ${orgId} AND connection_id = ${connectionId} AND removed_at IS NULL
    ORDER BY connection_id`;
  return row;
});

/** A connection by id, removed or not: what a card made before its removal still names. */
export const connectionEverById = Effect.fn("KinConnectionRows.everById")(function* (
  orgId: KinOrgId,
  connectionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<ConnectionRow>`SELECT ${connectionColumns(sql)} FROM kin_connections
    WHERE org_id = ${orgId} AND connection_id = ${connectionId} ORDER BY connection_id`;
  return row;
});

export const toolsOf = Effect.fn("KinConnectionRows.tools")(function* (
  orgId: KinOrgId,
  connectionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ToolRow>`SELECT ${toolColumns(sql)} FROM kin_connection_tools
    WHERE org_id = ${orgId} AND connection_id = ${connectionId} ORDER BY tool_name`;
});

/**
 * The live connection an agent named: by id, else by label, account or service, ignoring case.
 * Several matches are `ambiguous`, so a guess never picks one.
 */
export const resolveConnection = Effect.fn("KinConnectionRows.resolve")(function* (
  orgId: KinOrgId,
  name: string,
) {
  return resolveAmong(yield* liveConnections(orgId), name);
});

/** `resolveConnection` among `live`: the connections a turn may use (`turnMailbox.ts`). */
export const resolveAmong = (live: ReadonlyArray<ConnectionRow>, name: string) => {
  const byId = live.find((row) => row.connectionId === name);
  if (byId !== undefined) return { _tag: "found" as const, row: byId };
  const wanted = name.trim().toLowerCase();
  const matches = live.filter(
    (row) =>
      row.label.toLowerCase() === wanted ||
      row.accountLabel?.toLowerCase() === wanted ||
      row.preset === wanted,
  );
  if (matches.length === 1) return { _tag: "found" as const, row: matches[0]! };
  return { _tag: matches.length === 0 ? ("missing" as const) : ("ambiguous" as const), live };
};

/**
 * A mail account's From addresses as last read from its mail service, default first; before they were read,
 * just the account's own address.
 */
export const sendAsOf = (
  row: Pick<ConnectionRow, "kind" | "accountLabel" | "sendAsJson">,
): ReadonlyArray<KinMailAddress> => {
  if (row.kind !== "builtin") return [];
  const listed: unknown = row.sendAsJson === null ? [] : JSON.parse(row.sendAsJson);
  const addresses = (Array.isArray(listed) ? listed : []).flatMap((one: unknown) => {
    const address = text(field(one, "address"));
    return address === null
      ? []
      : [{ address, name: text(field(one, "name")), isDefault: field(one, "isDefault") === true }];
  });
  if (addresses.length > 0) return addresses;
  return row.accountLabel === null
    ? []
    : [{ address: row.accountLabel, name: null, isDefault: true }];
};

const field = (value: unknown, name: string) =>
  Predicate.hasProperty(value, name) ? value[name] : undefined;
const text = (value: unknown) => (typeof value === "string" ? value : null);

const definition = (json: string | null): KinConnectionToolDefinition | null => {
  if (json === null) return null;
  const tool: unknown = JSON.parse(json);
  return {
    name: String(field(tool, "name")),
    title: text(field(tool, "title")),
    description: text(field(tool, "description")),
    inputSchema: field(tool, "inputSchema"),
    annotations: field(tool, "annotations") ?? null,
  };
};

export const toolView = (row: ToolRow): KinConnectionTool => ({
  connectionId: row.connectionId,
  name: row.name,
  definition: definition(row.definitionJson)!,
  accepted: definition(row.acceptedJson),
  pinDigest: row.pinDigest,
  mode: row.mode,
  suggestedMode: row.suggestedMode,
  openWorld: row.openWorld === 1,
  changed: changed(row),
  firstSeenAt: row.firstSeenAt,
  changedAt: row.changedAt,
  acceptedAt: row.acceptedAt,
  removedAt: row.removedAt,
});

export const connectionView = (
  row: ConnectionRow,
  tools: ReadonlyArray<ToolRow>,
): KinConnection => ({
  connectionId: row.connectionId,
  preset: row.preset,
  label: row.label,
  kind: row.kind,
  url: row.url,
  urlHost: row.urlHost,
  auth: row.auth,
  reach: row.reach,
  state: row.state,
  paused: row.pausedAt !== null,
  accountLabel: row.accountLabel,
  note: row.note,
  ...(row.kind === "builtin" ? { sendAs: sendAsOf(row) } : {}),
  protocolVersion: row.protocolVersion,
  instructions: row.instructionsText,
  instructionsDigest: row.instructionsDigest,
  acceptedInstructions: row.instructionsAcceptedText,
  changedTools: tools.filter(changed).length,
  readTools: tools.filter((tool) => callable(tool) && tool.mode === "read").length,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  listedAt: row.listedAt,
  lastOkAt: row.lastOkAt,
  lastError: row.lastError,
});

const TOOL_NAME = /^[\w.-]{1,64}$/;
const PROMPT_TOOLS = 8;

/**
 * The owner-only prompt's line on what is connected: each live connection's label, account,
 * the tools agents may read with and those that act on the owner's Confirm, up to eight names
 * each. `undefined` with none.
 */
export const promptLine = Effect.fn("KinConnectionRows.promptLine")(function* (orgId: KinOrgId) {
  const rows = yield* liveConnections(orgId);
  if (rows.length === 0) return undefined;
  const parts = yield* Effect.forEach(rows, (row) =>
    toolsOf(orgId, row.connectionId).pipe(
      Effect.map((tools) => {
        const read = tools.filter((tool) => callable(tool) && tool.mode === "read");
        // Names are the server's: only plain identifiers reach the prompt unquoted.
        const names = read.map((tool) => tool.name).filter((name) => TOOL_NAME.test(name));
        const shown = names.slice(0, PROMPT_TOOLS).join(", ");
        const more = names.length > PROMPT_TOOLS ? ", …" : "";
        const account =
          row.accountLabel === null || row.accountLabel === row.label
            ? ""
            : ` ${JSON.stringify(row.accountLabel)}`;
        const aliases = sendAsOf(row)
          .map((one) => one.address)
          .filter((address) => address !== row.accountLabel);
        // The note is the owner's own words; addresses are the mail service's, as plain JSON strings.
        const who = `${JSON.stringify(row.label)}${account}${aliases.length === 0 ? "" : ` sends as ${aliases.map((one) => JSON.stringify(one)).join(", ")}`}${row.note === null ? "" : `, owner's note ${JSON.stringify(row.note)}`}`;
        const acts = tools
          .filter((tool) => callable(tool) && tool.mode === "ask")
          .map((tool) => tool.name)
          .filter((name) => TOOL_NAME.test(name));
        const confirm =
          acts.length === 0
            ? ""
            : `; with the owner's Confirm on a card: ${acts.slice(0, PROMPT_TOOLS).join(", ")}${acts.length > PROMPT_TOOLS ? ", …" : ""}`;
        return row.pausedAt !== null || row.state === "needs_sign_in" || row.state === "error"
          ? `${who} (not reachable now)`
          : `${who} (read: ${read.length} tools${read.length === 0 ? "" : `: ${shown}${more}`}${confirm})`;
      }),
    ),
  );
  return `The company's connected services (each is the company's, whatever name or address it carries), reached with kin_connection_tools and kin_connection_call: ${parts.join("; ")}.`;
});

type ReadAccount = { readonly account: string; readonly service: string };
/** Accounts by their mail service, in name order: "a, b (Google), c (Microsoft)". */
const byService = (accounts: ReadonlyArray<ReadAccount>) => {
  const groups = new Map<string, Array<string>>();
  for (const one of accounts)
    groups.set(one.service, [...(groups.get(one.service) ?? []), one.account]);
  return [...groups]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([service, names]) => `${names.toSorted().join(", ")} (${service})`)
    .join(", ");
};
/** The first line of a read across accounts: what it read, and the turn's other mail it did not. */
export const readLine = (read: ReadonlyArray<ReadAccount>, left: ReadonlyArray<ReadAccount>) =>
  [
    read.length === 0 ? "" : `Read: ${byService(read)}.`,
    left.length === 0
      ? ""
      : `Not read: ${byService(left)}: ${left.length === 1 ? "name it, or connection mail, to read it too." : "name one, or connection mail, to read them too."}`,
  ]
    .filter((part) => part !== "")
    .join(" ");

/**
 * Whether the ask's entry is that of a file it carries. Only then does the entry closing stop the
 * mail: a mail tied to a task by its turn goes as it would have.
 */
/**
 * Whether a proposal still waits on its Confirm card: it is open, its card is neither closed nor
 * past a day's life (a card from before asks), and the ask its card is, if any, hasn't ended or
 * expired. Every reader of "a card waits on this" asks here, not `state = 'open'` alone.
 */
export const proposalWaits = (sql: SqlClient.SqlClient, ask: string, now: number) =>
  sql`(${sql(ask)}.state = 'open'
    AND NOT EXISTS (SELECT 1 FROM kin_widgets pw WHERE pw.org_id = ${sql(ask)}.org_id
      AND pw.widget_id = ${sql(ask)}.widget_id AND (pw.closed_at IS NOT NULL
        OR (COALESCE(CASE WHEN json_valid(pw.state_json)
            THEN json_extract(pw.state_json, '$.untilAnswered') END, 0) <> 1
          AND pw.updated_at <= ${DateTime.formatIso(DateTime.makeUnsafe(now - KIN_CHOICE_CARD_TTL_MS))})))
    AND NOT EXISTS (SELECT 1 FROM kin_asks pa WHERE pa.org_id = ${sql(ask)}.org_id
      AND pa.widget_id = ${sql(ask)}.widget_id
      AND (pa.ending IS NOT NULL OR pa.expires_at <= ${now})))`;

export const carriesEntry = (sql: SqlClient.SqlClient, ask: string) =>
  sql`EXISTS (SELECT 1 FROM json_each(${sql(ask)}.payload_json, '$.attachments') f
    WHERE json_extract(f.value, '$.entryRecordId') = ${sql(ask)}.entry_record_id)`;

/**
 * In the caller's transaction: every ask still waiting on its Confirm that carries a file of this
 * record, or this doc itself, goes stale with `reason`. The ids of their cards, for the caller to close.
 */
export const staleAsksAbout = Effect.fn("KinConnectionRows.staleAsksAbout")(function* (
  orgId: KinOrgId,
  recordId: string,
  reason: string,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ widgetId: string | null }>`UPDATE kin_connection_asks
    SET state = 'stale', reason = ${reason}, decided_at = ${now}
    WHERE org_id = ${orgId} AND state = 'open'
      AND ((entry_record_id = ${recordId} AND ${carriesEntry(sql, "kin_connection_asks")})
        OR EXISTS (SELECT 1 FROM json_each(payload_json, '$.attachments') f
          WHERE json_extract(f.value, '$.recordId') = ${recordId}))
    RETURNING widget_id AS "widgetId"`;
  return rows.flatMap((row) => (row.widgetId === null ? [] : [row.widgetId])).toSorted();
});

/**
 * In the caller's transaction: open asks on these connections, and sends confirmed but not yet
 * handed to the provider (`left_at`), go stale with `reason`; their cards.
 */
export const staleAsksOn = Effect.fn("KinConnectionRows.staleAsksOn")(function* (
  orgId: KinOrgId,
  connectionIds: ReadonlyArray<string>,
  reason: string,
  now: number,
) {
  if (connectionIds.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ widgetId: string | null }>`UPDATE kin_connection_asks
    SET state = 'stale', reason = ${reason}, decided_at = ${now}
    WHERE org_id = ${orgId} AND connection_id IN ${sql.in(connectionIds)}
      AND (state = 'open' OR (state = 'sending' AND left_at IS NULL))
    RETURNING widget_id AS "widgetId"`;
  return rows.flatMap((row) => (row.widgetId === null ? [] : [row.widgetId])).toSorted();
});

/**
 * In the caller's transaction: `personId`'s own mailboxes are removed and every open ask on them
 * goes stale. Returns the connections, whose keys the caller drops after commit
 * (`KinConnections.dropKeys`), and the cards to close.
 */
export const revokeMailboxes = Effect.fn("KinConnectionRows.revokeMailboxes")(function* (
  orgId: KinOrgId,
  personId: string,
  reason: string,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const removed = yield* sql<{ connectionId: string }>`UPDATE kin_connections
    SET removed_at = ${now}, updated_at = ${now}
    WHERE org_id = ${orgId} AND person_id = ${personId} AND removed_at IS NULL
    RETURNING connection_id AS "connectionId"`;
  const connectionIds = removed.map((row) => row.connectionId).toSorted();
  if (connectionIds.length > 0)
    yield* sql`DELETE FROM kin_connection_cursors
      WHERE org_id = ${orgId} AND connection_id IN ${sql.in(connectionIds)}`;
  return { connectionIds, cards: yield* staleAsksOn(orgId, connectionIds, reason, now) };
});

/**
 * When this account last stopped being someone's own mailbox, or null if it never was one. The
 * company's watch reads no mail dated at or before it (`KinConnections.activity`, `readThread`).
 */
export const ownUntil = Effect.fn("KinConnectionRows.ownUntil")(function* (
  orgId: KinOrgId,
  account: string | null,
) {
  const key = canonicalAddress(account ?? "");
  if (key === "") return null;
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ until: number | null }>`SELECT MAX(removed_at) AS until
    FROM kin_connections WHERE org_id = ${orgId} AND account_key = ${key}
      AND person_id IS NOT NULL AND removed_at IS NOT NULL`;
  return row?.until ?? null;
});
/** A mail address as Kin keys it: one live connection per address in a company. */
export const canonicalAddress = (address: string) => address.trim().toLowerCase();
