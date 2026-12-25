// One sync cycle for one link: read the Doc and the page, merge against the base, write the Doc
// under its revision, write the page under its revision, and only then advance the base. A crash
// anywhere leaves the old base, and the next cycle converges.
// oxlint-disable effecttsgo/node-builtin-import -- write markers are minted by the platform generator.
import * as NodeCrypto from "node:crypto";
import * as C from "@t2code/contracts/spaces";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Redacted from "effect/Redacted";

import { withSpaceActor } from "../Actor.ts";
import { fileLimits } from "../assets/Policy.ts";
import { elementBlockContent, pageElements } from "./doc/blocks.ts";
import { docElements, docImageIds } from "./doc/fromGoogle.ts";
import { docRequests } from "./doc/requests.ts";
import type * as GoogleAuth from "./google/GoogleAuth.ts";
import { mergeDrive } from "./merge/Merge.ts";
import { mutationBatches, pageMutations } from "./Pages.ts";
import {
  GoogleApiError,
  type DriveBaseEntry,
  type DriveDocElement,
  type DriveElement,
  type DrivePageOp,
  type DriveStore,
  type DriveStoredAccount,
  type DriveStoredLink,
  type GoogleDocument,
  type GoogleDriveClient,
} from "./types.ts";
import { isMediaType, newBlockId, type Workspace } from "./Workspace.ts";

export const DRIVE_ACTOR: C.SpaceActor = { kind: "agent", label: "Google Drive", sync: true };

const isGoogleError = Schema.is(GoogleApiError);
const ROUNDS = 3;
const WRITES_PER_MINUTE = 60;

/**
 * Docs allows a list item to skip a level; the page's tree cannot. An item's depth is how many
 * items it is nested under, so siblings in the Doc stay siblings on the page.
 */
export function syncedDocElements(document: GoogleDocument): ReadonlyArray<DriveDocElement> {
  /** The Doc levels of the items the next one can nest under. */
  const open: Array<number> = [];
  return docElements(document).map((item) => {
    const { element } = item;
    if (!("depth" in element)) {
      open.length = 0;
      return item;
    }
    while (open.length > 0 && open.at(-1)! >= element.depth) open.pop();
    const depth = open.length;
    open.push(element.depth);
    return depth === element.depth ? item : { ...item, element: { ...element, depth } };
  });
}

/**
 * Downloads a Doc image into a page asset. Null for one the page can never take, which is left
 * out so that the rest of the Doc still syncs.
 */
export const importDocImage = Effect.fnUntraced(
  function* (input: {
    readonly google: GoogleDriveClient["Service"];
    readonly workspace: Workspace;
    readonly token: Redacted.Redacted<string>;
    readonly document: GoogleDocument;
    readonly objectId: string;
  }) {
    const contentUri =
      input.document.inlineObjects?.[input.objectId]?.inlineObjectProperties?.embeddedObject
        ?.imageProperties?.contentUri;
    if (contentUri === undefined)
      return yield* new GoogleApiError({ operation: "downloadImage", reason: "not_found" });
    const download = yield* input.google.downloadImage(input.token, {
      contentUri,
      maxBytes: fileLimits.image,
    });
    const mimeType = download.contentType.split(";")[0]!.trim();
    if (!isMediaType(mimeType))
      return yield* new GoogleApiError({ operation: "downloadImage", reason: "invalid_response" });
    return yield* input.workspace.uploadAsset({
      bytes: download.bytes,
      mimeType,
      name: "Google Docs image",
    });
  },
  Effect.catchTags({
    GoogleApiError: (error) =>
      ["too_large", "invalid_response", "not_found", "forbidden"].includes(error.reason)
        ? Effect.succeed(null)
        : Effect.fail(error),
    SpaceValidationError: () => Effect.succeed(null),
    SpaceAssetError: (error) =>
      ["unsupported_content", "media_mismatch", "image_dimensions", "image_pixels"].includes(
        error.reason,
      )
        ? Effect.succeed(null)
        : Effect.fail(error),
  }),
);

/** `ops` without the blocks in `skipped`; what followed one now follows what it did. */
function without(ops: ReadonlyArray<DrivePageOp>, skipped: ReadonlySet<C.SpaceBlockId>) {
  const instead = new Map<C.SpaceBlockId, C.SpaceBlockId | null>();
  return ops.flatMap((op): Array<DrivePageOp> => {
    const before = op.kind === "insert" ? op.afterBlockId : null;
    const moved = before !== null && instead.has(before);
    const after = moved ? instead.get(before)! : before;
    if (!skipped.has(op.blockId))
      return [moved && op.kind === "insert" ? { ...op, afterBlockId: after } : op];
    if (op.kind === "insert") instead.set(op.blockId, after);
    return [];
  });
}

export type CycleOutcome =
  /** Nothing left to do: synced, paused, or waiting on a reconnect. */
  | { readonly kind: "done"; readonly pageRevision?: number }
  /** Try again later; only `permanent` failures count towards pausing the link. */
  | {
      readonly kind: "retry";
      readonly permanent: boolean;
      /** Why, when Google or storage is to blame. */
      readonly error?: C.SpaceDriveError["reason"];
    };

export interface SyncDependencies {
  readonly store: DriveStore["Service"];
  readonly auth: GoogleAuth.GoogleAuth["Service"];
  readonly google: GoogleDriveClient["Service"];
  readonly workspace: Workspace;
  /** False once Drive or Spaces is turned off; nothing is written after that. */
  readonly enabled: Effect.Effect<boolean>;
  /** The deletions the user confirmed per page: what the guard showed, and no more. */
  readonly confirmed: Map<C.SpacePageId, C.SpaceDriveDeletionGuard>;
}

export const makeSync = (deps: SyncDependencies) => {
  const { store, auth, google, workspace } = deps;
  const writes = new Map<C.SpaceDriveAccountId, Array<number>>();

  /** Runs a Google call, refreshing the access token once if Google refuses it. */
  const withToken = <A, E extends { readonly _tag: string }>(
    accountId: C.SpaceDriveAccountId,
    call: (token: Redacted.Redacted<string>) => Effect.Effect<A, E>,
  ) =>
    auth.accessToken(accountId).pipe(
      Effect.flatMap((token) =>
        call(token).pipe(
          Effect.catchIf(
            (error: E) => isGoogleError(error) && error.reason === "unauthorized",
            () => Effect.flatMap(auth.accessToken(accountId, token), call),
          ),
        ),
      ),
    );

  const pause = (link: DriveStoredLink, reason: C.SpaceDrivePauseReason) =>
    store.setPause(link.pageId, { reason, guard: null });

  const done: CycleOutcome = { kind: "done" };

  const run = Effect.fnUntraced(function* (link: DriveStoredLink, account: DriveStoredAccount) {
    let pendingImages = link.pendingImages ?? [];
    for (let round = 0; round < ROUNDS; round++) {
      if (!(yield* deps.enabled)) return done;
      const { page, blocks } = yield* workspace.readPage(link.pageId);
      // Restoring a trashed page is the way out of that pause.
      if (link.pauseReason === "page_trashed")
        yield* store.setPause(link.pageId, { reason: null, guard: null });
      const file = yield* withToken(account.accountId, (token) =>
        google.fileMetadata(token, link.fileId),
      );
      if (file.trashed) {
        yield* pause(link, "doc_trashed");
        return done;
      }
      const document = yield* withToken(account.accountId, (token) =>
        google.getDocument(token, link.fileId, link.tabId),
      );
      let base = yield* store.getBase(link.pageId);
      const doc = syncedDocElements(document);
      const pending = yield* store.getPendingBase(link.pageId);
      if (pending !== null) {
        // The marker is added by the write's own batch, so it says what no answer could.
        if (document.namedRanges?.[pending.marker] !== undefined) {
          base = pending.base;
          yield* store.saveBase(link.pageId, base);
        } else yield* store.setPendingBase(link.pageId, null);
      }
      const projected = pageElements(
        blocks,
        base,
        doc.filter((item) => item.element.kind === "divider").length,
        pendingImages,
      );
      const heldImages = docImageIds(document);
      const merge = (allowMassDeletion: boolean) =>
        mergeDrive({
          base,
          page: projected.elements,
          doc,
          heldImages,
          newBlockId,
          allowMassDeletion,
        });
      let result = merge(false);
      const approved = deps.confirmed.get(link.pageId);
      if (
        approved &&
        result.guard?.side === approved.side &&
        result.guard.deleted <= approved.deleted
      )
        result = merge(true);
      if (result.guard !== null) {
        yield* store.setPause(link.pageId, { reason: "mass_deletion", guard: result.guard });
        return done;
      }

      // Assets come first, so a failed download leaves both sides untouched.
      const assets = new Map<C.SpaceBlockId, C.SpaceAssetId>();
      const byId = new Map(blocks.map((block) => [block.id, block]));
      const based = new Map(base.map((entry) => [entry.blockId, entry]));
      const unfetched = new Set<C.SpaceBlockId>();
      for (const op of result.pageOps) {
        if (op.kind === "delete" || op.element.kind !== "image") continue;
        const entry = based.get(op.blockId);
        const block = byId.get(op.blockId);
        const current =
          block?.type === "image" &&
          entry?.element.kind === "image" &&
          entry.element.objectId === op.element.objectId;
        if (current) continue;
        const { objectId } = op.element;
        const assetId = yield* withToken(account.accountId, (token) =>
          importDocImage({ google, workspace, token, document, objectId }),
        );
        // It stays in the base, so it is not fetched again while the Doc holds it.
        if (assetId === null) unfetched.add(op.blockId);
        else assets.set(op.blockId, assetId);
      }
      const pageOps = without(result.pageOps, unfetched);

      const withAssets = (entries: ReadonlyArray<DriveBaseEntry>) =>
        entries.map((entry) => {
          if (entry.element.kind !== "image") return entry;
          const block = byId.get(entry.blockId);
          const kept =
            block?.type === "image"
              ? (block.content as { assetId?: C.SpaceAssetId }).assetId
              : undefined;
          const assetId = assets.get(entry.blockId) ?? entry.assetId ?? kept;
          return assetId === undefined ? entry : { ...entry, assetId };
        });

      let revisionId = document.revisionId;
      const requests: ReadonlyArray<Schema.Json> =
        result.docOps.length === 0 ? [] : docRequests(document, result.docOps);
      if (requests.length > 0) {
        // A viewer gets no revision id and may not write.
        if (revisionId === "") {
          yield* pause(link, "view_only");
          return done;
        }
        if (!(yield* deps.enabled)) return done;
        const now = yield* Clock.currentTimeMillis;
        const recent = (writes.get(account.accountId) ?? []).filter((at) => now - at < 60_000);
        if (recent.length >= WRITES_PER_MINUTE)
          return { kind: "retry", permanent: false, error: "rate_limited" } as const;
        writes.set(account.accountId, [...recent, now]);
        const prefix = `t2code-sync:${link.pageId}:`;
        const marker = `${prefix}${NodeCrypto.randomUUID()}`;
        // The last newline of the body cannot be deleted, so the marker stays with the Doc.
        const end = document.body.content.at(-1)?.endIndex ?? 2;
        const marked: ReadonlyArray<Schema.Json> = [
          ...Object.keys(document.namedRanges ?? {})
            .filter((name) => name.startsWith(prefix))
            .map((name) => ({ deleteNamedRange: { name } })),
          { createNamedRange: { name: marker, range: { startIndex: end - 1, endIndex: end } } },
          ...requests,
        ];
        // Recorded first: whatever happens next, a later cycle knows what was sent.
        yield* store.setPendingBase(link.pageId, { marker, base: withAssets(result.docBase) });
        const written = yield* withToken(account.accountId, (token) =>
          google.batchUpdate(token, {
            fileId: link.fileId,
            requests: marked,
            requiredRevisionId: document.revisionId,
            ...(document.tabId === undefined ? {} : { tabId: document.tabId }),
          }),
        ).pipe(
          Effect.catchIf(
            (error) => error._tag === "GoogleApiError" && error.reason === "revision_mismatch",
            () => Effect.succeed(null),
          ),
        );
        // The record stays: a retried request is refused too when its first try landed, and only
        // the next read's marker tells which.
        if (written === null) continue;
        revisionId = written.revisionId;
      }

      const mutations = pageMutations({
        blocks,
        synced: projected.elements,
        ops: pageOps,
        body: (blockId, element: DriveElement, previous) =>
          elementBlockContent(element, previous, assets.get(blockId)),
      });
      let pageRevision = page.revision;
      if (mutations.length > 0) {
        if (!(yield* deps.enabled)) return done;
        // Recorded first: after a crash before the commit, these blocks are matched, not added twice.
        const adding = pageOps.flatMap((op) =>
          op.kind === "insert" && op.element.kind === "image" && !byId.has(op.blockId)
            ? [{ blockId: op.blockId, objectId: op.element.objectId }]
            : [],
        );
        if (adding.length > 0) {
          pendingImages = [...pendingImages.filter((image) => byId.has(image.blockId)), ...adding];
          yield* store.setPendingImages(link.pageId, pendingImages);
        }
        const saved = yield* workspace.applyBlocks({
          pageId: link.pageId,
          baseRevision: page.revision,
          batches: mutationBatches(mutations, blocks),
        });
        // Someone typed meanwhile: merge again with what they wrote.
        if (saved.status === "conflict") continue;
        pageRevision = saved.revision;
      }

      yield* store.commitCycle({
        pageId: link.pageId,
        base: withAssets(result.nextBase),
        conflicts: result.conflicts,
        revisionId,
        syncedAt: DateTime.formatIso(yield* DateTime.now),
      });
      deps.confirmed.delete(link.pageId);
      return { kind: "done", pageRevision } as const;
    }
    return { kind: "retry", permanent: false } as const;
  });

  /** Runs a cycle for the link, turning every failure into a pause or a later retry. */
  const cycle = Effect.fn("SpacesDrive.cycle")(function* (pageId: C.SpacePageId) {
    const link = yield* store.getLink(pageId);
    if (!link || (link.pauseReason !== null && link.pauseReason !== "page_trashed")) return done;
    const account = (yield* store.listAccounts).find((item) => item.accountId === link.accountId);
    if (!account) {
      yield* pause(link, "account_disconnected");
      return done;
    }
    if (account.needsReconnect) return done;
    return yield* run(link, account).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          switch (error._tag) {
            case "SpaceDriveError":
              if (error.reason === "reconnect_required") {
                yield* store.setNeedsReconnect(account.accountId);
                return done;
              }
              return { kind: "retry", permanent: false, error: error.reason } as const;
            case "GoogleApiError":
              if (error.reason === "not_found" || error.reason === "forbidden") {
                yield* pause(link, "access_lost");
                return done;
              }
              return {
                kind: "retry",
                permanent:
                  error.reason === "invalid_response" ||
                  error.reason === "too_large" ||
                  error.reason === "api_disabled",
                error:
                  error.reason === "rate_limited" || error.reason === "api_disabled"
                    ? error.reason
                    : "unavailable",
              } as const;
            case "SpaceValidationError":
              if (error.reason === "trashed") {
                yield* pause(link, "page_trashed");
                return done;
              }
              return { kind: "retry", permanent: true } as const;
            case "SpaceNotFoundError":
              // A purged page takes its link with it; anything else is a page out of reach.
              if (error.entity === "page") {
                yield* pause(link, "page_trashed");
                return done;
              }
              return { kind: "retry", permanent: true } as const;
            case "SpacesDisabledError":
              return done;
            case "DriveStoreError":
              return { kind: "retry", permanent: false, error: "storage" } as const;
            case "SpacesUnavailableError":
              return { kind: "retry", permanent: false } as const;
            default:
              return { kind: "retry", permanent: true } as const;
          }
        }),
      ),
      Effect.catchDefect(() =>
        Effect.as(Effect.logWarning("Google Drive sync of a page failed."), {
          kind: "retry",
          permanent: true,
        } as const),
      ),
    );
  }, withSpaceActor(DRIVE_ACTOR));

  return { cycle, withToken };
};
