#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";

import { declaration, identity } from "../src/operation.ts";

export const selection = {
  format: 1,
  plugins: [
    {
      enabled: true,
      release: {
        format: 1,
        ...identity,
        ...featureHostCompatibility,
        operations: [declaration],
        contributions: [{ localId: "symbols", kind: "toolbar", order: 60 }],
        artifacts: {
          node: { entry: "http://127.0.0.1:3105/mf-manifest.json", expose: "./feature" },
          web: { entry: "/federation/tracedecay-search/mf-manifest.json", expose: "./ui" },
        },
      },
    },
  ],
} satisfies FeaturePluginSelection;

if (import.meta.main) {
  const command = Command.make("tracedecay-search-selection", {}, () =>
    Console.log(JSON.stringify(selection)),
  );
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
