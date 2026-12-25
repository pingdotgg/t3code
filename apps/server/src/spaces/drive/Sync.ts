// One sync cycle for one link: read the Doc and the page, merge against the base, write the Doc
// under its revision, write the page under its revision, and only then advance the base. A crash
// anywhere leaves the old base, and the next cycle converges.
import * as C from "@t2code/contracts/spaces";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Redacted from "effect/Redacted";

import { withSpaceActor } from "../Actor.ts";
import { fileLimits } from "../assets/Policy.ts";
import { elementBlockContent, pageElements } from "./doc/blocks.ts";
import { docElements } from "./doc/fromGoogle.ts";
import { docRequests } from "./doc/requests.ts";
import type * as GoogleAuth from "./google/GoogleAuth.ts";
import { mergeDrive } from "./merge/Merge.ts";
import { mutationBatches, pageMutations } from "./Pages.ts";
import {
  GoogleApiError,
  type DriveBaseEntry,
  type DriveDocElement,
  type DriveElement,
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

/** Docs allows a list item to skip a level; the page's tree cannot, so the depth is clamped. */
export function syncedDocElements(document: GoogleDocument): ReadonlyArray<DriveDocElement> {
  let previous = -1;
  return docElements(document).map((item) => {
    const { element } = item;
    if (!("depth" in element)) {
      previous = -1;
      return item;
    }
    previous = Math.min(element.depth, previous + 1);
    return previous === element.depth
      ? item
      : { ...item, element: { ...element, depth: previous } };
  });
}

/** Downloads a Doc image into a page asset. */
export const importDocImage = Effect.fnUntraced(function* (input: {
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
});

export type CycleOutcome =
  /** Nothing left to do: synced, paused, or waiting on a reconnect. */
  | { readonly kind: "done"; readonly pageRevision?: number }
  /** Try again later; only `permanent` failures count towards pausing the link. */
  | { readonly kind: "retry"; readonly permanent: boolean };

export interface SyncDependencies {
  readonly store: DriveStore["Service"];
  readonly auth: GoogleAuth.GoogleAuth["Service"];
  readonly google: GoogleDriveClient["Service"];
  readonly workspace: Workspace;
  /** False once Drive or Spaces is turned off; nothing is written after that. */
  readonly enabled: Effect.Effect<boolean>;
  /** Pages whose next cycle may apply the deletions the guard stopped. */
  readonly confirmed: Set<C.SpacePageId>;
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

  const setAccountNeedsReconnect = Effect.fnUntraced(function* (account: DriveStoredAccount) {
    yield* store.saveAccount({ ...account, needsReconnect: true });
  });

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
        google.getDocument(token, link.fileId),
      );
      const base = yield* store.getBase(link.pageId);
      const doc = syncedDocElements(document);
      const projected = pageElements(
        blocks,
        base,
        doc.filter((item) => item.element.kind === "divider").length,
        pendingImages,
      );
      const result = mergeDrive({
        base,
        page: projected.elements,
        doc,
        newBlockId,
        allowMassDeletion: deps.confirmed.has(link.pageId),
      });
      if (result.guard !== null) {
        yield* store.setPause(link.pageId, { reason: "mass_deletion", guard: result.guard });
        return done;
      }

      // Assets come first, so a failed download leaves both sides untouched.
      const assets = new Map<C.SpaceBlockId, C.SpaceAssetId>();
      const byId = new Map(blocks.map((block) => [block.id, block]));
      const based = new Map(base.map((entry) => [entry.blockId, entry]));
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
        assets.set(
          op.blockId,
          yield* withToken(account.accountId, (token) =>
            importDocImage({ google, workspace, token, document, objectId }),
          ),
        );
      }

      let revisionId = document.revisionId;
      const requests: ReadonlyArray<Schema.Json> =
        result.docOps.length === 0 ? [] : docRequests(document, result.docOps);
      if (requests.length > 0) {
        // A viewer gets no revision id and may not write.
        if (revisionId === "") {
          yield* pause(link, "access_lost");
          return done;
        }
        if (!(yield* deps.enabled)) return done;
        const now = yield* Clock.currentTimeMillis;
        const recent = (writes.get(account.accountId) ?? []).filter((at) => now - at < 60_000);
        if (recent.length >= WRITES_PER_MINUTE) return { kind: "retry", permanent: false } as const;
        writes.set(account.accountId, [...recent, now]);
        const written = yield* withToken(account.accountId, (token) =>
          google.batchUpdate(token, {
            fileId: link.fileId,
            requests,
            requiredRevisionId: document.revisionId,
          }),
        ).pipe(
          Effect.catchIf(
            (error) => error._tag === "GoogleApiError" && error.reason === "revision_mismatch",
            () => Effect.succeed(null),
          ),
        );
        if (written === null) continue;
        revisionId = written.revisionId;
      }

      const mutations = pageMutations({
        blocks,
        synced: projected.elements,
        ops: result.pageOps,
        body: (blockId, element: DriveElement, previous) =>
          elementBlockContent(element, previous, assets.get(blockId)),
      });
      let pageRevision = page.revision;
      if (mutations.length > 0) {
        if (!(yield* deps.enabled)) return done;
        // Recorded first: after a crash before the commit, these blocks are matched, not added twice.
        const adding = result.pageOps.flatMap((op) =>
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
          batches: mutationBatches(mutations),
        });
        // Someone typed meanwhile: merge again with what they wrote.
        if (saved.status === "conflict") continue;
        pageRevision = saved.revision;
      }

      const assetOf = (entry: DriveBaseEntry) => {
        const block = byId.get(entry.blockId);
        const kept =
          block?.type === "image" ? (block.content as { assetId?: C.SpaceAssetId }).assetId : null;
        return assets.get(entry.blockId) ?? entry.assetId ?? kept ?? undefined;
      };
      yield* store.commitCycle({
        pageId: link.pageId,
        base: result.nextBase.map((entry) => {
          const assetId = entry.element.kind === "image" ? assetOf(entry) : undefined;
          return assetId === undefined ? entry : { ...entry, assetId };
        }),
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
                yield* setAccountNeedsReconnect(account);
                return done;
              }
              return { kind: "retry", permanent: false } as const;
            case "GoogleApiError":
              if (error.reason === "not_found" || error.reason === "forbidden") {
                yield* pause(link, "access_lost");
                return done;
              }
              return {
                kind: "retry",
                permanent: error.reason === "invalid_response" || error.reason === "too_large",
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
