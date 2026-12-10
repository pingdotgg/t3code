import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as NodeSqliteClient from "@t2code/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as NodeSqlite from "node:sqlite";
import {
  env,
  block,
  fixture,
  boot,
  childPage,
  rootPage,
  recoveryIntent,
} from "./Spaces.testkit.ts";
import { databaseKit } from "./Databases.testkit.ts";

it.layer(NodeServices.layer)("Spaces core service", (it) => {
  it.effect("keeps list cursors valid across title and block edits", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page, request } = yield* boot();
        yield* rootPage(service, common, page.spaceId, "cursor-second");
        yield* rootPage(service, common, page.spaceId, "cursor-third");
        const first = yield* service.listPages({ ...env, spaceId: page.spaceId, limit: 1 });
        assert.isNotNull(first.nextCursor);
        yield* service.applyBlockBatch(
          request("edit-while-paging", 0, [{ kind: "insert", block: block("paging", 1) }]),
        );
        yield* service.updatePage({
          ...common,
          mutationId: "rename-while-paging",
          pageId: page.id,
          baseRevision: 1,
          title: "Renamed",
        });
        const next = yield* service.listPages({
          ...env,
          spaceId: page.spaceId,
          limit: 1,
          cursor: first.nextCursor!,
        });
        assert.lengthOf(next.items, 1);
      }),
    ),
  );

  it.effect("isolates pin and recent cursor revisions", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const other = yield* rootPage(service, common, page.spaceId, "cursor-other");
        const third = yield* rootPage(service, common, page.spaceId, "cursor-third");
        const target = { ...env, pageId: page.id };
        const otherTarget = { ...env, pageId: other.id };
        yield* service.addPin(target);
        yield* service.addPin(otherTarget);
        yield* service.recordRecent(target);
        yield* service.recordRecent(otherTarget);
        const pins = yield* service.listPins({ ...env, limit: 1 });
        const recents = yield* service.listRecents({ ...env, limit: 1 });
        yield* service.addPin(target);
        yield* service.removePin({ ...env, pageId: third.id });
        yield* service.listPins({ ...env, limit: 1, cursor: pins.nextCursor! });
        yield* service.recordRecent(target);
        assert.equal(
          (yield* service.listPins({ ...env, limit: 1, cursor: pins.nextCursor! })).items[0]?.page
            .id,
          page.id,
        );
        assert.equal(
          (yield* Effect.flip(
            service.listRecents({ ...env, limit: 1, cursor: recents.nextCursor! }),
          ))._tag,
          "SpaceCursorStaleError",
        );
        const freshRecents = yield* service.listRecents({ ...env, limit: 1 });
        yield* service.addPin({ ...env, pageId: third.id });
        assert.equal(
          (yield* Effect.flip(service.listPins({ ...env, limit: 1, cursor: pins.nextCursor! })))
            ._tag,
          "SpaceCursorStaleError",
        );
        assert.equal(
          (yield* service.listRecents({ ...env, limit: 1, cursor: freshRecents.nextCursor! }))
            .items[0]?.page.id,
          other.id,
        );
      }),
    ),
  );

  it.effect("bounds recents and moves a revisited page to the front", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        yield* service.recordRecent({ ...env, pageId: page.id });
        for (let i = 0; i < 50; i++) {
          const next = yield* rootPage(service, common, page.spaceId, `recent-${i}`);
          yield* service.recordRecent({ ...env, pageId: next.id });
        }
        const before = yield* service.listRecents({ ...env, limit: 50 });
        assert.lengthOf(before.items, 50);
        assert.isFalse(before.items.some((item) => item.page.id === page.id));
        yield* service.recordRecent({ ...env, pageId: page.id });
        const after = yield* service.listRecents({ ...env, limit: 50 });
        assert.lengthOf(after.items, 50);
        assert.equal(after.items[0]?.page.id, page.id);
        assert.isNull(after.nextCursor);
      }),
    ),
  );

  it.effect("persists pins and deduplicated recents across trash, restore and purge", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const other = yield* rootPage(service, common, page.spaceId, "library-other");
        const target = { ...env, pageId: page.id };
        yield* service.addPin(target);
        assert.isTrue((yield* service.getPage(target)).page.isPinned);
        assert.isTrue(
          (yield* service.listAllPages(env)).items.find((item) => item.page.id === page.id)?.page
            .isPinned,
        );
        assert.isTrue(
          (yield* service.listPages({ ...env, spaceId: page.spaceId })).items.find(
            (item) => item.id === page.id,
          )?.isPinned,
        );
        yield* service.addPin(target);
        yield* service.addPin({ ...env, pageId: other.id });
        yield* service.recordRecent(target);
        yield* service.recordRecent({ ...env, pageId: other.id });
        yield* service.recordRecent(target);
        assert.deepEqual(
          (yield* service.listRecents(env)).items.map((item) => item.page.id),
          [page.id, other.id],
        );
        const first = yield* service.listPins({ ...env, limit: 1 });
        assert.deepEqual(
          first.items.map((item) => item.page.id),
          [other.id],
        );
        const second = yield* service.listPins({ ...env, limit: 1, cursor: first.nextCursor! });
        assert.deepEqual(
          second.items.map((item) => item.page.id),
          [page.id],
        );
        yield* service.trashPage(
          yield* recoveryIntent(service, common, page.id, "trash", "library-trash"),
        );
        assert.deepEqual(
          (yield* service.listPins(env)).items.map((item) => item.page.id),
          [other.id],
        );
        assert.deepEqual(
          (yield* service.listRecents(env)).items.map((item) => item.page.id),
          [other.id],
        );
        yield* service.restorePage(
          yield* recoveryIntent(service, common, page.id, "restore", "library-restore"),
        );
        assert.lengthOf((yield* service.listPins(env)).items, 2);
        yield* service.removePin({ ...env, pageId: other.id });
        yield* service.trashPage(
          yield* recoveryIntent(service, common, page.id, "trash", "library-trash-again"),
        );
        yield* service.permanentlyDeletePage(
          yield* recoveryIntent(service, common, page.id, "permanentlyDelete", "library-purge"),
        );
        const counts = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{
            readonly count: number;
          }>`SELECT (SELECT count(*) FROM spaces_pins) + (SELECT count(*) FROM spaces_recents WHERE page_id=${page.id}) AS count`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.equal(counts[0]?.count, 0);
      }),
    ),
  );

  it.effect("lists active pages across spaces with revision-bound cursors", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const other = yield* service.createSpace({
          ...common,
          mutationId: "all-space",
          title: "Other",
        });
        const second = yield* rootPage(service, common, other.space.id, "all-second");
        const child = yield* childPage(service, common, page.id, "all-child");
        assert.isTrue(
          (yield* service.listAllPages(env)).items.find((item) => item.page.id === page.id)?.page
            .hasChildren,
        );
        yield* service.trashPage(
          yield* recoveryIntent(service, common, child.page.id, "trash", "all-trash"),
        );
        const first = yield* service.listAllPages({ ...env, limit: 1 });
        assert.lengthOf(first.items, 1);
        assert.isNotNull(first.nextCursor);
        const next = yield* service.listAllPages({ ...env, limit: 1, cursor: first.nextCursor! });
        assert.deepEqual(
          new Set([...first.items, ...next.items].map((item) => item.page.id)),
          new Set([page.id, second.id]),
        );
        assert.equal(
          [...first.items, ...next.items].find((item) => item.page.id === second.id)?.spaceTitle,
          "Other",
        );
        assert.isNull(next.nextCursor);
        assert.isFalse(
          [...first.items, ...next.items].find((item) => item.page.id === page.id)?.page
            .hasChildren,
        );
        const wrong = yield* Effect.flip(
          service.listPages({ ...env, spaceId: page.spaceId, cursor: first.nextCursor! }),
        );
        assert.equal(wrong._tag, "SpaceValidationError");
        yield* rootPage(service, common, other.space.id, "all-new");
        const stale = yield* Effect.flip(
          service.listAllPages({ ...env, cursor: first.nextCursor! }),
        );
        assert.equal(stale._tag, "SpaceCursorStaleError");
      }),
    ),
  );

  it.effect(
    "bounds child owner candidates before trash filtering and advances tied-rank cursors through empty pages",
    () =>
      fixture((dbPath) =>
        Effect.gen(function* () {
          const { service, common, page, library } = yield* boot();
          const other = yield* rootPage(
            service,
            common,
            library.defaultSpaceId,
            "paging-other-parent",
          );
          const children: Effect.Success<ReturnType<typeof childPage>>[] = [];
          for (let i = 0; i < 5; i++)
            children.push(yield* childPage(service, common, page.id, `paging-child-${i}`));
          const ordered = children.toSorted((a, b) =>
            a.ownerBlockId < b.ownerBlockId ? -1 : a.ownerBlockId > b.ownerBlockId ? 1 : 0,
          );
          const rank = "00000000000000000000000000000001";
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE spaces_blocks SET rank=${rank},payload=json_set(payload,'$.order',${rank}) WHERE page_id=${page.id} AND deleted=0 AND json_extract(payload,'$.type')='child_page'`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
          for (const child of ordered.slice(0, 3))
            yield* service.trashPage(
              yield* recoveryIntent(
                service,
                common,
                child.page.id,
                "trash",
                `paging-trash-${child.page.id}`,
              ),
            );
          const input = {
            ...env,
            spaceId: library.defaultSpaceId,
            parentPageId: page.id,
            limit: 1,
          };
          const first = yield* service.listPages(input);
          assert.deepEqual(first.items, []);
          assert.isNotNull(first.nextCursor);
          const wrongParent = yield* Effect.flip(
            service.listPages({ ...input, parentPageId: other.id, cursor: first.nextCursor! }),
          );
          assert.equal(wrongParent._tag, "SpaceValidationError");
          if (wrongParent._tag === "SpaceValidationError")
            assert.equal(wrongParent.reason, "invalid_cursor");
          const cursors = new Set([first.nextCursor]);
          const visible: C.SpacePageId[] = [];
          let cursor: C.SpaceCursor | null = first.nextCursor;
          for (let i = 1; i < ordered.length; i++) {
            const next: C.SpacePageListResult = yield* service.listPages({
              ...input,
              cursor: cursor!,
            });
            assert.deepEqual(
              next.items.map((row) => row.id),
              i < 3 ? [] : [ordered[i]!.page.id],
            );
            visible.push(...next.items.map((row) => row.id));
            if (i < ordered.length - 1) {
              assert.isNotNull(next.nextCursor);
              assert.isFalse(cursors.has(next.nextCursor));
              cursors.add(next.nextCursor);
            } else assert.isNull(next.nextCursor);
            cursor = next.nextCursor;
          }
          assert.deepEqual(
            visible,
            ordered.slice(3).map((row) => row.page.id),
          );
        }),
      ),
  );
  const pageIds = (items: readonly { readonly page: { readonly id: string } }[]) =>
    items.map((item) => item.page.id);

  it.effect("sorts the page library by edited, created and title in both directions", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const space = page.spaceId;
        yield* TestClock.adjust("1 seconds");
        const beta = yield* rootPage(service, common, space, "b-two");
        yield* TestClock.adjust("1 seconds");
        const alpha = yield* rootPage(service, common, space, "A-one");
        yield* TestClock.adjust("1 seconds");
        const upper = yield* rootPage(service, common, space, "B-four");
        yield* TestClock.adjust("1 seconds");
        const gamma = yield* rootPage(service, common, space, "c-three");
        const walk = Effect.fn("walk")(function* (sort: C.SpaceAllPagesSort) {
          const ids: string[] = [];
          let cursor: C.SpaceCursor | undefined;
          do {
            const next: C.SpaceAllPagesResult = yield* service.listAllPages({
              ...env,
              sort,
              limit: 2,
              ...(cursor ? { cursor } : {}),
            });
            ids.push(...pageIds(next.items));
            cursor = next.nextCursor ?? undefined;
          } while (cursor);
          return ids;
        });
        const title = [alpha, upper, beta, gamma, page].map((row) => row.id);
        assert.deepEqual(yield* walk({ by: "title", direction: "asc" }), title);
        assert.deepEqual(yield* walk({ by: "title", direction: "desc" }), title.toReversed());
        const newest = [gamma, upper, alpha, beta, page].map((row) => row.id);
        assert.deepEqual(yield* walk({ by: "created", direction: "desc" }), newest);
        assert.deepEqual(yield* walk({ by: "created", direction: "asc" }), newest.toReversed());
        assert.deepEqual(yield* walk({ by: "edited", direction: "desc" }), newest);
        assert.deepEqual(
          yield* service.listAllPages(env).pipe(Effect.map((r) => pageIds(r.items))),
          newest,
        );
        yield* TestClock.adjust("1 seconds");
        const touched = yield* service.updatePage({
          ...common,
          mutationId: "library-touch",
          pageId: beta.id,
          baseRevision: beta.revision,
          title: "b-two-edited",
        });
        assert.equal(touched.status, "saved");
        assert.equal((yield* walk({ by: "edited", direction: "desc" }))[0], beta.id);
      }),
    ),
  );

  it.effect("continues a title window after the old title when its boundary page is renamed", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const space = page.spaceId;
        yield* rootPage(service, common, space, "a-one");
        const bravo = yield* rootPage(service, common, space, "b-two");
        const charlie = yield* rootPage(service, common, space, "c-three");
        const delta = yield* rootPage(service, common, space, "d-four");
        const window = Effect.fn("window")(function* (
          direction: "asc" | "desc",
          boundary: { readonly id: C.SpacePageId; readonly revision: number },
          title: string,
        ) {
          const sort = { by: "title", direction } as const;
          const first = yield* service.listAllPages({ ...env, sort, limit: 2 });
          assert.equal(first.items[1]?.page.id, boundary.id);
          assert.isNotNull(first.nextCursor);
          const renamed = yield* service.updatePage({
            ...common,
            mutationId: `library-rename-${direction}`,
            pageId: boundary.id,
            baseRevision: boundary.revision,
            title,
          });
          assert.equal(renamed.status, "saved");
          const next = yield* service.listAllPages({
            ...env,
            sort,
            limit: 2,
            ...(first.nextCursor ? { cursor: first.nextCursor } : {}),
          });
          return pageIds(next.items);
        });
        assert.deepEqual(yield* window("asc", bravo, "zulu"), [charlie.id, delta.id]);
        assert.deepEqual(yield* window("desc", page, "0-first"), [delta.id, charlie.id]);
      }),
    ),
  );

  it.effect("breaks sort ties by page id across a cursor", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const space = page.spaceId;
        const rest = [
          yield* rootPage(service, common, space, "tie-one"),
          yield* rootPage(service, common, space, "tie-two"),
          yield* rootPage(service, common, space, "tie-three"),
        ];
        const all = [page, ...rest].map((row) => row.id).toSorted();
        for (const by of ["edited", "created"] as const) {
          for (const direction of ["asc", "desc"] as const) {
            const first = yield* service.listAllPages({
              ...env,
              sort: { by, direction },
              limit: 1,
            });
            const seen = [...pageIds(first.items)];
            let cursor = first.nextCursor;
            while (cursor) {
              const next: C.SpaceAllPagesResult = yield* service.listAllPages({
                ...env,
                sort: { by, direction },
                limit: 1,
                cursor,
              });
              seen.push(...pageIds(next.items));
              cursor = next.nextCursor;
            }
            assert.deepEqual(seen, direction === "asc" ? all : all.toReversed());
          }
        }
      }),
    ),
  );

  it.effect("pages through a title sort past a quote-heavy title at the title limit", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const quoted = yield* rootPage(service, common, page.spaceId, "quoted");
        yield* rootPage(service, common, page.spaceId, "zulu");
        const renamed = yield* service.updatePage({
          ...common,
          mutationId: "library-quoted",
          pageId: quoted.id,
          baseRevision: quoted.revision,
          title: '"'.repeat(255),
        });
        assert.equal(renamed.status, "saved");
        for (const direction of ["asc", "desc"] as const) {
          const sort = { by: "title", direction } as const;
          const seen: string[] = [];
          let cursor: C.SpaceCursor | undefined;
          do {
            const next: C.SpaceAllPagesResult = yield* service.listAllPages({
              ...env,
              sort,
              limit: 1,
              ...(cursor ? { cursor } : {}),
            });
            seen.push(...pageIds(next.items));
            cursor = next.nextCursor ?? undefined;
          } while (cursor);
          assert.lengthOf(seen, 3);
          assert.equal(seen[direction === "asc" ? 0 : 2], quoted.id);
        }
      }),
    ),
  );

  it.effect("scopes the page library to one space and names the parent of sub-pages", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const other = yield* service.createSpace({
          ...common,
          mutationId: "lib-space",
          title: "Other",
        });
        const elsewhere = yield* rootPage(service, common, other.space.id, "elsewhere");
        const child = yield* childPage(service, common, page.id, "lib-child");
        const scoped = yield* service.listAllPages({ ...env, spaceId: page.spaceId });
        assert.deepEqual(new Set(pageIds(scoped.items)), new Set([page.id, child.page.id]));
        const byId = new Map(scoped.items.map((item) => [item.page.id, item]));
        assert.equal(byId.get(child.page.id)?.parentTitle, "Page");
        assert.isFalse("parentTitle" in byId.get(page.id)!);
        const everywhere = yield* service.listAllPages(env);
        assert.isTrue(pageIds(everywhere.items).includes(elsewhere.id));
        const missing = yield* Effect.flip(
          service.listAllPages({ ...env, spaceId: C.SpaceId.make("missing-space") }),
        );
        assert.equal(missing._tag, "SpaceNotFoundError");
        yield* service.trashPage(
          yield* recoveryIntent(service, common, child.page.id, "trash", "lib-trash"),
        );
        assert.deepEqual(
          pageIds((yield* service.listAllPages({ ...env, spaceId: page.spaceId })).items),
          [page.id],
        );
      }),
    ),
  );

  it.effect("refuses a library cursor from another sort or space", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        yield* rootPage(service, common, page.spaceId, "cursor-a");
        yield* rootPage(service, common, page.spaceId, "cursor-b");
        const first = yield* service.listAllPages({
          ...env,
          limit: 1,
          sort: { by: "title", direction: "asc" },
        });
        assert.isNotNull(first.nextCursor);
        const cursor = first.nextCursor!;
        const otherSort = yield* Effect.flip(
          service.listAllPages({
            ...env,
            limit: 1,
            sort: { by: "title", direction: "desc" },
            cursor,
          }),
        );
        assert.equal(otherSort._tag, "SpaceValidationError");
        const otherBy = yield* Effect.flip(service.listAllPages({ ...env, limit: 1, cursor }));
        assert.equal(otherBy._tag, "SpaceValidationError");
        const otherSpace = yield* Effect.flip(
          service.listAllPages({
            ...env,
            limit: 1,
            spaceId: page.spaceId,
            sort: { by: "title", direction: "asc" },
            cursor,
          }),
        );
        assert.equal(otherSpace._tag, "SpaceValidationError");
      }),
    ),
  );

  it.effect("serves every library sort from an index", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        yield* rootPage(service, common, page.spaceId, "plan-a");
        const statements: ReturnType<Statement.Statement<unknown>["compile"]>[] = [];
        const observe: Statement.Transformer = (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        };
        const sorts = ["edited", "created", "title"] as const;
        for (const by of sorts)
          for (const direction of ["asc", "desc"] as const)
            for (const spaceId of [undefined, page.spaceId]) {
              const input = { ...env, sort: { by, direction }, ...(spaceId ? { spaceId } : {}) };
              const first = yield* service.listAllPages({ ...input, limit: 1 });
              yield* service
                .listAllPages({ ...input, limit: 1, cursor: first.nextCursor! })
                .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
            }
        const queries = statements.filter(([query]) => query.includes("AS has_children"));
        assert.lengthOf(queries, 12);
        const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          for (const [query, params] of queries) {
            const args = params.map((value) => {
              if (typeof value !== "string" && typeof value !== "number")
                throw new Error("Unexpected library parameter");
              return value;
            });
            const plan = db
              .prepare(`EXPLAIN QUERY PLAN ${query}`)
              .all(...args)
              .map((row) => String(row.detail));
            assert.isTrue(
              plan.some((detail) =>
                /(SCAN|SEARCH) p USING INDEX spaces_pages_(space_)?(edited|created|title)/.test(
                  detail,
                ),
              ),
              plan.join("\n"),
            );
            assert.isFalse(
              plan.some((detail) => detail.includes("TEMP B-TREE")),
              plan.join("\n"),
            );
          }
        } finally {
          db.close();
        }
      }),
    ),
  );

  it.effect("marks, lists and unmarks templates, hiding trashed ones", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const second = yield* rootPage(service, common, page.spaceId, "template-b");
        const other = yield* service.createSpace({
          ...common,
          mutationId: "other",
          title: "Other",
        });
        if (other.status !== "saved") return yield* Effect.die("Expected space");
        const third = yield* rootPage(service, common, other.space.id, "template-c");
        const ids = () =>
          service
            .listTemplates(env)
            .pipe(Effect.map((all) => all.items.map((item) => item.page.id)));
        assert.deepEqual(yield* ids(), []);
        for (const target of [page, second, third]) {
          yield* service.setPageTemplate({ ...env, pageId: target.id, template: true });
          yield* service.setPageTemplate({ ...env, pageId: target.id, template: true });
          yield* TestClock.adjust("1 seconds");
        }
        assert.deepEqual(yield* ids(), [third.id, second.id, page.id]);
        assert.isTrue((yield* service.getPage({ ...env, pageId: page.id })).page.isTemplate);
        assert.deepEqual(
          (yield* service.listTemplates({ ...env, spaceId: page.spaceId })).items.map(
            (item) => item.page.id,
          ),
          [second.id, page.id],
        );
        const first = yield* service.listTemplates({ ...env, limit: 2 });
        assert.deepEqual(
          (yield* service.listTemplates({ ...env, limit: 2, cursor: first.nextCursor! })).items.map(
            (item) => item.page.id,
          ),
          [page.id],
        );
        yield* service.trashPage(
          yield* recoveryIntent(service, common, second.id, "trash", "trash-t"),
        );
        assert.deepEqual(yield* ids(), [third.id, page.id]);
        yield* service.restorePage(
          yield* recoveryIntent(service, common, second.id, "restore", "restore-t"),
        );
        assert.deepEqual(yield* ids(), [third.id, second.id, page.id]);
        yield* service.setPageTemplate({ ...env, pageId: second.id, template: false });
        yield* service.setPageTemplate({ ...env, pageId: second.id, template: false });
        assert.deepEqual(yield* ids(), [third.id, page.id]);
        assert.isUndefined((yield* service.getPage({ ...env, pageId: second.id })).page.isTemplate);
        const statements: ReturnType<Statement.Statement<unknown>["compile"]>[] = [];
        yield* service.listTemplates({ ...env, limit: 1 }).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const query = statements.find(([text]) => text.includes("p.template_at_ms IS NOT NULL"));
        const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const plan = db
            .prepare(`EXPLAIN QUERY PLAN ${query![0]}`)
            .all(...query![1].map(String))
            .map((row) => String(row.detail));
          assert.isTrue(
            plan.some((detail) => detail.includes("spaces_pages_templates")),
            plan.join("\n"),
          );
          assert.isFalse(
            plan.some((detail) => detail.includes("TEMP B-TREE")),
            plan.join("\n"),
          );
        } finally {
          db.close();
        }
      }),
    ),
  );

  it.effect("refuses to mark database rows as templates", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const kit = databaseKit(service, common, page.spaceId);
        const created = yield* kit.create("Hosted", { appendToPageId: page.id });
        const [row] = (yield* kit.addRows(created.dataSourceId, [{ title: "row" }])).rows;
        const refused = yield* Effect.flip(
          service.setPageTemplate({ ...env, pageId: row!.pageId, template: true }),
        );
        assert.equal(refused._tag === "SpaceValidationError" && refused.reason, "invalid_input");
      }),
    ),
  );
});
