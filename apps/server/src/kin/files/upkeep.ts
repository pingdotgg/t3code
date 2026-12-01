// @effect-diagnostics nodeBuiltinImport:off -- staging a doc's text as a file before it is filed.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type KinChatError, KinDocFile, type KinOrgId, type KinPersonId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import { CHARACTER_ORIGIN } from "../work/docs.ts";
import { iso } from "../work/recordRows.ts";
import { asChatError, disk, type FilesCore, ownersRole } from "./core.ts";
import { type FilesActor, reachOf, roleRecord } from "./visibility.ts";
import { checkName, fileNameOf, nameKey } from "./names.ts";

/**
 * Kin's own filing on top of the service: the folder a role files into, the Docs mirror, the
 * backfill of docs and bills, and the sweep. None of it reads for a person: it files what Kin
 * already keeps, and every step is recorded as the change of whoever made the doc or bill.
 */

/** The design's stat sweep. */
const SWEEP_EVERY = Duration.minutes(10);
const decodeDocFile = Schema.decodeUnknownOption(Schema.fromJsonString(KinDocFile));

export const withUpkeep = (core: FilesCore) => {
  const {
    sql,
    roots,
    rowsBy,
    rootOf,
    ensureFolder,
    lockedChange,
    chainOf,
    addFile,
    newBatch,
    trashItems,
    restoreOne,
    replaceBytes,
    record,
    freeDiskName,
    checkChange,
    placeOf,
    commit,
    relocate,
    touched,
    trashedIn,
    starting,
  } = core.own;
  const { purgeExpired, check } = core;
  const system: FilesActor = { _tag: "system" };
  const folderFor = Effect.fn("KinFiles.folderFor")(function* (
    orgId: KinOrgId,
    role: string,
  ): Effect.fn.Return<string, KinChatError | SqlError, SqlClient.SqlClient> {
    const root = yield* rootOf(orgId);
    const made = starting.find((folder) => folder.role === role);
    if (made !== undefined) {
      const parent = made.parent === null ? root.fileId : yield* folderFor(orgId, made.parent);
      return yield* ensureFolder(orgId, role, made.name, parent, made.audience);
    }
    const record = roleRecord(role);
    if (record !== undefined) {
      const [entry] = yield* sql<{ title: string; partyId: string | null }>`SELECT r.title,
          r.party_id AS "partyId" FROM kin_records r
        WHERE r.org_id = ${orgId} AND r.record_id = ${record}`;
      if (entry === undefined) return yield* folderFor(orgId, "unfiled");
      const parent =
        role.startsWith("project:") && entry.partyId !== null
          ? yield* folderFor(orgId, `client:${entry.partyId}`)
          : yield* folderFor(orgId, "clients");
      return yield* ensureFolder(orgId, role, entry.title, parent, null);
    }
    const month = /^(money\.(?:invoices|quotes|bills)):(\d{4}-\d{2})$/.exec(role);
    if (month !== null) {
      const parent = yield* folderFor(orgId, month[1]!);
      return yield* ensureFolder(orgId, role, month[2]!, parent, null);
    }
    return yield* folderFor(orgId, "unfiled");
  });

  type DocRow = {
    readonly recordId: string;
    readonly title: string;
    readonly state: string;
    readonly partyId: string | null;
    readonly projectId: string | null;
    readonly home: string | null;
    readonly category: string | null;
    readonly originKey: string;
    readonly version: number;
    readonly bodyKind: "markdown" | "file";
    readonly body: string;
    readonly fileJson: string | null;
    readonly versionAt: number;
    readonly actorKind: string;
    readonly actorId: string | null;
    readonly wakeupId: string | null;
  };
  const docOf = (orgId: KinOrgId, recordId: string) =>
    sql<DocRow>`SELECT r.record_id AS "recordId", r.title, r.state, r.party_id AS "partyId",
        r.project_id AS "projectId", json_extract(r.fields_json, '$.home') AS home, r.category,
        r.origin_key AS "originKey",
        v.version, v.body_kind AS "bodyKind", v.body, v.file_json AS "fileJson",
        v.created_at AS "versionAt", v.actor_kind AS "actorKind", v.actor_id AS "actorId",
        v.wakeup_id AS "wakeupId"
      FROM kin_records r JOIN kin_doc_versions v ON v.org_id = r.org_id AND v.record_id = r.record_id
        AND v.version = (SELECT MAX(lv.version) FROM kin_doc_versions lv
          WHERE lv.org_id = r.org_id AND lv.record_id = r.record_id)
      WHERE r.org_id = ${orgId} AND r.record_id = ${recordId} AND r.register_id = 'docs'`;
  /** Who wrote the version, as the change is recorded: Kin never guesses beyond that. */
  const versionActor = (doc: DocRow): FilesActor =>
    doc.actorKind === "person" && doc.actorId !== null
      ? { _tag: "person", personId: doc.actorId as KinPersonId, ownTap: false }
      : doc.actorKind === "agent" && doc.actorId !== null
        ? { _tag: "agent", agentId: doc.actorId, people: [], wakeupId: doc.wakeupId ?? "" }
        : { _tag: "system" };
  /** Where Kin files a doc by role: mail, money by month, its project, client, company, Unfiled. */
  const homeOf = (doc: DocRow, file: KinDocFile | undefined) => {
    const month = iso(doc.versionAt).slice(0, 7);
    if (file?.source?.kind === "mail") return "mail";
    if (file !== undefined && doc.category === "quote") return `money.quotes:${month}`;
    if (file !== undefined && file.number !== null) return `money.invoices:${month}`;
    if (doc.projectId !== null) return `project:${doc.projectId}`;
    if (doc.partyId !== null) return `client:${doc.partyId}`;
    return doc.home === "company" ? "company" : "unfiled";
  };
  const docName = (doc: DocRow, file: KinDocFile | undefined) => {
    if (file === undefined) return fileNameOf(doc.title, ".md");
    const name = checkName(file.name);
    return typeof name === "string" ? name : fileNameOf(file.name, "");
  };
  /** The doc's bytes as a file on disk for the step: its stored file, or its text staged once. */
  const withSource = <A, E, R>(
    doc: DocRow,
    file: KinDocFile | undefined,
    use: (source: { readonly path: string; readonly linkable: boolean }) => Effect.Effect<A, E, R>,
  ) => {
    if (file !== undefined) {
      const path = resolveAttachmentPathById({
        attachmentsDir: roots.attachmentsDir,
        attachmentId: file.attachmentId,
      });
      return path === null ? Effect.undefined : use({ path, linkable: true });
    }
    const staging = NodePath.join(roots.stateDir, "kin", "files-staging");
    const path = NodePath.join(staging, NodeCrypto.randomUUID());
    return Effect.acquireUseRelease(
      disk("stage", async () => {
        await NodeFS.promises.mkdir(staging, { recursive: true });
        await NodeFS.promises.writeFile(path, doc.body, { flag: "wx" });
      }).pipe(Effect.mapError(asChatError)),
      () => use({ path, linkable: false }),
      () => disk("unstage", () => NodeFS.promises.rm(path, { force: true })).pipe(Effect.ignore),
    );
  };
  /**
   * Brings a doc's file in line with the doc: made in its home folder, rewritten when a version
   * is newer, renamed with its title, put in Trash or back with the doc, its label as Docs reads.
   * Agents' characters stay on their page, outside Files.
   */
  const syncDoc = Effect.fn("KinFiles.syncDoc")(function* (orgId: KinOrgId, recordId: string) {
    const [doc] = yield* docOf(orgId, recordId);
    if (doc === undefined || doc.originKey.startsWith(CHARACTER_ORIGIN)) return true;
    yield* rootOf(orgId);
    const file =
      doc.fileJson === null ? undefined : Option.getOrUndefined(decodeDocFile(doc.fileJson));
    const sourceKey = `doc:${recordId}`;
    const dropped = doc.state === "dropped";
    const actor = versionActor(doc);
    // Who may read it is Docs' to say, read live at every open; Kin sets no label of its own,
    // and never clears one a person set. Money and mail are the owners' by rule.
    const home = homeOf(doc, file);
    return yield* lockedChange(
      Effect.gen(function* () {
        const [held] = yield* rowsBy(sql`f.org_id = ${orgId} AND f.source_key = ${sourceKey}`);
        if (held === undefined) {
          // A doc deleted for good from Trash is never filed again while it stays deleted.
          const [filed] = yield* sql`SELECT 1 FROM kin_file_changes
            WHERE org_id = ${orgId} AND source_key = ${sourceKey} LIMIT 1`;
          if (dropped && filed !== undefined) return true;
          const parent = yield* chainOf(orgId, yield* folderFor(orgId, home));
          const made = yield* withSource(doc, file, (source) =>
            addFile(
              orgId,
              actor,
              newBatch(),
              parent,
              { ...source, name: docName(doc, file) },
              {
                mimeType: file?.mimeType ?? "text/markdown",
                recordId,
                sourceKey,
                docVersion: doc.version,
                ...(ownersRole(home.split(":")[0]!)
                  ? { audience: "owners", ownersOnly: true }
                  : {}),
                untrusted: file?.source?.untrusted === true,
              },
            ),
          );
          if (made === undefined) return false;
          if (dropped)
            yield* trashItems(orgId, system, { all: true }, newBatch(), [
              yield* chainOf(orgId, made),
            ]);
          return true;
        }
        let chain = yield* chainOf(orgId, held.fileId);
        if (dropped && held.trashedAt === null && !trashedIn(chain))
          yield* trashItems(orgId, system, { all: true }, newBatch(), [chain]);
        if (!dropped && held.trashedAt !== null)
          yield* restoreOne(orgId, { _tag: "system" }, newBatch(), chain);
        chain = yield* chainOf(orgId, held.fileId);
        if ((held.docVersion ?? 0) < doc.version && !trashedIn(chain)) {
          const wrote = yield* withSource(doc, file, (source) =>
            replaceBytes(orgId, actor, newBatch(), chain, source.path, {
              docVersion: doc.version,
            }).pipe(Effect.as(true)),
          );
          if (wrote === undefined) return false;
        }
        const at = yield* Clock.currentTimeMillis;
        chain = yield* chainOf(orgId, held.fileId);
        const wanted = docName(doc, file);
        if (!trashedIn(chain) && held.parentId !== null && held.name !== wanted) {
          const name = wanted;
          yield* checkChange({
            orgId,
            actor: system,
            viewer: { all: true },
            outcomes: [
              {
                before: reachOf(chain),
                after: [...chain.slice(0, -1), { ...chain.at(-1)!, name }],
              },
            ],
            whenWider: "require",
          });
          const placed = yield* freeDiskName(orgId, held.parentId, name, held.fileId);
          const from = yield* placeOf(orgId, chain);
          const target = NodePath.join(NodePath.dirname(from), placed);
          yield* commit(
            placed === held.diskName
              ? Effect.void
              : relocate(from, target).pipe(Effect.mapError(asChatError)),
            placed === held.diskName ? Effect.void : relocate(target, from),
            Effect.gen(function* () {
              yield* sql`UPDATE kin_files SET name = ${name}, name_key = ${nameKey(name)},
                  disk_name = ${placed}, disk_key = ${nameKey(placed)}
                WHERE org_id = ${orgId} AND file_id = ${held.fileId}`;
              yield* touched(orgId, held.fileId, actor, at);
              yield* record(
                orgId,
                actor,
                newBatch(),
                {
                  fileId: held.fileId,
                  op: "rename",
                  fromParent: held.parentId,
                  fromName: held.name,
                  toParent: held.parentId,
                  toName: name,
                },
                at,
              );
            }),
          );
        }
        return true;
      }),
    );
  });
  type Cursor = { readonly at: unknown; readonly id: string };
  /** Every doc whose file is behind it (missing, an older version, the wrong Trash state), after `after`. */
  const docsBehind = (orgId: KinOrgId, after: Cursor | undefined) =>
    sql<{ recordId: string; createdAt: unknown }>`SELECT r.record_id AS "recordId",
        r.created_at AS "createdAt" FROM kin_records r
      WHERE r.org_id = ${orgId} AND r.register_id = 'docs'
        AND ${after === undefined ? sql`1 = 1` : sql`(r.created_at, r.record_id) > (${after.at as string}, ${after.id})`}
        AND substr(r.origin_key, 1, ${CHARACTER_ORIGIN.length}) <> ${CHARACTER_ORIGIN}
        AND EXISTS (SELECT 1 FROM kin_doc_versions v WHERE v.org_id = r.org_id AND v.record_id = r.record_id)
        AND NOT EXISTS (SELECT 1 FROM kin_files f
          WHERE f.org_id = r.org_id AND f.source_key = 'doc:' || r.record_id
            AND f.doc_version = (SELECT MAX(v.version) FROM kin_doc_versions v
              WHERE v.org_id = r.org_id AND v.record_id = r.record_id)
            AND (f.trashed_at IS NOT NULL) = (r.state = 'dropped'))
        AND NOT (r.state = 'dropped'
          AND NOT EXISTS (SELECT 1 FROM kin_files f
            WHERE f.org_id = r.org_id AND f.source_key = 'doc:' || r.record_id)
          AND EXISTS (SELECT 1 FROM kin_file_changes h
            WHERE h.org_id = r.org_id AND h.source_key = 'doc:' || r.record_id))
      ORDER BY r.created_at, r.record_id LIMIT 200`;
  /** Bills and receipts Kin read, filed once under Money by the month they came in: the owners'. */
  const syncBills = Effect.fn("KinFiles.syncBills")(function* (orgId: KinOrgId) {
    let failed = 0;
    let after: Cursor | undefined;
    for (;;) {
      const bills = yield* sql<{
        sha256: string;
        attachmentId: string;
        name: string;
        mimeType: string;
        addedAt: number;
        addedBy: KinPersonId;
        mailFrom: string | null;
      }>`SELECT b.sha256, b.attachment_id AS "attachmentId", b.name, b.mime_type AS "mimeType",
          b.added_at AS "addedAt", b.added_by_person_id AS "addedBy", b.mail_from AS "mailFrom"
        FROM kin_bill_reads b
        WHERE b.org_id = ${orgId} AND b.state = 'read' AND b.dismissed_at IS NULL
          AND ${after === undefined ? sql`1 = 1` : sql`(b.added_at, b.sha256) > (${after.at as number}, ${after.id})`}
          AND NOT EXISTS (SELECT 1 FROM kin_files f
            WHERE f.org_id = b.org_id AND f.source_key = 'bill:' || b.sha256)
          AND NOT EXISTS (SELECT 1 FROM kin_file_changes h
            WHERE h.org_id = b.org_id AND h.source_key = 'bill:' || b.sha256)
        ORDER BY b.added_at, b.sha256 LIMIT 200`;
      if (bills.length === 0) return failed;
      after = { at: bills.at(-1)!.addedAt, id: bills.at(-1)!.sha256 };
      for (const bill of bills) {
        const path = resolveAttachmentPathById({
          attachmentsDir: roots.attachmentsDir,
          attachmentId: bill.attachmentId,
        });
        if (path === null) {
          failed += 1;
          continue;
        }
        const name = checkName(bill.name);
        const filed = yield* lockedChange(
          Effect.gen(function* () {
            const parent = yield* chainOf(
              orgId,
              yield* folderFor(orgId, `money.bills:${iso(bill.addedAt).slice(0, 7)}`),
            );
            yield* addFile(
              orgId,
              { _tag: "person", personId: bill.addedBy, ownTap: false },
              newBatch(),
              parent,
              {
                path,
                name: typeof name === "string" ? name : fileNameOf(bill.name, ""),
                linkable: true,
              },
              {
                mimeType: bill.mimeType,
                sourceKey: `bill:${bill.sha256}`,
                audience: "owners",
                ownersOnly: true,
                untrusted: bill.mailFrom !== null,
              },
            );
            return true;
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Kin couldn't file a bill in Files.", cause).pipe(Effect.as(false)),
          ),
        );
        if (!filed) failed += 1;
      }
    }
  });
  /**
   * The backfill and the Docs mirror's catch-up: one pass per sweep, idempotent and resumable.
   * A doc or bill that can't be filed is counted and left for the next sweep, never retried here.
   */
  const syncDocs = Effect.fn("KinFiles.syncDocs")(function* (orgId: KinOrgId) {
    yield* rootOf(orgId);
    let failed = 0;
    let after: Cursor | undefined;
    for (;;) {
      const behind = yield* docsBehind(orgId, after);
      if (behind.length === 0) break;
      after = { at: behind.at(-1)!.createdAt, id: behind.at(-1)!.recordId };
      for (const { recordId } of behind) {
        const filed = yield* syncDoc(orgId, recordId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Kin couldn't mirror a doc into Files.", cause).pipe(
              Effect.as(false),
            ),
          ),
        );
        if (filed === false) failed += 1;
      }
    }
    return failed + (yield* syncBills(orgId));
  });
  /**
   * The sweep, every ten minutes: Trash past its 30 days, docs the mirror left behind, and the
   * check, whose disagreements it reports rather than mends.
   */
  const sweep = Effect.fn("KinFiles.sweep")(function* (orgId: KinOrgId) {
    yield* purgeExpired(orgId);
    yield* syncDocs(orgId);
    const report = yield* check(orgId, { _tag: "system" });
    if (report.problems.length > 0)
      yield* Effect.logWarning("Kin Files: the disk and the index disagree.", {
        count: report.problems.length,
        problems: report.problems.slice(0, 20),
      });
  });
  const keepSwept = (orgId: KinOrgId) =>
    sweep(orgId).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Kin's Files sweep failed.", cause)),
      Effect.repeat(Schedule.spaced(SWEEP_EVERY)),
      Effect.asVoid,
    );
  return { ...core, folderFor, syncDoc, syncDocs, sweep, keepSwept };
};
