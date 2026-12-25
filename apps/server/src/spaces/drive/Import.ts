// Imports what the user picked: Google Docs become pages, optionally kept in sync; images, PDFs
// and videos become pages holding a copy. Each file succeeds or fails on its own.
import * as C from "@t2code/contracts/spaces";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { withSpaceActor } from "../Actor.ts";
import { fileLimits, mediaTypes } from "../assets/Policy.ts";
import { elementBlockContent } from "./doc/blocks.ts";
import { hashDriveElement } from "./merge/Element.ts";
import { mutationBatches, pageMutations } from "./Pages.ts";
import { DRIVE_ACTOR, importDocImage, syncedDocElements, type makeSync } from "./Sync.ts";
import type { DriveStore, GoogleDriveClient, GoogleFile } from "./types.ts";
import { isMediaType, newBlockId, type Workspace } from "./Workspace.ts";

const DOC_MIME = "application/vnd.google-apps.document";

type Result = C.SpaceDriveImportFileResult;
type Reason = NonNullable<Result["reason"]>;

interface ImportDependencies {
  readonly store: DriveStore["Service"];
  readonly google: GoogleDriveClient["Service"];
  readonly workspace: Workspace;
  readonly sync: ReturnType<typeof makeSync>;
}

const reasonFor = (error: unknown): Reason => {
  const failure = error as { readonly _tag?: string; readonly reason?: string };
  switch (failure._tag) {
    case "GoogleApiError":
      return failure.reason === "rate_limited" || failure.reason === "api_disabled"
        ? failure.reason
        : failure.reason === "too_large"
          ? "too_large"
          : failure.reason === "forbidden" || failure.reason === "not_found"
            ? "access_denied"
            : "download_failed";
    case "SpaceDriveError":
      return failure.reason === "rate_limited" || failure.reason === "api_disabled"
        ? failure.reason
        : failure.reason === "reconnect_required"
          ? "access_denied"
          : failure.reason === "storage"
            ? "write_failed"
            : "download_failed";
    case "SpaceLimitExceededError":
      return "limit_exceeded";
    default:
      return "write_failed";
  }
};

export const makeImport = (deps: ImportDependencies) => {
  const { store, google, workspace, sync } = deps;

  /** A new page holding `blocks`, built in one write; a failed one does not stay behind. */
  const fillPage = Effect.fnUntraced(function* (
    spaceId: C.SpaceId,
    title: string,
    mutations: ReadonlyArray<C.SpaceBlockMutation>,
  ) {
    const page = yield* workspace.createPage(spaceId, title);
    if (mutations.length === 0) return page.id;
    yield* workspace
      .applyBlocks({
        pageId: page.id,
        baseRevision: page.revision,
        batches: mutationBatches(mutations),
      })
      .pipe(Effect.onError(() => workspace.trashPage(page.id).pipe(Effect.ignore)));
    return page.id;
  });

  const importDoc = Effect.fnUntraced(function* (input: {
    readonly accountId: C.SpaceDriveAccountId;
    readonly spaceId: C.SpaceId;
    readonly file: GoogleFile;
    readonly keepInSync: boolean;
  }) {
    const { accountId, file, keepInSync } = input;
    const document = yield* sync.withToken(accountId, (token) =>
      google.getDocument(token, file.id),
    );
    const elements = syncedDocElements(document).flatMap((item) =>
      item.filler || item.opaque ? [] : [{ blockId: newBlockId(), element: item.element }],
    );
    const assets = new Map<C.SpaceBlockId, C.SpaceAssetId>();
    for (const { blockId, element } of elements) {
      if (element.kind !== "image") continue;
      const assetId = yield* sync.withToken(accountId, (token) =>
        importDocImage({ google, workspace, token, document, objectId: element.objectId }),
      );
      if (assetId !== null) assets.set(blockId, assetId);
    }
    // An image that could not be copied stays in the base, so sync does not try it again.
    const shown = elements.filter(
      (item) => item.element.kind !== "image" || assets.has(item.blockId),
    );
    const mutations = pageMutations({
      blocks: [],
      synced: [],
      ops: shown.map((item, index) => ({
        kind: "insert",
        blockId: item.blockId,
        afterBlockId: shown[index - 1]?.blockId ?? null,
        element: item.element,
      })),
      body: (blockId, element) => elementBlockContent(element, undefined, assets.get(blockId)),
    });
    const pageId = yield* fillPage(input.spaceId, file.name, mutations);
    const omittedImages = elements.length - shown.length;
    if (keepInSync) {
      const syncedAt = DateTime.formatIso(yield* DateTime.now);
      yield* store
        .createLink(
          {
            pageId,
            accountId,
            fileId: file.id,
            webViewUrl: file.webViewLink ?? `https://docs.google.com/document/d/${file.id}/edit`,
            revisionId: document.revisionId,
            ...(document.tabId === undefined ? {} : { tabId: document.tabId }),
            pauseReason: null,
            guard: null,
            lastSyncedAt: syncedAt,
          },
          elements.map(({ blockId, element }) => {
            const assetId = assets.get(blockId);
            return {
              blockId,
              element,
              hash: hashDriveElement(element),
              ...(assetId === undefined ? {} : { assetId }),
            };
          }),
        )
        .pipe(Effect.onError(() => workspace.trashPage(pageId).pipe(Effect.ignore)));
    }
    return { pageId, ...(omittedImages === 0 ? {} : { omittedImages }) };
  });

  const importMedia = Effect.fnUntraced(function* (input: {
    readonly accountId: C.SpaceDriveAccountId;
    readonly spaceId: C.SpaceId;
    readonly file: GoogleFile;
    readonly mimeType: keyof typeof mediaTypes;
  }) {
    const { file, mimeType } = input;
    const kind = mediaTypes[mimeType];
    const download = yield* sync.withToken(input.accountId, (token) =>
      google.downloadFile(token, { fileId: file.id, maxBytes: fileLimits[kind] }),
    );
    const assetId = yield* workspace.uploadAsset({
      bytes: download.bytes,
      mimeType,
      name: file.name,
    });
    const block = {
      id: newBlockId(),
      parentId: null,
      order: "8".padEnd(32, "0"),
      version: 1,
      type: kind,
      content: { assetId },
    } as C.SpaceBlock;
    return yield* fillPage(input.spaceId, file.name, [{ kind: "insert", block }]);
  });

  /** Never fails: every problem with a file is that file's result. */
  const importFile = (input: {
    readonly accountId: C.SpaceDriveAccountId;
    readonly spaceId: C.SpaceId;
    readonly fileId: C.SpaceDriveFileId;
    readonly keepInSync: boolean;
    /** Called once the name is known, before the work. */
    readonly started: (name: string) => Effect.Effect<void>;
  }): Effect.Effect<Result> => {
    let name: string = input.fileId;
    const result = (rest: Omit<Result, "fileId" | "name" | "linked"> & { linked?: boolean }) =>
      ({
        fileId: input.fileId,
        name: C.clipUtf16(name, C.SPACE_DRIVE_LIMITS.maxNameChars),
        linked: false,
        ...rest,
      }) satisfies Result;
    return Effect.gen(function* () {
      const file = yield* sync.withToken(input.accountId, (token) =>
        google.fileMetadata(token, input.fileId),
      );
      name = file.name;
      yield* input.started(C.clipUtf16(name, C.SPACE_DRIVE_LIMITS.maxNameChars));
      if (file.trashed) return result({ outcome: "skipped", reason: "trashed" });
      if (file.mimeType === DOC_MIME) {
        let linked = input.keepInSync ? yield* store.findLinkByFile(file.id) : null;
        // A trashed page gives up its link, or the Doc could not be imported again.
        if (linked) {
          const trashed = yield* workspace.getPage(linked.pageId).pipe(
            Effect.as(false),
            Effect.catchTags({
              SpaceValidationError: (error) => Effect.succeed(error.reason === "trashed"),
            }),
          );
          if (trashed) {
            yield* store.deleteLink(linked.pageId);
            linked = null;
          }
        }
        if (linked)
          return result({
            outcome: "skipped",
            reason: "already_linked",
            pageId: linked.pageId,
            linked: true,
          });
        const imported = yield* importDoc({ ...input, file });
        return result({ outcome: "imported", linked: input.keepInSync, ...imported });
      }
      const { mimeType } = file;
      if (!isMediaType(mimeType)) return result({ outcome: "skipped", reason: "unsupported_type" });
      if (file.size !== undefined && file.size > fileLimits[mediaTypes[mimeType]])
        return result({ outcome: "skipped", reason: "too_large" });
      return result({
        outcome: "copied",
        pageId: yield* importMedia({ ...input, file, mimeType }),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed(result({ outcome: "failed", reason: reasonFor(error) })),
      ),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () => Effect.succeed(result({ outcome: "failed", reason: "conversion_failed" })),
      ),
      withSpaceActor(DRIVE_ACTOR),
    );
  };

  /** The row for a picked file past the import limit; its name is best effort. */
  const overLimit = Effect.fnUntraced(function* (input: {
    readonly accountId: C.SpaceDriveAccountId;
    readonly fileId: C.SpaceDriveFileId;
  }) {
    const name = yield* sync
      .withToken(input.accountId, (token) => google.fileMetadata(token, input.fileId))
      .pipe(
        Effect.map((file) => file.name),
        Effect.orElseSucceed(() => input.fileId),
      );
    return {
      fileId: input.fileId,
      name: C.clipUtf16(name, C.SPACE_DRIVE_LIMITS.maxNameChars),
      outcome: "skipped",
      reason: "limit_exceeded",
      linked: false,
    } satisfies Result;
  });

  return { importFile, overLimit };
};
