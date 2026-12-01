// @effect-diagnostics nodeBuiltinImport:off -- the company's tree on disk: lstat, hard links and clones, which Effect's FileSystem lacks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  KIN_FILES_TRASH_DAYS,
  KinChatError,
  type KinAttachment,
  type KinChatId,
  type KinFileAudience,
  type KinFileBy,
  type KinFileChange,
  type KinFileItem,
  type KinFileStep,
  type KinFilesActivityInput,
  type KinFilesChangeResult,
  type KinFilesProblem,
  type KinFilesWhenWider,
  type KinMessageFileChip,
  type KinOrgId,
  type KinPersonId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import type { PendingUploadOwner } from "../../assets/AttachmentUpload.ts";
import {
  createAttachmentId,
  parseAttachmentFileExtension,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import type { KinAttachmentStore } from "../chat/KinAttachmentStore.ts";
import { outsideStamp } from "../lead/OutsideContent.ts";
import { accessSql } from "../people/KinAccess.ts";
import { iso } from "../work/recordRows.ts";
import { teamVisible } from "../work/teamView.ts";
import {
  checkName,
  fileNameOf,
  MAX_DEPTH,
  nameKey,
  numbered,
  splitPath,
  TEMP_PREFIX,
} from "./names.ts";

/**
 * Who asks: a person's own tap in a signed-in client, an agent for the people behind its turn,
 * a person's coding-agent key, or Kin itself (the backfill, the Docs mirror, the sweep). Only a
 * person's own tap may let more people see a file or delete one for good.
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
  | { readonly _tag: "key"; readonly personId: KinPersonId }
  | { readonly _tag: "system" };

/** A restore copy is kept for files up to this size (the design's figure). */
const COPY_MAX_BYTES = 100 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const TRASH_MS = KIN_FILES_TRASH_DAYS * DAY_MS;
/** One disk step for a tap; past it the tap says so and the check looks again. An assumption. */
const DISK_STEP = Duration.seconds(30);

const notFound = new KinChatError({ reason: "not_found", message: "Kin couldn't find that file." });
const refused = (message: string) => new KinChatError({ reason: "not_allowed", message });
const invalid = (message: string) => new KinChatError({ reason: "invalid_state", message });
export const ASK_OWNER =
  "Only a person can let more people see a file, from their own Kin app. Ask the owner to do it.";
export const OUTSIDE_FILES =
  "This turn read text from outside the company, so it can only read files now: it can't move, rename, delete, restore or share one. Say what you'd do; a person can.";
const OWNERS_ONLY = "Only the owner or a co-owner can do that, from their own Kin app.";
const DOC_IN_DOCS = "Rename, delete or bring back a Kin document in Docs for now.";
const HOLDS_DOCS = "This folder holds Kin documents. Delete those in Docs first.";
const TOP = "The top of Files can't be changed.";

type Kind = "folder" | "file";
export type Audience = KinFileAudience | null;
type ByKind = "person" | "agent" | "system";
export type Row = {
  readonly fileId: string;
  readonly serial: number;
  readonly kind: Kind;
  readonly parentId: string | null;
  readonly name: string;
  readonly audience: Audience;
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
  readonly trashedAt: number | null;
  readonly trashedByKind: ByKind | null;
  readonly trashedById: string | null;
};
const ROW = `f.file_id AS "fileId", f.serial, f.kind, f.parent_id AS "parentId", f.name,
  f.audience, f.role, f.record_id AS "recordId",
  (SELECT d.key FROM kin_records d WHERE d.org_id = f.org_id AND d.record_id = f.record_id) AS "docKey",
  f.doc_version AS "docVersion", f.sha256, f.bytes, f.mime_type AS "mimeType", f.untrusted,
  f.changed_at AS "changedAt", f.changed_by_kind AS "changedByKind", f.changed_by_id AS "changedById",
  f.trashed_at AS "trashedAt", f.trashed_by_kind AS "trashedByKind", f.trashed_by_id AS "trashedById"`;

type Person = { readonly personId: KinPersonId; readonly owner: boolean; readonly files: boolean };
/** Every person behind the ask must be able to open an item; the owner level opens everything. */
type Viewer =
  | { readonly all: true }
  | { readonly all: false; readonly people: ReadonlyArray<Person> };
const ALL: Viewer = { all: true };

const byOf = (kind: ByKind | null, id: string | null): KinFileBy =>
  kind === "person" && id !== null
    ? { _tag: "person", personId: id as KinPersonId }
    : kind === "agent" && id !== null
      ? { _tag: "agent", agentId: id as never }
      : { _tag: "system" };
const actorColumns = (actor: FilesActor) =>
  actor._tag === "person" || actor._tag === "key"
    ? { kind: "person" as const, id: actor.personId, forPerson: null, wakeup: null, chat: null }
    : actor._tag === "agent"
      ? {
          kind: "agent" as const,
          id: actor.agentId,
          forPerson: actor.people.length === 1 ? actor.people[0]! : null,
          wakeup: actor.wakeupId,
          chat: actor.chatId ?? null,
        }
      : { kind: "system" as const, id: null, forPerson: null, wakeup: null, chat: null };
const peopleOf = (actor: FilesActor): ReadonlyArray<KinPersonId> =>
  actor._tag === "person" || actor._tag === "key"
    ? [actor.personId]
    : actor._tag === "agent"
      ? actor.people
      : [];
const isOwnTap = (actor: FilesActor) => actor._tag === "person" && actor.ownTap;

/** The parts of a role a client or project folder carries: `client:<record>`. */
export const roleRecord = (role: string | null) => {
  if (role === null) return undefined;
  const at = role.indexOf(":");
  return at > 0 && (role.startsWith("client:") || role.startsWith("project:"))
    ? role.slice(at + 1)
    : undefined;
};

export type DiskFailure = { readonly _tag: "DiskFailure"; readonly code: string | undefined };
export const diskMessage = (failure: DiskFailure, done = "nothing was changed") =>
  failure.code === "ENOSPC"
    ? `Kin's computer is out of space, so ${done}. Free some space and try again.`
    : failure.code === "EACCES" || failure.code === "EPERM" || failure.code === "EROFS"
      ? `Kin can't write in that folder on its computer, so ${done}.`
      : failure.code === "TIMEOUT"
        ? "Kin's computer didn't finish in time, so this may not have happened. Files checks again and will say."
        : failure.code === "LINK"
          ? `A folder on Kin's computer points outside Files, so ${done}. The owner can see it in Files' check.`
          : failure.code === "EEXIST"
            ? `Something of that name is already on Kin's computer there, so ${done}.`
            : `Kin couldn't change that on its computer, so ${done}.`;
export const disk = <A>(label: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause): DiskFailure => ({
      _tag: "DiskFailure",
      code: (cause as NodeJS.ErrnoException | undefined)?.code,
    }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: DISK_STEP,
      orElse: () => Effect.fail<DiskFailure>({ _tag: "DiskFailure", code: "TIMEOUT" }),
    }),
    Effect.withSpan(`KinFiles.disk.${label}`),
  );
export const asChatError = (failure: DiskFailure) => invalid(diskMessage(failure));

const sha256Of = (path: string) =>
  disk(
    "hash",
    () =>
      new Promise<{ sha256: string; bytes: number }>((resolve, reject) => {
        const hash = NodeCrypto.createHash("sha256");
        let bytes = 0;
        NodeFS.createReadStream(path)
          .on("data", (chunk) => {
            bytes += chunk.length;
            hash.update(chunk);
          })
          .on("error", reject)
          .on("end", () => resolve({ sha256: hash.digest("hex"), bytes }));
      }),
  );

export type FilesRoots = { readonly stateDir: string; readonly attachmentsDir: string };

/** The service as `KinFiles` holds it, before the upkeep adds Kin's own filing on top. */
export type FilesCore = ReturnType<typeof build>;

export function build(
  roots: FilesRoots,
  sql: SqlClient.SqlClient,
  store: Option.Option<KinAttachmentStore["Service"]>,
  lock: Semaphore.Semaphore,
) {
  const hashOf = (orgId: string) =>
    NodeCrypto.createHash("sha256").update(orgId).digest("hex").slice(0, 24);
  const rootDir = (orgId: KinOrgId) => NodePath.join(roots.stateDir, "kin", "files", hashOf(orgId));
  const trashDir = (orgId: KinOrgId) =>
    NodePath.join(roots.stateDir, "kin", "files-trash", hashOf(orgId));
  const hubs = new Map<string, PubSub.PubSub<void>>();
  const hubOf = Effect.fn("KinFiles.hub")(function* (orgId: KinOrgId) {
    const held = hubs.get(orgId);
    if (held !== undefined) return held;
    const made = yield* PubSub.sliding<void>(1);
    const hub = hubs.get(orgId) ?? made;
    hubs.set(orgId, hub);
    return hub;
  });
  // Moves `kin.files.subscribe` once the change commits, never for a rollback.
  const announce = (orgId: KinOrgId) =>
    sql.afterCommit(
      Effect.flatMap(hubOf(orgId), (hub) => PubSub.publish(hub, undefined)).pipe(Effect.asVoid),
    );

  const rowsBy = (where: Statement.Fragment) =>
    sql<Row>`SELECT ${sql.literal(ROW)} FROM kin_files f WHERE ${where}`;
  /** Each of `ids` and every folder above it, by id. */
  const ancestry = Effect.fn("KinFiles.ancestry")(function* (
    orgId: KinOrgId,
    ids: ReadonlyArray<string>,
  ) {
    const found = new Map<string, Row>();
    if (ids.length === 0) return found;
    const rows = yield* sql<Row>`WITH RECURSIVE up(file_id, depth) AS (
        SELECT file_id, 0 FROM kin_files WHERE org_id = ${orgId} AND file_id IN ${sql.in([...new Set(ids)])}
        UNION SELECT k.parent_id, up.depth + 1 FROM kin_files k JOIN up ON k.file_id = up.file_id
          WHERE k.org_id = ${orgId} AND k.parent_id IS NOT NULL AND up.depth < ${MAX_DEPTH + 2}
      )
      SELECT ${sql.literal(ROW)} FROM kin_files f
      WHERE f.org_id = ${orgId} AND f.file_id IN (SELECT file_id FROM up)`;
    for (const row of rows) found.set(row.fileId, row);
    return found;
  });
  /** From the top down to the item itself; empty when an id along the way is gone. */
  const chainIn = (rows: ReadonlyMap<string, Row>, fileId: string) => {
    const chain: Array<Row> = [];
    let at: string | null = fileId;
    while (at !== null && chain.length <= MAX_DEPTH + 2) {
      const row = rows.get(at);
      if (row === undefined) return [];
      chain.unshift(row);
      at = row.parentId;
    }
    return at === null ? chain : [];
  };
  const chainOf = Effect.fn("KinFiles.chainOf")(function* (orgId: KinOrgId, fileId: string) {
    return chainIn(yield* ancestry(orgId, [fileId]), fileId);
  });

  const viewerOf = Effect.fn("KinFiles.viewerOf")(function* (orgId: KinOrgId, actor: FilesActor) {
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
  /** Which client and project entries behind role folders each person sees. */
  const recordsSeen = Effect.fn("KinFiles.recordsSeen")(function* (
    orgId: KinOrgId,
    viewer: Viewer,
    rows: Iterable<Row>,
  ) {
    const seen = new Map<string, ReadonlySet<string>>();
    if (viewer.all) return seen;
    const records = [...new Set([...rows].flatMap((row) => roleRecord(row.role) ?? []))];
    for (const person of viewer.people)
      seen.set(person.personId, yield* teamVisible(orgId, person.personId, records));
    return seen;
  });
  const sees = (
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
              const record = roleRecord(node.role);
              return (
                node.audience !== "owners" &&
                (record === undefined || seen.get(person.personId)?.has(record) === true)
              );
            }),
        )));
  const audienceOf = (chain: ReadonlyArray<Row>): KinFileAudience =>
    chain.some((node) => node.audience === "owners") ? "owners" : "team";
  // An item's own label from narrowest to widest: owners, as its folder, team. Any step wider
  // opens it to more people, wherever it sits, so it is a person's own tap.
  const opens = (before: Audience, after: Audience) => {
    const rank = (audience: Audience) => (audience === "owners" ? 0 : audience === null ? 1 : 2);
    return rank(after) > rank(before);
  };
  const trashedIn = (chain: ReadonlyArray<Row>) => chain.some((node) => node.trashedAt !== null);

  /** The rows of `ids` this viewer may see, each with its chain; anything else is left out. */
  const visible = Effect.fn("KinFiles.visible")(function* (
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
  /** One item this viewer may see, live (not in Trash) unless `trashed` is asked; else not found. */
  const seen = Effect.fn("KinFiles.seen")(function* (
    orgId: KinOrgId,
    viewer: Viewer,
    fileId: string,
    where: "live" | "trashed" | "either" = "live",
  ) {
    const chain = (yield* visible(orgId, viewer, [fileId])).get(fileId);
    if (chain === undefined) return yield* notFound;
    const inTrash = trashedIn(chain);
    if ((where === "live" && inTrash) || (where === "trashed" && chain.at(-1)!.trashedAt === null))
      return yield* notFound;
    return chain;
  });

  const itemOf = (chain: ReadonlyArray<Row>, now: number): KinFileItem => {
    const row = chain.at(-1)!;
    const parentAudience = audienceOf(chain.slice(0, -1));
    return {
      id: row.fileId,
      kind: row.kind,
      name: row.name,
      parentId: row.parentId,
      audience: audienceOf(chain),
      ...(row.audience === "owners" && parentAudience === "team"
        ? { narrower: true as const }
        : {}),
      ...(row.role === null ? {} : { role: row.role }),
      ...(row.docKey === null ? {} : { doc: { key: row.docKey } }),
      ...(row.kind === "file" && row.bytes !== null ? { bytes: row.bytes } : {}),
      ...(row.kind === "file" && row.mimeType !== null ? { mimeType: row.mimeType } : {}),
      ...(row.untrusted === 1 ? { untrusted: true as const } : {}),
      changedAt: iso(row.changedAt),
      changedBy: byOf(row.changedByKind, row.changedById),
      ...(row.trashedAt === null
        ? {}
        : {
            trashed: {
              at: iso(row.trashedAt),
              by: byOf(row.trashedByKind, row.trashedById),
              daysLeft: Math.max(0, Math.ceil((row.trashedAt + TRASH_MS - now) / DAY_MS)),
            },
          }),
    };
  };
  const stepsOf = (chain: ReadonlyArray<Row>): ReadonlyArray<KinFileStep> =>
    chain.slice(0, -1).map((row) => ({ id: row.fileId, name: row.name }));
  const pathText = (chain: ReadonlyArray<Row>) =>
    chain
      .slice(1, -1)
      .map((row) => row.name)
      .join(" › ");

  /** Where an item sits on disk: under its deepest trashed folder's Trash slot, else the tree. */
  const diskPathOf = (orgId: KinOrgId, chain: ReadonlyArray<Row>) => {
    let base = rootDir(orgId);
    let from = 1;
    for (let at = chain.length - 1; at >= 1; at -= 1)
      if (chain[at]!.trashedAt !== null) {
        base = NodePath.join(trashDir(orgId), chain[at]!.fileId);
        from = at;
        break;
      }
    return { base, parts: chain.slice(from).map((row) => row.name) };
  };
  const join = (place: { readonly base: string; readonly parts: ReadonlyArray<string> }) =>
    NodePath.join(place.base, ...place.parts);
  /**
   * Refuses a place that leaves its base: every part already on disk must be what it claims, never
   * a link, and the joined path must stay inside the base after resolving.
   */
  const checkPlace = (place: { readonly base: string; readonly parts: ReadonlyArray<string> }) =>
    disk("check", async () => {
      const base = NodePath.resolve(place.base);
      const full = NodePath.resolve(base, ...place.parts);
      if (full !== base && !full.startsWith(`${base}${NodePath.sep}`))
        throw Object.assign(new Error("outside"), { code: "LINK" });
      let at = base;
      for (const part of ["", ...place.parts]) {
        at = part === "" ? at : NodePath.join(at, part);
        const info = await NodeFS.promises.lstat(at).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code === "ENOENT") return undefined;
          throw cause;
        });
        if (info === undefined) return;
        if (info.isSymbolicLink()) throw Object.assign(new Error("link"), { code: "LINK" });
      }
    });
  const placeOf = Effect.fn("KinFiles.placeOf")(function* (
    orgId: KinOrgId,
    chain: ReadonlyArray<Row>,
  ) {
    const place = diskPathOf(orgId, chain);
    yield* checkPlace(place).pipe(Effect.mapError(asChatError));
    return join(place);
  });
  const statOf = (path: string) =>
    disk("stat", () =>
      NodeFS.promises.lstat(path).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return undefined;
        throw cause;
      }),
    );
  /** Puts `write`'s result at `target`, never over anything there: a temp beside it, then a link. */
  const placeNew = (target: string, write: (temp: string) => Promise<unknown>) =>
    disk("place", async () => {
      const temp = NodePath.join(
        NodePath.dirname(target),
        `${TEMP_PREFIX}${NodeCrypto.randomUUID()}`,
      );
      try {
        await write(temp);
        await NodeFS.promises.link(temp, target);
      } finally {
        await NodeFS.promises.rm(temp, { force: true });
      }
      return (await NodeFS.promises.lstat(target)).ino;
    });
  const cloneTo = (source: string) => (temp: string) =>
    NodeFS.promises.copyFile(source, temp, NodeFS.constants.COPYFILE_FICLONE);
  const renameOnDisk = (from: string, to: string) =>
    disk("rename", async () => {
      if ((await NodeFS.promises.lstat(to).catch(() => undefined)) !== undefined)
        throw Object.assign(new Error("exists"), { code: "EEXIST" });
      await NodeFS.promises.mkdir(NodePath.dirname(to), { recursive: true });
      await NodeFS.promises.rename(from, to);
    });
  const removeInTrash = (orgId: KinOrgId, path: string) =>
    disk("remove", async () => {
      const trash = NodePath.resolve(trashDir(orgId));
      const full = NodePath.resolve(path);
      // Deleting for good only ever happens inside Kin's Trash folder.
      if (!full.startsWith(`${trash}${NodePath.sep}`))
        throw Object.assign(new Error("outside"), { code: "LINK" });
      await NodeFS.promises.rm(full, { recursive: true, force: true });
    });

  const copyPath = (attachmentId: string) => {
    const extension = parseAttachmentFileExtension(attachmentId);
    return extension === null
      ? null
      : resolveAttachmentRelativePath({
          attachmentsDir: roots.attachmentsDir,
          relativePath: `${attachmentId}.${extension}`,
        });
  };
  const copyOf = Effect.fn("KinFiles.copyOf")(function* (orgId: KinOrgId, sha: string | null) {
    if (sha === null) return undefined;
    const [row] = yield* sql<{ attachmentId: string; bytes: number }>`SELECT
        attachment_id AS "attachmentId", bytes FROM kin_file_copies
      WHERE org_id = ${orgId} AND sha256 = ${sha}`;
    if (row === undefined) return undefined;
    const path = resolveAttachmentPathById({
      attachmentsDir: roots.attachmentsDir,
      attachmentId: row.attachmentId,
    });
    return path === null ? undefined : { ...row, path };
  });
  /**
   * Keeps the restore copy of these bytes, once per content: a hard link when `source` is already
   * in the store (no extra space), else a clone where the disk has them, else a real copy.
   */
  const keepCopy = Effect.fn("KinFiles.keepCopy")(function* (
    orgId: KinOrgId,
    source: { readonly path: string; readonly name: string; readonly linkable: boolean },
    content: { readonly sha256: string; readonly bytes: number },
  ) {
    if (content.bytes > COPY_MAX_BYTES) return undefined;
    const held = yield* copyOf(orgId, content.sha256);
    if (held !== undefined) return held.attachmentId;
    const extension = NodePath.extname(source.name).slice(1) || "bin";
    const attachmentId = createAttachmentId("kin-chat", extension);
    const target = attachmentId === null ? null : copyPath(attachmentId);
    if (attachmentId === null || target === null)
      return yield* invalid(diskMessage({ _tag: "DiskFailure", code: undefined }));
    yield* disk("copy", async () => {
      await NodeFS.promises.mkdir(roots.attachmentsDir, { recursive: true });
      if (source.linkable)
        try {
          await NodeFS.promises.link(source.path, target);
          return;
        } catch {
          // Another disk: copy it instead.
        }
      await NodeFS.promises.copyFile(
        source.path,
        target,
        NodeFS.constants.COPYFILE_FICLONE | NodeFS.constants.COPYFILE_EXCL,
      );
    }).pipe(Effect.mapError(asChatError));
    const now = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO kin_file_copies (org_id, sha256, attachment_id, bytes, made_at)
      VALUES (${orgId}, ${content.sha256}, ${attachmentId}, ${content.bytes}, ${now})
      ON CONFLICT (org_id, sha256) DO NOTHING`;
    return attachmentId;
  });
  /** Copies no file and no change of the last 30 days still names: only time, or emptying Trash. */
  const dropUnusedCopies = Effect.fn("KinFiles.dropUnusedCopies")(function* (orgId: KinOrgId) {
    const now = yield* Clock.currentTimeMillis;
    const unused = yield* sql<{ sha256: string; attachmentId: string }>`SELECT c.sha256,
        c.attachment_id AS "attachmentId" FROM kin_file_copies c
      WHERE c.org_id = ${orgId}
        AND NOT EXISTS (SELECT 1 FROM kin_files f WHERE f.org_id = c.org_id AND f.sha256 = c.sha256)
        AND NOT EXISTS (SELECT 1 FROM kin_file_changes h WHERE h.org_id = c.org_id
          AND h.at > ${now - TRASH_MS} AND c.sha256 IN (h.before_sha, h.after_sha))`;
    for (const copy of unused) {
      const path = copyPath(copy.attachmentId);
      if (path !== null)
        yield* disk("dropCopy", () => NodeFS.promises.rm(path, { force: true })).pipe(
          Effect.ignore,
        );
      yield* sql`DELETE FROM kin_file_copies WHERE org_id = ${orgId} AND sha256 = ${copy.sha256}`;
    }
  });

  const nextSerial = Effect.fn("KinFiles.nextSerial")(function* (orgId: KinOrgId) {
    const [row] = yield* sql<{ next: number }>`SELECT COALESCE(MAX(serial), 0) + 1 AS next
      FROM kin_files WHERE org_id = ${orgId}`;
    return row?.next ?? 1;
  });
  type NewRow = {
    readonly kind: Kind;
    readonly parentId: string | null;
    readonly name: string;
    readonly audience?: Audience;
    readonly role?: string | null;
    readonly recordId?: string | null;
    readonly sourceKey?: string | null;
    readonly docVersion?: number | null;
    readonly sha256?: string | null;
    readonly bytes?: number | null;
    readonly mimeType?: string | null;
    readonly inode?: number | null;
    readonly untrusted?: boolean;
    readonly trashed?: boolean;
  };
  const insertRow = Effect.fn("KinFiles.insertRow")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    row: NewRow,
    at: number,
  ) {
    const serial = yield* nextSerial(orgId);
    const fileId = `F-${serial}`;
    const by = actorColumns(actor);
    yield* sql`INSERT INTO kin_files (org_id, file_id, serial, kind, parent_id, name, name_key,
        audience, role, record_id, source_key, doc_version, sha256, bytes, mime_type, inode, untrusted,
        created_at, changed_at, changed_by_kind, changed_by_id, trashed_at, trashed_by_kind,
        trashed_by_id)
      VALUES (${orgId}, ${fileId}, ${serial}, ${row.kind}, ${row.parentId}, ${row.name},
        ${row.parentId === null ? "" : nameKey(row.name)}, ${row.audience ?? null},
        ${row.role ?? null}, ${row.recordId ?? null}, ${row.sourceKey ?? null},
        ${row.docVersion ?? null},
        ${row.sha256 ?? null}, ${row.bytes ?? null}, ${row.mimeType ?? null},
        ${row.inode === null || row.inode === undefined ? null : String(row.inode)},
        ${row.untrusted === true ? 1 : 0}, ${at}, ${at}, ${by.kind}, ${by.id},
        ${row.trashed === true ? at : null}, ${row.trashed === true ? by.kind : null},
        ${row.trashed === true ? by.id : null})`;
    return fileId;
  });
  type ChangeRow = {
    readonly fileId: string;
    readonly op: KinFileChange["op"];
    readonly fromParent?: string | null;
    readonly fromName?: string | null;
    readonly toParent?: string | null;
    readonly toName?: string | null;
    readonly beforeSha?: string | null;
    readonly afterSha?: string | null;
    readonly beforeAudience?: Audience;
    readonly afterAudience?: Audience;
  };
  const record = Effect.fn("KinFiles.record")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    change: ChangeRow,
    at: number,
  ) {
    const by = actorColumns(actor);
    yield* sql`INSERT INTO kin_file_changes (org_id, batch_id, file_id, source_key, op, actor_kind,
        actor_id, for_person_id, wakeup_id, chat_id, from_parent, from_name, to_parent, to_name,
        before_sha, after_sha, before_audience, after_audience, at)
      VALUES (${orgId}, ${batchId}, ${change.fileId},
        (SELECT source_key FROM kin_files WHERE org_id = ${orgId} AND file_id = ${change.fileId}),
        ${change.op}, ${by.kind}, ${by.id},
        ${by.forPerson}, ${by.wakeup}, ${by.chat}, ${change.fromParent ?? null},
        ${change.fromName ?? null}, ${change.toParent ?? null}, ${change.toName ?? null},
        ${change.beforeSha ?? null}, ${change.afterSha ?? null}, ${change.beforeAudience ?? null},
        ${change.afterAudience ?? null}, ${at})`;
    yield* announce(orgId);
  });
  const touched = (orgId: KinOrgId, fileId: string, actor: FilesActor, at: number) => {
    const by = actorColumns(actor);
    return sql`UPDATE kin_files SET changed_at = ${at}, changed_by_kind = ${by.kind},
      changed_by_id = ${by.id} WHERE org_id = ${orgId} AND file_id = ${fileId}`;
  };
  const newBatch = () => `fb-${NodeCrypto.randomUUID()}`;
  /** Disk first, then the index in one transaction; a failed commit puts the disk back. */
  const commit = Effect.fn("KinFiles.commit")(function* <A, E, R>(
    onDisk: Effect.Effect<void, KinChatError>,
    putBack: Effect.Effect<void, DiskFailure>,
    index: Effect.Effect<A, E, R>,
  ) {
    yield* onDisk;
    return yield* sql
      .withTransaction(index)
      .pipe(
        Effect.tapError(() =>
          putBack.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Kin couldn't put a file back after a failed change.", cause),
            ),
          ),
        ),
      );
  });

  /** A turn that read outside text may read files it could already read, and change none. */
  const guardChange = Effect.fn("KinFiles.guardChange")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
  ) {
    if (actor._tag !== "agent") return;
    const stamp = yield* outsideStamp({ orgId, wakeupId: actor.wakeupId as never });
    if (stamp !== undefined) return yield* refused(OUTSIDE_FILES);
  });
  /** Widening is a person's own tap, at the owner level; anyone else is told to ask the owner. */
  const guardWiden = (actor: FilesActor, viewer: Viewer) =>
    !isOwnTap(actor)
      ? Effect.fail(refused(ASK_OWNER))
      : !viewer.all
        ? Effect.fail(refused(OWNERS_ONLY))
        : Effect.void;
  const lockedChange = <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermits(1)(effect);

  /** Who among the company's people would newly see an item placed under `chain`. */
  const gainsOf = Effect.fn("KinFiles.gains")(function* (
    orgId: KinOrgId,
    chain: ReadonlyArray<Row>,
  ) {
    const team = yield* sql<{
      personId: KinPersonId;
      name: string;
    }>`SELECT p.person_id AS "personId",
        p.display_name AS name FROM kin_people p
      WHERE p.org_id = ${orgId} AND p.removed_at IS NULL AND COALESCE(p.sees_docs, 0) = 1
        AND ${sql.literal(accessSql("p"))} NOT IN ('owner', 'co_owner')
      ORDER BY p.display_name, p.person_id`;
    const out: Array<{ personId: KinPersonId; name: string }> = [];
    for (const person of team) {
      const viewer: Viewer = {
        all: false,
        people: [{ personId: person.personId, owner: false, files: true }],
      };
      const seen = yield* recordsSeen(orgId, viewer, chain);
      if (sees(viewer, chain, seen)) out.push(person);
    }
    return out;
  });

  const STARTING: ReadonlyArray<{
    readonly role: string;
    readonly name: string;
    readonly parent: string | null;
    readonly audience: Audience;
  }> = [
    { role: "clients", name: "Clients", parent: null, audience: "team" },
    { role: "company", name: "Company", parent: null, audience: "team" },
    { role: "money", name: "Money", parent: null, audience: "owners" },
    { role: "money.invoices", name: "Invoices", parent: "money", audience: null },
    { role: "money.quotes", name: "Quotes", parent: "money", audience: null },
    { role: "money.bills", name: "Bills and receipts", parent: "money", audience: null },
    { role: "mail", name: "From mail", parent: null, audience: "owners" },
    { role: "unfiled", name: "Unfiled", parent: null, audience: "team" },
  ];
  const ready = new Set<string>();
  const roleRow = Effect.fn("KinFiles.roleRow")(function* (orgId: KinOrgId, role: string) {
    const [row] = yield* rowsBy(
      sql`f.org_id = ${orgId} AND f.role = ${role} AND f.trashed_at IS NULL`,
    );
    return row;
  });
  const freeName = Effect.fn("KinFiles.freeName")(function* (
    orgId: KinOrgId,
    parentId: string,
    name: string,
  ) {
    for (let n = 1; n < 1000; n += 1) {
      const candidate = n === 1 ? name : numbered(name, n);
      const [taken] = yield* sql`SELECT 1 FROM kin_files WHERE org_id = ${orgId}
        AND parent_id = ${parentId} AND name_key = ${nameKey(candidate)} AND trashed_at IS NULL`;
      if (taken === undefined) return candidate;
    }
    return yield* invalid("Too many files of that name in this folder.");
  });
  /** A folder Kin makes for a role, made again if it was trashed; filed by role, never by name. */
  const ensureFolder = Effect.fn("KinFiles.ensureFolder")(function* (
    orgId: KinOrgId,
    role: string,
    name: string,
    parentId: string,
    audience: Audience,
  ) {
    const held = yield* roleRow(orgId, role);
    if (held !== undefined) return held.fileId;
    const parentChain = yield* chainOf(orgId, parentId);
    const free = yield* freeName(orgId, parentId, fileNameOf(name, ""));
    const target = NodePath.join(yield* placeOf(orgId, parentChain), free);
    yield* disk("mkdir", () => NodeFS.promises.mkdir(target, { recursive: true })).pipe(
      Effect.mapError(asChatError),
    );
    const at = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const fileId = yield* insertRow(
          orgId,
          { _tag: "system" },
          { kind: "folder", parentId, name: free, audience, role },
          at,
        );
        yield* record(
          orgId,
          { _tag: "system" },
          newBatch(),
          { fileId, op: "make", toParent: parentId, toName: free },
          at,
        );
        return fileId;
      }),
    );
  });
  /** The top of the tree and Kin's starting folders, once per run. */
  const ensureTree = Effect.fn("KinFiles.ensureTree")(function* (orgId: KinOrgId) {
    if (ready.has(orgId)) return;
    yield* disk("root", () => NodeFS.promises.mkdir(rootDir(orgId), { recursive: true })).pipe(
      Effect.mapError(asChatError),
    );
    yield* checkPlace({ base: rootDir(orgId), parts: [] }).pipe(Effect.mapError(asChatError));
    const [top] = yield* rowsBy(sql`f.org_id = ${orgId} AND f.parent_id IS NULL`);
    let rootId = top?.fileId;
    if (rootId === undefined) {
      const at = yield* Clock.currentTimeMillis;
      rootId = yield* sql.withTransaction(
        insertRow(
          orgId,
          { _tag: "system" },
          { kind: "folder", parentId: null, name: "", audience: "team" },
          at,
        ),
      );
    }
    for (const folder of STARTING) {
      const parent =
        folder.parent === null
          ? rootId
          : ((yield* roleRow(orgId, folder.parent))?.fileId ?? rootId);
      yield* ensureFolder(orgId, folder.role, folder.name, parent, folder.audience);
    }
    ready.add(orgId);
  });
  const rootOf = Effect.fn("KinFiles.rootOf")(function* (orgId: KinOrgId) {
    yield* ensureTree(orgId);
    const [top] = yield* rowsBy(sql`f.org_id = ${orgId} AND f.parent_id IS NULL`);
    if (top === undefined) return yield* notFound;
    return top;
  });
  /** The folder for a role, making it and the roles above it as needed. */

  const list = Effect.fn("KinFiles.list")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    input: {
      readonly folderId?: string | undefined;
      readonly view?: "trash" | "recent" | undefined;
    },
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    const root = yield* rootOf(orgId);
    const now = yield* Clock.currentTimeMillis;
    if (input.view !== undefined) {
      const candidates =
        input.view === "trash"
          ? yield* sql<{ fileId: string }>`SELECT file_id AS "fileId" FROM kin_files
              WHERE org_id = ${orgId} AND trashed_at IS NOT NULL ORDER BY trashed_at DESC LIMIT 500`
          : yield* sql<{ fileId: string }>`SELECT file_id AS "fileId" FROM kin_files
              WHERE org_id = ${orgId} AND kind = 'file' AND trashed_at IS NULL
              ORDER BY changed_at DESC, serial DESC LIMIT 200`;
      const shown = yield* visible(
        orgId,
        viewer,
        candidates.map((row) => row.fileId),
      );
      const items = [...shown.values()]
        .filter((chain) => (input.view === "trash" ? true : !trashedIn(chain)))
        .slice(0, input.view === "recent" ? 50 : 500)
        .map((chain) => itemOf(chain, now));
      return { path: [], items };
    }
    const folderChain = yield* seen(orgId, viewer, input.folderId ?? root.fileId);
    const folder = folderChain.at(-1)!;
    if (folder.kind !== "folder") return yield* notFound;
    const children = yield* rowsBy(
      sql`f.org_id = ${orgId} AND f.parent_id = ${folder.fileId} AND f.trashed_at IS NULL`,
    );
    const rows = new Map(folderChain.map((row) => [row.fileId, row]));
    for (const child of children) rows.set(child.fileId, child);
    const seenRecords = yield* recordsSeen(orgId, viewer, rows.values());
    const items = children
      .map((child) => [...folderChain, child])
      .filter((chain) => sees(viewer, chain, seenRecords))
      .toSorted((a, b) =>
        a.at(-1)!.kind !== b.at(-1)!.kind
          ? a.at(-1)!.kind === "folder"
            ? -1
            : 1
          : a.at(-1)!.name.localeCompare(b.at(-1)!.name),
      )
      .map((chain) => itemOf(chain, now));
    return { folder: itemOf(folderChain, now), path: stepsOf(folderChain), items };
  });

  const resolvePath = Effect.fn("KinFiles.resolvePath")(function* (
    orgId: KinOrgId,
    viewer: Viewer,
    path: string,
  ) {
    const names = splitPath(path);
    if (!Array.isArray(names)) return yield* notFound;
    let at = (yield* rootOf(orgId)).fileId;
    for (const name of names) {
      const [next] = yield* sql<{ fileId: string }>`SELECT file_id AS "fileId" FROM kin_files
        WHERE org_id = ${orgId} AND parent_id = ${at} AND name_key = ${nameKey(name)}
          AND trashed_at IS NULL`;
      if (next === undefined) return yield* notFound;
      at = next.fileId;
    }
    return yield* seen(orgId, viewer, at);
  });

  const get = Effect.fn("KinFiles.get")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    input: { readonly id: string } | { readonly path: string },
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    const chain =
      "id" in input
        ? yield* seen(orgId, viewer, input.id, "either")
        : yield* resolvePath(orgId, viewer, input.path);
    const row = chain.at(-1)!;
    const now = yield* Clock.currentTimeMillis;
    const copy =
      row.kind === "file" && !trashedIn(chain) ? yield* copyOf(orgId, row.sha256) : undefined;
    return {
      item: itemOf(chain, now),
      path: stepsOf(chain),
      ...(copy === undefined
        ? {}
        : {
            open: {
              attachmentId: copy.attachmentId,
              name: row.name,
              mimeType: row.mimeType ?? "application/octet-stream",
              bytes: copy.bytes,
            },
          }),
    };
  });

  const search = Effect.fn("KinFiles.search")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    query: string,
    limit = 50,
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    const key = nameKey(query.trim());
    if (key.length === 0) return { hits: [] };
    const candidates = yield* sql<{ fileId: string }>`SELECT file_id AS "fileId" FROM kin_files
      WHERE org_id = ${orgId} AND parent_id IS NOT NULL AND trashed_at IS NULL
        AND instr(name_key, ${key}) > 0
      ORDER BY changed_at DESC, serial DESC LIMIT 500`;
    const shown = yield* visible(
      orgId,
      viewer,
      candidates.map((row) => row.fileId),
    );
    const now = yield* Clock.currentTimeMillis;
    const hits = [...shown.values()]
      .filter((chain) => !trashedIn(chain))
      .slice(0, limit)
      .map((chain) => ({ item: itemOf(chain, now), path: stepsOf(chain) }));
    return { hits };
  });

  const changed = (
    batchId: string,
    items: ReadonlyArray<KinFileItem>,
    placed?: ReadonlyArray<{
      readonly id: string;
      readonly folder: KinFileStep;
      readonly elsewhere: boolean;
      readonly renamed?: string;
    }>,
  ): KinFilesChangeResult => ({
    _tag: "changed",
    batchId,
    items,
    ...(placed === undefined ? {} : { placed }),
  });
  const itemsOf = Effect.fn("KinFiles.itemsOf")(function* (
    orgId: KinOrgId,
    viewer: Viewer,
    ids: ReadonlyArray<string>,
  ) {
    const shown = yield* visible(orgId, viewer, ids);
    const now = yield* Clock.currentTimeMillis;
    return ids.flatMap((id) => {
      const chain = shown.get(id);
      return chain === undefined ? [] : [itemOf(chain, now)];
    });
  });
  const liveFolder = Effect.fn("KinFiles.liveFolder")(function* (
    orgId: KinOrgId,
    viewer: Viewer,
    folderId: string,
  ) {
    const chain = yield* seen(orgId, viewer, folderId);
    if (chain.at(-1)!.kind !== "folder") return yield* invalid("That isn't a folder.");
    if (chain.length > MAX_DEPTH) return yield* invalid("That folder is deeper than Files goes.");
    return chain;
  });
  const takenIn = Effect.fn("KinFiles.takenIn")(function* (
    orgId: KinOrgId,
    parentId: string,
    name: string,
    except?: string,
  ) {
    const [taken] = yield* sql`SELECT 1 FROM kin_files WHERE org_id = ${orgId}
      AND parent_id = ${parentId} AND name_key = ${nameKey(name)} AND trashed_at IS NULL
      AND file_id <> ${except ?? ""}`;
    return taken !== undefined;
  });
  const nameOrFail = (raw: string) => {
    const name = checkName(raw);
    return typeof name === "string" ? Effect.succeed(name) : Effect.fail(invalid(name.refused));
  };

  const makeFolder = Effect.fn("KinFiles.makeFolder")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    parentId: string,
    rawName: string,
  ) {
    yield* guardChange(orgId, actor);
    const name = yield* nameOrFail(rawName);
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    return yield* lockedChange(
      Effect.gen(function* () {
        const parent = yield* liveFolder(orgId, viewer, parentId);
        if (yield* takenIn(orgId, parentId, name))
          return yield* invalid(`This folder already holds something named "${name}".`);
        const target = NodePath.join(yield* placeOf(orgId, parent), name);
        const batchId = newBatch();
        const at = yield* Clock.currentTimeMillis;
        const fileId = yield* commit(
          disk("mkdir", () => NodeFS.promises.mkdir(target)).pipe(Effect.mapError(asChatError)),
          disk("rmdir", () => NodeFS.promises.rmdir(target)),
          Effect.gen(function* () {
            const fileId = yield* insertRow(orgId, actor, { kind: "folder", parentId, name }, at);
            yield* record(
              orgId,
              actor,
              batchId,
              { fileId, op: "make", toParent: parentId, toName: name },
              at,
            );
            return fileId;
          }),
        );
        return changed(batchId, yield* itemsOf(orgId, viewer, [fileId]));
      }),
    );
  });

  /** A new file from bytes already on disk at `source`, with its restore copy kept first. */
  const addFile = Effect.fn("KinFiles.addFile")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    parentChain: ReadonlyArray<Row>,
    source: { readonly path: string; readonly name: string; readonly linkable: boolean },
    extra: Partial<NewRow> & { readonly mimeType: string },
    op: "make" | "copy" = "make",
  ) {
    const parent = parentChain.at(-1)!;
    const content = yield* sha256Of(source.path).pipe(Effect.mapError(asChatError));
    yield* keepCopy(orgId, source, content);
    const name = yield* freeName(orgId, parent.fileId, source.name);
    const target = NodePath.join(yield* placeOf(orgId, parentChain), name);
    const at = yield* Clock.currentTimeMillis;
    let inode: number | null = null;
    return yield* commit(
      placeNew(target, cloneTo(source.path)).pipe(
        Effect.tap((ino) => Effect.sync(() => (inode = ino))),
        Effect.asVoid,
        Effect.mapError(asChatError),
      ),
      disk("unplace", () => NodeFS.promises.rm(target, { force: true })),
      Effect.gen(function* () {
        const fileId = yield* insertRow(
          orgId,
          actor,
          {
            kind: "file",
            parentId: parent.fileId,
            name,
            sha256: content.sha256,
            bytes: content.bytes,
            inode,
            untrusted:
              actor._tag === "agent" &&
              (yield* outsideStamp({ orgId, wakeupId: actor.wakeupId as never })) !== undefined,
            ...extra,
          },
          at,
        );
        yield* record(
          orgId,
          actor,
          batchId,
          {
            fileId,
            op,
            toParent: parent.fileId,
            toName: name,
            afterSha: content.sha256,
          },
          at,
        );
        return fileId;
      }),
    );
  });

  const upload = Effect.fn("KinFiles.upload")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    parentId: string,
    attachments: ReadonlyArray<KinAttachment>,
    uploader: PendingUploadOwner,
  ) {
    if (Option.isNone(store)) return yield* invalid("Uploads aren't available on this host.");
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    yield* liveFolder(orgId, viewer, parentId);
    const names = attachments.map((attachment) => checkName(attachment.name));
    const bad = names.find((name) => typeof name !== "string");
    if (bad !== undefined && typeof bad !== "string") return yield* invalid(bad.refused);
    const claimed = yield* store.value.claim(attachments, uploader);
    return yield* lockedChange(
      Effect.gen(function* () {
        const parent = yield* liveFolder(orgId, viewer, parentId);
        const batchId = newBatch();
        const ids: Array<string> = [];
        for (const attachment of claimed.attachments) {
          const path = resolveAttachmentPathById({
            attachmentsDir: roots.attachmentsDir,
            attachmentId: attachment.id,
          });
          if (path === null) return yield* notFound;
          ids.push(
            yield* addFile(
              orgId,
              actor,
              batchId,
              parent,
              { path, name: checkName(attachment.name) as string, linkable: true },
              { mimeType: attachment.mimeType },
            ),
          );
          // The upload's own file is now the restore copy or a duplicate of one: drop the duplicate.
          const [kept] = yield* sql`SELECT 1 FROM kin_file_copies
            WHERE org_id = ${orgId} AND attachment_id = ${attachment.id}`;
          if (kept === undefined) yield* store.value.remove([attachment.id]);
        }
        return changed(batchId, yield* itemsOf(orgId, viewer, ids));
      }),
    ).pipe(Effect.tapError(() => store.value.release(claimed)));
  });

  /** Whether placing the item under `toChain` (keeping its own label) widens who may open it. */
  const widens = (from: ReadonlyArray<Row>, toChain: ReadonlyArray<Row>) =>
    audienceOf(from) === "owners" && audienceOf([...toChain, from.at(-1)!]) === "team";

  const moveOrCopy = (op: "move" | "copy") =>
    Effect.fn(`KinFiles.${op}`)(function* (
      orgId: KinOrgId,
      actor: FilesActor,
      ids: ReadonlyArray<string>,
      toId: string,
      whenWider?: KinFilesWhenWider,
    ) {
      yield* guardChange(orgId, actor);
      const viewer = yield* viewerOf(orgId, actor);
      yield* rootOf(orgId);
      return yield* lockedChange(
        Effect.gen(function* () {
          const to = yield* liveFolder(orgId, viewer, toId);
          const chains: Array<ReadonlyArray<Row>> = [];
          for (const id of new Set(ids)) {
            const chain = yield* seen(orgId, viewer, id);
            const row = chain.at(-1)!;
            if (row.parentId === null) return yield* invalid(TOP);
            if (to.some((node) => node.fileId === row.fileId))
              return yield* invalid("A folder can't go inside itself.");
            if (op === "move" && row.parentId === toId) continue;
            if (op === "copy" && row.recordId !== null && row.kind === "folder")
              return yield* invalid(DOC_IN_DOCS);
            chains.push(chain);
          }
          const wider = chains.filter((chain) => widens(chain, to));
          if (wider.length > 0 && whenWider !== "keepNarrow") {
            if (whenWider === "widen") yield* guardWiden(actor, viewer);
            else if (isOwnTap(actor) && viewer.all)
              return {
                _tag: "wider",
                gains: yield* gainsOf(orgId, to),
              } satisfies KinFilesChangeResult;
            else return yield* refused(ASK_OWNER);
          }
          const keepNarrow = new Set(
            whenWider === "keepNarrow" ? wider.map((chain) => chain.at(-1)!.fileId) : [],
          );
          const batchId = newBatch();
          const out: Array<string> = [];
          const toPath = yield* placeOf(orgId, to);
          for (const chain of chains) {
            const row = chain.at(-1)!;
            const from = yield* placeOf(orgId, chain);
            const at = yield* Clock.currentTimeMillis;
            if (op === "move") {
              if (yield* takenIn(orgId, toId, row.name))
                return yield* invalid(
                  `"${to.at(-1)!.name || "Files"}" already holds something named "${row.name}".`,
                );
              const target = NodePath.join(toPath, row.name);
              yield* commit(
                renameOnDisk(from, target).pipe(Effect.mapError(asChatError)),
                disk("unmove", () => NodeFS.promises.rename(target, from)),
                Effect.gen(function* () {
                  yield* sql`UPDATE kin_files SET parent_id = ${toId},
                      audience = ${keepNarrow.has(row.fileId) ? "owners" : row.audience}
                    WHERE org_id = ${orgId} AND file_id = ${row.fileId}`;
                  yield* touched(orgId, row.fileId, actor, at);
                  yield* record(
                    orgId,
                    actor,
                    batchId,
                    {
                      fileId: row.fileId,
                      op: "move",
                      fromParent: row.parentId,
                      fromName: row.name,
                      toParent: toId,
                      toName: row.name,
                    },
                    at,
                  );
                  if (keepNarrow.has(row.fileId) && row.audience !== "owners")
                    yield* record(
                      orgId,
                      actor,
                      batchId,
                      {
                        fileId: row.fileId,
                        op: "label",
                        fromParent: toId,
                        toParent: toId,
                        beforeAudience: row.audience,
                        afterAudience: "owners",
                      },
                      at,
                    );
                }),
              );
              out.push(row.fileId);
            } else {
              const copied = yield* copyTree(
                orgId,
                actor,
                batchId,
                chain,
                to,
                keepNarrow.has(row.fileId),
              );
              out.push(copied);
            }
          }
          return changed(batchId, yield* itemsOf(orgId, viewer, out));
        }),
      );
    });

  /** A copy of a file or a whole folder, each file with its own row; a doc's copy is a plain file. */
  const copyTree = Effect.fn("KinFiles.copyTree")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
    to: ReadonlyArray<Row>,
    keepNarrow: boolean,
  ): Effect.fn.Return<string, KinChatError | SqlError, SqlClient.SqlClient> {
    const row = chain.at(-1)!;
    const narrow = keepNarrow ? "owners" : row.audience;
    if (row.kind === "file") {
      const from = yield* placeOf(orgId, chain);
      const copy = yield* copyOf(orgId, row.sha256);
      return yield* addFile(
        orgId,
        actor,
        batchId,
        to,
        { path: copy?.path ?? from, name: row.name, linkable: false },
        {
          mimeType: row.mimeType ?? "application/octet-stream",
          audience: narrow,
          untrusted: row.untrusted === 1,
        },
        "copy",
      );
    }
    const name = yield* freeName(orgId, to.at(-1)!.fileId, row.name);
    const target = NodePath.join(yield* placeOf(orgId, to), name);
    const at = yield* Clock.currentTimeMillis;
    const folderId = yield* commit(
      disk("mkdir", () => NodeFS.promises.mkdir(target)).pipe(Effect.mapError(asChatError)),
      disk("rmdir", () => NodeFS.promises.rm(target, { recursive: true, force: true })),
      Effect.gen(function* () {
        const fileId = yield* insertRow(
          orgId,
          actor,
          { kind: "folder", parentId: to.at(-1)!.fileId, name, audience: narrow },
          at,
        );
        yield* record(
          orgId,
          actor,
          batchId,
          { fileId, op: "copy", toParent: to.at(-1)!.fileId, toName: name },
          at,
        );
        return fileId;
      }),
    );
    const folderChain = yield* chainOf(orgId, folderId);
    const children = yield* rowsBy(
      sql`f.org_id = ${orgId} AND f.parent_id = ${row.fileId} AND f.trashed_at IS NULL`,
    );
    for (const child of children)
      yield* copyTree(orgId, actor, batchId, [...chain, child], folderChain, false);
    return folderId;
  });

  const rename = Effect.fn("KinFiles.rename")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    id: string,
    rawName: string,
  ) {
    yield* guardChange(orgId, actor);
    const name = yield* nameOrFail(rawName);
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    return yield* lockedChange(
      Effect.gen(function* () {
        const chain = yield* seen(orgId, viewer, id);
        const row = chain.at(-1)!;
        if (row.parentId === null) return yield* invalid(TOP);
        if (row.recordId !== null) return yield* invalid(DOC_IN_DOCS);
        if (row.name === name) return changed(newBatch(), yield* itemsOf(orgId, viewer, [id]));
        if (yield* takenIn(orgId, row.parentId, name, row.fileId))
          return yield* invalid(`This folder already holds something named "${name}".`);
        const from = yield* placeOf(orgId, chain);
        const target = NodePath.join(NodePath.dirname(from), name);
        // A rename that only changes case is the same name to a disk that folds case: go via a temp.
        const via = NodePath.join(
          NodePath.dirname(from),
          `${TEMP_PREFIX}${NodeCrypto.randomUUID()}`,
        );
        const batchId = newBatch();
        const at = yield* Clock.currentTimeMillis;
        yield* commit(
          disk("rename", async () => {
            await NodeFS.promises.rename(from, via);
            await NodeFS.promises.rename(via, target);
          }).pipe(Effect.mapError(asChatError)),
          disk("unrename", () => NodeFS.promises.rename(target, from)),
          Effect.gen(function* () {
            yield* sql`UPDATE kin_files SET name = ${name}, name_key = ${nameKey(name)}
              WHERE org_id = ${orgId} AND file_id = ${id}`;
            yield* touched(orgId, id, actor, at);
            yield* record(
              orgId,
              actor,
              batchId,
              {
                fileId: id,
                op: "rename",
                fromParent: row.parentId,
                fromName: row.name,
                toParent: row.parentId,
                toName: name,
              },
              at,
            );
          }),
        );
        return changed(batchId, yield* itemsOf(orgId, viewer, [id]));
      }),
    );
  });

  const holdsDocs = Effect.fn("KinFiles.holdsDocs")(function* (orgId: KinOrgId, folderId: string) {
    const [row] = yield* sql`WITH RECURSIVE down(file_id) AS (
        SELECT ${folderId}
        UNION SELECT k.file_id FROM kin_files k JOIN down ON k.parent_id = down.file_id
          WHERE k.org_id = ${orgId} AND k.trashed_at IS NULL
      )
      SELECT 1 FROM kin_files f WHERE f.org_id = ${orgId}
        AND f.file_id IN (SELECT file_id FROM down) AND f.record_id IS NOT NULL LIMIT 1`;
    return row !== undefined;
  });

  /** Into Trash, kept 30 days; a folder takes everything in it along. Never deletes. */
  const trashOne = Effect.fn("KinFiles.trashOne")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
  ) {
    const row = chain.at(-1)!;
    const from = yield* placeOf(orgId, chain);
    const slot = NodePath.join(trashDir(orgId), row.fileId, row.name);
    const at = yield* Clock.currentTimeMillis;
    const by = actorColumns(actor);
    yield* commit(
      renameOnDisk(from, slot).pipe(Effect.mapError(asChatError)),
      disk("untrash", () => NodeFS.promises.rename(slot, from)),
      Effect.gen(function* () {
        yield* sql`UPDATE kin_files SET trashed_at = ${at}, trashed_by_kind = ${by.kind},
            trashed_by_id = ${by.id}
          WHERE org_id = ${orgId} AND file_id = ${row.fileId}`;
        yield* record(
          orgId,
          actor,
          batchId,
          {
            fileId: row.fileId,
            op: "trash",
            fromParent: row.parentId,
            fromName: row.name,
            beforeSha: row.sha256,
          },
          at,
        );
      }),
    );
  });
  const trash = Effect.fn("KinFiles.trash")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    ids: ReadonlyArray<string>,
  ) {
    yield* guardChange(orgId, actor);
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    return yield* lockedChange(
      Effect.gen(function* () {
        const chains: Array<ReadonlyArray<Row>> = [];
        for (const id of new Set(ids)) {
          const chain = yield* seen(orgId, viewer, id);
          const row = chain.at(-1)!;
          if (row.parentId === null) return yield* invalid(TOP);
          if (row.recordId !== null) return yield* invalid(DOC_IN_DOCS);
          if (row.kind === "folder" && (yield* holdsDocs(orgId, row.fileId)))
            return yield* invalid(HOLDS_DOCS);
          chains.push(chain);
        }
        const batchId = newBatch();
        for (const chain of chains) yield* trashOne(orgId, actor, batchId, chain);
        return changed(
          batchId,
          yield* itemsOf(
            orgId,
            viewer,
            chains.map((chain) => chain.at(-1)!.fileId),
          ),
        );
      }),
    );
  });

  /** Back where it was, or into the nearest folder above it that is still there, saying which. */
  const restoreOne = Effect.fn("KinFiles.restoreOne")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
  ) {
    const row = chain.at(-1)!;
    const above = chain.slice(0, -1);
    let home = above.length;
    while (home > 1 && trashedIn(above.slice(0, home))) home -= 1;
    const homeChain = home === 0 ? [yield* rootOf(orgId)] : above.slice(0, home);
    const folder = homeChain.at(-1)!;
    const elsewhere = folder.fileId !== row.parentId;
    const name = yield* freeName(orgId, folder.fileId, row.name);
    const from = yield* placeOf(orgId, chain);
    const target = NodePath.join(yield* placeOf(orgId, homeChain), name);
    const at = yield* Clock.currentTimeMillis;
    yield* commit(
      renameOnDisk(from, target).pipe(Effect.mapError(asChatError)),
      disk("unrestore", () => NodeFS.promises.rename(target, from)),
      Effect.gen(function* () {
        yield* sql`UPDATE kin_files SET trashed_at = NULL, trashed_by_kind = NULL,
            trashed_by_id = NULL, parent_id = ${folder.fileId}, name = ${name},
            name_key = ${nameKey(name)}
          WHERE org_id = ${orgId} AND file_id = ${row.fileId}`;
        yield* touched(orgId, row.fileId, actor, at);
        yield* record(
          orgId,
          actor,
          batchId,
          {
            fileId: row.fileId,
            op: "restore",
            fromParent: row.parentId,
            fromName: row.name,
            toParent: folder.fileId,
            toName: name,
            afterSha: row.sha256,
          },
          at,
        );
      }),
    );
    yield* disk("emptySlot", () =>
      NodeFS.promises.rm(NodePath.join(trashDir(orgId), row.fileId), {
        recursive: true,
        force: true,
      }),
    ).pipe(Effect.ignore);
    return {
      id: row.fileId,
      folder: { id: folder.fileId, name: folder.name },
      elsewhere,
      ...(name === row.name ? {} : { renamed: name }),
    };
  });
  const restore = Effect.fn("KinFiles.restore")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    ids: ReadonlyArray<string>,
  ) {
    yield* guardChange(orgId, actor);
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    return yield* lockedChange(
      Effect.gen(function* () {
        const chains: Array<ReadonlyArray<Row>> = [];
        for (const id of new Set(ids)) {
          const chain = yield* seen(orgId, viewer, id, "trashed");
          if (chain.at(-1)!.recordId !== null) return yield* invalid(DOC_IN_DOCS);
          chains.push(chain);
        }
        const batchId = newBatch();
        const placed = [];
        for (const chain of chains) placed.push(yield* restoreOne(orgId, actor, batchId, chain));
        return changed(
          batchId,
          yield* itemsOf(
            orgId,
            viewer,
            placed.map((one) => one.id),
          ),
          placed,
        );
      }),
    );
  });

  /** Deletes for good what is in Trash: the subtree, its rows, and copies nothing else names. */
  const purge = Effect.fn("KinFiles.purge")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    rows: ReadonlyArray<Row>,
  ) {
    const batchId = newBatch();
    for (const row of rows) {
      yield* removeInTrash(orgId, NodePath.join(trashDir(orgId), row.fileId)).pipe(
        Effect.mapError((failure) => invalid(diskMessage(failure, "Trash wasn't emptied"))),
      );
      const at = yield* Clock.currentTimeMillis;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* record(
            orgId,
            actor,
            batchId,
            {
              fileId: row.fileId,
              op: "purge",
              fromParent: row.parentId,
              fromName: row.name,
              beforeSha: row.sha256,
            },
            at,
          );
          yield* sql`WITH RECURSIVE down(file_id) AS (
              SELECT ${row.fileId}
              UNION SELECT k.file_id FROM kin_files k JOIN down ON k.parent_id = down.file_id
                WHERE k.org_id = ${orgId} AND k.trashed_at IS NULL
            )
            DELETE FROM kin_files WHERE org_id = ${orgId} AND file_id IN (SELECT file_id FROM down)`;
        }),
      );
    }
    yield* dropUnusedCopies(orgId);
    return rows.length;
  });
  /** Only the owner's or a co-owner's own tap, for the count their confirm named. */
  const emptyTrash = Effect.fn("KinFiles.emptyTrash")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    count: number,
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    if (!isOwnTap(actor) || !viewer.all) return yield* refused(OWNERS_ONLY);
    return yield* lockedChange(
      Effect.gen(function* () {
        const rows = yield* rowsBy(sql`f.org_id = ${orgId} AND f.trashed_at IS NOT NULL`);
        if (rows.length !== count)
          return yield* invalid(
            `Trash holds ${rows.length} now, not ${count}. Look again before emptying it.`,
          );
        return { removed: yield* purge(orgId, actor, rows) };
      }),
    );
  });
  /** Time's own deletion: what has been in Trash 30 days. Nothing else empties it. */
  const purgeExpired = Effect.fn("KinFiles.purgeExpired")(function* (orgId: KinOrgId) {
    return yield* lockedChange(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* rowsBy(
          sql`f.org_id = ${orgId} AND f.trashed_at IS NOT NULL AND f.trashed_at <= ${now - TRASH_MS}`,
        );
        const removed = rows.length === 0 ? 0 : yield* purge(orgId, { _tag: "system" }, rows);
        yield* dropUnusedCopies(orgId);
        return removed;
      }),
    );
  });

  /** An item's own audience. Narrowing is anyone's who sees it; widening is a person's own tap. */
  const setOwnAudience = Effect.fn("KinFiles.setOwnAudience")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    id: string,
    audience: Audience,
    kind: Kind,
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    return yield* lockedChange(
      Effect.gen(function* () {
        const chain = yield* seen(orgId, viewer, id);
        const row = chain.at(-1)!;
        if (row.parentId === null) return yield* invalid(TOP);
        if (row.kind !== kind)
          return yield* invalid(kind === "folder" ? "That isn't a folder." : "That isn't a file.");
        if (opens(row.audience, audience)) yield* guardWiden(actor, viewer);
        else yield* guardChange(orgId, actor);
        const batchId = newBatch();
        if (row.audience !== audience) {
          const at = yield* Clock.currentTimeMillis;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE kin_files SET audience = ${audience}
                WHERE org_id = ${orgId} AND file_id = ${id}`;
              yield* touched(orgId, id, actor, at);
              yield* record(
                orgId,
                actor,
                batchId,
                {
                  fileId: id,
                  op: "label",
                  fromParent: row.parentId,
                  toParent: row.parentId,
                  beforeAudience: row.audience,
                  afterAudience: audience,
                },
                at,
              );
            }),
          );
        }
        return changed(batchId, yield* itemsOf(orgId, viewer, [id]));
      }),
    );
  });

  type StoredChange = {
    readonly seq: number;
    readonly fileId: string;
    readonly op: KinFileChange["op"];
    readonly fromParent: string | null;
    readonly fromName: string | null;
    readonly toParent: string | null;
    readonly toName: string | null;
    readonly beforeSha: string | null;
    readonly afterSha: string | null;
    readonly beforeAudience: Audience;
    readonly afterAudience: Audience;
    readonly undoneIn: string | null;
  };
  const changesOf = (orgId: KinOrgId, batchId: string) =>
    sql<StoredChange>`SELECT seq, file_id AS "fileId", op, from_parent AS "fromParent",
        from_name AS "fromName", to_parent AS "toParent", to_name AS "toName",
        before_sha AS "beforeSha", after_sha AS "afterSha", before_audience AS "beforeAudience",
        after_audience AS "afterAudience", undone_in AS "undoneIn"
      FROM kin_file_changes WHERE org_id = ${orgId} AND batch_id = ${batchId} ORDER BY seq DESC`;
  const stale = invalid("That has changed since, so it can't be undone as it was.");
  /**
   * Puts back exactly what the batch changed, last change first, as a new batch Undo can reverse
   * too. Each step is the change a person could make now, by the same rules.
   */
  const undo = Effect.fn("KinFiles.undo")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
  ) {
    yield* guardChange(orgId, actor);
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    return yield* lockedChange(
      Effect.gen(function* () {
        const steps = yield* changesOf(orgId, batchId);
        if (steps.length === 0) return yield* notFound;
        if (steps.some((step) => step.undoneIn !== null))
          return yield* invalid("That was undone already.");
        if (steps.some((step) => step.op === "purge"))
          return yield* invalid("Deleted for good can't be undone.");
        const undoId = newBatch();
        const touchedIds: Array<string> = [];
        for (const step of steps) {
          const chain = yield* seen(orgId, viewer, step.fileId, "either");
          const row = chain.at(-1)!;
          if (row.recordId !== null && step.op !== "label") return yield* invalid(DOC_IN_DOCS);
          const inTrash = row.trashedAt !== null;
          switch (step.op) {
            case "make":
            case "copy":
              if (inTrash) return yield* stale;
              yield* trashOne(orgId, actor, undoId, chain);
              break;
            case "trash":
              if (!inTrash) return yield* stale;
              yield* restoreOne(orgId, actor, undoId, chain);
              break;
            case "restore":
              if (inTrash) return yield* stale;
              yield* trashOne(orgId, actor, undoId, chain);
              break;
            case "move":
            case "rename": {
              if (inTrash || row.parentId !== step.toParent || row.name !== step.toName)
                return yield* stale;
              const back = yield* seen(orgId, viewer, step.fromParent ?? "", "live");
              if (widens(chain, back) && !(isOwnTap(actor) && viewer.all))
                return yield* refused(ASK_OWNER);
              if (yield* takenIn(orgId, step.fromParent!, step.fromName!, row.fileId))
                return yield* stale;
              const from = yield* placeOf(orgId, chain);
              const target = NodePath.join(yield* placeOf(orgId, back), step.fromName!);
              const via = NodePath.join(
                NodePath.dirname(from),
                `${TEMP_PREFIX}${NodeCrypto.randomUUID()}`,
              );
              const at = yield* Clock.currentTimeMillis;
              yield* commit(
                disk("unmove", async () => {
                  await NodeFS.promises.rename(from, via);
                  await NodeFS.promises.rename(via, target);
                }).pipe(Effect.mapError(asChatError)),
                disk("remove", () => NodeFS.promises.rename(target, from)),
                Effect.gen(function* () {
                  yield* sql`UPDATE kin_files SET parent_id = ${step.fromParent}, name = ${step.fromName},
                      name_key = ${nameKey(step.fromName!)}
                    WHERE org_id = ${orgId} AND file_id = ${row.fileId}`;
                  yield* touched(orgId, row.fileId, actor, at);
                  yield* record(
                    orgId,
                    actor,
                    undoId,
                    {
                      fileId: row.fileId,
                      op: step.op,
                      fromParent: row.parentId,
                      fromName: row.name,
                      toParent: step.fromParent,
                      toName: step.fromName,
                    },
                    at,
                  );
                }),
              );
              break;
            }
            case "label": {
              if (row.audience !== step.afterAudience) return yield* stale;
              if (opens(row.audience, step.beforeAudience)) yield* guardWiden(actor, viewer);
              const at = yield* Clock.currentTimeMillis;
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`UPDATE kin_files SET audience = ${step.beforeAudience}
                    WHERE org_id = ${orgId} AND file_id = ${row.fileId}`;
                  yield* touched(orgId, row.fileId, actor, at);
                  yield* record(
                    orgId,
                    actor,
                    undoId,
                    {
                      fileId: row.fileId,
                      op: "label",
                      fromParent: row.parentId,
                      toParent: row.parentId,
                      beforeAudience: step.afterAudience,
                      afterAudience: step.beforeAudience,
                    },
                    at,
                  );
                }),
              );
              break;
            }
            case "write": {
              if (inTrash || row.sha256 !== step.afterSha) return yield* stale;
              const copy = yield* copyOf(orgId, step.beforeSha);
              if (copy === undefined)
                return yield* invalid(
                  "Kin kept no copy of what was there, so this can't be undone.",
                );
              yield* replaceBytes(orgId, actor, undoId, chain, copy.path);
              break;
            }
          }
          touchedIds.push(step.fileId);
        }
        yield* sql`UPDATE kin_file_changes SET undone_in = ${undoId}
          WHERE org_id = ${orgId} AND batch_id = ${batchId}`;
        return changed(undoId, yield* itemsOf(orgId, viewer, [...new Set(touchedIds)]));
      }),
    );
  });

  /** New bytes for a file in place, its old ones kept as a restore copy first. */
  const replaceBytes = Effect.fn("KinFiles.replaceBytes")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
    source: string,
    extra: { readonly docVersion?: number } = {},
  ) {
    const row = chain.at(-1)!;
    const target = yield* placeOf(orgId, chain);
    const content = yield* sha256Of(source).pipe(Effect.mapError(asChatError));
    if (row.sha256 === content.sha256 && extra.docVersion === undefined) return;
    yield* keepCopy(orgId, { path: source, name: row.name, linkable: false }, content);
    const at = yield* Clock.currentTimeMillis;
    const temp = NodePath.join(
      NodePath.dirname(target),
      `${TEMP_PREFIX}${NodeCrypto.randomUUID()}`,
    );
    const previous = yield* copyOf(orgId, row.sha256);
    yield* commit(
      disk("replace", async () => {
        await NodeFS.promises.copyFile(source, temp, NodeFS.constants.COPYFILE_FICLONE);
        await NodeFS.promises.rename(temp, target);
      }).pipe(
        Effect.tapError(() =>
          disk("cleanup", () => NodeFS.promises.rm(temp, { force: true })).pipe(Effect.ignore),
        ),
        Effect.mapError(asChatError),
      ),
      previous === undefined
        ? Effect.void
        : disk("unreplace", () => NodeFS.promises.copyFile(previous.path, target)),
      Effect.gen(function* () {
        yield* sql`UPDATE kin_files SET sha256 = ${content.sha256}, bytes = ${content.bytes},
            doc_version = ${extra.docVersion ?? row.docVersion}
          WHERE org_id = ${orgId} AND file_id = ${row.fileId}`;
        yield* touched(orgId, row.fileId, actor, at);
        yield* record(
          orgId,
          actor,
          batchId,
          {
            fileId: row.fileId,
            op: "write",
            toParent: row.parentId,
            toName: row.name,
            beforeSha: row.sha256,
            afterSha: content.sha256,
          },
          at,
        );
      }),
    );
  });

  const activity = Effect.fn("KinFiles.activity")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    input: Omit<KinFilesActivityInput, "orgId">,
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    if (input.folderId !== undefined) yield* seen(orgId, viewer, input.folderId, "either");
    const limit = input.limit ?? 50;
    const rows = yield* sql<
      StoredChange & {
        readonly batchId: string;
        readonly at: number;
        readonly actorKind: ByKind;
        readonly actorId: string | null;
        readonly forPersonId: string | null;
      }
    >`SELECT seq, batch_id AS "batchId", file_id AS "fileId", op, actor_kind AS "actorKind",
        actor_id AS "actorId", for_person_id AS "forPersonId", from_parent AS "fromParent",
        from_name AS "fromName", to_parent AS "toParent", to_name AS "toName",
        before_sha AS "beforeSha", after_sha AS "afterSha", before_audience AS "beforeAudience",
        after_audience AS "afterAudience", undone_in AS "undoneIn", at
      FROM kin_file_changes
      WHERE org_id = ${orgId}
        AND seq < ${input.before ?? Number.MAX_SAFE_INTEGER}
        AND ${input.who === "agents" ? sql`actor_kind = 'agent'` : input.who === "people" ? sql`actor_kind = 'person'` : sql`1 = 1`}
        AND ${input.folderId === undefined ? sql`1 = 1` : sql`(from_parent = ${input.folderId} OR to_parent = ${input.folderId})`}
      ORDER BY seq DESC LIMIT ${limit * 4}`;
    const ids = [
      ...new Set(
        rows.flatMap((row) =>
          [row.fileId, row.fromParent, row.toParent].filter((id) => id !== null),
        ),
      ),
    ];
    const shown = yield* visible(orgId, viewer, ids);
    const out: Array<KinFileChange> = [];
    for (const row of rows) {
      if (out.length >= limit) break;
      const chain = shown.get(row.fileId);
      if (chain === undefined) continue;
      const item = chain.at(-1)!;
      const step = (id: string | null) => {
        const folder = id === null ? undefined : shown.get(id);
        return folder === undefined
          ? undefined
          : { id: folder.at(-1)!.fileId, name: folder.at(-1)!.name };
      };
      const from =
        row.op === "move" || row.op === "trash" || row.op === "restore"
          ? step(row.fromParent)
          : undefined;
      const to = row.op === "label" || row.op === "trash" ? undefined : step(row.toParent);
      out.push({
        seq: row.seq,
        batchId: row.batchId,
        at: iso(row.at),
        by:
          row.actorKind === "agent" && row.actorId !== null
            ? {
                _tag: "agent",
                agentId: row.actorId as never,
                ...(row.forPersonId === null ? {} : { for: row.forPersonId as KinPersonId }),
              }
            : byOf(row.actorKind, row.actorId),
        op: row.op,
        item: { id: item.fileId, name: item.name, kind: item.kind },
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(row.undoneIn === null ? {} : { undoneBy: row.undoneIn }),
        ...(row.undoneIn === null && row.op !== "purge" && item.recordId === null
          ? { undoable: true as const }
          : {}),
      });
    }
    return { changes: out };
  });

  /** What this viewer may see of the latest change: it moves only when something they see does. */
  const viewToken = Effect.fn("KinFiles.viewToken")(function* (orgId: KinOrgId, actor: FilesActor) {
    const latest = yield* activity(orgId, actor, { limit: 1 });
    const [all] = yield* sql<{ seq: number | null }>`SELECT MAX(seq) AS seq FROM kin_file_changes
      WHERE org_id = ${orgId}`;
    return `${latest.changes[0]?.seq ?? 0}:${(yield* viewerOf(orgId, actor)).all ? (all?.seq ?? 0) : 0}`;
  });
  const changes = (orgId: KinOrgId, actor: FilesActor) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const hub = yield* hubOf(orgId);
        const subscription = yield* PubSub.subscribe(hub);
        let rev = 0;
        let last = yield* viewToken(orgId, actor);
        const next = PubSub.take(subscription).pipe(
          Effect.andThen(Effect.sleep(Duration.millis(250))),
          Effect.andThen(PubSub.takeUpTo(subscription, 1)),
          Effect.andThen(viewToken(orgId, actor)),
          Effect.map((token) => {
            if (token === last) return undefined;
            last = token;
            rev += 1;
            return { _tag: "changed" as const, rev };
          }),
        );
        return Stream.concat(
          Stream.succeed({ _tag: "changed" as const, rev }),
          Stream.fromEffectRepeat(next).pipe(Stream.filter((value) => value !== undefined)),
        );
      }),
    );

  /**
   * Each id as this reader may see it. One they can't see reads as locked; so does one that is
   * gone, unless the reader is the owner level, who sees everything anyway: an id never tells
   * whether a file someone can't see exists.
   */
  const chips = Effect.fn("KinFiles.chips")(function* (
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

  /** Before sending: who in the chat couldn't open each file. Only files the sender sees. */
  const reach = Effect.fn("KinFiles.reach")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    chatId: KinChatId,
    ids: ReadonlyArray<string>,
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    const mine = yield* visible(orgId, viewer, ids);
    if (mine.size !== new Set(ids).size) return yield* notFound;
    const members = yield* sql<{
      personId: KinPersonId;
      name: string;
    }>`SELECT m.person_id AS "personId",
        p.display_name AS name FROM kin_chat_members m
      JOIN kin_people p ON p.org_id = m.org_id AND p.person_id = m.person_id
      WHERE m.org_id = ${orgId} AND m.chat_id = ${chatId} AND m.principal_kind = 'person'
        AND m.left_at IS NULL
      ORDER BY p.display_name, m.person_id`;
    const self = peopleOf(actor);
    if (
      self.length > 0 &&
      !self.every((person) => members.some((member) => member.personId === person))
    )
      return yield* notFound;
    const out = [];
    for (const id of ids) {
      const cannot = [];
      for (const member of members) {
        const one = yield* viewerOf(orgId, {
          _tag: "person",
          personId: member.personId,
          ownTap: false,
        });
        if (!(yield* visible(orgId, one, [id])).has(id)) cannot.push(member);
      }
      out.push({ id, cannotOpen: cannot });
    }
    return { files: out };
  });

  /** For the asset route: a Files restore copy opens for whoever may open a file holding it. */
  const copyReadable = Effect.fn("KinFiles.copyReadable")(function* (
    orgId: KinOrgId,
    personId: KinPersonId,
    attachmentId: string,
  ) {
    const holders = yield* sql<{ fileId: string }>`SELECT f.file_id AS "fileId" FROM kin_files f
      JOIN kin_file_copies c ON c.org_id = f.org_id AND c.sha256 = f.sha256
      WHERE f.org_id = ${orgId} AND c.attachment_id = ${attachmentId} AND f.trashed_at IS NULL
      LIMIT 50`;
    if (holders.length === 0) return false;
    const viewer = yield* viewerOf(orgId, { _tag: "person", personId, ownTap: false });
    const shown = yield* visible(
      orgId,
      viewer,
      holders.map((row) => row.fileId),
    );
    return [...shown.values()].some((chain) => !trashedIn(chain));
  });

  /** Where the index and the disk disagree; it changes nothing, and says what it found. */
  const check = Effect.fn("KinFiles.check")(function* (orgId: KinOrgId, actor: FilesActor) {
    if (!(yield* viewerOf(orgId, actor)).all) return yield* refused(OWNERS_ONLY);
    yield* rootOf(orgId);
    const rows = yield* rowsBy(sql`f.org_id = ${orgId}`);
    const byId = new Map(rows.map((row) => [row.fileId, row]));
    const problems: Array<KinFilesProblem> = [];
    const known = new Map<string, Set<string>>();
    for (const row of rows) {
      const chain = chainIn(byId, row.fileId);
      if (chain.length === 0 || (trashedIn(chain) && row.trashedAt === null)) continue;
      const place = diskPathOf(orgId, chain);
      const path = join(place);
      const shown =
        row.trashedAt !== null
          ? `Trash › ${row.name}`
          : chain
              .slice(1)
              .map((node) => node.name)
              .join(" › ") || "Files";
      const linked = yield* checkPlace(place).pipe(
        Effect.as(false),
        Effect.catch((failure) => Effect.succeed(failure.code === "LINK")),
      );
      if (linked) {
        problems.push({ id: row.fileId, path: shown, problem: "link" });
        continue;
      }
      if (row.trashedAt === null && row.parentId !== null) {
        const dir = NodePath.dirname(path);
        const names = known.get(dir) ?? new Set<string>();
        names.add(row.name);
        known.set(dir, names);
      }
      const info = yield* statOf(path).pipe(Effect.orElseSucceed(() => undefined));
      if (info === undefined) problems.push({ id: row.fileId, path: shown, problem: "missing" });
      else if (row.kind === "folder" && !info.isDirectory())
        problems.push({ id: row.fileId, path: shown, problem: "not_a_folder" });
      else if (
        row.kind === "file" &&
        (!info.isFile() || (row.bytes !== null && info.size !== row.bytes))
      )
        problems.push({ id: row.fileId, path: shown, problem: "changed" });
    }
    for (const row of rows) {
      if (row.kind !== "folder" || row.trashedAt !== null) continue;
      const chain = chainIn(byId, row.fileId);
      if (chain.length === 0 || trashedIn(chain)) continue;
      const dir = join(diskPathOf(orgId, chain));
      const entries = yield* disk("list", () => NodeFS.promises.readdir(dir)).pipe(
        Effect.orElseSucceed(() => []),
      );
      const names = known.get(dir) ?? new Set<string>();
      for (const entry of entries)
        if (!entry.startsWith(TEMP_PREFIX) && !names.has(entry.normalize("NFC")))
          problems.push({
            path: [...chain.slice(1).map((node) => node.name), entry].join(" › "),
            problem: "unknown",
          });
    }
    return { checkedAt: iso(yield* Clock.currentTimeMillis), problems };
  });

  return {
    rootDir,
    trashDir,
    ensureTree,
    list,
    get,
    search,
    makeFolder,
    upload,
    move: moveOrCopy("move"),
    copy: moveOrCopy("copy"),
    rename,
    trash,
    restore,
    emptyTrash,
    purgeExpired,
    setAudience: (orgId: KinOrgId, actor: FilesActor, id: string, audience: KinFileAudience) =>
      setOwnAudience(orgId, actor, id, audience, "folder"),
    label: (orgId: KinOrgId, actor: FilesActor, id: string, label: "owners" | null) =>
      setOwnAudience(orgId, actor, id, label, "file"),
    undo,
    activity,
    changes,
    chips,
    reach,
    copyReadable,
    check,
    /** Kin's own filing, for the Docs mirror and the backfill (`upkeep.ts`): no viewer, no refusals. */
    own: {
      sql,
      roots,
      rowsBy,
      rootOf,
      ensureFolder,
      lockedChange,
      chainOf,
      addFile,
      newBatch,
      trashOne,
      restoreOne,
      replaceBytes,
      record,
      freeName,
      placeOf,
      commit,
      renameOnDisk,
      touched,
      trashedIn,
      starting: STARTING,
    },
  };
}
