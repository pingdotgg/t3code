import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";

import { boot, fixture } from "./Spaces.testkit.ts";
import { cellRows, databaseError, databaseKit, pid } from "./Databases.testkit.ts";

const button = pid("run0001");
const note = pid("note001");
const calc = pid("calc001");
const run = (text: string) => [{ text, marks: [] }];

const setup = Effect.fn("DatabaseAgentButtonTest.setup")(function* () {
  const { service, common, page } = yield* boot();
  const kit = databaseKit(service, common, page.spaceId);
  const created = yield* kit.create("Bugs", {
    appendToPageId: page.id,
    properties: [{ id: note, name: "Note", type: "text" }],
  });
  const ds = created.dataSourceId;
  const row = (yield* kit.addRows(ds, [{ title: "One", cells: { [note]: run("hello") } }]))
    .rows[0]!;
  const add = (id: C.SpacePropertyId, config?: C.SpaceCellValue) =>
    kit.schema(ds, [
      {
        op: "addProperty",
        property: {
          id,
          name: `Run ${id}`,
          type: "agent_button",
          ...(config === undefined ? {} : { config }),
        },
      },
    ]);
  const property = Effect.fn("DatabaseAgentButtonTest.property")(function* (id: C.SpacePropertyId) {
    return (yield* kit.get(created.databaseId)).dataSources[0]!.properties[id];
  });
  const reason = (effect: Effect.Effect<unknown, C.SpaceServiceError>) =>
    Effect.map(databaseError(effect), (error) => error.reason);
  const createView = (
    input: Partial<C.SpaceViewCreateInput> & { readonly type: C.SpaceViewType },
  ) =>
    service.createView({
      ...common,
      mutationId: kit.next("view"),
      dataSourceId: ds,
      name: "View",
      beforeViewId: null,
      ...input,
    });
  return { service, kit, created, ds, row, add, property, reason, createView };
});

it.layer(NodeServices.layer)("Spaces Run agent button property", (it) => {
  it.effect("stores the config, defaults an absent one, and refuses bad configs", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { add, property, reason } = yield* setup();
        yield* add(button, { prompt: "Triage this bug", label: "Triage" });
        assert.deepEqual((yield* property(button))?.config, {
          prompt: "Triage this bug",
          label: "Triage",
        });
        for (const [id, config] of [
          ["empty001", undefined],
          ["blank001", {}],
        ] as const) {
          yield* add(pid(id), config);
          assert.deepEqual((yield* property(pid(id)))?.config, { prompt: "" });
        }
        for (const [id, config] of [
          ["bad00001", { prompt: "ok", extra: 1 }],
          ["bad00002", { prompt: "x".repeat(2001) }],
          ["bad00003", { prompt: "ok", label: "" }],
          ["bad00004", { prompt: "ok", label: "l".repeat(41) }],
          ["bad00005", { prefix: "A" }],
        ] as const)
          assert.equal(yield* reason(add(pid(id), config)), "invalid_property_config");
      }),
    ),
  );

  it.effect("has no cells: row writes are read-only and conversion clears or leaves empty", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { kit, ds, row, add, property, reason } = yield* setup();
        yield* add(button, { prompt: "Go" });
        assert.equal(
          yield* reason(kit.setCells(ds, row.pageId, { [button]: "x" })),
          "read_only_property",
        );
        assert.equal(
          yield* reason(kit.addRows(ds, [{ title: "Two", cells: { [button]: "x" } }])),
          "read_only_property",
        );
        const toButton = yield* kit.schema(ds, [
          {
            op: "changePropertyType",
            propertyId: note,
            type: "agent_button",
            config: { prompt: "Summarize", label: "Sum" },
          },
        ]);
        assert.equal(toButton.clearedCells, 1);
        assert.deepEqual(yield* cellRows(dbPath, row.pageId, note), []);
        assert.deepEqual((yield* property(note))?.config, { prompt: "Summarize", label: "Sum" });
        const toText = yield* kit.schema(ds, [
          { op: "changePropertyType", propertyId: note, type: "text" },
        ]);
        assert.equal(toText.clearedCells, 0);
        assert.equal((yield* property(note))?.type, "text");
        assert.isUndefined((yield* kit.row(row.pageId)).row.cells[note]);
      }),
    ),
  );

  it.effect("cannot be filtered, sorted, grouped, aggregated or asked in a form", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { add, reason, createView } = yield* setup();
        yield* add(button, { prompt: "Go" });
        assert.equal(
          yield* reason(
            createView({
              type: "table",
              filter: { property: button, operator: "is_empty" },
            }),
          ),
          "operator_not_supported",
        );
        assert.equal(
          yield* reason(
            createView({ type: "table", sorts: [{ property: button, direction: "ascending" }] }),
          ),
          "invalid_sort",
        );
        assert.equal(
          yield* reason(createView({ type: "board", group: { property: button } })),
          "invalid_group",
        );
        assert.equal(
          yield* reason(
            createView({
              type: "table",
              properties: [{ propertyId: button, visible: true, aggregate: "count" }],
            }),
          ),
          "invalid_aggregate",
        );
        assert.equal(
          yield* reason(
            createView({ type: "form", layout: { questions: [{ propertyId: button }] } }),
          ),
          "invalid_view",
        );
        const shown = yield* createView({
          type: "table",
          properties: [{ propertyId: button, visible: true }],
        });
        assert.equal(shown.status, "saved");
      }),
    ),
  );

  it.effect("reads as empty in a formula", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { kit, ds, row, add } = yield* setup();
        yield* add(button, { prompt: "Go" });
        yield* kit.schema(ds, [
          {
            op: "addProperty",
            property: {
              id: calc,
              name: "Calc",
              type: "formula",
              config: { expression: `prop("Run ${button}").empty()` },
            },
          },
        ]);
        assert.deepEqual((yield* kit.row(row.pageId)).row.cells[calc], {
          type: "boolean",
          value: true,
        });
      }),
    ),
  );

  it.effect("keeps its config through remove and restore", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { kit, ds, add, property } = yield* setup();
        yield* add(button, { prompt: "Go", label: "Go!" });
        yield* kit.schema(ds, [{ op: "removeProperty", propertyId: button }]);
        yield* kit.schema(ds, [{ op: "restoreProperty", propertyId: button }]);
        const restored = yield* property(button);
        assert.equal(restored?.type, "agent_button");
        assert.deepEqual(restored?.config, { prompt: "Go", label: "Go!" });
      }),
    ),
  );
});
