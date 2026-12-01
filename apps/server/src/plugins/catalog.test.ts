import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { PluginSnapshot } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import { pluginCatalog } from "./catalog.ts";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decode = Schema.decodeUnknownSync(PluginSnapshot.fields.catalog, {
  onExcessProperty: "error",
});

it.effect("ships each package manifest exactly once and validates it against the host API", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const packages = yield* path.fromFileUrl(new URL("../../../../plugins/", import.meta.url));
    const manifests = [];
    for (const { name, type } of yield* fs.readDirectoryEntries(packages)) {
      if (type !== "Directory") continue;
      const manifest = path.join(packages, name, "t3-plugin.json");
      if (!(yield* fs.exists(manifest))) continue;
      manifests.push(yield* decodeJson(yield* fs.readFileString(manifest)));
    }
    const catalog = decode(pluginCatalog);
    const sortById = (entries: typeof catalog) =>
      [...entries].sort((a, b) => a.id.localeCompare(b.id));
    expect(sortById(catalog)).toEqual(sortById(decode(manifests)));
    expect(new Set(catalog.map(({ id }) => id)).size).toBe(manifests.length);
  }).pipe(Effect.provide(NodeServices.layer)),
);
