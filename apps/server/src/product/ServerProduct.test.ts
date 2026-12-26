import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { CUE_PRODUCT_FLAGS, UPSTREAM_PRODUCT_FLAGS } from "@t3tools/shared/productFlags";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as SqlClient from "effect/sql/SqlClient";

import { toolkitRegistration } from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import {
  ServerProduct,
  ServerProductCompositionError,
  composeExperimentalServerFeatures,
  eraseExperimentalServerLayer,
  productFeatureLayer,
  productMcpToolsLayer,
  whenProductFeature,
  whenProductFeatureOr,
  withProductDefaultInstances,
  withProductProviderDrivers,
} from "./ServerProduct.ts";

class FeatureNotes extends Context.Service<
  FeatureNotes,
  { readonly read: Effect.Effect<string> }
>()("t3/product/ServerProduct.test/FeatureNotes") {}

const OWNER = "cue.test";

const NotesToolkit = Toolkit.make(
  Tool.make("notes_read", { description: "Reads the notes.", success: Schema.String }),
);

/** Reads a row its own migration wrote, so it only builds after the migrations ran. */
const featureNotesLayer = Layer.effect(
  FeatureNotes,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly text: string }>`SELECT text FROM test_feature_notes`;
    return { read: Effect.succeed(rows.map((row) => row.text).join(",")) };
  }),
);

const feature = {
  id: OWNER,
  version: 1,
  migrations: [
    {
      ownerId: OWNER,
      namespace: OWNER,
      migrations: [
        {
          version: 1,
          name: "CreateNotes",
          run: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE test_feature_notes (text TEXT NOT NULL)`;
            yield* sql`INSERT INTO test_feature_notes (text) VALUES ('migrated')`;
          }),
        },
      ],
    },
  ],
  layers: [
    {
      id: "notes",
      ownerId: OWNER,
      version: 1,
      layer: eraseExperimentalServerLayer(featureNotesLayer),
    },
  ],
  mcpTools: [
    {
      id: "notes-tools",
      ownerId: OWNER,
      version: 1,
      layer: eraseExperimentalServerLayer(
        toolkitRegistration(
          NotesToolkit,
          McpToolAccess.toLayer(
            NotesToolkit,
            Effect.gen(function* () {
              const notes = yield* FeatureNotes;
              return { notes_read: McpToolAccess.reads(() => notes.read) };
            }),
          ),
        ),
      ),
    },
  ],
} as const;

describe("server product composition", () => {
  it("rejects contributions owned by another feature and duplicate features", () => {
    expect(() =>
      composeExperimentalServerFeatures([
        { id: OWNER, version: 1, layers: [{ ...feature.layers[0], ownerId: "cue.other" }] },
      ]),
    ).toThrow(ServerProductCompositionError);
    expect(() =>
      composeExperimentalServerFeatures([
        { id: OWNER, version: 1 },
        { id: OWNER, version: 2 },
      ]),
    ).toThrow(ServerProductCompositionError);
  });

  it("adds product provider drivers after the built-in ones, never in their place", () => {
    const driver = { ...BUILT_IN_DRIVERS[0]!, driverKind: "test-driver" } as never;
    const product = composeExperimentalServerFeatures([
      {
        id: OWNER,
        version: 1,
        providerDrivers: [{ id: "test", ownerId: OWNER, version: 1, driver }],
      },
    ]);
    expect(withProductProviderDrivers(BUILT_IN_DRIVERS, product)).toEqual([
      ...BUILT_IN_DRIVERS,
      driver,
    ]);
    const shadowing = composeExperimentalServerFeatures([
      {
        id: OWNER,
        version: 1,
        providerDrivers: [
          { id: "codex", ownerId: OWNER, version: 1, driver: BUILT_IN_DRIVERS[0]! },
        ],
      },
    ]);
    expect(() => withProductProviderDrivers(BUILT_IN_DRIVERS, shadowing)).toThrow(
      ServerProductCompositionError,
    );
  });

  it("gives a product driver its default instance unless settings define one", () => {
    const driver = { ...BUILT_IN_DRIVERS[0]!, driverKind: "test-driver" } as never;
    const product = composeExperimentalServerFeatures([
      {
        id: OWNER,
        version: 1,
        providerDrivers: [{ id: "test", ownerId: OWNER, version: 1, driver }],
      },
    ]);
    const codex = { driver: BUILT_IN_DRIVERS[0]!.driverKind };
    expect(withProductDefaultInstances({ codex } as never, product)).toEqual({
      codex,
      "test-driver": { driver: "test-driver" },
    });
    const explicit = { driver: "test-driver", enabled: false };
    expect(withProductDefaultInstances({ "test-driver": explicit } as never, product)).toEqual({
      "test-driver": explicit,
    });
  });

  it.effect("runs feature migrations before feature layers and serves feature MCP tools", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      assert.deepEqual(
        server.tools.map(({ tool }) => tool.name),
        ["notes_read"],
      );
      // Feature services are erased at the product boundary but present at runtime.
      const notes = yield* Effect.serviceOption(FeatureNotes);
      assert.equal(notes._tag === "Some" ? yield* notes.value.read : undefined, "migrated");
      const sql = yield* SqlClient.SqlClient;
      const history = yield* sql<{ readonly name: string }>`
        SELECT name FROM feature_migration_history WHERE namespace = ${OWNER}
      `;
      assert.deepEqual(
        history.map((row) => row.name),
        ["CreateNotes"],
      );
    }).pipe(
      Effect.provide(
        // The hooks core reads, with the product provided the way the CLI provides it.
        productMcpToolsLayer.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(productFeatureLayer),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.provide(Layer.succeed(ServerProduct, composeExperimentalServerFeatures([feature]))),
        ),
      ),
    ),
  );

  it("keeps upstream's flags unless the product sets its own", () => {
    expect(composeExperimentalServerFeatures([]).flags).toEqual(UPSTREAM_PRODUCT_FLAGS);
    expect(composeExperimentalServerFeatures([], { flags: CUE_PRODUCT_FLAGS }).flags).toEqual(
      CUE_PRODUCT_FLAGS,
    );
  });

  it.effect("builds a flagged layer only when the product shows that feature", () =>
    Effect.gen(function* () {
      const started = yield* Ref.make<ReadonlyArray<string>>([]);
      const job = (name: string) =>
        Layer.effectDiscard(Ref.update(started, (names) => [...names, name]));
      const startJobs = (product?: ReturnType<typeof composeExperimentalServerFeatures>) =>
        Layer.build(
          Layer.mergeAll(
            whenProductFeature("pullRequestAgentTools", job("pull-request-watch")),
            whenProductFeature("threadSettlement", job("settlement")),
          ).pipe(product ? Layer.provide(Layer.succeed(ServerProduct, product)) : (layer) => layer),
        ).pipe(Effect.scoped);

      // Core without a product: upstream behaviour, every job starts.
      yield* startJobs();
      expect(yield* Ref.getAndSet(started, [])).toEqual(["pull-request-watch", "settlement"]);

      // Cue hides the PR screens but keeps the jobs that link, sync and watch for agents.
      yield* startJobs(composeExperimentalServerFeatures([], { flags: CUE_PRODUCT_FLAGS }));
      expect(yield* Ref.get(started)).toEqual(["pull-request-watch"]);
    }),
  );

  it.effect("puts the stand-in in place of a layer the product hides", () =>
    Effect.gen(function* () {
      const notes = (text: string) => Layer.succeed(FeatureNotes, { read: Effect.succeed(text) });
      const read = (product?: ReturnType<typeof composeExperimentalServerFeatures>) =>
        Effect.gen(function* () {
          return yield* (yield* FeatureNotes).read;
        }).pipe(
          Effect.provide(
            whenProductFeatureOr("triage", notes("triage"), notes("hidden")).pipe(
              product ? Layer.provide(Layer.succeed(ServerProduct, product)) : (layer) => layer,
            ),
          ),
        );

      expect(yield* read()).toBe("triage");
      expect(yield* read(composeExperimentalServerFeatures([], { flags: CUE_PRODUCT_FLAGS }))).toBe(
        "hidden",
      );
    }),
  );
});
