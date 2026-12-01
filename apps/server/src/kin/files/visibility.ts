import {
  KIN_FILES_TRASH_DAYS,
  type KinFileAudience,
  type KinMessageFileChip,
  type KinOrgId,
  type KinPersonId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { accessSql } from "../people/KinAccess.ts";
import {
  docVersionSeen,
  type KinViewer,
  seenBy,
  teamVisible,
  viewerOfPeople,
} from "../work/teamView.ts";
import { MAX_CHAIN, MAX_DEPTH } from "./names.ts";

// Who may open each folder and file, from stored rows alone: Files, a mention in chat and the
// asset route all ask here, and none of it touches the disk.

export const DAY_MS = 24 * 60 * 60 * 1000;
export const TRASH_MS = KIN_FILES_TRASH_DAYS * DAY_MS;

/**
 * Who asks: a person's own tap in a signed-in client, an agent for the people behind its turn,
 * a person's coding-agent key, or Kin itself (the backfill, the Docs mirror, the sweep). Kin
 * filing what Docs or a bill already holds acts on its own authority and records `author` as the
 * one who made it. Only a person's own tap may let more people see a file or delete one for good.
 */
export type FilesActor =
  | { readonly _tag: "person"; readonly personId: KinPersonId; readonly ownTap: boolean }
  | {
      readonly _tag: "agent";
      readonly agentId: string;
      readonly people: ReadonlyArray<KinPersonId>;
      readonly wakeupId: string;
      readonly chatId?: string | undefined;
    }
  | { readonly _tag: "key"; readonly personId: KinPersonId; readonly keyId: string }
  | { readonly _tag: "system"; readonly author?: FilesActor };

export type Kind = "folder" | "file";
export type Audience = KinFileAudience | null;
export type ByKind = "person" | "agent" | "system";
export type Row = {
  readonly fileId: string;
  readonly serial: number;
  readonly kind: Kind;
  readonly parentId: string | null;
  readonly name: string;
  /** Its name on disk: the name, unless another item in the folder had it first. */
  readonly diskName: string;
  readonly audience: Audience;
  /** Kin keeps it to the owners wherever it goes: Money, From mail and what Kin files there. */
  readonly ownersOnly: number;
  readonly role: string | null;
  readonly recordId: string | null;
  readonly docKey: string | null;
  readonly docVersion: number | null;
  readonly sha256: string | null;
  readonly bytes: number | null;
  readonly mimeType: string | null;
  readonly untrusted: number;
  readonly changedAt: number;
  readonly changedByKind: ByKind;
  readonly changedById: string | null;
  /** Set when the change came through one of the person's coding-agent keys. */
  readonly changedByKey: string | null;
  readonly trashedAt: number | null;
  readonly trashedByKind: ByKind | null;
  readonly trashedById: string | null;
  readonly trashedByKey: string | null;
  /** Who could open it when it went to Trash, as `Reach` JSON: Restore never goes wider. */
  readonly trashedReach: string | null;
};
const ROW = `f.file_id AS "fileId", f.serial, f.kind, f.parent_id AS "parentId", f.name,
  f.disk_name AS "diskName", f.trashed_reach_json AS "trashedReach",
  f.audience, f.owners_only AS "ownersOnly", f.role, f.record_id AS "recordId",
  (SELECT d.key FROM kin_records d WHERE d.org_id = f.org_id AND d.record_id = f.record_id) AS "docKey",
  f.doc_version AS "docVersion", f.sha256, f.bytes, f.mime_type AS "mimeType", f.untrusted,
  f.changed_at AS "changedAt", f.changed_by_kind AS "changedByKind", f.changed_by_id AS "changedById",
  f.changed_by_key AS "changedByKey", f.trashed_at AS "trashedAt",
  f.trashed_by_kind AS "trashedByKind", f.trashed_by_id AS "trashedById",
  f.trashed_by_key AS "trashedByKey"`;

export type Person = {
  readonly personId: KinPersonId;
  readonly owner: boolean;
  readonly files: boolean;
};
/** Every person behind the ask must be able to open an item; the owner level opens everything. */
export type Viewer =
  | { readonly all: true }
  | { readonly all: false; readonly people: ReadonlyArray<Person> };
const ALL: Viewer = { all: true };

export const peopleOf = (actor: FilesActor): ReadonlyArray<KinPersonId> =>
  actor._tag === "person" || actor._tag === "key"
    ? [actor.personId]
    : actor._tag === "agent"
      ? actor.people
      : [];

/**
 * A role a folder gave up when Kin made the role's folder anew: it files nothing more, and keeps
 * the client or project it gates (`client:<record>~<file>`), so giving it up opens nothing.
 */
export const released = (role: string, fileId: string) => `${role.split("~")[0]!}~${fileId}`;
/** A role Kin files by; a given-up one is none. */
export const filingRole = (role: string | null) =>
  role === null || role.includes("~") ? null : role;
/** The parts of a role a client or project folder carries: `client:<record>`. */
export const roleRecord = (full: string | null) => {
  if (full === null) return undefined;
  const role = full.split("~")[0]!;
  const at = role.indexOf(":");
  return at > 0 && (role.startsWith("client:") || role.startsWith("project:"))
    ? role.slice(at + 1)
    : undefined;
};

export const rowsBy = (sql: SqlClient.SqlClient, where: Statement.Fragment) =>
  sql<Row>`SELECT ${sql.literal(ROW)} FROM kin_files f WHERE ${where}`;
/** Each of `ids` and every folder above it, by id. */
export const ancestry = Effect.fn("KinFiles.ancestry")(function* (
  orgId: KinOrgId,
  ids: ReadonlyArray<string>,
) {
  const found = new Map<string, Row>();
  if (ids.length === 0) return found;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Row>`WITH RECURSIVE up(file_id, depth) AS (
      SELECT file_id, 0 FROM kin_files WHERE org_id = ${orgId} AND file_id IN ${sql.in([...new Set(ids)])}
      UNION SELECT k.parent_id, up.depth + 1 FROM kin_files k JOIN up ON k.file_id = up.file_id
        WHERE k.org_id = ${orgId} AND k.parent_id IS NOT NULL AND up.depth < ${MAX_DEPTH}
    )
    SELECT ${sql.literal(ROW)} FROM kin_files f
    WHERE f.org_id = ${orgId} AND f.file_id IN (SELECT file_id FROM up)`;
  for (const row of rows) found.set(row.fileId, row);
  return found;
});
/** From the top down to the item itself; empty when an id along the way is gone. */
export const chainIn = (rows: ReadonlyMap<string, Row>, fileId: string) => {
  const chain: Array<Row> = [];
  let at: string | null = fileId;
  while (at !== null && chain.length < MAX_CHAIN) {
    const row = rows.get(at);
    if (row === undefined) return [];
    chain.unshift(row);
    at = row.parentId;
  }
  return at === null ? chain : [];
};

export const viewerOf = Effect.fn("KinFiles.viewerOf")(function* (
  orgId: KinOrgId,
  actor: FilesActor,
) {
  const sql = yield* SqlClient.SqlClient;
  if (actor._tag === "system") return ALL;
  const ids = [...new Set(peopleOf(actor))];
  if (ids.length === 0) return { all: false, people: [] } satisfies Viewer;
  const rows = yield* sql<{ personId: KinPersonId; owner: number; files: number }>`
    SELECT p.person_id AS "personId",
      ${sql.literal(accessSql("p"))} IN ('owner', 'co_owner') AS owner,
      COALESCE(p.sees_docs, 0) AS files
    FROM kin_people p
    WHERE p.org_id = ${orgId} AND p.person_id IN ${sql.in(ids)} AND p.removed_at IS NULL`;
  // Someone the company doesn't know, or who has left, sees nothing: the whole ask does neither.
  if (rows.length !== ids.length) return { all: false, people: [] } satisfies Viewer;
  const people = rows.map((row) => ({
    personId: row.personId,
    owner: row.owner === 1,
    files: row.files === 1,
  }));
  return people.every((person) => person.owner)
    ? ALL
    : ({ all: false, people: people.filter((person) => !person.owner) } satisfies Viewer);
});
/**
 * Which entries each person sees: the clients and projects behind role folders, and each
 * mirrored doc by its reach in Docs now (the doc and its latest version). The mirror runs after
 * the fact, so a doc made private in Docs is closed in Files at once, whatever the index says.
 */
export const recordsSeen = Effect.fn("KinFiles.recordsSeen")(function* (
  orgId: KinOrgId,
  viewer: Viewer,
  rows: Iterable<Row>,
) {
  const seen = new Map<string, ReadonlySet<string>>();
  if (viewer.all) return seen;
  const all = [...rows];
  const records = all.flatMap((row) => roleRecord(row.role) ?? []);
  const docs = all.flatMap((row) => (row.recordId === null ? [] : [row.recordId]));
  // A trashed item is also held to the gates it had when it went to Trash.
  for (const row of all)
    for (const gate of reachIn(row)?.gates ?? []) {
      const at = gate.indexOf("@");
      if (at < 0) records.push(gate);
      else docs.push(gate.slice(0, at));
    }
  for (const person of viewer.people) {
    const set = new Set(yield* teamVisible(orgId, person.personId, [...new Set(records)]));
    for (const id of yield* docsSeen(orgId, person.personId, [...new Set(docs)])) set.add(id);
    seen.set(person.personId, set);
  }
  return seen;
});
/**
 * What gates a node: a client or project behind a role folder, or a mirrored doc at the version
 * Files holds. A doc is open only when that version is the latest and the person reads it in
 * Docs now: while the mirror is behind, it is closed below the owner level.
 */
const gateOf = (node: Row) =>
  roleRecord(node.role) ??
  (node.recordId === null ? undefined : `${node.recordId}@${node.docVersion ?? 0}`);
/** A chain's reach as structure, the same whoever is on the team today. */
export type Reach = { readonly owners: boolean; readonly gates: ReadonlyArray<string> };
export const reachOf = (chain: ReadonlyArray<Row>): Reach => ({
  owners: chain.some((node) => node.audience === "owners" || node.ownersOnly === 1),
  gates: [...new Set(chain.flatMap((node) => gateOf(node) ?? []))].toSorted(),
});
const ReachJson = Schema.fromJsonString(
  Schema.Struct({ owners: Schema.Boolean, gates: Schema.Array(Schema.String) }),
);
export const encodeReach = Schema.encodeEffect(ReachJson);
const readReach = Schema.decodeUnknownOption(ReachJson);
/** The reach a trashed item had when it went to Trash; an unreadable record reads as the owners'. */
export const reachIn = (row: Row): Reach | undefined =>
  row.trashedReach === null
    ? undefined
    : Option.getOrElse(readReach(row.trashedReach), () => ({ owners: true, gates: [] }));
/** `after` lets someone in that `before` kept out: the owners' no longer, or a gate gone. */
export const exceeds = (after: Reach, before: Reach) =>
  !after.owners && (before.owners || before.gates.some((gate) => !after.gates.includes(gate)));
const docsSeen = Effect.fn("KinFiles.docsSeen")(function* (
  orgId: KinOrgId,
  personId: KinPersonId,
  recordIds: ReadonlyArray<string>,
) {
  if (recordIds.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  const reader: KinViewer = viewerOfPeople([personId]);
  const rows = yield* sql<{ recordId: string; version: number }>`SELECT r.record_id AS "recordId",
      pv.version FROM kin_records r
    JOIN kin_doc_versions pv ON pv.org_id = r.org_id AND pv.record_id = r.record_id
      AND pv.version = (SELECT MAX(lv.version) FROM kin_doc_versions lv
        WHERE lv.org_id = r.org_id AND lv.record_id = r.record_id)
    WHERE r.org_id = ${orgId} AND r.register_id = 'docs' AND r.record_id IN ${sql.in(recordIds)}
      AND ${seenBy(sql, reader)} AND ${docVersionSeen(sql, personId)}`;
  return rows.map((row) => `${row.recordId}@${row.version}`);
});
export const sees = (
  viewer: Viewer,
  chain: ReadonlyArray<Row>,
  seen: ReadonlyMap<string, ReadonlySet<string>>,
) =>
  chain.length > 0 &&
  (viewer.all ||
    (viewer.people.length > 0 &&
      viewer.people.every(
        (person) =>
          person.files &&
          chain.every((node) => {
            const gate = gateOf(node);
            const held = seen.get(person.personId);
            const trashed = reachIn(node);
            return (
              node.audience !== "owners" &&
              node.ownersOnly !== 1 &&
              (gate === undefined || held?.has(gate) === true) &&
              (trashed === undefined ||
                (!trashed.owners && trashed.gates.every((one) => held?.has(one) === true)))
            );
          }),
      )));
export const audienceOf = (chain: ReadonlyArray<Row>): KinFileAudience =>
  chain.some((node) => node.audience === "owners" || node.ownersOnly === 1) ? "owners" : "team";

export const trashedIn = (chain: ReadonlyArray<Row>) =>
  chain.some((node) => node.trashedAt !== null);

/** The rows of `ids` this viewer may see, each with its chain; anything else is left out. */
export const visible = Effect.fn("KinFiles.visible")(function* (
  orgId: KinOrgId,
  viewer: Viewer,
  ids: ReadonlyArray<string>,
) {
  const rows = yield* ancestry(orgId, ids);
  const seen = yield* recordsSeen(orgId, viewer, rows.values());
  const out = new Map<string, ReadonlyArray<Row>>();
  for (const id of ids) {
    const chain = chainIn(rows, id);
    if (sees(viewer, chain, seen)) out.set(id, chain);
  }
  return out;
});

const pathText = (chain: ReadonlyArray<Row>) =>
  chain
    .slice(1, -1)
    .map((row) => row.name)
    .join(" › ");

/**
 * Each id as this reader may see it. One they can't see reads as locked; so does one that is
 * gone, unless the reader is the owner level, who sees everything anyway: an id never tells
 * whether a file someone can't see exists.
 */
export const chips = Effect.fn("KinFiles.chips")(function* (
  orgId: KinOrgId,
  actor: FilesActor,
  ids: ReadonlyArray<string>,
) {
  const viewer = yield* viewerOf(orgId, actor);
  const shown = yield* visible(orgId, viewer, ids);
  const known = viewer.all ? yield* ancestry(orgId, ids) : new Map<string, Row>();
  const now = yield* Clock.currentTimeMillis;
  return ids.map((id): KinMessageFileChip => {
    const chain = shown.get(id);
    if (chain === undefined)
      return viewer.all && !known.has(id) ? { _tag: "gone", id } : { _tag: "locked", id };
    const row = chain.at(-1)!;
    if (trashedIn(chain)) {
      const at = chain.findLast((node) => node.trashedAt !== null)!.trashedAt!;
      return {
        _tag: "trashed",
        id,
        name: row.name,
        daysLeft: Math.max(0, Math.ceil((at + TRASH_MS - now) / DAY_MS)),
        restorable: row.trashedAt !== null && row.recordId === null,
      };
    }
    return { _tag: "open", id, name: row.name || "Files", path: pathText(chain), kind: row.kind };
  });
});
