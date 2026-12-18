import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import * as DocumentText from "../provider/DocumentText.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as ExtensionHostAdapter from "./ExtensionHostAdapter.ts";

const databaseLayer = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
const layer = ExtensionHostAdapter.layer.pipe(
  Layer.provide(DocumentText.layer),
  Layer.provideMerge(makeMcpTestBaseLayer({ name: "extension-host-adapter", databaseLayer })),
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(databaseLayer),
);

it.effect("preserves domain failures and wraps underlying host service failures", () =>
  Effect.gen(function* () {
    const adapter = yield* ExtensionHostAdapter.ExtensionHostAdapter;
    const unknown = yield* adapter.call("projects.lst", {}).pipe(Effect.asVoid, Effect.flip);
    expect(unknown).toMatchObject({ operation: "projects.lst", id: "host", reason: "not-found" });
    expect(yield* adapter.call("projects.list", {})).toMatchObject({ projects: [] });

    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE projection_projects`;
    const failed = yield* adapter.call("projects.list", {}).pipe(Effect.asVoid, Effect.flip);
    expect(failed).toMatchObject({
      operation: "projects.list",
      id: "host",
      reason: "runtime-failed",
      cause: { _tag: "ProjectOperationError" },
    });
  }).pipe(Effect.provide(layer), Effect.scoped),
);
