import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceBlockId,
  SpaceCursorStaleError,
  SpaceLimitExceededError,
  SpaceNotFoundError,
  SpacePageId,
  SpaceReceiptEpoch,
  SpaceValidationError,
  type SpacePageRestoreRevisionInput,
  type SpacePageRestoreRevisionResult,
  type SpacePageRevisionDiffResult,
  type SpacePageRevisionEntry,
  type SpacePageRevisionsResult,
} from "@t2code/contracts/spaces";
import { describe, expect, it } from "vite-plus/test";

import { translatableMessage } from "../errors/translatable.ts";
import {
  restoreSpacePageRevision,
  spaceHistoryEntries,
  spaceHistoryErrorMessage,
  spaceRevisionChangeCounts,
} from "./history.ts";

const environmentId = EnvironmentId.make("env");
const pageId = SpacePageId.make("page");
const entry = (revision: number): SpacePageRevisionEntry => ({
  revision,
  createdAt: "2026-12-01T00:00:00.000Z",
  actor: null,
  blockIds: [],
  blockCount: 1,
});
const listing = (current: number, revisions: readonly number[]): SpacePageRevisionsResult => ({
  pageId,
  revision: current,
  entries: revisions.map(entry),
});
const flags = (result: SpacePageRevisionsResult) =>
  spaceHistoryEntries(result).map(({ entry: row, current, restorable }) => [
    row.revision,
    current,
    restorable,
  ]);

describe("spaceHistoryEntries", () => {
  it("marks the newest version current and every contiguous older one restorable", () => {
    expect(flags(listing(5, [5, 4, 3]))).toEqual([
      [5, true, false],
      [4, false, true],
      [3, false, true],
    ]);
  });

  it("stops offering versions behind a gap", () => {
    expect(flags(listing(6, [6, 5, 3, 2]))).toEqual([
      [6, true, false],
      [5, false, true],
      [3, false, false],
      [2, false, false],
    ]);
  });

  it("offers nothing when the newest revisions are not kept", () => {
    expect(flags(listing(6, [4, 3]))).toEqual([
      [4, false, false],
      [3, false, false],
    ]);
    expect(flags(listing(0, []))).toEqual([]);
  });
});

describe("spaceRevisionChangeCounts", () => {
  it("counts the listed changes by kind", () => {
    const diff: SpacePageRevisionDiffResult = {
      status: "ready",
      pageId,
      fromRevision: 1,
      toRevision: 4,
      total: 5,
      truncated: false,
      changes: (["added", "added", "removed", "changed", "moved"] as const).map(
        (change, index) => ({
          blockId: SpaceBlockId.make(`b${index}`),
          change,
          before: null,
          after: null,
        }),
      ),
    };
    expect(spaceRevisionChangeCounts(diff)).toEqual({
      changed: 1,
      added: 2,
      removed: 1,
      moved: 1,
    });
  });

  it("is all zero for an unavailable comparison", () => {
    expect(spaceRevisionChangeCounts({ status: "unavailable", pageId, reason: "expired" })).toEqual(
      { changed: 0, added: 0, removed: 0, moved: 0 },
    );
  });
});

describe("spaceHistoryErrorMessage", () => {
  const text = (error: unknown) => String(spaceHistoryErrorMessage(error));
  it("explains each restore failure", () => {
    expect(text(new SpaceCursorStaleError({ revision: 3 }))).toBe(
      "The page changed. Open the version again.",
    );
    expect(
      text(new SpaceLimitExceededError({ limit: "maxMutationNodes", actual: 9, maximum: 5 })),
    ).toBe("This version changes too many blocks to restore at once.");
    expect(text(new SpaceValidationError({ reason: "invalid_recovery_state" }))).toBe(
      "This version is no longer kept.",
    );
    expect(text(new SpaceValidationError({ reason: "trashed" }))).toBe(
      "Restore the page from Trash first.",
    );
  });

  it("keeps an error's own translated text and falls back otherwise", () => {
    const own = Object.assign(new Error("x"), translatableMessage("Not allowed here."));
    expect(text(own)).toBe("Not allowed here.");
    expect(text(new SpaceNotFoundError({ entity: "page", id: "page" }))).toBe(
      "Couldn't restore this version.",
    );
    expect(text(new SpaceValidationError({ reason: "invalid_input" }))).toBe(
      "Couldn't restore this version.",
    );
    expect(text("boom")).toBe("Couldn't restore this version.");
  });
});

type Deps = Parameters<typeof restoreSpacePageRevision>[1];

describe("restoreSpacePageRevision", () => {
  const saved = (input: SpacePageRestoreRevisionInput): SpacePageRestoreRevisionResult => ({
    status: "saved",
    mutationId: input.mutationId,
    receiptEpoch: input.receiptEpoch,
    pageId: input.pageId,
    revision: input.expectedRevision + 1,
    restored: 2,
    skipped: 0,
  });
  const harness = (failures: readonly unknown[]) => {
    const sent: SpacePageRestoreRevisionInput[] = [];
    const queue = [...failures];
    let admissions = 0;
    const deps: Deps = {
      newId: () => `m${sent.length}-${admissions}`,
      getPage: async () => {
        admissions += 1;
        return {
          mutationAdmission: {
            epoch: SpaceReceiptEpoch.make("epoch"),
            acceptsUntil: "2026-12-02T00:00:00.000Z",
            retainUntil: "2026-12-03T00:00:00.000Z",
          },
        };
      },
      restore: async (input) => {
        sent.push(input);
        const failure = queue.shift();
        if (failure !== undefined) throw failure;
        return saved(input);
      },
    };
    return { deps, sent, admissions: () => admissions };
  };
  const request = { environmentId, pageId, revision: 2, expectedRevision: 5 };

  it("sends the page's admission epoch with a new mutation id", async () => {
    const { deps, sent } = harness([]);
    const result = await restoreSpacePageRevision(request, deps);
    expect(result).toMatchObject({ revision: 6, restored: 2 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      pageId,
      revision: 2,
      expectedRevision: 5,
      receiptEpoch: "epoch",
    });
  });

  it("passes a partial restore's keys through unchanged", async () => {
    const { deps, sent } = harness([]);
    const blockIds = [SpaceBlockId.make("b1")];
    await restoreSpacePageRevision({ ...request, throughRevision: 4, blockIds }, deps);
    expect(sent[0]).toMatchObject({ throughRevision: 4, blockIds });
    await restoreSpacePageRevision(request, deps);
    expect(sent[1]).not.toHaveProperty("throughRevision");
    expect(sent[1]).not.toHaveProperty("blockIds");
  });

  it("retries once with the same request after a transport failure", async () => {
    const { deps, sent, admissions } = harness([new Error("socket closed")]);
    await restoreSpacePageRevision(request, deps);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(admissions()).toBe(1);
  });

  it("gives up after a second transport failure", async () => {
    const { deps, sent } = harness([new Error("one"), new Error("two")]);
    await expect(restoreSpacePageRevision(request, deps)).rejects.toThrow("two");
    expect(sent).toHaveLength(2);
  });

  it("never retries a Spaces error", async () => {
    const stale = new SpaceCursorStaleError({ revision: 6 });
    const { deps, sent } = harness([stale]);
    await expect(restoreSpacePageRevision(request, deps)).rejects.toBe(stale);
    expect(sent).toHaveLength(1);
  });
});
