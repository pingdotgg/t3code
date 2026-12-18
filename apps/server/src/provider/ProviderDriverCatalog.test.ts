import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import { reserveProviderOwnership } from "../plugins/providerOwnership.ts";
import { mapSettingsSecrets, SECRET_REDACTED } from "../settingsSecrets.ts";

import { ProviderDriverCatalog, layer as catalogLayer } from "./ProviderDriverCatalog.ts";

const layer = catalogLayer.pipe(Layer.provide(NodeCrypto.layer));

const driverKinds = [
  "codex",
  "claudeAgent",
  "cursor",
  "fx",
  "opencode",
  "antigravity",
  "kiro",
  "pi",
  "muse",
  "acpRegistry",
];
const usageKinds = ["claudeAgent", "codex", "pi", "opencode", "muse", "antigravity", "cursor"];

describe("ProviderDriverCatalog", () => {
  it.effect.each([
    ["unsetFixture", "example/fixture", undefined],
    ["blankFixture", "example/fixture", " \t "],
    ["cursor", "t3/builtin", '{"format":1,"plugins":[]}'],
  ] as const)(
    "restores ledger-only secret fields for %s when its artifact is not selected",
    ([kind, pluginId, T3CODE_PROVIDER_PLUGINS]) =>
      Effect.gen(function* () {
        const driverKind = ProviderDriverKind.make(kind);
        const selection = { format: 1, plugins: [] } as const;
        yield* reserveProviderOwnership(selection, [
          { pluginId, localId: driverKind, driverKind, secretFields: ["fixtureCredential"] },
        ]);

        const instanceId = ProviderInstanceId.make("fixture");
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [instanceId]: {
              driver: driverKind,
              enabled: true,
              config: { fixtureCredential: "synthetic-key" },
            },
          },
        };
        const redacted = yield* Effect.gen(function* () {
          yield* ProviderDriverCatalog;
          return mapSettingsSecrets(settings, () => ({ value: "", redacted: true }));
        }).pipe(Effect.provide(layer));
        expect(redacted.providerInstances[instanceId]?.config).toEqual({
          fixtureCredential: SECRET_REDACTED,
        });
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-ledger-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
        Effect.provideService(HostProcess.Environment, { T3CODE_PROVIDER_PLUGINS }),
      ),
  );

  it.effect("keeps the built-in catalogs when federation is not configured", () =>
    Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(catalog.drivers.map((driver) => driver.driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map((driver) => driver.driverKind)).toEqual(usageKinds);
      expect(
        catalog.drivers.find((driver) => driver.driverKind === "cursor")?.metadata.displayName,
      ).toBe("Grok Build");
    }).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-default-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );
});
