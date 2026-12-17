import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderPluginSelection } from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { reserveProviderOwnership } from "./providerOwnership.ts";

const fixtureKind = ProviderDriverKind.make("fixtureProvider");
const selection = (pluginId: string, enabled = true): ProviderPluginSelection => ({
  format: 1,
  plugins: [
    {
      enabled,
      release: {
        format: 1,
        pluginId,
        releaseId: "fixture-v1",
        ...providerHostCompatibility,
        providers: [{ localId: "fixture", driverKind: fixtureKind, driverOrder: 50 }],
        artifacts: {
          node: {
            entry: "https://plugins.example.test/fixture/mf-manifest.json",
            expose: "./provider",
          },
          web: { entry: "/federation/fixture/mf-manifest.json", expose: "./provider" },
        },
      },
    },
  ],
});

const testConfig = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-ownership-test-" });

it.layer(NodeServices.layer)("provider ownership persistence", (it) => {
  it.effect.each([true, false])(
    "retains a reservation through removal and reassignment attempts (enabled=%s)",
    (enabled) =>
      Effect.gen(function* () {
        const owner = { pluginId: "example/provider", localId: "fixture", driverKind: fixtureKind };
        const reserved = yield* reserveProviderOwnership(selection("example/provider", enabled));
        expect(reserved).toContainEqual(owner);

        const removed = yield* reserveProviderOwnership({ format: 1, plugins: [] });
        expect(removed).toEqual(reserved);
        const rejected = yield* reserveProviderOwnership(selection("other/provider")).pipe(
          Effect.result,
        );
        expect(rejected).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ProviderPluginError", stage: "ownership" },
        });

        expect(yield* reserveProviderOwnership(selection("example/provider"))).toEqual(reserved);
      }).pipe(Effect.provide(testConfig())),
  );

  it.effect.each([
    ["invalid JSON", "{broken ledger"],
    [
      "invalid owner",
      '[{"pluginId":"example/provider","localId":"fixture","driverKind":"bad/slug"}]\n',
    ],
    [
      "duplicate ownership",
      '[{"pluginId":"example/provider","localId":"fixture","driverKind":"fixtureProvider"},{"pluginId":"other/provider","localId":"fixture","driverKind":"fixtureProvider"}]\n',
    ],
  ] as const)("preserves a stored %s ledger and fails before rewriting it", ([, contents]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const filePath = path.join(stateDir, "provider-plugin-owners.json");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(filePath, contents);

      const outcome = yield* reserveProviderOwnership(selection("example/provider")).pipe(
        Effect.result,
      );
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProviderPluginError", stage: "ownership" },
      });
      expect(yield* fs.readFileString(filePath)).toBe(contents);
    }).pipe(Effect.provide(testConfig())),
  );
});
