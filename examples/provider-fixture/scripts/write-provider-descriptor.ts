#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalizeJson } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { fixtureRelease } from "../src/release.ts";

export const writeProviderDescriptor = Effect.fn("ProviderFixture.writeProviderDescriptor")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const descriptor = yield* path.fromFileUrl(
      new URL("../dist/federation/provider.json", import.meta.url),
    );
    const release = fixtureRelease("./node/mf-manifest.json", "./web/mf-manifest.json");
    yield* fs.writeFileString(descriptor, canonicalizeJson(release));
  },
);

if (import.meta.main) {
  writeProviderDescriptor().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
