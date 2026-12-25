// The Spaces operations Drive sync and import need, all through the Spaces service's own
// decoding, limits and revision checks.
// oxlint-disable effecttsgo/node-builtin-import -- ids are minted by the platform generator.
import * as NodeCrypto from "node:crypto";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { UPLOAD_ROUTE_PREFIX } from "../assets/Tokens.ts";
import { mediaTypes, type MediaType } from "../assets/Policy.ts";
import type * as SpacesService from "../SpacesService.ts";

const UPLOAD_CALLER = "spaces-google-drive";
const CONFLICT_ATTEMPTS = 3;
const TITLE_CHARS = 150;

export const isMediaType = (value: string): value is MediaType => Object.hasOwn(mediaTypes, value);

export const newBlockId = () => C.SpaceBlockId.make(NodeCrypto.randomUUID());

export const make = Effect.fnUntraced(function* (
  spaces: SpacesService.SpacesService["Service"],
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  environmentId: EnvironmentId,
) {
  // Spaces allows only two pending uploads per caller.
  const uploads = yield* Semaphore.make(1);

  const getPage = (pageId: C.SpacePageId) => spaces.getPage({ environmentId, pageId });

  /** The page and its live blocks at one revision. */
  const readPage = Effect.fn("SpacesDrive.readPage")(function* (pageId: C.SpacePageId) {
    const read = Effect.gen(function* () {
      const { page } = yield* getPage(pageId);
      const blocks: Array<C.SpaceBlock> = [];
      let cursor: C.SpaceCursor | null = null;
      do {
        const window: C.SpaceReadBlocksResult = yield* spaces.readBlocks({
          environmentId,
          pageId,
          revision: page.revision,
          ...(cursor === null ? {} : { cursor }),
        });
        blocks.push(...window.blocks);
        cursor = window.nextCursor;
      } while (cursor !== null);
      return { page, blocks };
    });
    return yield* read.pipe(
      Effect.retry({
        times: CONFLICT_ATTEMPTS,
        while: (error) => error._tag === "SpaceCursorStaleError",
      }),
    );
  });

  const createPage = Effect.fn("SpacesDrive.createPage")(function* (
    spaceId: C.SpaceId,
    title: string,
  ) {
    for (let attempt = 0; attempt < CONFLICT_ATTEMPTS; attempt++) {
      const library = yield* spaces.listSpaces({ environmentId });
      const space = library.items.find((item) => item.id === spaceId);
      if (!space) return yield* new C.SpaceNotFoundError({ entity: "space", id: spaceId });
      const result = yield* spaces.createPage({
        environmentId,
        receiptEpoch: library.mutationAdmission.epoch,
        mutationId: NodeCrypto.randomUUID(),
        spaceId,
        baseRootOrderRevision: space.rootOrderRevision,
        title: C.clipUtf16(title, TITLE_CHARS),
      });
      if (result.status === "saved") return result.page;
    }
    return yield* new C.SpacesUnavailableError({ stage: "storage" });
  });

  /** Best effort, for a page an import could not fill. */
  const trashPage = Effect.fn("SpacesDrive.trashPage")(function* (pageId: C.SpacePageId) {
    const { mutationAdmission } = yield* getPage(pageId);
    const { guards } = yield* spaces.inspectStructure({
      environmentId,
      target: { kind: "page", pageId },
      recovery: "trash",
    });
    yield* spaces.trashPage({
      environmentId,
      receiptEpoch: mutationAdmission.epoch,
      mutationId: NodeCrypto.randomUUID(),
      pageId,
      guards,
    });
  });

  const uploadAsset = Effect.fn("SpacesDrive.uploadAsset")(function* (input: {
    readonly bytes: Uint8Array;
    readonly mimeType: MediaType;
    readonly name: string;
  }) {
    return yield* uploads.withPermits(1)(
      Effect.gen(function* () {
        const upload = yield* spaces.createAssetUpload(
          {
            environmentId,
            requestId: NodeCrypto.randomUUID(),
            expectedBytes: input.bytes.byteLength,
            mimeType: input.mimeType,
            mediaKind: mediaTypes[input.mimeType],
            name: C.clipUtf16(input.name, TITLE_CHARS) || "file",
          },
          UPLOAD_CALLER,
        );
        const asset = yield* spaces
          .receiveAssetUpload(
            upload.relativeUrl.slice(UPLOAD_ROUTE_PREFIX.length + 1),
            String(input.bytes.byteLength),
            Stream.make(input.bytes),
          )
          .pipe(
            // A refused or cancelled upload would hold one of the two slots until it expired.
            Effect.onError(() =>
              spaces
                .discardAssetUpload({ environmentId, uploadId: upload.uploadId }, UPLOAD_CALLER)
                .pipe(Effect.ignore),
            ),
          );
        return asset.assetId;
      }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets)),
    );
  });

  return {
    getPage,
    readPage,
    createPage,
    trashPage,
    uploadAsset,
    applyBlocks: (input: {
      readonly pageId: C.SpacePageId;
      readonly baseRevision: number;
      readonly batches: ReadonlyArray<ReadonlyArray<C.SpaceBlockMutation>>;
    }) => spaces.applyServerBlocks({ environmentId, ...input }),
  };
});

export type Workspace = Effect.Success<ReturnType<typeof make>>;
