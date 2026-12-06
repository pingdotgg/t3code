import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decodeCursor, encodeCursor, readMerged } from "./tanStackSourceListing.ts";

type Row = { readonly createdAt: number; readonly number: number };
const row = (createdAt: number): Row => ({ createdAt, number: createdAt });

/** Source pages by state, each keyed by the cursor that reads it ("" for the first). */
function source(
  pages: Readonly<Record<string, Readonly<Record<string, readonly [Row[], string | null]>>>>,
) {
  const reads: Array<string> = [];
  return {
    reads,
    readPage: (state: string, page: string | null) => {
      reads.push(`${state}:${page ?? ""}`);
      const [items, next] = pages[state]![page ?? ""]!;
      return Effect.succeed({ items, next });
    },
  };
}

describe("readMerged", () => {
  it.effect("holds back a row until every state with more pages is read past it", () => {
    const { readPage, reads } = source({
      open: { "": [[row(100)], "o2"], o2: [[row(90)], null] },
      closed: { "": [[row(40)], null] },
    });
    return Effect.gen(function* () {
      const list = (cursor: string | undefined) =>
        readMerged({ states: ["open", "closed"], cursor, limit: 10, maxPages: 1, readPage });
      const first = yield* list(undefined);
      assert.deepStrictEqual(
        first.items.map((item) => item.createdAt),
        [100],
      );
      const second = yield* list(first.next!);
      assert.deepStrictEqual(
        second.items.map((item) => item.createdAt),
        [90, 40],
      );
      assert.isNull(second.next);
      assert.deepStrictEqual(reads, ["open:", "closed:", "open:o2", "closed:"]);
    });
  });

  it("writes cursors the pull request service accepts, and reads them back", () => {
    // `resumeAfter`'s alphabet in apps/server PullRequestService's LIST_CURSOR_PATTERN.
    const allowed = /^[\w.:~+-]{1,128}$/u;
    for (const cursor of [
      { after: { createdAt: 1795239489187, number: 2221 }, pages: { open: "2047", closed: null } },
      { after: null, pages: { open: "", closed: "a/b=c?" } },
    ]) {
      const written = encodeCursor(cursor);
      assert.match(written, allowed);
      assert.deepStrictEqual(decodeCursor(written), cursor);
    }
  });
});
