import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SpaceFormLinkGetResult, SpaceFormLinkStopInput } from "./spaceFormLink.ts";
import { SpaceSharedForm } from "./spacePageShareForm.ts";
import {
  SpaceAllPagesInput,
  SpaceAllPagesResult,
  SpaceApplyBlockBatchInput,
  SpaceBlock,
  SpaceCapability,
  SpaceCreateInput,
  SpaceKnownMark,
  SpaceListInput,
  SpaceListResult,
  SpaceMutationReceipt,
  SpaceMutationRequest,
  SpacePageCreateInput,
  SpacePageDuplicateInput,
  SpacePageDuplicateResult,
  SpaceReadBlocksInput,
  SpaceReadBlocksResult,
  SpaceReceiptLookupInput,
  SpaceReceiptLookupResult,
  SpaceServiceError,
  SpaceSearchInput,
  SpaceSetDefaultInput,
  SpaceTemplateSetInput,
  SpacePageSummary,
  SpacePageListInput,
} from "./spaces.ts";

const decode = Schema.decodeUnknownSync(SpaceBlock);
const encode = Schema.encodeSync(SpaceBlock);

describe("Spaces value preservation", () => {
  it.each([
    {
      id: "opaque",
      parentId: null,
      order: "a",
      type: "future-table",
      version: 7,
      content: { cells: [{ formula: "sum", refs: ["block-2"] }] },
      futureEnvelope: { enabled: true },
    },
    {
      id: "paragraph",
      parentId: "list",
      order: "b",
      type: "paragraph",
      version: 2,
      content: { futureRuns: [1, 2] },
    },
    {
      id: "marks",
      parentId: null,
      order: "c",
      type: "paragraph",
      version: 1,
      content: {
        runs: [
          {
            text: "keep",
            marks: [
              { type: "link", version: 1, href: "javascript:alert(1)" },
              { type: "future-mark", version: 4, opaque: { target: "block-2" } },
            ],
          },
        ],
      },
    },
  ])("round-trips opaque payloads without interpreting or stripping them ($id)", (raw) => {
    expect(encode(decode(raw))).toEqual(raw);
  });

  it("rejects a missing stable identity and non-JSON content", () => {
    expect(() =>
      decode({ parentId: null, order: "a", type: "paragraph", version: 1, content: {} }),
    ).toThrow();
    expect(() =>
      decode({
        id: "b",
        parentId: null,
        order: "a",
        type: "future",
        version: 1,
        content: { fn: () => 1 },
      }),
    ).toThrow();
  });
});

const strict = { onExcessProperty: "error" } as const;
const decodeRequest = Schema.decodeUnknownSync(SpaceMutationRequest, strict);
const decodeLookup = Schema.decodeUnknownSync(SpaceReceiptLookupInput, strict);
const decodeWindow = Schema.decodeUnknownSync(SpaceReadBlocksResult, strict);
const decodeCreate = Schema.decodeUnknownSync(SpaceCreateInput, strict);
const decodeBatch = Schema.decodeUnknownSync(SpaceApplyBlockBatchInput, strict);
const decodeReadBlocks = Schema.decodeUnknownSync(SpaceReadBlocksInput, strict);
const decodePageCreate = Schema.decodeUnknownSync(SpacePageCreateInput, strict);
const decodeSetDefault = Schema.decodeUnknownSync(SpaceSetDefaultInput, strict);
const decodeReceipt = Schema.decodeUnknownSync(SpaceMutationReceipt, strict);
const decodeLookupResult = Schema.decodeUnknownSync(SpaceReceiptLookupResult, strict);
const decodeList = Schema.decodeUnknownSync(SpaceListInput, strict);
const decodeListResult = Schema.decodeUnknownSync(SpaceListResult, strict);
const decodeError = Schema.decodeUnknownSync(SpaceServiceError, strict);
const decodeCapability = Schema.decodeUnknownSync(SpaceCapability, strict);
const decodeLegacyCapability = Schema.decodeUnknownSync(
  Schema.Struct({
    version: SpaceCapability.fields.version,
    limits: SpaceCapability.fields.limits,
  }),
);
const encodeRequest = Schema.encodeSync(SpaceMutationRequest);
const encodeLookup = Schema.encodeSync(SpaceReceiptLookupInput);
const encodeWindow = Schema.encodeSync(SpaceReadBlocksResult);
const encodeError = Schema.encodeSync(SpaceServiceError);
const decodeSummary = Schema.decodeUnknownSync(SpacePageSummary, strict);
const encodeSummary = Schema.encodeSync(SpacePageSummary);
const decodePageList = Schema.decodeUnknownSync(SpacePageListInput, strict);
const acknowledgement = { mutationId: "mutation-1", receiptEpoch: "epoch-1" };
const writeContext = { environmentId: "environment-1", ...acknowledgement };
const space = {
  id: "space-1",
  title: "",
  isDefault: true,
  revision: 0,
  rootOrderRevision: 0,
  createdAt: "2026-10-26T00:00:00.000Z",
  updatedAt: "2026-10-26T00:00:00.000Z",
};
const page = {
  id: "page-1",
  spaceId: space.id,
  title: "Page",
  revision: 4,
  rootOrder: "a",
  createdAt: space.createdAt,
  updatedAt: space.updatedAt,
};
const conflict = {
  status: "conflict",
  ...acknowledgement,
  current: { catalogRevision: 9, defaultSpaceId: space.id, spaces: [space], pages: [page] },
};
const batch = {
  ...writeContext,
  pageId: page.id,
  baseRevision: 4,
  generation: 2,
  mutations: [],
};

// Public decoding owns wire shape; service tests own execution, fingerprint and replay ordering.
describe("Spaces core protocol", () => {
  it("keeps legacy page receipts exact while decoding v2 locations, selectors, and distinct structure receipts", () => {
    expect(encodeSummary(decodeSummary(page))).toEqual(page);
    const nested = {
      ...page,
      rootOrder: null,
      location: { kind: "child", spaceId: space.id, parentPageId: "parent", ownerBlockId: "owner" },
    };
    expect(encodeSummary(decodeSummary(nested))).toEqual(nested);
    expect(
      decodePageList({
        environmentId: writeContext.environmentId,
        spaceId: space.id,
        parentPageId: "parent",
      }).parentPageId,
    ).toBe("parent");
    const placement = { pageId: "parent", parentId: null, beforeBlockId: null };
    const guards = {
      pages: [
        { pageId: "parent", revision: 2 },
        { pageId: page.id, revision: 4 },
      ],
      roots: [{ spaceId: space.id, rootOrderRevision: 1 }],
    };
    const create = {
      operation: "createChildPage",
      input: { ...writeContext, title: "Child", placement, guards },
    };
    const move = {
      operation: "movePage",
      input: {
        ...writeContext,
        pageId: page.id,
        destination: { kind: "child", placement },
        guards,
      },
    };
    expect(encodeRequest(decodeRequest(create))).toEqual(create);
    expect(encodeRequest(decodeRequest(move))).toEqual(move);
    const moveBlocks = {
      operation: "moveBlocks",
      input: {
        ...writeContext,
        sourcePageId: page.id,
        blockIds: ["block"],
        destination: placement,
        guards,
      },
    };
    expect(encodeRequest(decodeRequest(moveBlocks))).toEqual(moveBlocks);
    const movedBlocks = {
      operation: "moveBlocks",
      result: { status: "saved", ...acknowledgement, blockIds: ["block"], changed: guards },
    };
    expect(decodeReceipt(movedBlocks)).toEqual(movedBlocks);
    expect(() =>
      decodeRequest({ ...moveBlocks, input: { ...moveBlocks.input, blockIds: [] } }),
    ).toThrow();
    expect(() => decodeReceipt({ ...movedBlocks, operation: "applyBlockBatch" })).toThrow();
    expect(() =>
      decodeRequest({
        ...create,
        input: { ...create.input, placement: { ...placement, ownerBlockId: "forged" } },
      }),
    ).toThrow();
    expect(() =>
      decodeRequest({
        ...move,
        input: {
          ...move.input,
          destination: { kind: "root", spaceId: space.id, beforePageId: null, order: "clipboard" },
        },
      }),
    ).toThrow();
    const conflict = {
      status: "conflict",
      ...acknowledgement,
      current: { catalogRevision: 5, defaultSpaceId: space.id, ...guards },
    };
    expect(decodeReceipt({ operation: "movePage", result: conflict })).toEqual({
      operation: "movePage",
      result: conflict,
    });
    expect(() => decodeReceipt({ operation: "updatePage", result: conflict })).toThrow();
    const result = {
      status: "saved",
      ...acknowledgement,
      page: nested,
      ownerBlockId: "owner",
      changed: guards,
    };
    expect(decodeReceipt({ operation: "createChildPage", result })).toEqual({
      operation: "createChildPage",
      result,
    });
    expect(() => decodeReceipt({ operation: "createPage", result })).toThrow();
    const trashSummary = {
      ...nested,
      trash: { batchId: "batch", originalRootPageId: page.id, trashedAt: page.createdAt },
    };
    expect(encodeSummary(decodeSummary(trashSummary))).toEqual(trashSummary);
    for (const operation of ["trashPage", "restorePage", "permanentlyDeletePage"]) {
      const request = { operation, input: { ...writeContext, pageId: page.id, guards } };
      expect(encodeRequest(decodeRequest(request))).toEqual(request);
      const result =
        operation === "permanentlyDeletePage"
          ? {
              status: "saved",
              ...acknowledgement,
              pageId: page.id,
              deletedPageIds: [page.id],
              changed: guards,
            }
          : {
              status: "saved",
              ...acknowledgement,
              page: operation === "trashPage" ? trashSummary : page,
              changed: guards,
            };
      expect(decodeReceipt({ operation, result })).toEqual({ operation, result });
      expect(() =>
        decodeRequest({ ...request, input: { ...request.input, force: true } }),
      ).toThrow();
    }
  });

  it("decodes legacy capabilities and receipts with optional policies and method flags", () => {
    const old = {
      version: 1,
      limits: {
        maxListRows: 1,
        maxListResponseBytes: 1,
        maxBlockWindowBlocks: 1,
        maxBlockWindowResponseBytes: 1,
        maxMutationNodes: 1,
        maxMutationBytes: 1,
        maxBlockBytes: 1,
        maxDepth: 1,
        maxPageBlocks: 1,
        maxPageBytes: 1,
        maxIdBytes: 1,
        maxTitleBytes: 1,
        maxOrderBytes: 1,
        maxCursorBytes: 1,
        maxReceiptBytes: 1,
        maxReceiptRows: 1,
        maxReceiptStorageBytes: 1,
        maxEpochRows: 1,
        receiptRetentionMs: 1,
        cleanupBatchRows: 1,
      },
    };
    expect(decodeCapability(old)).toEqual(old);
    const history = {
      maxRevisionsPerPage: 20,
      retentionMs: 604_800_000,
      maxDeltaBytes: 8_388_608,
      maxPageBytes: 16_777_216,
      maxEnvironmentBytes: 67_108_864,
      cleanupBatchRows: 100,
      cleanupBatchBytes: 8_388_608,
    };
    const search = {
      maxQueryBytes: 512,
      maxTerms: 9,
      maxRows: 100,
      maxResponseBytes: 131072,
      maxCandidates: 1000,
      maxCandidateBytes: 2097152,
      maxSnippetBytes: 1024,
      backfillRows: 200,
      backfillBytes: 524288,
    };
    const next = { ...old, limits: { ...old.limits, history, search, maxReferenceHops: 64 } };
    expect(decodeCapability(next)).toEqual(next);
    const nestedOnly = { ...next, version: 2 };
    expect(decodeCapability(nestedOnly).features).toBeUndefined();
    const advertised = {
      ...nestedOnly,
      features: {
        blockMoves: true,
        referenceResolution: true,
        recovery: true,
        search: true,
        contextCapture: true,
        assets: true,
      },
    };
    expect(decodeCapability(advertised)).toEqual(advertised);
    expect(decodeLegacyCapability(advertised)).toEqual(nestedOnly);
    expect(decodeCapability({ ...nestedOnly, features: { search: true } }).features).toEqual({
      search: true,
    });
    expect(decodeCapability({ ...nestedOnly, features: {} }).features).toEqual({});
    for (const search of [false, "true", 1, null])
      expect(() => decodeCapability({ ...nestedOnly, features: { search } })).toThrow();
    expect(() => decodeCapability({ ...nestedOnly, features: null })).toThrow();
    expect(() =>
      decodeCapability({
        ...old,
        limits: { ...old.limits, history: { ...history, maxDeltaBytes: 0 } },
      }),
    ).toThrow();
    const assets = {
      maxImageBytes: 17,
      maxPdfBytes: 19,
      maxVideoBytes: 23,
      maxImagePixels: 29,
      maxHeaderBytes: 31,
      maxEnvironmentBytes: 37,
      maxPendingPerCaller: 2,
      maxPendingUploads: 5,
      maxActiveUploads: 3,
      uploadTtlMs: 41,
      recoveryBatchRows: 7,
      recoveryBatchBytes: 43,
    };
    const withAssets = { ...next, limits: { ...next.limits, assets }, assetRecoveryPending: true };
    expect(decodeCapability(withAssets)).toEqual(withAssets);
    expect(() =>
      decodeCapability({
        ...withAssets,
        limits: { ...withAssets.limits, assets: { ...assets, maxEnvironmentBytes: 0 } },
      }),
    ).toThrow();
    const receipt = {
      operation: "updatePage",
      result: { status: "saved", ...acknowledgement, page },
    };
    expect(decodeReceipt(receipt)).toEqual(receipt);
    for (const limit of [
      "history.maxDeltaBytes",
      "history.maxPageBytes",
      "history.maxEnvironmentBytes",
    ]) {
      const raw = { _tag: "SpaceLimitExceededError", limit, actual: 2, maximum: 1 };
      expect(encodeError(decodeError(raw))).toEqual(raw);
    }
    expect(() =>
      decodeCapability({
        ...next,
        limits: { ...next.limits, search: { ...search, maxCandidates: 0 } },
      }),
    ).toThrow();
    for (const limit of ["history", "history.retentionMs", "search", "search.grammar"])
      expect(() =>
        decodeError({ _tag: "SpaceLimitExceededError", limit, actual: 2, maximum: 1 }),
      ).toThrow();
  });

  it("preserves opaque envelopes through strict request, lookup and block-window codecs", () => {
    const block = {
      id: "opaque",
      parentId: null,
      order: "a",
      type: "future-table",
      version: 7,
      content: { cells: [{ text: "keep", marks: [{ type: "future", metadata: [1, null] }] }] },
      futureEnvelope: { enabled: true },
    };
    const request = {
      operation: "applyBlockBatch",
      input: { ...batch, mutations: [{ kind: "replace", block }] },
    };
    const lookup = { request };
    expect(encodeRequest(decodeRequest(request))).toEqual(request);
    expect(encodeLookup(decodeLookup(lookup))).toEqual(lookup);
    const window = { revision: 4, blocks: [block], nextCursor: null };
    expect(encodeWindow(decodeWindow(window))).toEqual(window);
  });

  it("carries a synced subtree scope and an unsync request, and rejects an empty copy list", () => {
    const scoped = {
      operation: "applyBlockBatch",
      input: { ...batch, subtreeRootId: "original" },
    };
    expect(encodeRequest(decodeRequest(scoped))).toEqual(scoped);
    const unsync = {
      operation: "unsyncBlocks",
      input: { ...writeContext, sourceBlockId: "original", refBlockIds: ["copy"] },
    };
    expect(encodeRequest(decodeRequest(unsync))).toEqual(unsync);
    expect(() =>
      decodeRequest({ ...unsync, input: { ...unsync.input, refBlockIds: [] } }),
    ).toThrow();
    const receipt = {
      operation: "unsyncBlocks",
      result: { status: "saved", ...acknowledgement, pages: [{ pageId: "page-1", revision: 5 }] },
    };
    expect(decodeReceipt(receipt)).toEqual(receipt);
  });

  it("rejects unknown request fields at the strict decoding boundary", () => {
    const request = { operation: "applyBlockBatch", input: batch };
    expect(decodeRequest(request)).toEqual(request);
    for (const raw of [
      { ...request, placement: "root" },
      { ...request, input: { ...batch, parentPageId: "other-page" } },
      {
        ...request,
        input: { ...batch, mutations: [{ kind: "delete", blockId: "b", cascade: true }] },
      },
    ]) {
      expect(() => decodeRequest(raw)).toThrow();
    }
    expect(() => decodeCreate({ ...writeContext, title: "", parentPageId: "p" })).toThrow();
    expect(() => decodeLookup({ request, mutationId: "other" })).toThrow();
  });

  it("requires the original receipt epoch and preserves mutation intent exactly", () => {
    const raw = { ...writeContext, title: "  café\n  " };
    expect(decodeCreate(raw)).toEqual(raw);
    expect(decodeCreate({ ...raw, title: "" }).title).toBe("");
    const { receiptEpoch: _epoch, ...epochless } = raw;
    expect(() => decodeCreate(epochless)).toThrow();
    const { receiptEpoch: _batchEpoch, ...epochlessBatch } = batch;
    expect(() => decodeBatch(epochlessBatch)).toThrow();
    for (const field of ["receiptEpoch", "mutationId"]) {
      expect(() => decodeCreate({ ...raw, [field]: "" })).toThrow();
    }
    expect(decodeBatch(batch).generation).toBe(2);
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY, Number.NaN])(
    "rejects malformed revision and generation values (%s)",
    (revision) => {
      expect(() => decodeBatch({ ...batch, baseRevision: revision })).toThrow();
      expect(() => decodeBatch({ ...batch, generation: revision })).toThrow();
      expect(() =>
        decodeReadBlocks({
          environmentId: writeContext.environmentId,
          pageId: page.id,
          revision,
        }),
      ).toThrow();
      expect(() =>
        decodePageCreate({
          ...writeContext,
          spaceId: space.id,
          baseRootOrderRevision: revision,
          title: "",
        }),
      ).toThrow();
      expect(() =>
        decodeSetDefault({
          ...writeContext,
          spaceId: space.id,
          defaultSpaceId: space.id,
          baseRevision: 0,
          baseDefaultRevision: revision,
        }),
      ).toThrow();
    },
  );

  it("binds receipt operation tags to saved and conflict result shapes", () => {
    const saved = {
      operation: "createSpace",
      result: { status: "saved", ...acknowledgement, space },
    };
    expect(decodeReceipt(saved)).toEqual(saved);
    expect(() => decodeReceipt({ ...saved, operation: "updatePage" })).toThrow();
    expect(() => decodeReceipt({ ...saved, operation: "setDefaultSpace" })).toThrow();
    const pageCreated = {
      operation: "createPage",
      result: { status: "saved", ...acknowledgement, space, page },
    };
    expect(decodeReceipt(pageCreated)).toEqual(pageCreated);
    expect(() => decodeReceipt({ ...pageCreated, operation: "updatePage" })).toThrow();
    expect(() => decodeReceipt({ operation: "createSpace", result: conflict })).toThrow();
    expect(() => decodeReceipt({ operation: "deletePage", result: conflict })).toThrow();
    const blockConflict = {
      operation: "applyBlockBatch",
      result: { ...conflict, generation: 2, revision: 4 },
    };
    expect(decodeReceipt(blockConflict)).toEqual(blockConflict);
    expect(() => decodeReceipt({ operation: "applyBlockBatch", result: conflict })).toThrow();
    expect(() => decodeReceipt({ ...blockConflict, operation: "updatePage" })).toThrow();
    const found = { status: "found", receipt: blockConflict };
    expect(decodeLookupResult(found)).toEqual(found);
    expect(() => decodeLookupResult({ status: "found" })).toThrow();
  });

  it("keeps conflicts bounded to summaries without allowing page bodies", () => {
    const receipt = { operation: "updatePage", result: conflict };
    expect(decodeReceipt(receipt)).toEqual(receipt);
    for (const current of [
      { ...conflict.current, spaces: [space, space, space] },
      { ...conflict.current, pages: [page, page] },
      { ...conflict.current, pages: [{ ...page, blocks: [] }] },
    ]) {
      expect(() => decodeReceipt({ ...receipt, result: { ...conflict, current } })).toThrow();
    }
  });

  it("requires admission for an empty bootstrap list without defaulting read limits", () => {
    const input = { environmentId: writeContext.environmentId };
    expect(decodeList(input)).toEqual(input);
    expect(() => decodeList({ ...input, limit: 0 })).toThrow();
    const result = {
      items: [],
      defaultSpaceId: space.id,
      catalogRevision: 0,
      nextCursor: null,
      mutationAdmission: {
        epoch: "epoch-1",
        acceptsUntil: "2026-10-27T00:00:00.000Z",
        retainUntil: "2026-11-03T00:00:00.000Z",
      },
    };
    expect(decodeListResult(result)).toEqual(result);
    const { mutationAdmission: _admission, ...withoutAdmission } = result;
    expect(() => decodeListResult(withoutAdmission)).toThrow();
  });

  it("does not apply provisional service maxima to retained-request decoding", () => {
    const request = {
      operation: "applyBlockBatch",
      input: {
        ...batch,
        receiptEpoch: "retired-epoch",
        mutations: Array.from({ length: 101 }, (_, index) => ({
          kind: "insert",
          block: {
            id: `block-${index}`,
            parentId: null,
            order: `${index}`,
            type: "paragraph",
            version: 1,
            content: { runs: [{ text: "x".repeat(513), marks: [] }] },
          },
        })),
      },
    };
    expect(decodeRequest(request)).toEqual(request);
    const create = { operation: "createSpace", input: { ...writeContext, title: "x".repeat(513) } };
    expect(decodeRequest(create)).toEqual(create);
    const receipt = {
      operation: "createSpace",
      result: {
        status: "saved",
        ...acknowledgement,
        space: { ...space, title: create.input.title },
      },
    };
    expect(decodeReceipt(receipt)).toEqual(receipt);
  });

  it("decodes safe typed failures without accepting arbitrary limits or public messages", () => {
    const raw = {
      _tag: "SpaceLimitExceededError",
      limit: "maxMutationBytes",
      actual: 300_000,
      maximum: 262_144,
    };
    const error = decodeError(raw);
    expect(encodeError(error)).toEqual(raw);
    expect(error.message).toBe("The Spaces request exceeds maxMutationBytes.");
    expect(() => decodeError({ ...raw, limit: "maxAssets" })).toThrow();
    expect(() => decodeError({ ...raw, actual: -1 })).toThrow();
    expect(() => decodeError({ ...raw, message: "private request body" })).toThrow();
    expect(() => decodeCapability(true)).toThrow();
  });
});

describe("Spaces wave 1 contracts", () => {
  const strictDecode = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    Schema.decodeUnknownSync(schema, strict);
  const threadMark = {
    type: "thread_mention",
    version: 1,
    target: { environmentId: "environment-1", threadId: "thread-1" },
  };
  const paragraph = (marks: unknown[]) => ({
    id: "block-1",
    parentId: null,
    order: "a",
    type: "paragraph",
    version: 1,
    content: { runs: [{ text: "Fix login", marks }] },
  });

  it("round-trips a thread mention and rejects a partial target", () => {
    const decodeMark = strictDecode(SpaceKnownMark);
    expect(decodeMark(threadMark)).toEqual(threadMark);
    expect(() =>
      decodeMark({ ...threadMark, target: { environmentId: "environment-1" } }),
    ).toThrow();
    expect(() => decodeMark({ ...threadMark, extra: true })).toThrow();
    expect(() => decodeMark({ ...threadMark, version: 2 })).toThrow();
    const known = paragraph([threadMark]);
    expect(encode(decode(known))).toEqual(known);
    const opaque = paragraph([{ type: "thread_mention", version: 2, anything: [1] }]);
    expect(encode(decode(opaque))).toEqual(opaque);
  });

  it("decodes the library listing keys and keeps them optional", () => {
    const decodeAll = strictDecode(SpaceAllPagesInput);
    expect(decodeAll({ environmentId: "environment-1" })).toEqual({
      environmentId: "environment-1",
    });
    const input = {
      environmentId: "environment-1",
      spaceId: "space-1",
      sort: { by: "title", direction: "asc" },
      limit: 50,
    };
    expect(decodeAll(input)).toEqual(input);
    expect(() => decodeAll({ ...input, sort: { by: "size", direction: "asc" } })).toThrow();
    expect(() => decodeAll({ ...input, sort: { by: "title" } })).toThrow();
    const result = {
      items: [
        { page, spaceTitle: "My space" },
        { page: { ...page, isTemplate: true }, spaceTitle: "My space", parentTitle: "Parent" },
      ],
      catalogRevision: 1,
      nextCursor: null,
    };
    expect(strictDecode(SpaceAllPagesResult)(result)).toEqual(result);
    expect(() => decodeSummary({ ...page, isTemplate: false })).toThrow();
  });

  it("carries the search prefix flag", () => {
    const input = { environmentId: "environment-1", query: "depl", prefix: true };
    expect(strictDecode(SpaceSearchInput)(input)).toEqual(input);
    expect(() => strictDecode(SpaceSearchInput)({ ...input, prefix: "yes" })).toThrow();
  });

  it("creates a page with at most 100 starter blocks", () => {
    const create = { ...writeContext, spaceId: space.id, baseRootOrderRevision: 0, title: "Notes" };
    const decodeWithBlocks = strictDecode(SpacePageCreateInput);
    expect(decodeWithBlocks(create)).toEqual(create);
    const blocks = Array.from({ length: 100 }, (_, index) => ({
      ...paragraph([]),
      id: `block-${index}`,
    }));
    expect(decodeWithBlocks({ ...create, blocks })).toEqual({ ...create, blocks });
    expect(() =>
      decodeWithBlocks({ ...create, blocks: [...blocks, { ...paragraph([]), id: "extra" }] }),
    ).toThrow();
  });

  it("decodes duplicate and template inputs and the duplicate result", () => {
    const duplicate = { ...writeContext, pageId: page.id, includeSubpages: true };
    const decodeDuplicate = strictDecode(SpacePageDuplicateInput);
    expect(decodeDuplicate(duplicate)).toEqual(duplicate);
    const full = { ...duplicate, title: "Copy", destination: { spaceId: space.id } };
    expect(decodeDuplicate(full)).toEqual(full);
    expect(() => decodeDuplicate({ ...duplicate, includeSubpages: undefined })).toThrow();
    const saved = {
      status: "saved",
      ...acknowledgement,
      page,
      copied: { pages: 2, blocks: 10 },
      skipped: { blocks: 1 },
    };
    const decodeResult = strictDecode(SpacePageDuplicateResult);
    expect(decodeResult(saved)).toEqual(saved);
    expect(decodeResult(conflict)).toEqual(conflict);
    expect(() => decodeResult({ ...saved, skipped: {} })).toThrow();
    const template = { environmentId: "environment-1", pageId: page.id, template: true };
    expect(strictDecode(SpaceTemplateSetInput)(template)).toEqual(template);
  });

  it("advertises the wave 1 flags and duplicate limits as optional keys", () => {
    const limits = {
      maxListRows: 1,
      maxListResponseBytes: 1,
      maxBlockWindowBlocks: 1,
      maxBlockWindowResponseBytes: 1,
      maxMutationNodes: 1,
      maxMutationBytes: 1,
      maxBlockBytes: 1,
      maxDepth: 1,
      maxPageBlocks: 1,
      maxPageBytes: 1,
      maxIdBytes: 1,
      maxTitleBytes: 1,
      maxOrderBytes: 1,
      maxCursorBytes: 1,
      maxReceiptBytes: 1,
      maxReceiptRows: 1,
      maxReceiptStorageBytes: 1,
      maxEpochRows: 1,
      receiptRetentionMs: 1,
      cleanupBatchRows: 1,
    };
    const capability = {
      version: 2,
      limits: { ...limits, maxDuplicatePages: 25, maxDuplicateBlocks: 1000 },
      features: { threadMentions: true, pageLibrary: true, pageDuplicate: true, formLinks: true },
    };
    expect(decodeCapability(capability)).toEqual(capability);
    expect(decodeCapability({ version: 2, limits }).features).toBeUndefined();
    expect(() => decodeCapability({ ...capability, features: { formLinks: false } })).toThrow();
    const raw = {
      _tag: "SpaceLimitExceededError",
      limit: "maxDuplicatePages",
      actual: 26,
      maximum: 25,
    };
    expect(encodeError(decodeError(raw))).toEqual(raw);
  });

  it("scopes a form link to one form view and tags shared forms with their block", () => {
    const target = { pageId: page.id, blockId: "block-1", viewId: "view-1" };
    expect(strictDecode(SpaceFormLinkStopInput)(target)).toEqual(target);
    expect(() => strictDecode(SpaceFormLinkStopInput)({ pageId: page.id })).toThrow();
    const link = {
      id: "link-1",
      ...target,
      host: "example.t2.codes",
      createdAt: space.createdAt,
      expiresAt: space.updatedAt,
    };
    const decodeGet = strictDecode(SpaceFormLinkGetResult);
    expect(decodeGet({ link: null })).toEqual({ link: null });
    const withUrl = {
      link: { url: "https://example.t2.codes/shared-page?form=1#f.link-1.sig", link },
    };
    expect(decodeGet(withUrl)).toEqual(withUrl);
    const form = { viewId: "view-1", title: "Intake", questions: [] };
    const decodeForm = strictDecode(SpaceSharedForm);
    expect(decodeForm(form)).toEqual(form);
    expect(decodeForm({ ...form, blockId: "block-1" })).toEqual({ ...form, blockId: "block-1" });
  });
});
