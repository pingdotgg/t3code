// @effect-diagnostics nodeBuiltinImport:off -- the company's tree on disk: lstat, hard links and clones, which Effect's FileSystem lacks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  KIN_CODING_AGENT_UNNAMED,
  KIN_FILES_ROUTE,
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
import { DAY_MS } from "../durations.ts";
import { outsideStamp } from "../lead/OutsideContent.ts";
import { isOwnerLevelSql } from "../people/KinAccess.ts";
import { iso } from "../work/recordRows.ts";
import {
  checkName,
  fileNameOf,
  MAX_CHAIN,
  nameKey,
  splitPath,
  suffixed,
  TEMP_PREFIX,
} from "./names.ts";
import * as V from "./visibility.ts";
import {
  ancestry,
  audienceOf,
  exceeds,
  type Reach,
  reachOf,
  type Audience,
  type ByKind,
  chainIn,
  chips,
  encodeReach,
  type FilesActor,
  filingRole,
  type Kind,
  peopleOf,
  reachIn,
  recordsSeen,
  released,
  type Row,
  sees,
  trashedIn,
  TRASH_MS,
  type Viewer,
  viewerOf,
  visible,
} from "./visibility.ts";

/** A restore copy is kept for files up to this size (the design's figure). */
const COPY_MAX_BYTES = 100 * 1024 * 1024;
/** One disk step for a tap; past it the tap says so and the check looks again. An assumption. */
const DISK_STEP = Duration.seconds(30);
/** Rows read at a time while passing over what a viewer can't see. */
const PAGE = 200;

const notFound = new KinChatError({
  reason: "not_found",
  message: "Avalon Flow couldn't find that file.",
});
const refused = (message: string) => new KinChatError({ reason: "not_allowed", message });
const invalid = (message: string) => new KinChatError({ reason: "invalid_state", message });
export const ASK_OWNER =
  "Only a person can let more people see a file, from their own Avalon Flow app. Ask the owner to do it.";
export const OUTSIDE_FILES =
  "This turn read text from outside the company, so it can only read files now: it can't move, rename, delete, restore or share one. Say what you'd do; a person can.";
const OWNERS_ONLY = "Only the owner or a co-owner can do that, from their own Avalon Flow app.";
/** Money and From mail, and every folder under their roles: the owners' by rule, wherever they go. */
export const ownersRole = (role: string) =>
  role === "money" || role.startsWith("money.") || role === "mail";
export const OWNERS_ALWAYS = "Money and From mail stay the owners' only, wherever they are.";
const DOC_IN_DOCS = "Rename, delete or bring back an Avalon Flow document in Docs for now.";
const TOP = "The top of Files can't be changed.";

// A key's own name is its person's to read; Files names it for no one, so nothing leaks it.
const byOf = (kind: ByKind | null, id: string | null, key: string | null): KinFileBy =>
  kind === "person" && id !== null
    ? {
        _tag: "person",
        personId: id as KinPersonId,
        ...(key === null ? {} : { codingAgent: KIN_CODING_AGENT_UNNAMED }),
      }
    : kind === "agent" && id !== null
      ? { _tag: "agent", agentId: id as never }
      : { _tag: "system" };
const actorColumns = (
  actor: FilesActor,
): {
  readonly kind: ByKind;
  readonly id: string | null;
  readonly forPerson: string | null;
  readonly wakeup: string | null;
  readonly chat: string | null;
  /** A coding-agent key acting for its person: recorded as that, never as their own hand. */
  readonly key: string | null;
} => {
  const none = { forPerson: null, wakeup: null, chat: null, key: null };
  switch (actor._tag) {
    case "system":
      return actor.author === undefined
        ? { kind: "system", id: null, ...none }
        : actorColumns(actor.author);
    case "person":
      return { kind: "person", id: actor.personId, ...none };
    case "key":
      return { kind: "person", id: actor.personId, ...none, key: actor.keyId };
    case "agent":
      return {
        kind: "agent",
        id: actor.agentId,
        forPerson: actor.people.length === 1 ? actor.people[0]! : null,
        wakeup: actor.wakeupId,
        chat: actor.chatId ?? null,
        key: null,
      };
  }
};
const isOwnTap = (actor: FilesActor) => actor._tag === "person" && actor.ownTap;

export type DiskFailure = { readonly _tag: "DiskFailure"; readonly code: string | undefined };
export const diskMessage = (failure: DiskFailure, done = "nothing was changed") =>
  failure.code === "ENOSPC"
    ? `Avalon Flow's computer is out of space, so ${done}. Free some space and try again.`
    : failure.code === "EACCES" || failure.code === "EPERM" || failure.code === "EROFS"
      ? `Avalon Flow can't write in that folder on its computer, so ${done}.`
      : failure.code === "TIMEOUT"
        ? "Avalon Flow's computer didn't finish in time, so this may not have happened. Files checks again and will say."
        : failure.code === "LINK"
          ? `A folder on Avalon Flow's computer points outside Files, so ${done}. The owner can see it in Files' check.`
          : failure.code === "EEXIST"
            ? `Something of that name is already on Avalon Flow's computer there, so ${done}.`
            : `Avalon Flow couldn't change that on its computer, so ${done}.`;
// A step a tap gave up on, or a sweep that was stopped, still finishes on disk; the layer waits
// for these before it lets go of the folders, so nothing is written after they are gone.
const inFlight = new Set<Promise<unknown>>();
export const diskSettled = Effect.promise(() => Promise.allSettled(inFlight));
/** Disk work that finishes in the background still counts until it has. */
const track = (work: Promise<unknown>) => {
  inFlight.add(work);
  const done = () => void inFlight.delete(work);
  work.then(done, done);
};
export const disk = <A>(label: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: () => {
      const step = run();
      inFlight.add(step);
      const done = () => void inFlight.delete(step);
      step.then(done, done);
      return step;
    },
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

  const rowsBy = (where: Statement.Fragment) => V.rowsBy(sql, where);
  const chainOf = Effect.fn("KinFiles.chainOf")(function* (orgId: KinOrgId, fileId: string) {
    return chainIn(yield* ancestry(orgId, [fileId]), fileId);
  });

  // An item's own label from narrowest to widest: owners, as its folder, team. Any step wider
  // opens it to more people, wherever it sits, so it is a person's own tap.
  const opens = (before: Audience, after: Audience) => {
    const rank = (audience: Audience) => (audience === "owners" ? 0 : audience === null ? 1 : 2);
    return rank(after) > rank(before);
  };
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
      ...(filingRole(row.role) === null ? {} : { role: row.role! }),
      ...(row.docKey === null ? {} : { doc: { key: row.docKey } }),
      ...(row.kind === "file" && row.bytes !== null ? { bytes: row.bytes } : {}),
      ...(row.kind === "file" && row.mimeType !== null ? { mimeType: row.mimeType } : {}),
      ...(row.untrusted === 1 ? { untrusted: true as const } : {}),
      changedAt: iso(row.changedAt),
      changedBy: byOf(row.changedByKind, row.changedById, row.changedByKey),
      ...(row.trashedAt === null
        ? {}
        : {
            trashed: {
              at: iso(row.trashedAt),
              by: byOf(row.trashedByKind, row.trashedById, row.trashedByKey),
              daysLeft: Math.max(0, Math.ceil((row.trashedAt + TRASH_MS - now) / DAY_MS)),
            },
          }),
    };
  };
  const stepsOf = (chain: ReadonlyArray<Row>): ReadonlyArray<KinFileStep> =>
    chain.slice(0, -1).map((row) => ({ id: row.fileId, name: row.name }));
  type Place = {
    readonly kind: "files" | "trash" | "staging";
    readonly orgId: KinOrgId;
    readonly parts: ReadonlyArray<string>;
  };
  /** Where an item sits on disk: under its deepest trashed folder's Trash slot, else the tree. */
  const diskPathOf = (orgId: KinOrgId, chain: ReadonlyArray<Row>): Place => {
    for (let at = chain.length - 1; at >= 1; at -= 1)
      if (chain[at]!.trashedAt !== null)
        return {
          kind: "trash",
          orgId,
          parts: [chain[at]!.fileId, ...chain.slice(at).map((row) => row.diskName)],
        };
    return { kind: "files", orgId, parts: chain.slice(1).map((row) => row.diskName) };
  };
  const fail = (code: string) => Object.assign(new Error(code), { code });
  const lstatOrNone = (path: string) =>
    NodeFS.promises.lstat(path).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return undefined;
      throw cause;
    });
  // The host's state folder is the one trusted root; it may itself sit behind a link.
  let trusted: Promise<string> | undefined;
  /**
   * A place as a path under the trusted state folder: every folder from there down, the Files
   * or Trash base included, must be a real folder and never a link, or nothing is touched.
   */
  const anchor = async (place: Place) => {
    trusted ??= NodeFS.promises.realpath(roots.stateDir);
    let at = await trusted;
    const base = [
      "kin",
      place.kind === "files" ? "files" : place.kind === "trash" ? "files-trash" : "files-staging",
      hashOf(place.orgId),
    ];
    for (const part of base) {
      at = NodePath.join(at, part);
      const info = await lstatOrNone(at);
      if (info === undefined)
        await NodeFS.promises.mkdir(at).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code !== "EEXIST") throw cause;
        });
      const now = info ?? (await NodeFS.promises.lstat(at));
      if (now.isSymbolicLink() || !now.isDirectory()) throw fail("LINK");
    }
    const root = at;
    for (const part of place.parts) {
      at = NodePath.join(at, part);
      if (!at.startsWith(`${root}${NodePath.sep}`)) throw fail("LINK");
      const info = await lstatOrNone(at);
      if (info === undefined) break;
      if (info.isSymbolicLink()) throw fail("LINK");
    }
    return NodePath.join(root, ...place.parts);
  };
  const checkPlace = (place: Place) => disk("check", () => anchor(place));
  const placeOf = Effect.fn("KinFiles.placeOf")(function* (
    orgId: KinOrgId,
    chain: ReadonlyArray<Row>,
  ) {
    return yield* checkPlace(diskPathOf(orgId, chain)).pipe(Effect.mapError(asChatError));
  });
  /** Where the Docs mirror stages a doc's text: anchored like the tree, never through a link. */
  const stagingDir = (orgId: KinOrgId) =>
    checkPlace({ kind: "staging", orgId, parts: [] }).pipe(Effect.mapError(asChatError));
  const trashSlot = (orgId: KinOrgId, row: Row) =>
    checkPlace({ kind: "trash", orgId, parts: [row.fileId, row.diskName] }).pipe(
      Effect.mapError(asChatError),
    );
  const statOf = (path: string) =>
    disk("stat", () =>
      NodeFS.promises.lstat(path).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return undefined;
        throw cause;
      }),
    );
  /** Puts `write`'s result at `target`, never over anything there: a temp beside it, then a link. */
  // Every disk step below leaves nothing half-done in the tree that a later change could move
  // away from under it: a late step then finds its paths gone and fails cleanly.
  const placeNow = async (
    orgId: KinOrgId,
    target: string,
    write: (temp: string) => Promise<unknown>,
  ) => {
    // Written in the company's staging folder, never inside the target's folder.
    const staging = await anchor({ kind: "staging", orgId, parts: [] });
    const temp = NodePath.join(staging, `${TEMP_PREFIX}${NodeCrypto.randomUUID()}`);
    try {
      await write(temp);
      await NodeFS.promises.link(temp, target);
    } finally {
      await NodeFS.promises.rm(temp, { force: true });
    }
    return (await NodeFS.promises.lstat(target)).ino;
  };
  const cloneTo = (source: string) => (temp: string) =>
    NodeFS.promises.copyFile(source, temp, NodeFS.constants.COPYFILE_FICLONE);
  /**
   * Moves an item from one real path to another and never over anything there, a file by a link
   * and a folder only into an empty name; on any failure the item is back where it was. A
   * case-only rename goes the same way, through a temp name beside it.
   */
  const relocateNow = async (orgId: KinOrgId, from: string, to: string) => {
    const info = await NodeFS.promises.lstat(from);
    if (info.isSymbolicLink()) throw fail("LINK");
    // Never makes the target's folder: one that is gone stays gone.
    const caseOnly =
      from !== to &&
      NodePath.dirname(from) === NodePath.dirname(to) &&
      nameKey(NodePath.basename(from)) === nameKey(NodePath.basename(to));
    if (caseOnly) {
      // A disk that folds case would take `to` for `from`: through a temp name beside it.
      const temp = NodePath.join(
        NodePath.dirname(from),
        `${TEMP_PREFIX}${NodeCrypto.randomUUID()}`,
      );
      await NodeFS.promises.rename(from, temp);
      await NodeFS.promises.rename(temp, to).catch(async (cause: unknown) => {
        await NodeFS.promises.rename(temp, from).catch(() => undefined);
        throw cause;
      });
      return;
    }
    if (info.isDirectory()) {
      if ((await lstatOrNone(to)) !== undefined) throw fail("EEXIST");
      await NodeFS.promises.rename(from, to);
      return;
    }
    // A file is linked at its new name, never over anything; its old name then goes out of the
    // tree at once (into staging) and is dropped there.
    await NodeFS.promises.link(from, to);
    const staging = await anchor({ kind: "staging", orgId, parts: [] });
    const gone = NodePath.join(staging, `${TEMP_PREFIX}${NodeCrypto.randomUUID()}`);
    await NodeFS.promises.rename(from, gone).catch(async (cause: NodeJS.ErrnoException) => {
      if (cause.code === "EXDEV") return NodeFS.promises.unlink(from);
      await NodeFS.promises.unlink(to).catch(() => undefined);
      throw cause;
    });
    await NodeFS.promises.unlink(gone).catch(() => undefined);
  };
  /** An item moved from `from` to `to` as a step's act, with its way back. */
  const relocating = (orgId: KinOrgId, from: string, to: string) => async () => {
    await relocateNow(orgId, from, to);
    // Back only while no later change owns the item; one that does has moved it on since.
    return (late: Late) => (late.stale ? Promise.resolve() : relocateNow(orgId, to, from));
  };
  /** Deleting for good happens only in Kin's Trash folder, at a slot that is no link. */
  const dropEmptySlot = (orgId: KinOrgId, fileId: string) =>
    disk("dropSlot", async () => {
      const slot = await anchor({ kind: "trash", orgId, parts: [fileId] });
      await NodeFS.promises.rmdir(slot);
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
  /** Restore copies whose removal is in flight, by `org/sha256`. */
  const dropping = new Set<string>();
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
    const leaving = dropping.has(`${orgId}/${content.sha256}`);
    // A copy whose removal may still land is never adopted: the content gets a fresh one, and
    // the old stays tracked under its own key until its bytes are gone, landed or failed.
    if (held !== undefined && !leaving) return held.attachmentId;
    if (held !== undefined)
      yield* sql`UPDATE kin_file_copies SET sha256 = ${`stray:${held.attachmentId}`}
        WHERE org_id = ${orgId} AND sha256 = ${content.sha256}`;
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
      ON CONFLICT (org_id, sha256) DO UPDATE SET attachment_id = excluded.attachment_id,
        bytes = excluded.bytes, made_at = excluded.made_at`;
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
    // A copy stays recorded until its bytes are gone, so a failed removal is tried again; one
    // given up on but still running is marked until it settles, so nothing adopts it meanwhile.
    for (const copy of unused) {
      const path = copyPath(copy.attachmentId);
      const key = `${orgId}/${copy.sha256}`;
      const removed =
        path === null
          ? true
          : yield* disk("dropCopy", async () => {
              dropping.add(key);
              try {
                await NodeFS.promises.rm(path, { force: true });
              } finally {
                dropping.delete(key);
              }
            }).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
      if (removed)
        yield* sql`DELETE FROM kin_file_copies WHERE org_id = ${orgId} AND sha256 = ${copy.sha256}`;
    }
  });

  const nextSerial = Effect.fn("KinFiles.nextSerial")(function* (orgId: KinOrgId) {
    const [row] = yield* sql<{ next: number }>`SELECT COALESCE(MAX(serial), 0) + 1 AS next
      FROM kin_files WHERE org_id = ${orgId}`;
    return row?.next ?? 1;
  });
  /**
   * An id no item of this company has ever had, nor will again: a mention, a link or a line of
   * history keeps pointing at the same file, or at nothing. Random, so it tells no count.
   */
  const freshId = Effect.fn("KinFiles.freshId")(function* (draft: Draft) {
    for (;;) {
      const fileId = `F-${NodeCrypto.randomInt(1_000_000_000, 10_000_000_000)}`;
      if (draft.rows.has(fileId)) continue;
      const [used] =
        yield* sql`SELECT 1 FROM kin_files WHERE org_id = ${draft.orgId} AND file_id = ${fileId}
        UNION ALL SELECT 1 FROM kin_file_changes WHERE org_id = ${draft.orgId} AND file_id = ${fileId}
        LIMIT 1`;
      if (used === undefined) return fileId;
    }
  });
  type NewRow = {
    readonly fileId?: string;
    readonly kind: Kind;
    readonly parentId: string | null;
    readonly name: string;
    readonly diskName?: string;
    readonly audience?: Audience;
    readonly ownersOnly?: boolean;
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
    const fileId = row.fileId!;
    const by = actorColumns(actor);
    const diskName = row.diskName ?? row.name;
    yield* sql`INSERT INTO kin_files (org_id, file_id, serial, kind, parent_id, name, name_key,
        disk_name, disk_key, audience, owners_only, role, record_id, source_key, doc_version, sha256, bytes, mime_type,
        inode, untrusted,
        created_at, changed_at, changed_by_kind, changed_by_id, changed_by_key, trashed_at,
        trashed_by_kind, trashed_by_id, trashed_by_key)
      VALUES (${orgId}, ${fileId}, ${serial}, ${row.kind}, ${row.parentId}, ${row.name},
        ${row.parentId === null ? "" : nameKey(row.name)}, ${diskName},
        ${row.parentId === null ? "" : nameKey(diskName)}, ${row.audience ?? null},
        ${row.ownersOnly === true ? 1 : 0}, ${row.role ?? null}, ${row.recordId ?? null}, ${row.sourceKey ?? null},
        ${row.docVersion ?? null},
        ${row.sha256 ?? null}, ${row.bytes ?? null}, ${row.mimeType ?? null},
        ${row.inode === null || row.inode === undefined ? null : String(row.inode)},
        ${row.untrusted === true ? 1 : 0}, ${at}, ${at}, ${by.kind}, ${by.id}, ${by.key},
        ${row.trashed === true ? at : null}, ${row.trashed === true ? by.kind : null},
        ${row.trashed === true ? by.id : null}, ${row.trashed === true ? by.key : null})`;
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
        actor_id, for_person_id, wakeup_id, chat_id, coding_agent_key, from_parent, from_name,
        to_parent, to_name, before_sha, after_sha, before_audience, after_audience, at)
      VALUES (${orgId}, ${batchId}, ${change.fileId},
        (SELECT source_key FROM kin_files WHERE org_id = ${orgId} AND file_id = ${change.fileId}),
        ${change.op}, ${by.kind}, ${by.id},
        ${by.forPerson}, ${by.wakeup}, ${by.chat}, ${by.key}, ${change.fromParent ?? null},
        ${change.fromName ?? null}, ${change.toParent ?? null}, ${change.toName ?? null},
        ${change.beforeSha ?? null}, ${change.afterSha ?? null}, ${change.beforeAudience ?? null},
        ${change.afterAudience ?? null}, ${at})`;
    yield* announce(orgId);
  });
  const touched = (orgId: KinOrgId, fileId: string, actor: FilesActor, at: number) => {
    const by = actorColumns(actor);
    return sql`UPDATE kin_files SET changed_at = ${at}, changed_by_kind = ${by.kind},
      changed_by_id = ${by.id}, changed_by_key = ${by.key} WHERE org_id = ${orgId} AND file_id = ${fileId}`;
  };
  const newBatch = () => `fb-${NodeCrypto.randomUUID()}`;
  /** One step of a change: what it does on disk, how to put that back, and its index rows. */
  type Step = {
    readonly onDisk: Effect.Effect<void, KinChatError>;
    /** Told the run gave up before its commit: disk work that lands later undoes itself. */
    readonly giveUp?: () => void;
    /** Its disk work, while it is still running. */
    readonly inFlight?: () => Promise<unknown> | undefined;
    /** The items whose place on disk it changes, fenced once the run commits. */
    readonly touches?: ReadonlyArray<Touch>;
    readonly putBack: Effect.Effect<void, DiskFailure>;
    readonly index: Effect.Effect<void, KinChatError | SqlError>;
    /** Tidying once the index has taken the change; it never undoes anything. */
    readonly settle?: Effect.Effect<void>;
  };
  const indexOnly = (index: Step["index"]): Step => ({
    onDisk: Effect.void,
    putBack: Effect.void,
    index,
  });
  /**
   * A change as it is planned, before anything moves: every row as the steps so far leave it,
   * the disk names they take, and the steps. Each step is checked against this, so a change of
   * many items, or an Undo of many steps, is checked whole before the first one runs.
   */
  type Draft = {
    readonly orgId: KinOrgId;
    readonly stored: Map<string, Row>;
    readonly rows: Map<string, Row>;
    readonly taken: Set<string>;
    readonly steps: Array<Step>;
  };
  const draftOf = (orgId: KinOrgId): Draft => ({
    orgId,
    stored: new Map(),
    rows: new Map(),
    taken: new Set(),
    steps: [],
  });
  /** An item from the top down as the plan so far leaves it; empty when it is gone. */
  const chainNow = Effect.fn("KinFiles.chainNow")(function* (draft: Draft, fileId: string) {
    const rowAt = (id: string) => draft.rows.get(id) ?? draft.stored.get(id);
    const chain: Array<Row> = [];
    let at: string | null = fileId;
    while (at !== null && chain.length < MAX_CHAIN) {
      if (rowAt(at) === undefined)
        for (const [id, row] of yield* ancestry(draft.orgId, [at]))
          if (!draft.stored.has(id)) draft.stored.set(id, row);
      const row = rowAt(at);
      if (row === undefined) return [];
      chain.unshift(row);
      at = row.parentId;
    }
    return at === null ? chain : [];
  });
  /** What is in a folder as the plan leaves it, nothing in Trash, each as a chain, shallowest first. */
  const subtreeNow = Effect.fn("KinFiles.subtreeNow")(function* (
    draft: Draft,
    chain: ReadonlyArray<Row>,
  ) {
    const top = chain.at(-1)!;
    if (top.kind !== "folder") return [];
    const stored = yield* rowsBy(sql`f.org_id = ${draft.orgId} AND f.file_id IN (
      WITH RECURSIVE down(file_id) AS (
        SELECT ${top.fileId}
        UNION SELECT k.file_id FROM kin_files k JOIN down ON k.parent_id = down.file_id
          WHERE k.org_id = ${draft.orgId}
      )
      SELECT file_id FROM down WHERE file_id <> ${top.fileId})`);
    for (const row of stored) if (!draft.stored.has(row.fileId)) draft.stored.set(row.fileId, row);
    const out: Array<ReadonlyArray<Row>> = [];
    for (const id of new Set([...stored.map((row) => row.fileId), ...draft.rows.keys()])) {
      const at = yield* chainNow(draft, id);
      const from = at.findIndex((node) => node.fileId === top.fileId);
      if (from < 0 || from === at.length - 1) continue;
      if (at.slice(from + 1).some((node) => node.trashedAt !== null)) continue;
      out.push([...chain, ...at.slice(from + 1)]);
    }
    return out.toSorted((a, b) => a.length - b.length);
  });
  /** Which of these chains this viewer may open, as the plan leaves them. */
  const seenNow = Effect.fn("KinFiles.seenNow")(function* (
    draft: Draft,
    viewer: Viewer,
    chains: ReadonlyArray<ReadonlyArray<Row>>,
  ) {
    const records = yield* recordsSeen(draft.orgId, viewer, chains.flat());
    return new Set(
      chains.flatMap((chain) => (sees(viewer, chain, records) ? [chain.at(-1)!.fileId] : [])),
    );
  });
  /** An item a step moves or writes, and where it is once the step is done. */
  type Touch = { readonly key: string; readonly path: string };
  const touch = (orgId: KinOrgId, fileId: string, path: string): Touch => ({
    key: `${orgId}/${fileId}`,
    path,
  });
  /**
   * Each item's fence: bumped, with its place on disk, whenever a run that changed it commits.
   * A step given up on reads it before acting again: a later change owns the item now.
   */
  const fences = new Map<string, { readonly gen: number; readonly path: string }>();
  /** What a late step knows when it goes back: whether its items changed since, and where. */
  type Late = { readonly stale: boolean; readonly now: (key: string) => string | undefined };
  /**
   * A step's disk work: `act` does it and returns its way back. Given up on while still going
   * (a timeout, an interrupted tap), it lands later and goes back by itself, unless a later
   * change owns its items by then; the act, the flag and the put-back share one thread.
   */
  const diskAct = (
    label: string,
    act: () => Promise<((late: Late) => Promise<unknown>) | undefined>,
    touches: ReadonlyArray<Touch>,
    failed: (failure: DiskFailure) => KinChatError = asChatError,
  ): Pick<Step, "onDisk" | "giveUp" | "inFlight" | "touches" | "putBack"> => {
    const seen = touches.map((one) => fences.get(one.key)?.gen ?? 0);
    const late = (): Late => ({
      stale: touches.some((one, n) => (fences.get(one.key)?.gen ?? 0) !== seen[n]),
      now: (key) => fences.get(key)?.path,
    });
    let gaveUp = false;
    let undo: ((late: Late) => Promise<unknown>) | undefined;
    let running: Promise<unknown> | undefined;
    let settled = false;
    return {
      onDisk: disk(
        label,
        () =>
          (running = (async () => {
            const back = await act();
            if (back === undefined) return;
            if (gaveUp) await back(late());
            else undo = back;
          })().finally(() => void (settled = true))),
      ).pipe(Effect.mapError(failed)),
      giveUp: () => void (gaveUp = true),
      inFlight: () => (settled ? undefined : running),
      touches,
      putBack: Effect.suspend(() => {
        const back = undo;
        undo = undefined;
        return back === undefined
          ? Effect.void
          : disk(`${label}.back`, () => back(late())).pipe(Effect.asVoid);
      }),
    };
  };
  /**
   * Runs a change whole or not at all on one decision, the commit: before it any failure puts
   * everything back (after a step still landing, under the lock, without holding the answer);
   * after it nothing goes back and only `settle` runs, interrupted or not.
   */
  const run = Effect.fn("KinFiles.run")(function* (steps: ReadonlyArray<Step>) {
    let committed = false;
    const back: Effect.Effect<void> = Effect.forEach(
      steps.toReversed(),
      (step) =>
        step.putBack.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Kin couldn't put a file back after a failed change.", cause),
          ),
        ),
      { discard: true },
    );
    const putBack = Effect.suspend((): Effect.Effect<void> => {
      for (const step of steps) step.giveUp?.();
      const landing = steps.flatMap((step) => step.inFlight?.() ?? []);
      if (landing.length === 0) return back;
      const done = Promise.withResolvers<void>();
      track(done.promise);
      return Effect.promise(() => Promise.allSettled(landing)).pipe(
        Effect.andThen(lock.withPermits(1)(back)),
        Effect.ensuring(Effect.sync(() => done.resolve())),
        Effect.forkDetach,
        Effect.asVoid,
      );
    });
    const settle = Effect.suspend(() =>
      committed
        ? Effect.forEach(steps, (step) => step.settle ?? Effect.void, { discard: true })
        : Effect.void,
    );
    const fence = () => {
      committed = true;
      for (const step of steps)
        for (const one of step.touches ?? [])
          fences.set(one.key, { gen: (fences.get(one.key)?.gen ?? 0) + 1, path: one.path });
    };
    yield* Effect.gen(function* () {
      for (const step of steps) yield* step.onDisk;
      yield* sql.withTransaction(
        sql
          .afterCommit(Effect.sync(fence))
          .pipe(Effect.andThen(Effect.forEach(steps, (step) => step.index, { discard: true }))),
      );
    }).pipe(
      Effect.onError(() => Effect.suspend(() => (committed ? Effect.void : putBack))),
      Effect.ensuring(settle),
    );
  });
  /** Whether the turn behind this change read text from outside the company. */
  const readOutside = Effect.fn("KinFiles.readOutside")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
  ) {
    const turn =
      actor._tag === "agent"
        ? actor
        : actor._tag === "system" && actor.author?._tag === "agent"
          ? actor.author
          : undefined;
    if (turn === undefined) return false;
    return (yield* outsideStamp({ orgId, wakeupId: turn.wakeupId as never })) !== undefined;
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

  /**
   * Who below the owner level may open each item, as it stands or as a change would leave it:
   * its folders' audiences, its own label, the clients and projects behind its folders, and a
   * doc's reach in Docs. Widening is any change after which someone may open what they couldn't.
   */
  const readersOf = Effect.fn("KinFiles.readersOf")(function* (
    orgId: KinOrgId,
    rows: Iterable<Row>,
  ) {
    const team = yield* sql<{
      personId: KinPersonId;
      name: string;
    }>`SELECT p.person_id AS "personId",
        p.display_name AS name FROM kin_people p
      WHERE p.org_id = ${orgId} AND p.removed_at IS NULL AND COALESCE(p.sees_docs, 0) = 1
        AND NOT (${sql.literal(isOwnerLevelSql("p"))})
      ORDER BY p.display_name, p.person_id`;
    const all = [...rows];
    const each: Array<{
      readonly viewer: Viewer;
      readonly seen: Map<string, ReadonlySet<string>>;
    }> = [];
    for (const person of team) {
      const viewer: Viewer = {
        all: false,
        people: [{ personId: person.personId, owner: false, files: true }],
      };
      each.push({ viewer, seen: yield* recordsSeen(orgId, viewer, all) });
    }
    const readers = (chain: ReadonlyArray<Row>) =>
      new Set(
        team.flatMap((person, n) =>
          sees(each[n]!.viewer, chain, each[n]!.seen) ? [person.personId] : [],
        ),
      );
    const gains = (before: ReadonlyArray<Row>, after: ReadonlyArray<Row>) => {
      const had = readers(before);
      const has = readers(after);
      return team.filter((person) => has.has(person.personId) && !had.has(person.personId));
    };
    return { gains };
  });
  /** A node a change leaves: who could open it before, as structure, and its chain after. */
  type Outcome = {
    readonly before: Reach;
    readonly after: ReadonlyArray<Row>;
    /** Only for naming who would gain sight when the person is asked; never the rule. */
    readonly beforeChain?: ReadonlyArray<Row>;
    /** It stays in Trash (an Undo's label there); anything else must land in the live tree. */
    readonly inTrash?: boolean;
  };
  type Proposal = {
    readonly orgId: KinOrgId;
    readonly actor: FilesActor;
    readonly viewer: Viewer;
    /** Every node the change leaves, the whole subtree included. */
    readonly outcomes: ReadonlyArray<Outcome>;
    /**
     * Undoing a batch: anything since it, in these items or under them, that the viewer can
     * see makes it stale. What they can't see never changes the answer; Trash keeps it out.
     */
    readonly since?: {
      readonly seq: number;
      readonly batchId: string;
      readonly ids: ReadonlyArray<string>;
    };
    /** A label the change sets on an item itself. */
    readonly label?: { readonly before: Audience; readonly after: Audience };
    /**
     * When an outcome lets in someone the source kept out: ask the person, widen on their own
     * tap, keep each such item to the owners, or require the person's own tap.
     */
    readonly whenWider: "ask" | "widen" | "keepNarrow" | "require";
    /** What the person asked, and the plan their tap confirms, for a widening to run under. */
    readonly ask?: Ask;
    /** For a change of many checks (Undo): collect what a widening touches, to bind once. */
    readonly gather?: Gather;
  };
  type Verdict =
    | {
        readonly _tag: "go";
        readonly narrow: ReadonlySet<number>;
        /** A planned widening's check, run again inside the committing transaction. */
        readonly recheck?: Effect.Effect<void, KinChatError | SqlError>;
      }
    | {
        readonly _tag: "wider";
        readonly gains: ReadonlyArray<{ personId: KinPersonId; name: string }>;
        readonly planId: string;
      };
  /**
   * The one check every change passes before anything moves: has anything the asker sees changed
   * since; does every node fit (depth, names) and land in the live tree; does any node let in
   * someone its source kept out, by structure (owners, client and doc gates), never by today's team.
   */
  const checkChange = Effect.fn("KinFiles.checkChange")(function* (proposal: Proposal) {
    const { orgId, actor, viewer } = proposal;
    yield* guardChange(orgId, actor);
    if (proposal.since !== undefined && proposal.since.ids.length > 0) {
      const { seq, batchId, ids } = proposal.since;
      const later = yield* sql<{ fileId: string }>`WITH RECURSIVE down(file_id) AS (
          SELECT file_id FROM kin_files WHERE org_id = ${orgId} AND file_id IN ${sql.in(ids)}
          UNION SELECT k.file_id FROM kin_files k JOIN down ON k.parent_id = down.file_id
            WHERE k.org_id = ${orgId}
        )
        SELECT DISTINCT h.file_id AS "fileId" FROM kin_file_changes h
        WHERE h.org_id = ${orgId} AND h.seq > ${seq}
          AND h.batch_id <> ${batchId} AND h.file_id IN (SELECT file_id FROM down)`;
      const seenLater = yield* visible(
        orgId,
        viewer,
        later.map((row) => row.fileId),
      );
      if (seenLater.size > 0) return yield* stale;
    }
    for (const outcome of proposal.outcomes) {
      if (outcome.after.length > MAX_CHAIN)
        return yield* invalid("That would put something deeper than Files goes, so nothing moved.");
      if (outcome.inTrash !== true && trashedIn(outcome.after))
        return yield* invalid("That folder is in Trash now, so nothing was put there.");
      for (const node of outcome.after.slice(1))
        if (typeof checkName(node.name) !== "string")
          return yield* invalid(`"${node.name}" can't be a name in Files.`);
    }
    if (proposal.label !== undefined && opens(proposal.label.before, proposal.label.after))
      yield* guardWiden(actor, viewer);
    const wider = new Set(
      proposal.outcomes.flatMap((outcome, n) =>
        exceeds(reachOf(outcome.after), outcome.before) ? [n] : [],
      ),
    );
    if (wider.size === 0 || proposal.whenWider === "keepNarrow")
      return { _tag: "go", narrow: wider } satisfies Verdict;
    if (!(isOwnTap(actor) && viewer.all)) {
      yield* guardWiden(actor, viewer);
      return yield* refused(ASK_OWNER);
    }
    // Every route that widens (move, copy, Who can see, Undo) runs only from a plan this host
    // made for it; Undo binds once, for all its steps together.
    const widening = [...wider].map((n) => proposal.outcomes[n]!);
    const touched = proposal.outcomes.flatMap((outcome) => outcome.beforeChain ?? []);
    if (proposal.gather !== undefined) {
      proposal.gather.outcomes.push(...widening);
      for (const row of touched) proposal.gather.rows.set(row.fileId, row);
      return { _tag: "go", narrow: new Set<number>() } satisfies Verdict;
    }
    if (proposal.ask === undefined) return yield* refused(ASK_OWNER);
    return yield* bindPlan(
      orgId,
      actor,
      proposal.whenWider === "ask" ? { key: proposal.ask.key } : proposal.ask,
      touched,
      widening,
    );
  });
  type Gains = Map<KinPersonId, { personId: KinPersonId; name: string }>;
  /** What a person asked, as one key: the change and every item and target it names. */
  const askKey = (...parts: ReadonlyArray<string>) => parts.join("\u0000");
  type Ask = { readonly key: string; readonly plan?: string | undefined };
  type Gather = { readonly outcomes: Array<Outcome>; readonly rows: Map<string, Row> };
  /** Who below the owner level would gain sight of each item, by its outcome. */
  const gainsPerItem = Effect.fn("KinFiles.gainsPerItem")(function* (
    orgId: KinOrgId,
    outcomes: ReadonlyArray<Outcome>,
  ) {
    const { gains } = yield* readersOf(
      orgId,
      outcomes.flatMap((outcome) => [...(outcome.beforeChain ?? []), ...outcome.after]),
    );
    return outcomes.map((outcome) => gains(outcome.beforeChain ?? [], outcome.after));
  });
  const idsOf = (people: ReadonlyArray<{ readonly personId: KinPersonId }>) =>
    people.map((person) => person.personId).toSorted();
  /** A widening whose readers or asker changed between its plan's check and its commit. */
  const replan = new KinChatError({
    reason: "invalid_state",
    message: "Who would see this changed since you were asked. Look again.",
  });
  /** A plan the person may tap is good this long; past it, they are asked again. An assumption. */
  const PLAN_MS = 10 * 60 * 1000;
  /**
   * Binds a widening to a plan this host made: what was asked, by whom, and a seal over every
   * row it touches as stored now and exactly who would gain sight. A tap's plan runs once, for
   * the same person and ask, before it expires, and only while the seal holds; otherwise nothing
   * runs and a new plan is made and shown. Nothing the client sends is compared but the id.
   */
  const bindPlan = Effect.fn("KinFiles.bindPlan")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    ask: Ask,
    rows: Iterable<Row>,
    widening: ReadonlyArray<Outcome>,
  ) {
    const perItem = yield* gainsPerItem(orgId, widening);
    const named: Gains = new Map(perItem.flat().map((person) => [person.personId, person]));
    const personId = actor._tag === "person" ? actor.personId : "";
    const stored = new Map([...rows].map((row) => [row.fileId, row]));
    const hash = NodeCrypto.createHash("sha256").update(`${ask.key}\0${personId}\0`);
    for (const row of [...stored.values()].toSorted((a, b) => a.fileId.localeCompare(b.fileId)))
      for (const [field, value] of Object.entries(row).toSorted(([a], [b]) => a.localeCompare(b)))
        hash.update(`${field}=${String(value)}\0`);
    perItem.forEach((people, n) => hash.update(`item${n}=${idsOf(people).join(",")}\0`));
    const seal = hash.digest("hex");
    const now = yield* Clock.currentTimeMillis;
    if (ask.plan !== undefined) {
      const taken = yield* sql`UPDATE kin_file_plans SET used_at = ${now}
        WHERE org_id = ${orgId} AND plan_id = ${ask.plan} AND person_id = ${personId}
          AND ask = ${ask.key} AND seal = ${seal} AND used_at IS NULL AND expires_at > ${now}
        RETURNING plan_id`;
      // Inside the commit, against live membership: the same people gain per item, and the asker
      // is still a person at the owner level; any difference refuses, and they are asked again.
      if (taken.length > 0)
        return {
          _tag: "go",
          narrow: new Set<number>(),
          recheck: Effect.gen(function* () {
            const viewer = yield* viewerOf(orgId, actor);
            const now = yield* gainsPerItem(orgId, widening);
            const same = now.every(
              (people, n) => idsOf(people).join(",") === idsOf(perItem[n]!).join(","),
            );
            if (!viewer.all || !same) return yield* replan;
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        } satisfies Verdict;
    }
    yield* sql`DELETE FROM kin_file_plans WHERE org_id = ${orgId}
      AND (expires_at <= ${now} OR used_at IS NOT NULL)`;
    const planId = `fp-${NodeCrypto.randomUUID()}`;
    yield* sql`INSERT INTO kin_file_plans (org_id, plan_id, person_id, ask, seal, made_at,
        expires_at)
      VALUES (${orgId}, ${planId}, ${personId}, ${ask.key}, ${seal}, ${now}, ${now + PLAN_MS})`;
    return {
      _tag: "wider",
      gains: [...named.values()].toSorted(
        (a, b) => a.name.localeCompare(b.name) || a.personId.localeCompare(b.personId),
      ),
      planId,
    } satisfies Verdict;
  });
  /**
   * Runs a change whose widening was planned: the plan's recheck goes first inside the commit,
   * and if live membership or the asker changed since its check, nothing happens and the
   * person is asked again with a fresh plan.
   */
  const runPlanned = Effect.fn("KinFiles.runPlanned")(function* (
    steps: ReadonlyArray<Step>,
    verdict: Verdict,
    proposal: Proposal,
  ) {
    if (verdict._tag !== "go" || verdict.recheck === undefined) {
      yield* run(steps);
      return undefined;
    }
    const replanned = yield* run([indexOnly(verdict.recheck), ...steps]).pipe(
      Effect.as(false),
      Effect.catchIf(
        (error) => error === replan,
        () => Effect.succeed(true),
      ),
    );
    if (!replanned) return undefined;
    // Asked again as they stand now: an asker no longer at the owner level is refused.
    const again = yield* checkChange({
      ...proposal,
      viewer: yield* viewerOf(proposal.orgId, proposal.actor),
      ...(proposal.ask === undefined ? {} : { ask: { key: proposal.ask.key } }),
    });
    return again._tag === "wider" ? again : yield* replan;
  });
  const stale = invalid("That has changed since, so it can't be undone as it was.");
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
  /**
   * The folder holding a role in the live tree. One under a folder in Trash holds it no longer:
   * Kin makes the role's folder anew rather than file new work into Trash.
   */
  const roleRow = Effect.fn("KinFiles.roleRow")(function* (orgId: KinOrgId, role: string) {
    const [row] = yield* rowsBy(
      sql`f.org_id = ${orgId} AND f.role = ${role} AND f.trashed_at IS NULL`,
    );
    if (row === undefined || trashedIn(yield* chainOf(orgId, row.fileId))) return undefined;
    return row;
  });
  /**
   * A role taken in the live tree is given up by any folder under Trash still holding it. That
   * folder keeps the client or project it gates (`released`), and the check confirms it is no
   * wider for it, so nothing in Trash, or brought back from it, opens to anyone new.
   */
  const planRelease = Effect.fn("KinFiles.planRelease")(function* (
    draft: Draft,
    actor: FilesActor,
    role: string,
    keeper: string,
  ) {
    const { orgId } = draft;
    const stored = yield* rowsBy(
      sql`f.org_id = ${orgId} AND f.role = ${role} AND f.trashed_at IS NULL`,
    );
    const holders = new Set([
      ...stored.map((row) => row.fileId),
      ...[...draft.rows.values()].flatMap((row) => (row.role === role ? [row.fileId] : [])),
    ]);
    for (const id of holders) {
      if (id === keeper) continue;
      const chain = yield* chainNow(draft, id);
      const row = chain.at(-1);
      if (row === undefined || row.role !== role) continue;
      const after = [...chain.slice(0, -1), { ...row, role: released(role, id) }];
      yield* checkChange({
        orgId,
        actor,
        viewer: { all: true },
        outcomes: [{ before: reachOf(chain), after, inTrash: trashedIn(chain) }],
        whenWider: "require",
      });
      draft.rows.set(id, after.at(-1)!);
      draft.steps.push(
        indexOnly(
          sql`UPDATE kin_files SET role = ${released(role, id)}
            WHERE org_id = ${orgId} AND file_id = ${id}`.pipe(Effect.asVoid),
        ),
      );
    }
  });
  /** Whether a live folder other than `fileId` holds the role, as the plan leaves the tree. */
  const roleTaken = Effect.fn("KinFiles.roleTaken")(function* (
    draft: Draft,
    role: string,
    fileId: string,
  ) {
    const stored = yield* roleRow(draft.orgId, role);
    const holders = [
      ...(stored === undefined ? [] : [stored.fileId]),
      ...[...draft.rows.values()].flatMap((row) => (row.role === role ? [row.fileId] : [])),
    ];
    for (const id of new Set(holders)) {
      if (id === fileId) continue;
      const chain = yield* chainNow(draft, id);
      if (chain.at(-1)?.role === role && !trashedIn(chain)) return true;
    }
    return false;
  });
  /**
   * The name on disk for item `fileId` called `name` in a folder: the name itself, or, when that
   * is taken, the name with the item's own id. That never depends on how many other items,
   * seen or hidden, share the name, so a visible change never fails for one it can't see.
   */
  const freeDiskName = Effect.fn("KinFiles.freeDiskName")(function* (
    draft: Draft,
    parentId: string,
    name: string,
    fileId: string,
  ) {
    // Only a name chosen to match this item's own id takes the random piece.
    const candidates = [
      name,
      suffixed(name, fileId),
      suffixed(name, `${fileId} ${NodeCrypto.randomBytes(4).toString("hex")}`),
    ];
    for (const candidate of candidates) {
      const claim = `${parentId}/${nameKey(candidate)}`;
      if (draft.taken.has(claim)) continue;
      const [taken] = yield* sql`SELECT 1 FROM kin_files WHERE org_id = ${draft.orgId}
        AND parent_id = ${parentId} AND disk_key = ${nameKey(candidate)} AND trashed_at IS NULL
        AND file_id <> ${fileId}`;
      if (taken === undefined) {
        draft.taken.add(claim);
        return candidate;
      }
    }
    return yield* invalid(diskMessage({ _tag: "DiskFailure", code: "EEXIST" }));
  });
  /** A row as a change would leave it, for the check before it is written. */
  const sketch = (fields: Partial<Row> & Pick<Row, "kind" | "parentId" | "name">): Row => ({
    fileId: "",
    serial: 0,
    diskName: fields.name,
    audience: null,
    ownersOnly: 0,
    role: null,
    recordId: null,
    docKey: null,
    docVersion: null,
    sha256: null,
    bytes: null,
    mimeType: null,
    untrusted: 0,
    changedAt: 0,
    changedByKind: "system",
    changedById: null,
    changedByKey: null,
    trashedAt: null,
    trashedByKind: null,
    trashedById: null,
    trashedByKey: null,
    trashedReach: null,
    ...fields,
  });
  /** A new item under `parent`: it opens to no one its folder doesn't, so only its fit is asked. */
  const checkNew = (
    orgId: KinOrgId,
    actor: FilesActor,
    viewer: Viewer,
    parent: ReadonlyArray<Row>,
    row: Row,
  ) => {
    const after = [...parent, row];
    return checkChange({
      orgId,
      actor,
      viewer,
      outcomes: [{ before: reachOf(after), after }],
      whenWider: "keepNarrow",
    });
  };
  type Source = { readonly path: string; readonly name: string; readonly linkable: boolean };
  /**
   * A new folder, or a file from bytes on disk at `source` with its restore copy kept first,
   * under `parent` in the plan. Checked like any change; a role it takes is the live tree's.
   */
  const planNew = Effect.fn("KinFiles.planNew")(function* (
    draft: Draft,
    actor: FilesActor,
    batchId: string,
    parent: ReadonlyArray<Row>,
    fields: Omit<NewRow, "parentId" | "diskName" | "fileId" | "sha256" | "bytes" | "inode">,
    op: "make" | "copy",
    source?: Source,
  ) {
    const { orgId } = draft;
    const parentId = parent.at(-1)!.fileId;
    yield* checkNew(
      orgId,
      actor,
      { all: true },
      parent,
      sketch({
        kind: fields.kind,
        parentId,
        name: fields.name,
        audience: fields.audience ?? null,
        ownersOnly: fields.ownersOnly === true ? 1 : 0,
      }),
    );
    const content =
      fields.kind === "file" && source !== undefined
        ? yield* sha256Of(source.path).pipe(Effect.mapError(asChatError))
        : undefined;
    if (content !== undefined && source !== undefined) yield* keepCopy(orgId, source, content);
    const fileId = yield* freshId(draft);
    if (fields.role !== undefined && fields.role !== null)
      yield* planRelease(draft, actor, fields.role, fileId);
    const diskName = yield* freeDiskName(draft, parentId, fields.name, fileId);
    const target = NodePath.join(yield* placeOf(orgId, parent), diskName);
    const untrusted = fields.untrusted === true || (yield* readOutside(orgId, actor));
    const row = sketch({
      fileId,
      kind: fields.kind,
      parentId,
      name: fields.name,
      diskName,
      audience: fields.audience ?? null,
      ownersOnly: fields.ownersOnly === true ? 1 : 0,
      role: fields.role ?? null,
      recordId: fields.recordId ?? null,
      docVersion: fields.docVersion ?? null,
      sha256: content?.sha256 ?? null,
      bytes: content?.bytes ?? null,
      mimeType: fields.mimeType ?? null,
      untrusted: untrusted ? 1 : 0,
    });
    draft.rows.set(fileId, row);
    let inode: number | null = null;
    draft.steps.push({
      ...(source === undefined
        ? // A role's folder takes over one left on disk by a change that never reached the index.
          diskAct(
            "mkdir",
            async () => {
              await NodeFS.promises.mkdir(target, { recursive: fields.role != null });
              return () => NodeFS.promises.rmdir(target);
            },
            [touch(orgId, fileId, target)],
          )
        : diskAct(
            "place",
            async () => {
              inode = await placeNow(orgId, target, cloneTo(source.path));
              return () => NodeFS.promises.rm(target, { force: true });
            },
            [touch(orgId, fileId, target)],
          )),
      index: Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        yield* insertRow(
          orgId,
          actor,
          {
            ...fields,
            fileId,
            parentId,
            diskName,
            sha256: content?.sha256 ?? null,
            bytes: content?.bytes ?? null,
            inode,
            untrusted,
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
            toParent: parentId,
            toName: fields.name,
            afterSha: content?.sha256 ?? null,
          },
          at,
        );
      }),
    });
    return row;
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
    const draft = draftOf(orgId);
    const parent = yield* chainNow(draft, parentId);
    const system: FilesActor = { _tag: "system" };
    const made = yield* planNew(
      draft,
      system,
      newBatch(),
      parent,
      ownersRole(role)
        ? {
            kind: "folder",
            name: fileNameOf(name, ""),
            audience: "owners",
            ownersOnly: true,
            role,
          }
        : { kind: "folder", name: fileNameOf(name, ""), audience, role },
      "make",
    );
    yield* run(draft.steps);
    return made.fileId;
  });
  /** The top of the tree and Kin's starting folders, once per run. */
  const ensureTree = Effect.fn("KinFiles.ensureTree")(function* (orgId: KinOrgId) {
    if (ready.has(orgId)) return;
    yield* checkPlace({ kind: "files", orgId, parts: [] }).pipe(Effect.mapError(asChatError));
    const [top] = yield* rowsBy(sql`f.org_id = ${orgId} AND f.parent_id IS NULL`);
    let rootId = top?.fileId;
    if (rootId === undefined) {
      const at = yield* Clock.currentTimeMillis;
      const fileId = yield* freshId(draftOf(orgId));
      yield* sql.withTransaction(
        insertRow(
          orgId,
          { _tag: "system" },
          { fileId, kind: "folder", parentId: null, name: "", audience: "team" },
          at,
        ),
      );
      rootId = fileId;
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
  /**
   * The first `want` items this viewer may see, in the page's order: hidden items are passed
   * over before counting, so what a teammate is shown never depends on what they can't see.
   */
  const firstVisible = Effect.fn("KinFiles.firstVisible")(function* (
    orgId: KinOrgId,
    viewer: Viewer,
    page: (offset: number) => Effect.Effect<ReadonlyArray<{ readonly fileId: string }>, SqlError>,
    want: number,
    keep: (chain: ReadonlyArray<Row>) => boolean,
  ) {
    const out: Array<ReadonlyArray<Row>> = [];
    for (let offset = 0; out.length < want; offset += PAGE) {
      const rows = yield* page(offset);
      const shown = yield* visible(
        orgId,
        viewer,
        rows.map((row) => row.fileId),
      );
      for (const row of rows) {
        const chain = shown.get(row.fileId);
        if (chain !== undefined && keep(chain) && out.length < want) out.push(chain);
      }
      if (rows.length < PAGE) break;
    }
    return out;
  });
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
      const chains =
        input.view === "trash"
          ? yield* firstVisible(
              orgId,
              viewer,
              (offset) => sql<{ fileId: string }>`SELECT file_id AS "fileId" FROM kin_files
                WHERE org_id = ${orgId} AND trashed_at IS NOT NULL
                ORDER BY trashed_at DESC, serial DESC LIMIT ${PAGE} OFFSET ${offset}`,
              500,
              () => true,
            )
          : yield* firstVisible(
              orgId,
              viewer,
              (offset) => sql<{ fileId: string }>`SELECT file_id AS "fileId" FROM kin_files
                WHERE org_id = ${orgId} AND kind = 'file' AND trashed_at IS NULL
                ORDER BY changed_at DESC, serial DESC LIMIT ${PAGE} OFFSET ${offset}`,
              50,
              (chain) => !trashedIn(chain),
            );
      return { path: [], items: chains.map((chain) => itemOf(chain, now)) };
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
      // Names may repeat in a folder: the path names the first this viewer may open.
      const candidates = yield* sql<{ fileId: string }>`SELECT file_id AS "fileId" FROM kin_files
        WHERE org_id = ${orgId} AND parent_id = ${at} AND name_key = ${nameKey(name)}
          AND trashed_at IS NULL ORDER BY serial`;
      const shown = yield* visible(
        orgId,
        viewer,
        candidates.map((row) => row.fileId),
      );
      const next = candidates.find((row) => shown.has(row.fileId));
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
              url: `${KIN_FILES_ROUTE}/${encodeURIComponent(orgId)}/${row.fileId}`,
              name: row.name,
              mimeType: row.mimeType ?? "application/octet-stream",
              bytes: copy.bytes,
            },
          }),
    };
  });

  /**
   * A file's bytes for the bytes route, for this requester as they are now: a live file they may
   * open, by its restore copy. One too big to keep a copy of isn't served yet (that needs a pinned,
   * checked handle): its reader is told so. Anything else is none, as a file that isn't there.
   */
  const bytesFor = Effect.fn("KinFiles.bytesFor")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    fileId: string,
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    const chain = (yield* visible(orgId, viewer, [fileId])).get(fileId);
    const row = chain?.at(-1);
    if (chain === undefined || row === undefined || row.kind !== "file" || trashedIn(chain))
      return undefined;
    const copy = yield* copyOf(orgId, row.sha256);
    if (copy !== undefined) return { _tag: "bytes" as const, path: copy.path, name: row.name };
    return (row.bytes ?? 0) > COPY_MAX_BYTES ? { _tag: "tooLarge" as const } : undefined;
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
    const chains = yield* firstVisible(
      orgId,
      viewer,
      (offset) => sql<{ fileId: string }>`SELECT file_id AS "fileId" FROM kin_files
        WHERE org_id = ${orgId} AND parent_id IS NOT NULL AND trashed_at IS NULL
          AND instr(name_key, ${key}) > 0
        ORDER BY changed_at DESC, serial DESC LIMIT ${PAGE} OFFSET ${offset}`,
      limit,
      (chain) => !trashedIn(chain),
    );
    const now = yield* Clock.currentTimeMillis;
    return { hits: chains.map((chain) => ({ item: itemOf(chain, now), path: stepsOf(chain) })) };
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
    return chain;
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
        const draft = draftOf(orgId);
        const batchId = newBatch();
        const made = yield* planNew(
          draft,
          actor,
          batchId,
          parent,
          { kind: "folder", name },
          "make",
        );
        yield* run(draft.steps);
        return changed(batchId, yield* itemsOf(orgId, viewer, [made.fileId]));
      }),
    );
  });

  /** A new file from bytes already on disk at `source`, with its restore copy kept first. */
  const addFile = Effect.fn("KinFiles.addFile")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    parentChain: ReadonlyArray<Row>,
    source: Source,
    extra: Omit<NewRow, "kind" | "name" | "parentId"> & { readonly mimeType: string },
  ) {
    const draft = draftOf(orgId);
    const made = yield* planNew(
      draft,
      actor,
      batchId,
      parentChain,
      { ...extra, kind: "file", name: source.name },
      "make",
      source,
    );
    yield* run(draft.steps);
    return made.fileId;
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
        const draft = draftOf(orgId);
        const ids: Array<string> = [];
        for (const attachment of claimed.attachments) {
          const path = resolveAttachmentPathById({
            attachmentsDir: roots.attachmentsDir,
            attachmentId: attachment.id,
          });
          if (path === null) return yield* notFound;
          const name = checkName(attachment.name) as string;
          const made = yield* planNew(
            draft,
            actor,
            batchId,
            parent,
            { kind: "file", name, mimeType: attachment.mimeType },
            "make",
            { path, name, linkable: true },
          );
          ids.push(made.fileId);
        }
        yield* run(draft.steps);
        // Each upload's own file is now the restore copy or a duplicate of one: drop duplicates.
        for (const attachment of claimed.attachments) {
          const [kept] = yield* sql`SELECT 1 FROM kin_file_copies
            WHERE org_id = ${orgId} AND attachment_id = ${attachment.id}`;
          if (kept === undefined) yield* store.value.remove([attachment.id]);
        }
        return changed(batchId, yield* itemsOf(orgId, viewer, ids));
      }),
    ).pipe(Effect.tapError(() => store.value.release(claimed)));
  });

  /** A copy's row as it would be: a plain item, no role or doc behind it, with this label. */
  const asCopy = (row: Row, audience: Audience): Row => ({
    ...row,
    role: null,
    recordId: null,
    docKey: null,
    audience,
  });
  type CopyNode = {
    readonly source: ReadonlyArray<Row>;
    readonly parent: number;
    audience: Audience;
  };
  const nodesOf = (chain: ReadonlyArray<Row>, below: ReadonlyArray<ReadonlyArray<Row>>) => {
    const nodes: Array<CopyNode> = [
      { source: chain, parent: -1, audience: chain.at(-1)!.audience },
    ];
    for (const source of below) {
      const parent = nodes.findIndex(
        (node) => node.source.at(-1)!.fileId === source.at(-2)?.fileId,
      );
      if (parent >= 0) nodes.push({ source, parent, audience: source.at(-1)!.audience });
    }
    return nodes;
  };
  /** What a copy takes: the item, and only what under it this viewer may see. */
  const copyPlan = Effect.fn("KinFiles.copyPlan")(function* (
    draft: Draft,
    viewer: Viewer,
    chain: ReadonlyArray<Row>,
  ) {
    const below = yield* subtreeNow(draft, chain);
    const shown = yield* seenNow(draft, viewer, below);
    return nodesOf(
      chain,
      below.filter((source) => shown.has(source.at(-1)!.fileId)),
    );
  });
  /** What a move takes: the item and everything under it, seen or not, all of which moves. */
  const movePlan = Effect.fn("KinFiles.movePlan")(function* (
    draft: Draft,
    chain: ReadonlyArray<Row>,
  ) {
    return nodesOf(chain, yield* subtreeNow(draft, chain));
  });
  /** Each node of a plan as it would stand, its top under `under`, each row as `place` leaves it. */
  const outcomesOf = (
    plan: ReadonlyArray<CopyNode>,
    under: ReadonlyArray<Row>,
    place: (row: Row, top: boolean) => Row,
  ) => {
    const after: Array<ReadonlyArray<Row>> = [];
    return plan.map((node, n): Outcome => {
      const above = node.parent < 0 ? under : after[node.parent]!;
      after[n] = [...above, place(node.source.at(-1)!, node.parent < 0)];
      return { before: reachOf(node.source), after: after[n]!, beforeChain: node.source };
    });
  };

  /**
   * An item to `to` under `name`, its own label `audience`, in the plan; recorded as `op`, and a
   * changed label as a label line in the same batch, so Undo puts back both.
   */
  const planMove = Effect.fn("KinFiles.planMove")(function* (
    draft: Draft,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
    to: ReadonlyArray<Row>,
    change: { readonly op: "move" | "rename"; readonly name: string; readonly audience: Audience },
  ) {
    const { orgId } = draft;
    const row = chain.at(-1)!;
    const toId = to.at(-1)!.fileId;
    const diskName = yield* freeDiskName(draft, toId, change.name, row.fileId);
    const from = yield* placeOf(orgId, chain);
    const target = NodePath.join(yield* placeOf(orgId, to), diskName);
    draft.rows.set(row.fileId, {
      ...row,
      parentId: toId,
      name: change.name,
      diskName,
      audience: change.audience,
    });
    draft.steps.push({
      ...(from === target
        ? { onDisk: Effect.void, putBack: Effect.void }
        : diskAct("relocate", relocating(orgId, from, target), [touch(orgId, row.fileId, target)])),
      index: Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        yield* sql`UPDATE kin_files SET parent_id = ${toId}, name = ${change.name},
            name_key = ${nameKey(change.name)}, disk_name = ${diskName},
            disk_key = ${nameKey(diskName)}, audience = ${change.audience}
          WHERE org_id = ${orgId} AND file_id = ${row.fileId}`;
        yield* touched(orgId, row.fileId, actor, at);
        yield* record(
          orgId,
          actor,
          batchId,
          {
            fileId: row.fileId,
            op: change.op,
            fromParent: row.parentId,
            fromName: row.name,
            toParent: toId,
            toName: change.name,
          },
          at,
        );
        if (change.audience !== row.audience)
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
              afterAudience: change.audience,
            },
            at,
          );
      }),
    });
  });
  /** Makes a copy as planned: each item a plain new row, with the label the plan settled on. */
  const planCopy = Effect.fn("KinFiles.planCopy")(function* (
    draft: Draft,
    actor: FilesActor,
    batchId: string,
    plan: ReadonlyArray<CopyNode>,
    to: ReadonlyArray<Row>,
  ) {
    const made: Array<ReadonlyArray<Row>> = [];
    for (const node of plan) {
      const row = node.source.at(-1)!;
      const parent = node.parent < 0 ? to : made[node.parent]!;
      const fields = {
        kind: row.kind,
        name: row.name,
        audience: node.audience,
        ownersOnly: row.ownersOnly === 1,
        untrusted: row.untrusted === 1,
        mimeType: row.kind === "file" ? (row.mimeType ?? "application/octet-stream") : null,
      };
      const source =
        row.kind === "file"
          ? {
              path:
                (yield* copyOf(draft.orgId, row.sha256))?.path ??
                (yield* placeOf(draft.orgId, node.source)),
              name: row.name,
              linkable: false,
            }
          : undefined;
      made.push([...parent, yield* planNew(draft, actor, batchId, parent, fields, "copy", source)]);
    }
    return made[0]!.at(-1)!.fileId;
  });
  const moveOrCopy = (op: "move" | "copy") =>
    Effect.fn(`KinFiles.${op}`)(function* (
      orgId: KinOrgId,
      actor: FilesActor,
      ids: ReadonlyArray<string>,
      toId: string,
      whenWider?: KinFilesWhenWider,
      plan?: string,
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
            chains.push(chain);
          }
          const draft = draftOf(orgId);
          const plans: Array<ReadonlyArray<CopyNode>> = [];
          for (const chain of chains)
            plans.push(
              op === "copy" ? yield* copyPlan(draft, viewer, chain) : yield* movePlan(draft, chain),
            );
          // Every node each item takes with it, as it would stand: one proposal, one check.
          const outcomes: Array<Outcome> = [];
          const owner: Array<CopyNode> = [];
          for (const plan of plans) {
            outcomes.push(
              ...outcomesOf(plan, to, (row, top) =>
                op === "copy" ? asCopy(row, row.audience) : top ? { ...row, parentId: toId } : row,
              ),
            );
            owner.push(...plan);
          }
          const proposal: Proposal = {
            orgId,
            actor,
            viewer,
            outcomes,
            whenWider: whenWider ?? "ask",
            ask: {
              key: askKey(op, toId, ...[...new Set(ids)].toSorted()),
              plan: whenWider === "widen" ? plan : undefined,
            },
          };
          const verdict = yield* checkChange(proposal);
          if (verdict._tag === "wider") return verdict satisfies KinFilesChangeResult;
          // Kept narrow: a copied node to the owners; a moved item at its top, which covers all below.
          for (const n of verdict.narrow) {
            const node = owner[n]!;
            const top = op === "move" ? plans.find((plan) => plan.includes(node))![0]! : node;
            top.audience = "owners";
          }
          const batchId = newBatch();
          const out: Array<string> = [];
          for (const plan of plans) {
            const node = plan[0]!;
            const row = node.source.at(-1)!;
            const there = yield* chainNow(draft, toId);
            if (op === "copy") {
              out.push(yield* planCopy(draft, actor, batchId, plan, there));
              continue;
            }
            yield* planMove(draft, actor, batchId, yield* chainNow(draft, row.fileId), there, {
              op: "move",
              name: row.name,
              audience: node.audience,
            });
            out.push(row.fileId);
          }
          const again = yield* runPlanned(draft.steps, verdict, proposal);
          if (again !== undefined) return again satisfies KinFilesChangeResult;
          return changed(batchId, yield* itemsOf(orgId, viewer, out));
        }),
      );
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
        yield* checkChange({
          orgId,
          actor,
          viewer,
          outcomes: [{ before: reachOf(chain), after: [...chain.slice(0, -1), { ...row, name }] }],
          whenWider: "require",
        });
        const draft = draftOf(orgId);
        const batchId = newBatch();
        yield* planMove(draft, actor, batchId, chain, chain.slice(0, -1), {
          op: "rename",
          name,
          audience: row.audience,
        });
        yield* run(draft.steps);
        return changed(batchId, yield* itemsOf(orgId, viewer, [id]));
      }),
    );
  });

  /**
   * The one way into Trash, for a tap, an Undo and the Docs mirror alike. A folder first leaves
   * out, up to its parent, what the asker can't see and any Kin document (Docs' own to delete):
   * nobody puts in Trash what they can't see, and nothing says it was there. Each such move is
   * the asker's change in the same batch, so Undo puts it back; moved up, none is any wider.
   */
  const planTrash = Effect.fn("KinFiles.planTrash")(function* (
    draft: Draft,
    actor: FilesActor,
    viewer: Viewer,
    batchId: string,
    chain: ReadonlyArray<Row>,
  ) {
    const { orgId } = draft;
    const below = yield* subtreeNow(draft, chain);
    const shown = yield* seenNow(draft, viewer, below);
    const kept = new Set(
      below.flatMap((at) => {
        const row = at.at(-1)!;
        return !shown.has(row.fileId) || row.recordId !== null ? [row.fileId] : [];
      }),
    );
    const parent = chain.slice(0, -1);
    for (const at of below) {
      const row = at.at(-1)!;
      // Only the topmost: what is under a kept item moves along with it.
      if (!kept.has(row.fileId) || at.slice(chain.length, -1).some((node) => kept.has(node.fileId)))
        continue;
      const verdict = yield* checkChange({
        orgId,
        actor,
        viewer: { all: true },
        outcomes: [
          { before: reachOf(at), after: [...parent, { ...row, parentId: parent.at(-1)!.fileId }] },
        ],
        whenWider: "keepNarrow",
      });
      const narrow = verdict._tag === "go" && verdict.narrow.size > 0;
      yield* planMove(draft, actor, batchId, at, parent, {
        op: "move",
        name: row.name,
        audience: narrow ? "owners" : row.audience,
      });
    }
    const now = yield* chainNow(draft, chain.at(-1)!.fileId);
    const row = now.at(-1)!;
    const from = yield* placeOf(orgId, now);
    const slot = yield* trashSlot(orgId, row);
    const reach = yield* encodeReach(reachOf(now));
    draft.rows.set(row.fileId, {
      ...row,
      trashedAt: yield* Clock.currentTimeMillis,
      trashedReach: reach,
    });
    draft.steps.push({
      ...diskAct(
        "trash",
        async () => {
          await NodeFS.promises.mkdir(NodePath.dirname(slot), { recursive: true });
          return relocating(orgId, from, slot)();
        },
        [touch(orgId, row.fileId, slot)],
      ),
      index: Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const by = actorColumns(actor);
        yield* sql`UPDATE kin_files SET trashed_at = ${at}, trashed_by_kind = ${by.kind},
            trashed_by_id = ${by.id}, trashed_by_key = ${by.key}, trashed_reach_json = ${reach}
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
    });
  });
  /** Plans each item into Trash; one already there with a folder of the plan goes with it. */
  const planTrashAll = Effect.fn("KinFiles.planTrashAll")(function* (
    draft: Draft,
    actor: FilesActor,
    viewer: Viewer,
    batchId: string,
    ids: ReadonlyArray<string>,
  ) {
    for (const id of ids) {
      const chain = yield* chainNow(draft, id);
      if (chain.length > 0 && !trashedIn(chain))
        yield* planTrash(draft, actor, viewer, batchId, chain);
    }
  });
  const trashItems = Effect.fn("KinFiles.trashItems")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    viewer: Viewer,
    batchId: string,
    chains: ReadonlyArray<ReadonlyArray<Row>>,
  ) {
    const draft = draftOf(orgId);
    yield* planTrashAll(
      draft,
      actor,
      viewer,
      batchId,
      chains.map((chain) => chain.at(-1)!.fileId),
    );
    yield* run(draft.steps);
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
          chains.push(chain);
        }
        const batchId = newBatch();
        yield* trashItems(orgId, actor, viewer, batchId, chains);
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

  /**
   * Back where it was, or into the nearest folder above it that is still there, saying which.
   * Never wider than when it was trashed, and kept to the owners when its folder is gone.
   */
  const planRestore = Effect.fn("KinFiles.planRestore")(function* (
    draft: Draft,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
  ) {
    const { orgId } = draft;
    const row = chain.at(-1)!;
    const above = chain.slice(0, -1);
    let home = above.length;
    while (home > 1 && trashedIn(above.slice(0, home))) home -= 1;
    const homeChain = home === 0 ? [yield* rootOf(orgId)] : above.slice(0, home);
    const folder = homeChain.at(-1)!;
    const elsewhere = folder.fileId !== row.parentId;
    // Never under a wider gate than it had in Trash (owners, team, a client's or project's people);
    // who belongs to that gate is today's, as for any file never trashed.
    // A role a live folder holds now stays with it: this one comes back giving it up, gate kept.
    const role =
      row.role !== null && (yield* roleTaken(draft, row.role, row.fileId))
        ? released(row.role, row.fileId)
        : row.role;
    if (role !== null && filingRole(role) !== null)
      yield* planRelease(draft, actor, role, row.fileId);
    const landed = {
      ...row,
      parentId: folder.fileId,
      role,
      trashedAt: null,
      trashedByKind: null,
      trashedById: null,
      trashedByKey: null,
      trashedReach: null,
    };
    const outcomes = outcomesOf(yield* movePlan(draft, chain), homeChain, (one, top) =>
      top ? landed : one,
    ).map((outcome, n) =>
      n === 0 ? { ...outcome, before: reachIn(row) ?? reachOf(chain) } : outcome,
    );
    const verdict = yield* checkChange({
      orgId,
      actor,
      viewer: { all: true },
      outcomes,
      whenWider: "keepNarrow",
    });
    const narrow =
      row.audience !== "owners" &&
      (elsewhere || (verdict._tag === "go" && verdict.narrow.size > 0));
    const audience = narrow ? "owners" : row.audience;
    const name = yield* freeDiskName(draft, folder.fileId, row.name, row.fileId);
    const from = yield* placeOf(orgId, chain);
    const target = NodePath.join(yield* placeOf(orgId, homeChain), name);
    draft.rows.set(row.fileId, { ...landed, diskName: name, audience });
    draft.steps.push({
      ...diskAct("restore", relocating(orgId, from, target), [touch(orgId, row.fileId, target)]),
      index: Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        yield* sql`UPDATE kin_files SET trashed_at = NULL, trashed_by_kind = NULL,
            trashed_by_id = NULL, trashed_by_key = NULL, trashed_reach_json = NULL, parent_id = ${folder.fileId},
            disk_name = ${name}, disk_key = ${nameKey(name)}, audience = ${audience},
            role = ${role}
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
            toName: row.name,
            afterSha: row.sha256,
          },
          at,
        );
        if (narrow)
          yield* record(
            orgId,
            actor,
            batchId,
            {
              fileId: row.fileId,
              op: "label",
              fromParent: folder.fileId,
              toParent: folder.fileId,
              beforeAudience: row.audience,
              afterAudience: "owners",
            },
            at,
          );
      }),
      // Only the emptied slot: never what may have been trashed into it again since.
      settle: dropEmptySlot(orgId, row.fileId).pipe(Effect.ignore),
    });
    return {
      id: row.fileId,
      folder: { id: folder.fileId, name: folder.name },
      elsewhere,
    };
  });
  const restoreOne = Effect.fn("KinFiles.restoreOne")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
  ) {
    yield* recoverHolds(orgId);
    const draft = draftOf(orgId);
    const placed = yield* planRestore(draft, actor, batchId, chain);
    yield* run(draft.steps);
    return placed;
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
        // A stopped Empty Trash may have left a slot set aside: back first, so Restore finds it.
        yield* recoverHolds(orgId);
        const chains: Array<ReadonlyArray<Row>> = [];
        for (const id of new Set(ids)) {
          const chain = yield* seen(orgId, viewer, id, "trashed");
          if (chain.at(-1)!.recordId !== null) return yield* invalid(DOC_IN_DOCS);
          chains.push(chain);
        }
        const batchId = newBatch();
        const draft = draftOf(orgId);
        const placed = [];
        // A folder before what was in it, so each comes back into its own folder where it can.
        for (const chain of chains.toSorted((a, b) => a.length - b.length))
          placed.push(
            yield* planRestore(draft, actor, batchId, yield* chainNow(draft, chain.at(-1)!.fileId)),
          );
        yield* run(draft.steps);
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

  const HOLD_PREFIX = `${TEMP_PREFIX}purge-`;
  /**
   * What an earlier purge left set aside (it stopped, or the host did): back to its slot while
   * its row is in Trash, else reclaimed; and slots no trashed row names, as below. Runs under the
   * change lock, at every purge, sweep, Restore and Undo, so no purge is ever in progress.
   */
  const recoverHolds = Effect.fn("KinFiles.recoverHolds")(function* (orgId: KinOrgId) {
    const found = yield* disk("findHolds", async () => {
      const base = await anchor({ kind: "trash", orgId, parts: [] });
      const names = await NodeFS.promises.readdir(base);
      const holds = await Promise.all(
        names
          .filter((name) => name.startsWith(HOLD_PREFIX))
          .map(async (hold) => ({
            hold,
            ids: await NodeFS.promises.readdir(
              await anchor({ kind: "trash", orgId, parts: [hold] }),
            ),
          })),
      );
      return { holds, slots: names.filter((name) => !name.startsWith(TEMP_PREFIX)) };
    }).pipe(Effect.orElseSucceed(() => ({ holds: [], slots: [] })));
    const ids = [...found.holds.flatMap(({ ids }) => ids), ...found.slots];
    if (ids.length === 0) return;
    const rows = yield* sql<{ fileId: string; trashed: number }>`SELECT file_id AS "fileId",
        trashed_at IS NOT NULL AS trashed FROM kin_files
      WHERE org_id = ${orgId} AND file_id IN ${sql.in(ids)}`;
    const kept = new Set(rows.map((row) => row.fileId));
    const inTrash = new Set(rows.flatMap((row) => (row.trashed === 1 ? [row.fileId] : [])));
    yield* disk("recoverHolds", async () => {
      for (const { hold, ids } of found.holds) {
        for (const id of ids) {
          const aside = await anchor({ kind: "trash", orgId, parts: [hold, id] });
          const slot = await anchor({ kind: "trash", orgId, parts: [id] });
          if (!kept.has(id)) await NodeFS.promises.rm(aside, { recursive: true, force: true });
          else if ((await lstatOrNone(slot)) === undefined)
            await NodeFS.promises.rename(aside, slot);
        }
        const place = await anchor({ kind: "trash", orgId, parts: [hold] });
        await NodeFS.promises.rmdir(place).catch(() => undefined);
      }
      // A slot no row is in Trash for: empty once its item came back (removed), or holding the
      // bytes of an item since deleted for good (reclaimed). A live item's slot that still
      // holds anything is never touched.
      for (const id of found.slots) {
        if (inTrash.has(id)) continue;
        const slot = await anchor({ kind: "trash", orgId, parts: [id] });
        if (kept.has(id)) await NodeFS.promises.rmdir(slot).catch(() => undefined);
        else await NodeFS.promises.rm(slot, { recursive: true, force: true });
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Kin couldn't tidy Trash's set-aside.", cause),
      ),
    );
  });
  /**
   * Deletes for good what is in Trash: the subtree, its rows, and copies nothing else names. All
   * or none: every slot is first moved aside into a private hold, the rows and their history
   * then go in one transaction, and only after it commits are the bytes reclaimed. On any
   * failure every slot goes back and every row stays.
   */
  const purge = Effect.fn("KinFiles.purge")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    rows: ReadonlyArray<Row>,
  ) {
    yield* recoverHolds(orgId);
    const batchId = newBatch();
    const hold = `${HOLD_PREFIX}${NodeCrypto.randomUUID()}`;
    const notEmptied = (failure: DiskFailure) =>
      invalid(diskMessage(failure, "Trash wasn't emptied"));
    // A staging step given up on (a slow disk, a dropped tap) still finishes on disk: the
    // runner's put-back covers it, landing late or not.
    const steps = rows.map((row): Step => ({
      ...diskAct(
        "holdAside",
        async () => {
          const slot = await anchor({ kind: "trash", orgId, parts: [row.fileId] });
          const aside = await anchor({ kind: "trash", orgId, parts: [hold, row.fileId] });
          if ((await lstatOrNone(slot)) === undefined) return undefined;
          await NodeFS.promises.mkdir(NodePath.dirname(aside), { recursive: true });
          await NodeFS.promises.rename(slot, aside);
          // Not once a later purge owns the item: the sweep reclaims what is left set aside.
          return async (late: Late) => {
            if (late.stale) return;
            await NodeFS.promises.rename(aside, slot);
            await NodeFS.promises.rmdir(NodePath.dirname(aside)).catch(() => undefined);
          };
        },
        [touch(orgId, row.fileId, `${hold}/${row.fileId}`)],
        notEmptied,
      ),
      index: Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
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
    }));
    const aside = disk("hold", () => anchor({ kind: "trash", orgId, parts: [hold] }));
    yield* run(steps).pipe(
      // Put back, the hold is empty: remove it only if so, never what failed to go back.
      Effect.onError(() =>
        aside.pipe(
          Effect.flatMap((path) => disk("dropHold", () => NodeFS.promises.rmdir(path))),
          Effect.ignore,
        ),
      ),
    );
    // Not reclaimed now (a busy disk), the next purge or sweep reclaims it: its rows are gone.
    yield* aside.pipe(
      Effect.flatMap((path) =>
        disk("reclaim", () => NodeFS.promises.rm(path, { recursive: true, force: true })),
      ),
      Effect.catchCause((cause) => Effect.logWarning("Kin couldn't reclaim emptied Trash.", cause)),
    );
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
        yield* recoverHolds(orgId);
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

  /** An item's own label in the plan, recorded so Undo can put it back. */
  const planLabel = (
    draft: Draft,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
    audience: Audience,
  ) => {
    const { orgId } = draft;
    const row = chain.at(-1)!;
    draft.rows.set(row.fileId, { ...row, audience });
    draft.steps.push(
      indexOnly(
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          yield* sql`UPDATE kin_files SET audience = ${audience}
            WHERE org_id = ${orgId} AND file_id = ${row.fileId}`;
          yield* touched(orgId, row.fileId, actor, at);
          yield* record(
            orgId,
            actor,
            batchId,
            {
              fileId: row.fileId,
              op: "label",
              fromParent: row.parentId,
              toParent: row.parentId,
              beforeAudience: row.audience,
              afterAudience: audience,
            },
            at,
          );
        }),
      ),
    );
  };
  /** An item's own audience. Narrowing is anyone's who sees it; widening is a person's own tap. */
  const setOwnAudience = Effect.fn("KinFiles.setOwnAudience")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    id: string,
    audience: Audience,
    kind: Kind,
    plan?: string,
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
        if (row.ownersOnly === 1 && audience !== "owners") return yield* refused(OWNERS_ALWAYS);
        // The item and everything in it, so the plan is void once anything is added or changed.
        const outcomes = outcomesOf(
          yield* movePlan(draftOf(orgId), chain),
          chain.slice(0, -1),
          (one, top) => (top ? { ...one, audience } : one),
        );
        const proposal: Proposal = {
          orgId,
          actor,
          viewer,
          outcomes,
          label: { before: row.audience, after: audience },
          whenWider: "require",
          ask: { key: askKey(kind, id, audience ?? "inherit"), plan },
        };
        const verdict = yield* checkChange(proposal);
        if (verdict._tag === "wider") return verdict satisfies KinFilesChangeResult;
        const batchId = newBatch();
        if (row.audience !== audience) {
          const draft = draftOf(orgId);
          planLabel(draft, actor, batchId, chain, audience);
          const again = yield* runPlanned(draft.steps, verdict, proposal);
          if (again !== undefined) return again satisfies KinFilesChangeResult;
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
  /**
   * What a batch moved only to keep it out of Trash: out of a folder the batch trashed, or back
   * into one it restored. It was never the asker's to see, so it never decides their Undo.
   */
  const keptIn = Effect.fn("KinFiles.keptIn")(function* (
    orgId: KinOrgId,
    steps: ReadonlyArray<StoredChange>,
  ) {
    const folders = new Set(
      steps.flatMap((step) => (step.op === "trash" || step.op === "restore" ? [step.fileId] : [])),
    );
    const moves = steps.filter((step) => step.op === "move" || step.op === "label");
    if (folders.size === 0 || moves.length === 0) return new Set<string>();
    const ends = moves.flatMap((step) =>
      [step.fromParent, step.toParent].filter((id) => id !== null),
    );
    const rows = yield* ancestry(orgId, ends);
    return new Set(
      moves.flatMap((step) =>
        [step.fromParent, step.toParent].some(
          (id) => id !== null && chainIn(rows, id).some((node) => folders.has(node.fileId)),
        )
          ? [step.fileId]
          : [],
      ),
    );
  });
  /**
   * Puts back exactly what the batch changed, last change first, as a new batch Undo can reverse
   * too. Every step is planned and checked, as the change a person could make now, before the
   * first one runs; then all of them run together, or none does.
   */
  const undo = Effect.fn("KinFiles.undo")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    plan?: string,
  ) {
    yield* guardChange(orgId, actor);
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    return yield* lockedChange(
      Effect.gen(function* () {
        yield* recoverHolds(orgId);
        const steps = yield* changesOf(orgId, batchId);
        if (steps.length === 0) return yield* notFound;
        // Whether it was undone, or what it did, is said only to someone who sees every item in it.
        const kept = yield* keptIn(orgId, steps);
        const ids = [...new Set(steps.map((step) => step.fileId))];
        const asked = ids.filter((id) => !kept.has(id));
        if ((yield* visible(orgId, viewer, asked)).size !== asked.length) return yield* notFound;
        if (steps.some((step) => step.undoneIn !== null))
          return yield* invalid("That was undone already.");
        if (steps.some((step) => step.op === "purge"))
          return yield* invalid("Deleted for good can't be undone.");
        yield* checkChange({
          orgId,
          actor,
          viewer,
          outcomes: [],
          since: { seq: Math.min(...steps.map((step) => step.seq)), batchId, ids },
          whenWider: "require",
        });
        const draft = draftOf(orgId);
        const undoId = newBatch();
        const gather: Gather = { outcomes: [], rows: new Map() };
        // Trash's own narrowing of what it kept out goes back with the move that made it needed.
        const keptLabel = new Map(
          steps.flatMap((step) =>
            step.op === "label" &&
            kept.has(step.fileId) &&
            steps.some((one) => one.op === "move" && one.fileId === step.fileId)
              ? [[step.fileId, step] as const]
              : [],
          ),
        );
        for (const step of steps) {
          if (step.op === "label" && keptLabel.get(step.fileId) === step) continue;
          const chain = yield* chainNow(draft, step.fileId);
          if (chain.length === 0) return yield* stale;
          const row = chain.at(-1)!;
          if (row.recordId !== null && step.op !== "label" && step.op !== "move")
            return yield* invalid(DOC_IN_DOCS);
          switch (step.op) {
            case "make":
            case "copy":
            case "restore":
              if (trashedIn(chain)) return yield* stale;
              yield* planTrash(draft, actor, viewer, undoId, chain);
              break;
            case "trash":
              if (row.trashedAt === null) return yield* stale;
              yield* planRestore(draft, actor, undoId, chain);
              break;
            case "move":
            case "rename": {
              if (trashedIn(chain) || row.parentId !== step.toParent || row.name !== step.toName)
                return yield* stale;
              const back = yield* chainNow(draft, step.fromParent ?? "");
              if (back.length === 0 || trashedIn(back)) return yield* notFound;
              if (!(yield* seenNow(draft, viewer, [back])).has(back.at(-1)!.fileId))
                return yield* notFound;
              const name = step.fromName!;
              const parentId = back.at(-1)!.fileId;
              const label = keptLabel.get(step.fileId);
              if (label !== undefined && row.audience !== label.afterAudience) return yield* stale;
              const audience = label === undefined ? row.audience : label.beforeAudience;
              const outcomes = outcomesOf(yield* movePlan(draft, chain), back, (one, top) =>
                top ? { ...one, parentId, name, audience } : one,
              );
              yield* checkChange({
                orgId,
                actor,
                viewer,
                // What Trash kept out goes back where the batch found it, with the label it had:
                // its reach is then the one it had before the batch (nothing since, by `since`),
                // and its folder comes back no wider than it was. Anything else is judged from now.
                outcomes:
                  label === undefined
                    ? outcomes
                    : outcomes.map((outcome) => ({ ...outcome, before: reachOf(outcome.after) })),
                whenWider: "require",
                gather,
              });
              yield* planMove(draft, actor, undoId, chain, back, { op: step.op, name, audience });
              break;
            }
            case "label": {
              if (row.audience !== step.afterAudience) return yield* stale;
              if (row.ownersOnly === 1 && step.beforeAudience !== "owners")
                return yield* refused(OWNERS_ALWAYS);
              const outcomes = outcomesOf(
                yield* movePlan(draft, chain),
                chain.slice(0, -1),
                (one, top) => (top ? { ...one, audience: step.beforeAudience } : one),
              ).map((outcome) => ({ ...outcome, inTrash: trashedIn(chain) }));
              yield* checkChange({
                orgId,
                actor,
                viewer,
                outcomes,
                label: { before: row.audience, after: step.beforeAudience },
                whenWider: "require",
                gather,
              });
              planLabel(draft, actor, undoId, chain, step.beforeAudience);
              break;
            }
            case "write": {
              if (trashedIn(chain) || row.sha256 !== step.afterSha) return yield* stale;
              const copy = yield* copyOf(orgId, step.beforeSha);
              if (copy === undefined)
                return yield* invalid(
                  "Avalon Flow kept no copy of what was there, so this can't be undone.",
                );
              yield* planWrite(draft, actor, undoId, chain, copy.path);
              break;
            }
          }
        }
        const bound: Verdict =
          gather.outcomes.length === 0
            ? ({ _tag: "go", narrow: new Set<number>() } satisfies Verdict)
            : yield* bindPlan(
                orgId,
                actor,
                { key: askKey("undo", batchId), plan },
                gather.rows.values(),
                gather.outcomes,
              );
        if (bound._tag === "wider") return bound satisfies KinFilesChangeResult;
        draft.steps.push(
          indexOnly(
            sql`UPDATE kin_file_changes SET undone_in = ${undoId}
              WHERE org_id = ${orgId} AND batch_id = ${batchId}`.pipe(Effect.asVoid),
          ),
        );
        if (bound.recheck !== undefined) {
          const again = yield* run([indexOnly(bound.recheck), ...draft.steps]).pipe(
            Effect.as(undefined),
            Effect.catchIf(
              (error) => error === replan,
              () =>
                Effect.gen(function* () {
                  yield* guardWiden(actor, yield* viewerOf(orgId, actor));
                  return yield* bindPlan(
                    orgId,
                    actor,
                    { key: askKey("undo", batchId) },
                    gather.rows.values(),
                    gather.outcomes,
                  );
                }),
            ),
          );
          if (again?._tag === "wider") return again satisfies KinFilesChangeResult;
          if (again !== undefined) return yield* replan;
        } else yield* run(draft.steps);
        return changed(undoId, yield* itemsOf(orgId, viewer, asked));
      }),
    );
  });

  /** New bytes for a file in place, its old ones kept as a restore copy first. */
  const planWrite = Effect.fn("KinFiles.planWrite")(function* (
    draft: Draft,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
    source: string,
    extra: { readonly docVersion?: number } = {},
  ) {
    const { orgId } = draft;
    const row = chain.at(-1)!;
    yield* checkChange({
      orgId,
      actor,
      viewer: { all: true },
      outcomes: [{ before: reachOf(chain), after: chain }],
      whenWider: "require",
    });
    const target = yield* placeOf(orgId, chain);
    const content = yield* sha256Of(source).pipe(Effect.mapError(asChatError));
    if (row.sha256 === content.sha256 && extra.docVersion === undefined) return;
    yield* keepCopy(orgId, { path: source, name: row.name, linkable: false }, content);
    const untrusted = row.untrusted === 1 || (yield* readOutside(orgId, actor));
    const docVersion = extra.docVersion ?? row.docVersion;
    const previous = yield* copyOf(orgId, row.sha256);
    const item = touch(orgId, row.fileId, target);
    draft.rows.set(row.fileId, {
      ...row,
      sha256: content.sha256,
      bytes: content.bytes,
      docVersion,
      untrusted: untrusted ? 1 : 0,
    });
    draft.steps.push({
      ...diskAct(
        "replace",
        async () => {
          // Written in staging, never beside the target, then renamed over it in one step.
          const staging = await anchor({ kind: "staging", orgId, parts: [] });
          const temp = NodePath.join(staging, `${TEMP_PREFIX}${NodeCrypto.randomUUID()}`);
          let landed: number;
          try {
            await NodeFS.promises.copyFile(source, temp, NodeFS.constants.COPYFILE_FICLONE);
            landed = (await NodeFS.promises.lstat(temp)).ino;
            await NodeFS.promises.rename(temp, target);
          } catch (cause) {
            await NodeFS.promises.rm(temp, { force: true }).catch(() => undefined);
            throw cause;
          }
          return async (late: Late) => {
            // A later change owns the file: never write over it. Only a landing of this step's
            // own at a name the file no longer has is taken away again.
            if (late.stale) {
              if (late.now(item.key) === target) return;
              const there = await lstatOrNone(target);
              if (there?.ino === landed) await NodeFS.promises.unlink(target);
              return;
            }
            if (previous !== undefined) await NodeFS.promises.copyFile(previous.path, target);
          };
        },
        [item],
      ),
      index: Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        yield* sql`UPDATE kin_files SET sha256 = ${content.sha256}, bytes = ${content.bytes},
            doc_version = ${docVersion}, untrusted = ${untrusted ? 1 : 0}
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
    });
  });
  const replaceBytes = Effect.fn("KinFiles.replaceBytes")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    batchId: string,
    chain: ReadonlyArray<Row>,
    source: string,
    extra: { readonly docVersion?: number } = {},
  ) {
    const draft = draftOf(orgId);
    yield* planWrite(draft, actor, batchId, chain, source, extra);
    yield* run(draft.steps);
  });

  type ActivityRow = StoredChange & {
    readonly batchId: string;
    readonly at: number;
    readonly actorKind: ByKind;
    readonly actorId: string | null;
    readonly forPersonId: string | null;
    readonly codingAgentKey: string | null;
  };
  const lineId = (row: { batchId: string; op: string; fileId: string }) =>
    `${row.batchId}/${row.op}/${row.fileId}`;
  const activity = Effect.fn("KinFiles.activity")(function* (
    orgId: KinOrgId,
    actor: FilesActor,
    input: Omit<KinFilesActivityInput, "orgId">,
  ) {
    const viewer = yield* viewerOf(orgId, actor);
    yield* rootOf(orgId);
    if (input.folderId !== undefined) yield* seen(orgId, viewer, input.folderId, "either");
    const limit = input.limit ?? 50;
    let before = Number.MAX_SAFE_INTEGER;
    if (input.before !== undefined) {
      const [batchId, op, fileId] = input.before.split("/");
      const [cursor] = yield* sql<{ seq: number | null }>`SELECT MIN(seq) AS seq
        FROM kin_file_changes WHERE org_id = ${orgId} AND batch_id = ${batchId ?? ""}
          AND op = ${op ?? ""} AND file_id = ${fileId ?? ""}`;
      // A cursor is honoured only for a line this viewer may see; any other reads as none.
      if (cursor?.seq === null || cursor === undefined) return { changes: [] };
      if (!(yield* visible(orgId, viewer, [fileId ?? ""])).has(fileId ?? ""))
        return { changes: [] };
      before = cursor.seq;
    }
    const out: Array<KinFileChange> = [];
    // Hidden lines are passed over before counting, page by page.
    while (out.length < limit) {
      const rows = yield* sql<ActivityRow>`SELECT seq, batch_id AS "batchId", file_id AS "fileId",
          op, actor_kind AS "actorKind", actor_id AS "actorId", for_person_id AS "forPersonId",
          from_parent AS "fromParent", from_name AS "fromName", to_parent AS "toParent",
          to_name AS "toName", before_sha AS "beforeSha", after_sha AS "afterSha",
          before_audience AS "beforeAudience", after_audience AS "afterAudience",
          undone_in AS "undoneIn", coding_agent_key AS "codingAgentKey", at
        FROM kin_file_changes
        WHERE org_id = ${orgId} AND seq < ${before}
          AND ${input.who === "agents" ? sql`(actor_kind = 'agent' OR coding_agent_key IS NOT NULL)` : input.who === "people" ? sql`actor_kind = 'person' AND coding_agent_key IS NULL` : sql`1 = 1`}
          AND ${input.folderId === undefined ? sql`1 = 1` : sql`(from_parent = ${input.folderId} OR to_parent = ${input.folderId})`}
        ORDER BY seq DESC LIMIT ${PAGE}`;
      if (rows.length === 0) break;
      before = rows.at(-1)!.seq;
      yield* addLines(orgId, viewer, rows, out, limit);
      if (rows.length < PAGE) break;
    }
    return { changes: out };
  });
  const addLines = Effect.fn("KinFiles.addLines")(function* (
    orgId: KinOrgId,
    viewer: Viewer,
    rows: ReadonlyArray<ActivityRow>,
    out: Array<KinFileChange>,
    limit: number,
  ) {
    const ids = [
      ...new Set(
        rows.flatMap((row) =>
          [row.fileId, row.fromParent, row.toParent].filter((id) => id !== null),
        ),
      ),
    ];
    const shown = yield* visible(orgId, viewer, ids);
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
        id: lineId(row),
        batchId: row.batchId,
        at: iso(row.at),
        by:
          row.actorKind === "agent" && row.actorId !== null
            ? {
                _tag: "agent",
                agentId: row.actorId as never,
                ...(row.forPersonId === null ? {} : { for: row.forPersonId as KinPersonId }),
              }
            : byOf(row.actorKind, row.actorId, row.codingAgentKey),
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
  });

  /** What this viewer may see of the latest change: it moves only when something they see does. */
  const viewToken = Effect.fn("KinFiles.viewToken")(function* (orgId: KinOrgId, actor: FilesActor) {
    const latest = yield* activity(orgId, actor, { limit: 1 });
    const [all] = yield* sql<{ seq: number | null }>`SELECT MAX(seq) AS seq FROM kin_file_changes
      WHERE org_id = ${orgId}`;
    return `${latest.changes[0]?.id ?? ""}:${(yield* viewerOf(orgId, actor)).all ? (all?.seq ?? 0) : 0}`;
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

  /** Where the index and the disk disagree; it changes nothing, and says what it found. */
  const check = Effect.fn("KinFiles.check")(function* (orgId: KinOrgId, actor: FilesActor) {
    if (!(yield* viewerOf(orgId, actor)).all) return yield* refused(OWNERS_ONLY);
    yield* rootOf(orgId);
    const rows = yield* rowsBy(sql`f.org_id = ${orgId}`);
    const byId = new Map(rows.map((row) => [row.fileId, row]));
    const problems: Array<KinFilesProblem> = [];
    const known = new Map<string, Set<string>>();
    // Nothing under a link is looked at: the link itself is the one problem reported.
    const flagged = new Set<string>();
    const walked: Array<{ readonly chain: ReadonlyArray<Row>; readonly path: string }> = [];
    const chains = rows
      .map((row) => chainIn(byId, row.fileId))
      .filter((chain) => chain.length > 0)
      .toSorted((a, b) => a.length - b.length);
    for (const chain of chains) {
      const row = chain.at(-1)!;
      if (
        (trashedIn(chain) && row.trashedAt === null) ||
        chain.some((node) => flagged.has(node.fileId))
      )
        continue;
      const shown =
        row.trashedAt !== null
          ? `Trash › ${row.name}`
          : chain
              .slice(1)
              .map((node) => node.name)
              .join(" › ") || "Files";
      const place = diskPathOf(orgId, chain);
      if (row.trashedAt === null && row.parentId !== null) {
        const dir = NodePath.join(
          yield* checkPlace({ ...place, parts: place.parts.slice(0, -1) }).pipe(
            Effect.orElseSucceed(() => ""),
          ),
        );
        const names = known.get(dir) ?? new Set<string>();
        names.add(row.diskName);
        known.set(dir, names);
      }
      const path = yield* checkPlace(place).pipe(Effect.option);
      if (path._tag === "None") {
        flagged.add(row.fileId);
        problems.push({ id: row.fileId, path: shown, problem: "link" });
        continue;
      }
      const info = yield* statOf(path.value).pipe(Effect.orElseSucceed(() => undefined));
      if (info?.isSymbolicLink() === true) {
        flagged.add(row.fileId);
        problems.push({ id: row.fileId, path: shown, problem: "link" });
        continue;
      }
      if (info === undefined) problems.push({ id: row.fileId, path: shown, problem: "missing" });
      else if (row.kind === "folder" && !info.isDirectory())
        problems.push({ id: row.fileId, path: shown, problem: "not_a_folder" });
      else if (
        row.kind === "file" &&
        (!info.isFile() || (row.bytes !== null && info.size !== row.bytes))
      )
        problems.push({ id: row.fileId, path: shown, problem: "changed" });
      else if (row.kind === "folder" && row.trashedAt === null && !trashedIn(chain))
        walked.push({ chain, path: path.value });
    }
    for (const { chain, path } of walked) {
      const entries = yield* disk("list", () => NodeFS.promises.readdir(path)).pipe(
        Effect.orElseSucceed(() => []),
      );
      const names = known.get(path) ?? new Set<string>();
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
    setAudience: (
      orgId: KinOrgId,
      actor: FilesActor,
      id: string,
      audience: KinFileAudience,
      plan?: string,
    ) => setOwnAudience(orgId, actor, id, audience, "folder", plan),
    label: (
      orgId: KinOrgId,
      actor: FilesActor,
      id: string,
      label: "owners" | null,
      plan?: string,
    ) => setOwnAudience(orgId, actor, id, label, "file", plan),
    undo,
    activity,
    changes,
    chips,
    reach,
    bytesFor,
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
      trashItems,
      restoreOne,
      replaceBytes,
      checkChange,
      draftOf,
      chainNow,
      planMove,
      run,
      stagingDir,
      trashedIn,
      starting: STARTING,
    },
  };
}
