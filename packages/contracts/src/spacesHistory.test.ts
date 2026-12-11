import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  SPACE_REVISION_DIFF_MAX_CHANGES,
  SpaceBookmarkPreviewResult,
  SpaceMutationReceipt,
  SpaceMutationRequest,
  SpacePageBacklinksResult,
  SpacePageRestoreRevisionInput,
  SpacePageRevisionDiffInput,
  SpacePageRevisionDiffResult,
} from "./spaces.ts";

const decodes = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  value: unknown,
) => Schema.is(schema)(value);

const block = { id: "b1", parentId: null, order: "1", version: 1, type: "paragraph", content: {} };
const restoreInput = {
  environmentId: "env-1",
  mutationId: "m1",
  receiptEpoch: "e1",
  pageId: "p1",
  revision: 2,
  expectedRevision: 5,
};
const page = {
  id: "p1",
  spaceId: "s1",
  title: "A",
  revision: 1,
  rootOrder: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("history contracts", () => {
  it("decodes a revision diff request and result", () => {
    expect(
      decodes(SpacePageRevisionDiffInput, {
        environmentId: "env-1",
        pageId: "p1",
        fromRevision: 1,
      }),
    ).toBe(true);
    expect(decodes(SpacePageRevisionDiffInput, { environmentId: "env-1", pageId: "p1" })).toBe(
      false,
    );
    const ready = {
      status: "ready",
      pageId: "p1",
      fromRevision: 1,
      toRevision: 3,
      total: 1,
      changes: [{ blockId: "b1", change: "changed", before: block, after: block }],
      truncated: false,
    };
    expect(decodes(SpacePageRevisionDiffResult, ready)).toBe(true);
    expect(
      decodes(SpacePageRevisionDiffResult, {
        ...ready,
        changes: [{ ...ready.changes[0], change: "renamed" }],
      }),
    ).toBe(false);
    expect(
      decodes(SpacePageRevisionDiffResult, {
        ...ready,
        changes: Array.from(
          { length: SPACE_REVISION_DIFF_MAX_CHANGES + 1 },
          () => ready.changes[0],
        ),
      }),
    ).toBe(false);
    expect(
      decodes(SpacePageRevisionDiffResult, {
        status: "unavailable",
        pageId: "p1",
        reason: "expired",
      }),
    ).toBe(true);
    expect(
      decodes(SpacePageRevisionDiffResult, { status: "unavailable", pageId: "p1", reason: "gone" }),
    ).toBe(false);
  });

  it("limits agent review restores to a revision range and unique blocks", () => {
    const input = (extra: object) => ({ ...restoreInput, ...extra });
    const { revision, expectedRevision } = restoreInput;
    expect(
      decodes(SpacePageRestoreRevisionInput, input({ throughRevision: expectedRevision })),
    ).toBe(true);
    expect(decodes(SpacePageRestoreRevisionInput, input({ throughRevision: revision }))).toBe(
      false,
    );
    expect(
      decodes(SpacePageRestoreRevisionInput, input({ throughRevision: expectedRevision + 1 })),
    ).toBe(false);
    expect(decodes(SpacePageRestoreRevisionInput, input({ blockIds: ["b1", "b2"] }))).toBe(true);
    expect(decodes(SpacePageRestoreRevisionInput, input({ blockIds: [] }))).toBe(false);
    expect(decodes(SpacePageRestoreRevisionInput, input({ blockIds: ["b1", "b1"] }))).toBe(false);
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `b${index}`);
    expect(decodes(SpacePageRestoreRevisionInput, input({ blockIds: ids(100) }))).toBe(true);
    expect(decodes(SpacePageRestoreRevisionInput, input({ blockIds: ids(101) }))).toBe(false);
  });

  it("requires expectedRevision to restore and carries the receipt", () => {
    expect(decodes(SpacePageRestoreRevisionInput, restoreInput)).toBe(true);
    const { expectedRevision: _omitted, ...without } = restoreInput;
    expect(decodes(SpacePageRestoreRevisionInput, without)).toBe(false);
    expect(
      decodes(SpaceMutationRequest, { operation: "restoreRevision", input: restoreInput }),
    ).toBe(true);
    expect(
      decodes(SpaceMutationReceipt, {
        operation: "restoreRevision",
        result: {
          status: "saved",
          mutationId: "m1",
          receiptEpoch: "e1",
          pageId: "p1",
          revision: 6,
          restored: 3,
          skipped: 1,
        },
      }),
    ).toBe(true);
  });
});

describe("backlink and bookmark contracts", () => {
  it("decodes backlinks with a bounded list", () => {
    expect(
      decodes(SpacePageBacklinksResult, {
        pageId: "p1",
        total: 1,
        items: [{ page, mentions: 2 }],
      }),
    ).toBe(true);
    expect(
      decodes(SpacePageBacklinksResult, { pageId: "p1", total: 1, items: [{ page, mentions: 0 }] }),
    ).toBe(false);
    expect(
      decodes(SpacePageBacklinksResult, {
        pageId: "p1",
        total: 60,
        items: Array.from({ length: 51 }, () => ({ page, mentions: 1 })),
      }),
    ).toBe(false);
  });

  it("decodes bookmark preview results", () => {
    expect(decodes(SpaceBookmarkPreviewResult, { status: "ok" })).toBe(true);
    expect(decodes(SpaceBookmarkPreviewResult, { status: "ok", title: "T", siteName: "S" })).toBe(
      true,
    );
    expect(decodes(SpaceBookmarkPreviewResult, { status: "ok", title: "" })).toBe(false);
    expect(decodes(SpaceBookmarkPreviewResult, { status: "unavailable", reason: "blocked" })).toBe(
      true,
    );
    expect(decodes(SpaceBookmarkPreviewResult, { status: "unavailable", reason: "nope" })).toBe(
      false,
    );
  });
});
