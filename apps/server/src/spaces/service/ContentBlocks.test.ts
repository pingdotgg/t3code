import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";

import { block, blockMoveIntent, boot, env, fixture } from "./Spaces.testkit.ts";

const bid = C.SpaceBlockId.make;
const kind = (
  id: string,
  type: string,
  content: C.SpaceBlock["content"],
  order = 1,
  parent: string | null = null,
): C.SpaceBlock => ({
  id: bid(id),
  parentId: parent === null ? null : bid(parent),
  order: order.toString(16).padStart(32, "0"),
  type,
  version: 1,
  content,
});
const cell = (text: string) => [{ text, marks: [] }];
const table = (id: string, rows: readonly (readonly string[])[], order = 1, parent?: string) =>
  kind(id, "table", { headerRow: true, rows: rows.map((row) => row.map(cell)) }, order, parent);
const columns = (id: string, order = 1, parent?: string) =>
  kind(id, "column_list", {}, order, parent);
const column = (id: string, parent: string, order = 1) => kind(id, "column", {}, order, parent);
const insert = (...blocks: readonly C.SpaceBlock[]) =>
  blocks.map((value) => ({ kind: "insert" as const, block: value }));

const reason = (error: { readonly _tag: string; readonly reason?: string }) =>
  error._tag === "SpaceValidationError" ? error.reason : error._tag;

it.layer(NodeServices.layer)("Spaces table, table of contents and column blocks", (it) => {
  it.effect("stores, replaces and deletes each kind and keeps its content", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        const grid = table("tbl", [
          ["Plan", "Price"],
          ["Free", "0"],
        ]);
        const bookmark = kind(
          "bm",
          "bookmark",
          { url: "https://example.com/docs", title: "Docs" },
          3,
        );
        const seeded = [
          kind("toc", "table_of_contents", {}),
          { ...grid, order: (2).toString(16).padStart(32, "0") },
          bookmark,
          columns("cols", 4),
          column("col-a", "cols"),
          column("col-b", "cols", 2),
          block("in-a", 1, bid("col-a")),
        ];
        const saved = yield* service.applyBlockBatch(request("seed", 0, insert(...seeded)));
        assert.equal(saved.status, "saved");
        const read = yield* service.readBlocks({ ...env, pageId: page.id, revision: 1 });
        const byId = (blocks: readonly C.SpaceBlock[]) =>
          [...blocks].sort((a, b) => a.id.localeCompare(b.id));
        assert.deepEqual(byId(read.blocks), byId(seeded));

        const edited = {
          ...seeded[1]!,
          content: { headerRow: false, rows: [[cell("Only")], [cell("Row")]] },
        };
        yield* service.applyBlockBatch(
          request("edit", 1, [
            { kind: "replace", block: edited },
            { kind: "delete", blockId: bid("toc") },
            { kind: "delete", blockId: bid("bm") },
          ]),
        );
        const after = yield* service.readBlocks({ ...env, pageId: page.id, revision: 2 });
        assert.deepEqual(
          after.blocks.map((value) => value.id),
          ["tbl", "cols", "col-a", "in-a", "col-b"],
        );
        assert.deepEqual(after.blocks[0], edited);
      }),
    ),
  );

  it.effect(
    "refuses malformed tables, empty-content kinds with fields and children under leaves",
    () =>
      fixture(() =>
        Effect.gen(function* () {
          const { service, request } = yield* boot();
          const rejected = (id: string, ...blocks: readonly C.SpaceBlock[]) =>
            Effect.flip(service.applyBlockBatch(request(id, 0, insert(...blocks)))).pipe(
              Effect.map(reason),
            );
          const ragged = kind("t-ragged", "table", {
            headerRow: true,
            rows: [[cell("a"), cell("b")], [cell("c")]],
          });
          assert.equal(yield* rejected("ragged", ragged), "unsupported_block");
          assert.equal(
            yield* rejected("extra-table", {
              ...table("t-extra", [["a"]]),
              content: { headerRow: true, rows: [[cell("a")]], widths: [1] },
            }),
            "unsupported_block",
          );
          assert.equal(
            yield* rejected("extra-toc", kind("toc-extra", "table_of_contents", { depth: 2 })),
            "unsupported_block",
          );
          assert.equal(
            yield* rejected("extra-cols", kind("cols-extra", "column_list", { gap: 1 })),
            "unsupported_block",
          );
          assert.equal(
            yield* rejected(
              "bad-bookmark",
              kind("bm-bad", "bookmark", { url: "javascript:alert(1)" }),
            ),
            "unsupported_block",
          );
          assert.equal(
            yield* rejected(
              "under-table",
              table("t-parent", [["a"]]),
              block("p-child", 1, bid("t-parent")),
            ),
            "invalid_parent",
          );
          assert.equal(
            yield* rejected(
              "under-toc",
              kind("toc-parent", "table_of_contents", {}),
              block("p-toc", 1, bid("toc-parent")),
            ),
            "invalid_parent",
          );
          assert.equal(
            yield* rejected(
              "under-bookmark",
              kind("bm-parent", "bookmark", { url: "https://example.com" }),
              block("p-bm", 1, bid("bm-parent")),
            ),
            "invalid_parent",
          );
        }),
      ),
  );

  it.effect("enforces column nesting and keeps the kind on replace", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, request } = yield* boot();
        const rejected = (id: string, ...blocks: readonly C.SpaceBlock[]) =>
          Effect.flip(service.applyBlockBatch(request(id, 0, insert(...blocks)))).pipe(
            Effect.map(reason),
          );
        assert.equal(
          yield* rejected("root-column", { ...column("c-root", "x"), parentId: null }),
          "invalid_parent",
        );
        assert.equal(
          yield* rejected("column-under-paragraph", block("p0"), column("c-p", "p0")),
          "invalid_parent",
        );
        assert.equal(
          yield* rejected("paragraph-in-list", columns("cl0"), block("p1", 1, bid("cl0"))),
          "invalid_parent",
        );
        assert.equal(
          yield* rejected(
            "nested-list",
            columns("cl1"),
            column("c1", "cl1"),
            columns("cl2", 1, "c1"),
          ),
          "invalid_parent",
        );
        assert.equal(
          yield* rejected(
            "nested-list-deep",
            columns("cl3"),
            column("c3", "cl3"),
            kind("tg", "toggle", { runs: [], open: false }, 1, "c3"),
            columns("cl4", 1, "tg"),
          ),
          "invalid_parent",
        );

        const ok = yield* service.applyBlockBatch(
          request("ok", 0, insert(columns("cl5"), column("c5", "cl5"), block("p5", 1, bid("c5")))),
        );
        assert.equal(ok.status, "saved");
        const swap = yield* Effect.flip(
          service.applyBlockBatch(
            request("swap", 1, [
              { kind: "replace", block: { ...table("p5", [["a"]]), parentId: bid("c5") } },
            ]),
          ),
        );
        assert.equal(reason(swap), "unsupported_block");
        const swapList = yield* Effect.flip(
          service.applyBlockBatch(
            request("swap-list", 1, [{ kind: "replace", block: kind("cl5", "tabs", {}) }]),
          ),
        );
        assert.equal(reason(swapList), "unsupported_block");
      }),
    ),
  );

  it.effect("keeps layout kinds out of synced blocks but allows tables and bookmarks", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, request } = yield* boot();
        const sync = kind("sy", "synced_block", {});
        const rejected = (id: string, ...blocks: readonly C.SpaceBlock[]) =>
          Effect.flip(service.applyBlockBatch(request(id, 0, insert(sync, ...blocks)))).pipe(
            Effect.map(reason),
          );
        assert.equal(
          yield* rejected("sync-toc", kind("t0", "table_of_contents", {}, 1, "sy")),
          "invalid_parent",
        );
        assert.equal(yield* rejected("sync-cols", columns("c0", 1, "sy")), "invalid_parent");
        const ok = yield* service.applyBlockBatch(
          request(
            "sync-ok",
            0,
            insert(
              sync,
              table("t1", [["a", "b"]], 1, "sy"),
              kind("b1", "bookmark", { url: "https://example.com" }, 2, "sy"),
            ),
          ),
        );
        assert.equal(ok.status, "saved");
      }),
    ),
  );

  it.effect("refuses a move that would nest column lists", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page, request } = yield* boot();
        yield* service.applyBlockBatch(
          request(
            "seed",
            0,
            insert(
              columns("cl", 1),
              column("c", "cl"),
              kind("tg", "toggle", { runs: [], open: false }, 2),
              columns("inner", 1, "tg"),
              column("inner-c", "inner"),
            ),
          ),
        );
        const error = yield* Effect.flip(
          blockMoveIntent(
            service,
            common,
            page.id,
            [bid("tg")],
            { pageId: page.id, parentId: bid("c"), beforeBlockId: null },
            "nest",
          ),
        );
        assert.equal(reason(error), "invalid_parent");
      }),
    ),
  );

  it.effect("indexes table and bookmark text, and renders every kind in context snapshots", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        yield* service.applyBlockBatch(
          request(
            "seed",
            0,
            insert(
              kind("toc", "table_of_contents", {}),
              table(
                "tbl",
                [
                  ["Plan", "Seats"],
                  ["Zebrafish", "5 | 6"],
                ],
                2,
              ),
              kind(
                "bm",
                "bookmark",
                {
                  url: "https://example.com/docs",
                  title: "Quokka docs",
                  description: "All about it",
                },
                3,
              ),
              columns("cl", 4),
              column("c1", "cl"),
              block("in-col", 1, bid("c1")),
            ),
          ),
        );
        const pending = yield* Effect.flip(service.search({ ...env, query: "Zebrafish" }));
        assert.equal(pending._tag, "SpaceSearchUnavailableError");
        const cellHit = yield* service.search({ ...env, query: "Zebrafish" });
        assert.equal(cellHit.items[0]?.page.id, page.id);
        const bookmarkHit = yield* service.search({ ...env, query: "Quokka" });
        assert.equal(bookmarkHit.items[0]?.page.id, page.id);
        const captured = yield* service.captureContextSnapshot({
          ...env,
          contextId: "ctx",
          target: { kind: "page", pageId: page.id },
        });
        if (captured.status !== "captured") return yield* Effect.die("Expected capture");
        assert.equal(
          captured.record.snapshot.text,
          [
            "[Table of contents]",
            "| Plan | Seats |\n| --- | --- |\n| Zebrafish | 5 \\| 6 |",
            "[Bookmark: Quokka docs](https://example.com/docs) - All about it",
            "in-col",
          ].join("\n"),
        );
      }),
    ),
  );

  it.effect("duplicates tables and columns with their children", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page, request } = yield* boot();
        yield* service.applyBlockBatch(
          request(
            "seed",
            0,
            insert(
              table("tbl", [["a", "b"]]),
              columns("cl", 2),
              column("c1", "cl"),
              block("in-col", 1, bid("c1")),
            ),
          ),
        );
        const copy = yield* service.duplicatePage({
          ...common,
          mutationId: "dup",
          pageId: page.id,
          includeSubpages: false,
        });
        if (copy.status !== "saved") return yield* Effect.die("Expected a saved duplicate");
        const read = yield* service.readBlocks({
          ...env,
          pageId: copy.page.id,
          revision: copy.page.revision,
        });
        assert.deepEqual(
          read.blocks.map((value) => value.type),
          ["table", "column_list", "column", "paragraph"],
        );
        const [, list, col, inner] = read.blocks;
        assert.equal(col?.parentId, list?.id);
        assert.equal(inner?.parentId, col?.id);
        assert.deepEqual(read.blocks[0]?.content, table("x", [["a", "b"]]).content);
      }),
    ),
  );
});
