import * as C from "@t2code/contracts/spaces";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as SpacesSql from "../../SpacesSql.ts";
import {
  DriveStore,
  DriveStoreError,
  type DriveBaseEntry,
  type DriveConflict,
  type DriveElement,
  type DrivePendingBase,
  type DrivePendingImage,
  type DriveStoredAccount,
  type DriveStoredLink,
} from "../types.ts";

const INSERT_CHUNK = 500;

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeEffect(Json);
const decodeJson = Schema.decodeUnknownEffect(Json);

interface AccountRow {
  readonly account_id: C.SpaceDriveAccountId;
  readonly label: string;
  readonly needs_reconnect: number;
  readonly changes_page_token: string | null;
}

interface LinkRow {
  readonly page_id: C.SpacePageId;
  readonly account_id: C.SpaceDriveAccountId;
  readonly file_id: C.SpaceDriveFileId;
  readonly web_view_url: string;
  readonly revision_id: string | null;
  readonly tab_id: string | null;
  readonly pause_reason: C.SpaceDrivePauseReason | null;
  readonly guard: string | null;
  readonly last_synced_at: string | null;
  readonly pending_images: string | null;
}

interface BaseRow {
  readonly block_id: C.SpaceBlockId;
  readonly element: string;
  readonly hash: string;
  readonly deeper: number | null;
  readonly asset_id: C.SpaceAssetId | null;
  readonly gone: number;
  readonly opaque: number;
}

interface ConflictRow {
  readonly block_id: C.SpaceBlockId;
  readonly conflict_id: C.SpaceDriveConflictId;
  readonly spaces_element: string | null;
  readonly google_element: string | null;
  readonly can_keep_spaces: number;
}

const accountFromRow = (row: AccountRow): DriveStoredAccount => ({
  accountId: row.account_id,
  label: row.label,
  needsReconnect: row.needs_reconnect === 1,
  changesPageToken: row.changes_page_token,
});

const encodeElement = (element: DriveElement | null) =>
  element === null ? Effect.succeed(null) : encodeJson(element);

const decodeElement = (json: string) =>
  decodeJson(json).pipe(Effect.map((value) => value as DriveElement));

const decodeGuard = Schema.decodeUnknownEffect(Schema.fromJsonString(C.SpaceDriveDeletionGuard));

const baseFromRow = Effect.fnUntraced(function* (row: BaseRow) {
  return {
    blockId: row.block_id,
    element: yield* decodeElement(row.element),
    hash: row.hash,
    ...(row.deeper === null ? {} : { deeper: row.deeper }),
    ...(row.asset_id === null ? {} : { assetId: row.asset_id }),
    ...(row.gone === 1 ? { gone: true as const } : {}),
    ...(row.opaque === 1 ? { opaque: true as const } : {}),
  } satisfies DriveBaseEntry;
});

const conflictFromRow = Effect.fnUntraced(function* (row: ConflictRow) {
  return {
    conflictId: row.conflict_id,
    blockId: row.block_id,
    spaces: row.spaces_element === null ? null : yield* decodeElement(row.spaces_element),
    google: row.google_element === null ? null : yield* decodeElement(row.google_element),
    canKeepSpaces: row.can_keep_spaces === 1,
  } satisfies DriveConflict;
});

const linkFromRow = Effect.fnUntraced(function* (row: LinkRow) {
  return {
    pageId: row.page_id,
    accountId: row.account_id,
    fileId: row.file_id,
    webViewUrl: row.web_view_url,
    revisionId: row.revision_id,
    ...(row.tab_id === null ? {} : { tabId: row.tab_id }),
    pauseReason: row.pause_reason,
    guard: row.guard === null ? null : yield* decodeGuard(row.guard),
    lastSyncedAt: row.last_synced_at,
    ...(row.pending_images === null
      ? {}
      : {
          pendingImages: (yield* decodeJson(
            row.pending_images,
          )) as ReadonlyArray<DrivePendingImage>,
        }),
  } satisfies DriveStoredLink;
});

const baseValues = Effect.fnUntraced(function* (
  pageId: C.SpacePageId,
  entry: DriveBaseEntry,
  position: number,
) {
  return {
    page_id: pageId,
    position,
    block_id: entry.blockId,
    element: yield* encodeJson(entry.element),
    hash: entry.hash,
    deeper: entry.deeper ?? null,
    asset_id: entry.assetId ?? null,
    gone: entry.gone ? 1 : 0,
    opaque: entry.opaque ? 1 : 0,
  };
});

/** `acquire` runs per call, because the Spaces database opens only once Spaces is enabled. */
export const make = <E>(acquire: Effect.Effect<SqlClient.SqlClient, E>): DriveStore["Service"] => {
  const fail = (operation: string) =>
    Effect.mapError((cause: unknown) => new DriveStoreError({ operation, cause }));

  const insertBase = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    pageId: C.SpacePageId,
    base: ReadonlyArray<DriveBaseEntry>,
  ) {
    for (let start = 0; start < base.length; start += INSERT_CHUNK) {
      const rows = yield* Effect.forEach(base.slice(start, start + INSERT_CHUNK), (entry, index) =>
        baseValues(pageId, entry, start + index),
      );
      if (Arr.isArrayNonEmpty(rows))
        yield* sql`INSERT INTO spaces_drive_base_blocks ${sql.insert(rows)}`;
    }
  });

  const listAccounts = Effect.gen(function* () {
    const sql = yield* acquire;
    const rows = yield* sql<AccountRow>`SELECT * FROM spaces_drive_accounts
      ORDER BY created_at, account_id`;
    return rows.map(accountFromRow);
  }).pipe(fail("listAccounts"), Effect.withSpan("SpacesDriveStore.listAccounts"));

  const saveAccount = Effect.fn("SpacesDriveStore.saveAccount")(function* (
    account: DriveStoredAccount,
  ) {
    const sql = yield* acquire;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`INSERT INTO spaces_drive_accounts
        (account_id, label, needs_reconnect, changes_page_token, created_at)
      VALUES (${account.accountId}, ${account.label}, ${account.needsReconnect ? 1 : 0},
        ${account.changesPageToken}, ${createdAt})
      ON CONFLICT(account_id) DO UPDATE SET label = excluded.label,
        needs_reconnect = excluded.needs_reconnect,
        changes_page_token = excluded.changes_page_token`;
  }, fail("saveAccount"));

  const setNeedsReconnect = Effect.fn("SpacesDriveStore.setNeedsReconnect")(function* (
    accountId: C.SpaceDriveAccountId,
  ) {
    const sql = yield* acquire;
    yield* sql`UPDATE spaces_drive_accounts SET needs_reconnect = 1
      WHERE account_id = ${accountId}`;
  }, fail("setNeedsReconnect"));

  const setChangesToken = Effect.fn("SpacesDriveStore.setChangesToken")(function* (
    accountId: C.SpaceDriveAccountId,
    token: string,
  ) {
    const sql = yield* acquire;
    yield* sql`UPDATE spaces_drive_accounts SET changes_page_token = ${token}
      WHERE account_id = ${accountId}`;
  }, fail("setChangesToken"));

  const removeAccount = Effect.fn("SpacesDriveStore.removeAccount")(function* (
    accountId: C.SpaceDriveAccountId,
  ) {
    const sql = yield* acquire;
    yield* sql`DELETE FROM spaces_drive_accounts WHERE account_id = ${accountId}`;
  }, fail("removeAccount"));

  const listLinks = Effect.gen(function* () {
    const sql = yield* acquire;
    const rows = yield* sql<LinkRow>`SELECT * FROM spaces_drive_links ORDER BY created_at, page_id`;
    return yield* Effect.forEach(rows, linkFromRow);
  }).pipe(fail("listLinks"), Effect.withSpan("SpacesDriveStore.listLinks"));

  const getLink = Effect.fn("SpacesDriveStore.getLink")(function* (pageId: C.SpacePageId) {
    const sql = yield* acquire;
    const [row] = yield* sql<LinkRow>`SELECT * FROM spaces_drive_links WHERE page_id = ${pageId}`;
    return row ? yield* linkFromRow(row) : null;
  }, fail("getLink"));

  const findLinkByFile = Effect.fn("SpacesDriveStore.findLinkByFile")(function* (
    fileId: C.SpaceDriveFileId,
  ) {
    const sql = yield* acquire;
    const [row] = yield* sql<LinkRow>`SELECT * FROM spaces_drive_links WHERE file_id = ${fileId}`;
    return row ? yield* linkFromRow(row) : null;
  }, fail("findLinkByFile"));

  // A second page for one file, or a second file for one page, fails on the unique keys.
  const createLink = Effect.fn("SpacesDriveStore.createLink")(function* (
    link: DriveStoredLink,
    base: ReadonlyArray<DriveBaseEntry>,
  ) {
    const sql = yield* acquire;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const guard = link.guard === null ? null : yield* encodeJson(link.guard);
        yield* sql`INSERT INTO spaces_drive_links
            (page_id, account_id, file_id, web_view_url, revision_id, tab_id, pause_reason, guard,
             last_synced_at, created_at)
          VALUES (${link.pageId}, ${link.accountId}, ${link.fileId}, ${link.webViewUrl},
            ${link.revisionId}, ${link.tabId ?? null}, ${link.pauseReason}, ${guard},
            ${link.lastSyncedAt}, ${createdAt})`;
        yield* insertBase(sql, link.pageId, base);
      }),
    );
  }, fail("createLink"));

  const setPause = Effect.fn("SpacesDriveStore.setPause")(function* (
    pageId: C.SpacePageId,
    pause: Parameters<DriveStore["Service"]["setPause"]>[1],
  ) {
    const sql = yield* acquire;
    const guard = pause.guard === null ? null : yield* encodeJson(pause.guard);
    yield* sql`UPDATE spaces_drive_links SET pause_reason = ${pause.reason}, guard = ${guard}
      WHERE page_id = ${pageId}`;
  }, fail("setPause"));

  const setPendingImages = Effect.fn("SpacesDriveStore.setPendingImages")(function* (
    pageId: C.SpacePageId,
    images: ReadonlyArray<DrivePendingImage>,
  ) {
    const sql = yield* acquire;
    yield* sql`UPDATE spaces_drive_links SET pending_images = ${yield* encodeJson(images)}
      WHERE page_id = ${pageId}`;
  }, fail("setPendingImages"));

  const deleteLink = Effect.fn("SpacesDriveStore.deleteLink")(function* (pageId: C.SpacePageId) {
    const sql = yield* acquire;
    yield* sql`DELETE FROM spaces_drive_links WHERE page_id = ${pageId}`;
  }, fail("deleteLink"));

  const getBase = Effect.fn("SpacesDriveStore.getBase")(function* (pageId: C.SpacePageId) {
    const sql = yield* acquire;
    const rows = yield* sql<BaseRow>`SELECT block_id, element, hash, deeper, asset_id, gone, opaque
      FROM spaces_drive_base_blocks WHERE page_id = ${pageId} ORDER BY position`;
    return yield* Effect.forEach(rows, baseFromRow);
  }, fail("getBase"));

  const getPendingBase = Effect.fn("SpacesDriveStore.getPendingBase")(function* (
    pageId: C.SpacePageId,
  ) {
    const sql = yield* acquire;
    const [row] = yield* sql<{ readonly pending_base: string | null }>`
      SELECT pending_base FROM spaces_drive_links WHERE page_id = ${pageId}`;
    return row?.pending_base == null
      ? null
      : ((yield* decodeJson(row.pending_base)) as DrivePendingBase);
  }, fail("getPendingBase"));

  const setPendingBase = Effect.fn("SpacesDriveStore.setPendingBase")(function* (
    pageId: C.SpacePageId,
    pending: DrivePendingBase | null,
  ) {
    const sql = yield* acquire;
    const json = pending === null ? null : yield* encodeJson(pending);
    yield* sql`UPDATE spaces_drive_links SET pending_base = ${json} WHERE page_id = ${pageId}`;
  }, fail("setPendingBase"));

  const saveBase = Effect.fn("SpacesDriveStore.saveBase")(function* (
    pageId: C.SpacePageId,
    base: ReadonlyArray<DriveBaseEntry>,
  ) {
    const sql = yield* acquire;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const linked = yield* sql`UPDATE spaces_drive_links SET pending_base = NULL
          WHERE page_id = ${pageId} RETURNING page_id`;
        if (linked.length === 0) return;
        yield* sql`DELETE FROM spaces_drive_base_blocks WHERE page_id = ${pageId}`;
        yield* insertBase(sql, pageId, base);
      }),
    );
  }, fail("saveBase"));

  // A link stopped or purged while its cycle ran has nothing left to record.
  const commitCycle = Effect.fn("SpacesDriveStore.commitCycle")(function* (
    input: Parameters<DriveStore["Service"]["commitCycle"]>[0],
  ) {
    const sql = yield* acquire;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const linked = yield* sql`UPDATE spaces_drive_links
          SET revision_id = ${input.revisionId}, last_synced_at = ${input.syncedAt},
            pending_images = NULL, pending_base = NULL
          WHERE page_id = ${input.pageId} RETURNING page_id`;
        if (linked.length === 0) return;
        yield* sql`DELETE FROM spaces_drive_base_blocks WHERE page_id = ${input.pageId}`;
        yield* sql`DELETE FROM spaces_drive_conflicts WHERE page_id = ${input.pageId}`;
        yield* insertBase(sql, input.pageId, input.base);
        for (const conflict of input.conflicts) {
          yield* sql`INSERT INTO spaces_drive_conflicts
              (page_id, block_id, conflict_id, spaces_element, google_element, can_keep_spaces)
            VALUES (${input.pageId}, ${conflict.blockId}, ${conflict.conflictId},
              ${yield* encodeElement(conflict.spaces)},
              ${yield* encodeElement(conflict.google)}, ${conflict.canKeepSpaces ? 1 : 0})`;
        }
      }),
    );
  }, fail("commitCycle"));

  const listConflicts = Effect.fn("SpacesDriveStore.listConflicts")(function* (
    pageId: C.SpacePageId,
  ) {
    const sql = yield* acquire;
    const rows = yield* sql<ConflictRow>`SELECT c.block_id, c.conflict_id,
        c.spaces_element, c.google_element, c.can_keep_spaces
      FROM spaces_drive_conflicts c
      LEFT JOIN spaces_drive_base_blocks b
        ON b.page_id = c.page_id AND b.block_id = c.block_id
      WHERE c.page_id = ${pageId} ORDER BY b.position, c.block_id`;
    return yield* Effect.forEach(rows, conflictFromRow);
  }, fail("listConflicts"));

  // A stale conflict id changes nothing, so an old choice cannot rewrite a newer base.
  const resolveConflict = Effect.fn("SpacesDriveStore.resolveConflict")(function* (
    input: Parameters<DriveStore["Service"]["resolveConflict"]>[0],
  ) {
    const sql = yield* acquire;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const dropped = yield* sql`DELETE FROM spaces_drive_conflicts
          WHERE page_id = ${input.pageId} AND block_id = ${input.blockId}
            AND conflict_id = ${input.conflictId}
          RETURNING conflict_id`;
        if (dropped.length === 0) return;
        // A write still pending must not bring the old entry back.
        const pending = yield* getPendingBase(input.pageId);
        if (pending !== null) {
          const base = pending.base.flatMap((entry) =>
            entry.blockId !== input.blockId ? [entry] : input.base ? [input.base] : [],
          );
          yield* setPendingBase(input.pageId, { ...pending, base });
        }
        if (input.base === null) {
          yield* sql`DELETE FROM spaces_drive_base_blocks
            WHERE page_id = ${input.pageId} AND block_id = ${input.blockId}`;
          return;
        }
        const [end] = yield* sql<{ readonly position: number }>`
          SELECT COALESCE(MAX(position) + 1, 0) AS position
          FROM spaces_drive_base_blocks WHERE page_id = ${input.pageId}`;
        const row = yield* baseValues(input.pageId, input.base, end?.position ?? 0);
        yield* sql`INSERT INTO spaces_drive_base_blocks ${sql.insert(row)}
          ON CONFLICT(page_id, block_id) DO UPDATE SET element = excluded.element,
            hash = excluded.hash, deeper = excluded.deeper, asset_id = excluded.asset_id, gone = excluded.gone,
            opaque = excluded.opaque`;
      }),
    );
  }, fail("resolveConflict"));

  return DriveStore.of({
    listAccounts,
    saveAccount,
    setNeedsReconnect,
    setChangesToken,
    removeAccount,
    listLinks,
    getLink,
    findLinkByFile,
    createLink,
    setPause,
    setPendingImages,
    deleteLink,
    getBase,
    getPendingBase,
    setPendingBase,
    saveBase,
    commitCycle,
    listConflicts,
    resolveConflict,
  });
};

export const layer = Layer.effect(
  DriveStore,
  Effect.map(SpacesSql.SpacesSql, (sql) => make(Effect.succeed(sql))),
);
