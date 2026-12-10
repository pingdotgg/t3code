import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as NodeSqliteClient from "@t2code/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SpacesService from "../SpacesService.ts";
import {
  block,
  boot,
  childPage,
  env,
  fixture,
  recoveryIntent,
  rootPage,
} from "./Spaces.testkit.ts";
import { databaseKit } from "./Databases.testkit.ts";

type Service = SpacesService.SpacesService["Service"];
type Common = Effect.Success<ReturnType<typeof boot>>["common"];

const bid = C.SpaceBlockId.make;
const toggle = (id: string, n: number): C.SpaceBlock => ({ ...block(id, n), type: "toggle" });
const readAll = Effect.fn("PageCopyTest.readAll")(function* (
  service: Service,
  pageId: C.SpacePageId,
) {
  const revision = (yield* service.getPage({ ...env, pageId })).page.revision;
  const blocks: C.SpaceBlock[] = [];
  let cursor: C.SpaceCursor | undefined;
  do {
    const window = yield* service.readBlocks({
      ...env,
      pageId,
      revision,
      ...(cursor ? { cursor } : {}),
    });
    blocks.push(...window.blocks);
    cursor = window.nextCursor ?? undefined;
  } while (cursor);
  return blocks;
});
const edit = Effect.fn("PageCopyTest.edit")(function* (
  service: Service,
  common: Common,
  pageId: C.SpacePageId,
  mutationId: string,
  blocks: readonly C.SpaceBlock[],
) {
  const page = (yield* service.getPage({ ...env, pageId })).page;
  yield* service.applyBlockBatch({
    ...common,
    mutationId,
    pageId,
    baseRevision: page.revision,
    generation: 0,
    mutations: blocks.map((value) => ({ kind: "insert" as const, block: value })),
  });
});
const duplicate = Effect.fn("PageCopyTest.duplicate")(function* (
  service: Service,
  common: Common,
  pageId: C.SpacePageId,
  mutationId: string,
  options: Partial<
    Pick<C.SpacePageDuplicateInput, "includeSubpages" | "title" | "destination">
  > = {},
) {
  const result = yield* service.duplicatePage({
    ...common,
    mutationId,
    pageId,
    includeSubpages: false,
    ...options,
  });
  if (result.status !== "saved") return yield* Effect.die("Expected a saved duplicate");
  return result;
});
const types = (blocks: readonly C.SpaceBlock[]) => blocks.map((value) => value.type);

it.layer(NodeServices.layer)("Spaces page duplicate", (it) => {
  it.effect("places a root copy after its source and a child copy after the source's owner", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const second = yield* rootPage(service, common, page.spaceId, "second");
        yield* service.updatePage({
          ...common,
          mutationId: "icon",
          pageId: page.id,
          baseRevision: 0,
          title: "Page",
          icon: "🚀",
        });
        const copy = yield* duplicate(service, common, page.id, "copy-root", {
          title: "Page (copy)",
        });
        assert.equal(copy.page.title, "Page (copy)");
        assert.equal(copy.page.icon, "🚀");
        assert.deepEqual(copy.copied, { pages: 1, blocks: 0 });
        const roots = yield* service.listPages({ ...env, spaceId: page.spaceId });
        assert.deepEqual(
          roots.items.map((row) => row.id),
          [page.id, copy.page.id, second.id],
        );
        const lastBefore = (yield* service.getPage({ ...env, pageId: second.id })).page;
        yield* duplicate(service, common, second.id, "copy-last");
        assert.equal(
          (yield* service.getPage({ ...env, pageId: second.id })).page.revision,
          lastBefore.revision,
        );

        const first = yield* childPage(service, common, page.id, "first");
        const last = yield* childPage(service, common, page.id, "last");
        const sibling = yield* duplicate(service, common, first.page.id, "copy-child");
        const order = (yield* readAll(service, page.id)).map((value) => value.id);
        assert.deepEqual(order, [
          first.ownerBlockId,
          sibling.page.location?.kind === "child" ? sibling.page.location.ownerBlockId : "",
          last.ownerBlockId,
        ]);
        assert.equal(sibling.page.location?.kind, "child");
      }),
    ),
  );

  it.effect("lands in the destination space at the end of its root list", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const created = yield* service.createSpace({
          ...common,
          mutationId: "space",
          title: "Other",
        });
        if (created.status !== "saved") return yield* Effect.die("Expected space");
        yield* rootPage(service, common, created.space.id, "resident");
        const nested = yield* childPage(service, common, page.id, "nested");
        const copy = yield* duplicate(service, common, nested.page.id, "copy-away", {
          destination: { spaceId: created.space.id },
        });
        const roots = yield* service.listPages({ ...env, spaceId: created.space.id });
        assert.equal(roots.items.at(-1)?.id, copy.page.id);
        assert.equal(copy.page.spaceId, created.space.id);
      }),
    ),
  );

  it.effect("copies a three level tree in order with fresh ids, or none of it", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        yield* edit(service, common, page.id, "body", [block("p1", 1), block("p2", 3)]);
        const x = yield* childPage(service, common, page.id, "x", bid("p2"));
        const y = yield* childPage(service, common, page.id, "y");
        const g = yield* childPage(service, common, x.page.id, "g");
        const h = yield* childPage(service, common, g.page.id, "h");
        const withTree = yield* duplicate(service, common, page.id, "tree", {
          includeSubpages: true,
        });
        assert.deepEqual(withTree.copied, { pages: 5, blocks: 2 });
        const body = yield* readAll(service, withTree.page.id);
        assert.deepEqual(types(body), ["paragraph", "child_page", "paragraph", "child_page"]);
        const kids = yield* service.listPages({
          ...env,
          spaceId: page.spaceId,
          parentPageId: withTree.page.id,
        });
        assert.deepEqual(
          kids.items.map((row) => row.title),
          ["x", "y"],
        );
        const [xCopy, yCopy] = kids.items;
        const gCopy = (yield* service.listPages({
          ...env,
          spaceId: page.spaceId,
          parentPageId: xCopy!.id,
        })).items[0]!;
        const hCopy = (yield* service.listPages({
          ...env,
          spaceId: page.spaceId,
          parentPageId: gCopy.id,
        })).items[0]!;
        assert.equal(hCopy.title, "h");
        assert.equal(hCopy.location?.kind === "child" && hCopy.location.parentPageId, gCopy.id);
        const originals = new Set<string>([page.id, x.page.id, y.page.id, g.page.id, h.page.id]);
        assert.isFalse(
          [withTree.page.id, xCopy!.id, yCopy!.id, gCopy.id, hCopy.id].some((id) =>
            originals.has(id),
          ),
        );
        assert.notDeepEqual(
          body.map((value) => value.id),
          (yield* readAll(service, page.id)).map((value) => value.id),
        );

        const flat = yield* duplicate(service, common, page.id, "flat");
        assert.deepEqual(flat.copied, { pages: 1, blocks: 2 });
        assert.deepEqual(types(yield* readAll(service, flat.page.id)), ["paragraph", "paragraph"]);
      }),
    ),
  );

  it.effect("turns databases into linked views and synced blocks into references", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const kit = databaseKit(service, common, page.spaceId);
        const created = yield* kit.create("Hosted", { appendToPageId: page.id });
        yield* kit.addRows(created.dataSourceId, [{ title: "row" }]);
        const databaseBefore = yield* kit.get(created.databaseId);
        yield* edit(service, common, page.id, "synced", [
          { ...block("original", 5), type: "synced_block", content: {} },
          block("inside", 1, bid("original")),
          {
            ...block("ref", 6),
            type: "synced_ref",
            content: { sourceBlockId: bid("original") },
          },
        ]);
        const copy = yield* duplicate(service, common, page.id, "linked");
        const body = yield* readAll(service, copy.page.id);
        const linked = body.find((value) => value.type === "database");
        assert.deepInclude(linked?.content ?? {}, { databaseId: created.databaseId });
        assert.notEqual(linked?.id, created.block!.blockId);
        const refs = body.filter((value) => value.type === "synced_ref");
        assert.lengthOf(refs, 2);
        assert.deepEqual(
          refs.map((value) => (value.content as { sourceBlockId: string }).sourceBlockId).sort(),
          ["original", "original"],
        );
        assert.isFalse(body.some((value) => value.type === "synced_block"));
        assert.isFalse(body.some((value) => value.id === "inside"));
        assert.deepEqual(yield* kit.get(created.databaseId), databaseBefore);
        assert.equal(
          (yield* readAll(service, page.id)).find((value) => value.type === "database")?.id,
          created.block!.blockId,
        );
      }),
    ),
  );

  it.effect("skips a reference whose original was deleted and counts it", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        yield* edit(service, common, page.id, "synced", [
          { ...block("original", 5), type: "synced_block", content: {} },
          block("keep", 1),
          {
            ...block("ref", 6),
            type: "synced_ref",
            content: { sourceBlockId: bid("original") },
          },
        ]);
        yield* service.applyBlockBatch({
          ...common,
          mutationId: "drop-original",
          pageId: page.id,
          baseRevision: (yield* service.getPage({ ...env, pageId: page.id })).page.revision,
          generation: 0,
          mutations: [{ kind: "delete", blockId: bid("original") }],
        });
        const copy = yield* duplicate(service, common, page.id, "deleted-original");
        assert.deepEqual(copy.copied, { pages: 1, blocks: 1 });
        assert.deepEqual(copy.skipped, { blocks: 1 });
        assert.deepEqual(types(yield* readAll(service, copy.page.id)), ["paragraph"]);
      }),
    ),
  );

  it.effect(
    "skips and counts unsupported blocks and leaves comments and template marks behind",
    () =>
      fixture((dbPath) =>
        Effect.gen(function* () {
          const { service, common, page } = yield* boot();
          yield* edit(service, common, page.id, "body", [block("keep", 1), toggle("parent", 3)]);
          yield* edit(service, common, page.id, "nested", [block("nested", 1, bid("parent"))]);
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const payload = (id: string, parentId: string | null, order: number) =>
              JSON.stringify({
                content: { value: 1 },
                id,
                order: order.toString(16).padStart(32, "0"),
                parentId,
                type: "future_kind",
                version: 1,
              });
            for (const [id, parentId, order] of [
              ["unknown-top", null, 2],
              ["unknown-inner", "parent", 9],
            ] as const) {
              const text = payload(id, parentId, order);
              yield* sql`INSERT INTO spaces_ids (id, kind) VALUES (${id}, 'block')`;
              yield* sql`INSERT INTO spaces_blocks (block_id, page_id, parent_id, rank, payload, logical_bytes, deleted)
              VALUES (${id}, ${page.id}, ${parentId}, ${order.toString(16).padStart(32, "0")}, ${text}, ${text.length}, 0)`;
            }
            yield* sql`UPDATE spaces_pages SET block_count = block_count + 2 WHERE page_id = ${page.id}`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
          yield* service.createCommentThread({
            ...common,
            mutationId: "comment",
            pageId: page.id,
            blockId: bid("keep"),
            anchor: { kind: "block" },
            body: [{ text: "note", marks: [] }],
          });
          yield* service.setPageTemplate({ ...env, pageId: page.id, template: true });
          const copy = yield* duplicate(service, common, page.id, "skips");
          assert.deepEqual(copy.copied, { pages: 1, blocks: 3 });
          assert.deepEqual(copy.skipped, { blocks: 2 });
          assert.deepEqual(types(yield* readAll(service, copy.page.id)), [
            "paragraph",
            "toggle",
            "paragraph",
          ]);
          assert.isUndefined(copy.page.isTemplate);
          assert.lengthOf(
            (yield* service.listComments({ ...env, pageId: copy.page.id, status: "open" })).threads,
            0,
          );
          assert.deepEqual(
            (yield* service.listTemplates(env)).items.map((item) => item.page.id),
            [page.id],
          );
        }),
      ),
  );

  it.effect("copies a tree that needs many batches", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        for (let start = 0; start < 120; start += 40) {
          yield* edit(
            service,
            common,
            page.id,
            `toggles-${start}`,
            Array.from({ length: 40 }, (_, i) => toggle(`t${start + i}`, start + i + 1)),
          );
          yield* edit(
            service,
            common,
            page.id,
            `kids-${start}`,
            Array.from({ length: 40 }, (_, i) => block(`c${start + i}`, 1, bid(`t${start + i}`))),
          );
        }
        const copy = yield* duplicate(service, common, page.id, "large");
        assert.deepEqual(copy.copied, { pages: 1, blocks: 240 });
        const body = yield* readAll(service, copy.page.id);
        assert.lengthOf(body, 240);
        const parents = new Map(body.map((value) => [value.id, value.parentId]));
        assert.equal(body.filter((value) => value.parentId !== null).length, 120);
        assert.isTrue(
          body.every((value) => value.parentId === null || parents.has(value.parentId)),
        );
      }),
    ),
  );

  it.effect("refuses a tree over the page or block limits before writing anything", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const huge = yield* rootPage(service, common, page.spaceId, "huge");
        for (let start = 0; start < 1001; start += 100) {
          yield* edit(
            service,
            common,
            huge.id,
            `fill-${start}`,
            Array.from({ length: Math.min(100, 1001 - start) }, (_, i) =>
              block(`b${start + i}`, start + i + 1),
            ),
          );
        }
        const count = () =>
          service
            .listPages({ ...env, spaceId: page.spaceId })
            .pipe(Effect.map((all) => all.items.length));
        const before = yield* count();
        const blocks = yield* Effect.flip(
          service.duplicatePage({
            ...common,
            mutationId: "too-big",
            pageId: huge.id,
            includeSubpages: false,
          }),
        );
        assert.deepEqual(
          blocks._tag === "SpaceLimitExceededError" && [
            blocks.limit,
            blocks.actual,
            blocks.maximum,
          ],
          ["maxDuplicateBlocks", 1001, 1000],
        );
        const tree = yield* rootPage(service, common, page.spaceId, "tree");
        for (let i = 0; i < 25; i++) yield* childPage(service, common, tree.id, `child-${i}`);
        const pages = yield* Effect.flip(
          service.duplicatePage({
            ...common,
            mutationId: "too-wide",
            pageId: tree.id,
            includeSubpages: true,
          }),
        );
        assert.equal(pages._tag === "SpaceLimitExceededError" && pages.limit, "maxDuplicatePages");
        assert.equal(yield* count(), before + 1);
        const flat = yield* duplicate(service, common, tree.id, "flat-tree");
        assert.equal(flat.copied.pages, 1);
      }),
    ),
  );

  it.effect("refuses database rows and replays a repeated mutation id", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const kit = databaseKit(service, common, page.spaceId);
        const created = yield* kit.create("Hosted", { appendToPageId: page.id });
        const [row] = (yield* kit.addRows(created.dataSourceId, [{ title: "row" }])).rows;
        const refused = yield* Effect.flip(
          service.duplicatePage({
            ...common,
            mutationId: "row",
            pageId: row!.pageId,
            includeSubpages: false,
          }),
        );
        assert.equal(refused._tag === "SpaceValidationError" && refused.reason, "invalid_input");
        const first = yield* duplicate(service, common, page.id, "again");
        const replay = yield* duplicate(service, common, page.id, "again");
        assert.deepEqual(replay, first);
        const trashed = yield* rootPage(service, common, page.spaceId, "trashed");
        yield* service.trashPage(
          yield* recoveryIntent(service, common, trashed.id, "trash", "trash-it"),
        );
        const gone = yield* Effect.flip(
          service.duplicatePage({
            ...common,
            mutationId: "gone",
            pageId: trashed.id,
            includeSubpages: false,
          }),
        );
        assert.equal(gone._tag === "SpaceValidationError" && gone.reason, "trashed");
      }),
    ),
  );

  it.effect("creates a page with starter blocks in one transaction", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const library = yield* service.listPages({ ...env, spaceId: page.spaceId });
        const input = {
          ...common,
          spaceId: page.spaceId,
          baseRootOrderRevision: library.space.rootOrderRevision,
          title: "Starter",
        };
        const created = yield* service.createPage({
          ...input,
          mutationId: "starter",
          blocks: [toggle("s1", 1), block("s2", 1, bid("s1")), block("s3", 2)],
        });
        if (created.status !== "saved") return yield* Effect.die("Expected saved page");
        assert.deepEqual(types(yield* readAll(service, created.page.id)), [
          "toggle",
          "paragraph",
          "paragraph",
        ]);
        const before = (yield* service.listPages({ ...env, spaceId: page.spaceId })).items.length;
        const fresh = (yield* service.listPages({ ...env, spaceId: page.spaceId })).space
          .rootOrderRevision;
        const invalid = yield* Effect.flip(
          service.createPage({
            ...input,
            baseRootOrderRevision: fresh,
            mutationId: "bad-starter",
            blocks: [block("ok", 1), { ...block("bad", 2), type: "future_kind" }],
          }),
        );
        assert.equal(
          invalid._tag === "SpaceValidationError" && invalid.reason,
          "unsupported_block",
        );
        const tooMany = yield* Effect.flip(
          service.createPage({
            ...input,
            baseRootOrderRevision: fresh,
            mutationId: "too-many",
            blocks: Array.from({ length: 101 }, (_, i) => block(`many-${i}`, i + 1)),
          }),
        );
        assert.equal(tooMany._tag === "SpaceValidationError" && tooMany.reason, "invalid_input");
        assert.equal(
          (yield* service.listPages({ ...env, spaceId: page.spaceId })).items.length,
          before,
        );
      }),
    ),
  );
});
