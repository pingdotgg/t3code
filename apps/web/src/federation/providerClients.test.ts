import { ProviderDriverKind } from "@t3tools/contracts";
import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import { getProviderPluginClients } from "@t3tools/client-runtime/provider-plugins";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { initializeFederatedProviderClients, providerBrowserEntry } from "./providerClients";

const fixtureDriver = ProviderDriverKind.make("independentFixture");
const release: ProviderPluginRelease = {
  format: 1,
  pluginId: "test/provider",
  releaseId: "release-1",
  ...providerHostCompatibility,
  providers: [{ localId: "fixture", driverKind: fixtureDriver, driverOrder: 100 }],
  artifacts: {
    node: {
      entry: "https://plugins.example.test/release-1/node/mf-manifest.json",
      expose: "./provider",
    },
    web: { entry: "/plugins/release-1/web/mf-manifest.json", expose: "./provider" },
  },
};
const client: ProviderClientDefinition = {
  driverKind: fixtureDriver,
  label: "Independent fixture",
  settingsSchema: Schema.Struct({ endpoint: Schema.String }),
};
const moduleFor = (selected: ProviderPluginRelease, definition = client) => ({
  providerPlugin: {
    pluginId: selected.pluginId,
    releaseId: selected.releaseId,
    hostApiVersion: selected.hostApiVersion,
    target: "web",
    providers: selected.providers.map(({ localId, driverKind }) => ({
      localId,
      driverKind,
      client: definition,
    })),
  },
});
const selectionFor = (selected = release, enabled = true) => ({
  format: 1,
  plugins: [{ enabled, release: selected }],
});

function setup() {
  const original = providerClients;
  const plugins = getProviderPluginClients();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  return {
    original,
    [Symbol.dispose]() {
      initializeProviderClients(original.definitions, plugins);
      log.mockRestore();
    },
  };
}

describe("provider client releases", () => {
  it("publishes a new driver and its loaded release together after artifact validation", async () => {
    using harness = setup();
    const pending = Promise.withResolvers<unknown>();
    const initialized = initializeFederatedProviderClients(selectionFor(), () => pending.promise);
    expect(providerClients.get(fixtureDriver)).toBeUndefined();
    expect(getProviderPluginClients()).toEqual([]);
    pending.resolve(moduleFor(release));
    await initialized;
    expect(providerClients.definitions.map(({ driverKind }) => driverKind)).toEqual([
      ...harness.original.definitions.map(({ driverKind }) => driverKind),
      "independentFixture",
    ]);
    expect(providerClients.get(fixtureDriver)?.label).toBe("Independent fixture");
    expect(getProviderPluginClients()).toEqual([
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        driverKinds: [fixtureDriver],
        available: true,
      },
    ]);
  });

  it.each(["api", "effect", "disabled"] as const)(
    "rejects %s before evaluating artifact code",
    async (failure) => {
      using harness = setup();
      const selected = {
        ...release,
        ...(failure === "api" ? { hostApiVersion: "another-api" } : {}),
        ...(failure === "effect" ? { effectVersion: "another-effect" } : {}),
      };
      let evaluated = false;
      await initializeFederatedProviderClients(
        selectionFor(selected, failure !== "disabled"),
        async () => {
          evaluated = true;
          return moduleFor(selected);
        },
      );
      expect(evaluated).toBe(false);
      expect(providerClients.definitions).toEqual(harness.original.definitions);
      expect(getProviderPluginClients()[0]!.available).toBe(false);
    },
  );

  it.each([
    "release",
    "target",
    "driver",
    "settings",
    "model families",
    "icon",
    "environment fields",
    "flags",
  ] as const)("keeps an invalid %s from entering the catalog", async (failure) => {
    using harness = setup();
    const loaded = moduleFor(release);
    const remote = {
      providerPlugin: {
        ...loaded.providerPlugin,
        ...(failure === "release" ? { releaseId: "wrong" } : {}),
        ...(failure === "target" ? { target: "node" } : {}),
        providers: loaded.providerPlugin.providers.map((provider) => ({
          ...provider,
          client: {
            ...provider.client,
            ...(failure === "driver" ? { driverKind: "codex" } : {}),
            ...(failure === "settings" ? { settingsSchema: { fields: {} } } : {}),
            ...(failure === "model families" ? { modelFamilies: 42 } : {}),
            ...(failure === "icon"
              ? {
                  icon: {
                    viewBox: "0 0 24 24",
                    fill: { light: "#000", dark: "#fff" },
                    paths: "invalid",
                  },
                }
              : {}),
            ...(failure === "environment fields"
              ? { environmentFields: [{ name: "GROK_HOME" }] }
              : {}),
            ...(failure === "flags" ? { featured: "false" } : {}),
          },
        })),
      },
    };
    await initializeFederatedProviderClients(selectionFor(), async () => remote);
    expect(providerClients.definitions).toEqual(harness.original.definitions);
    expect(getProviderPluginClients()[0]!.available).toBe(false);
  });

  it("omits a failed selected built-in without reverting to bundled code", async () => {
    using harness = setup();
    const selected: ProviderPluginRelease = {
      ...release,
      pluginId: "t3/builtin",
      providers: [
        { localId: "cursor", driverKind: ProviderDriverKind.make("cursor"), driverOrder: 2 },
      ],
    };
    await initializeFederatedProviderClients(selectionFor(selected), async () => {
      throw new Error("Artifact unavailable");
    });
    expect(providerClients.definitions).toEqual(
      harness.original.definitions.filter(({ driverKind }) => driverKind !== "cursor"),
    );
    expect(getProviderPluginClients()[0]!.available).toBe(false);
  });

  it("rejects another owner before evaluating code or changing the current catalog", async () => {
    using harness = setup();
    let evaluated = false;
    const selected: ProviderPluginRelease = {
      ...release,
      providers: [
        { localId: "fixture", driverKind: ProviderDriverKind.make("codex"), driverOrder: 1 },
      ],
    };
    await expect(
      initializeFederatedProviderClients(selectionFor(selected), async () => {
        evaluated = true;
        return moduleFor(selected);
      }),
    ).rejects.toThrow(Error);
    expect(evaluated).toBe(false);
    expect(providerClients.get(ProviderDriverKind.make("codex"))?.label).toBe("Codex");
    expect(providerClients.definitions.map(({ driverKind }) => driverKind)).toEqual(
      harness.original.definitions.map(({ driverKind }) => driverKind),
    );
  });

  it("continues with an unavailable release after its deadline and ignores a late module", async () => {
    using _harness = setup();
    const pending = Promise.withResolvers<unknown>();
    vi.useFakeTimers();
    try {
      const initialized = initializeFederatedProviderClients(selectionFor(), () => pending.promise);
      await vi.advanceTimersByTimeAsync(10_000);
      await initialized;
      pending.resolve(moduleFor(release));
      await pending.promise;
      expect(providerClients.get(fixtureDriver)).toBeUndefined();
      expect(getProviderPluginClients()).toMatchObject([
        { releaseId: "release-1", driverKinds: ["independentFixture"], available: false },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each([
  ["https://app.example.test/settings", "https://app.example.test/plugins/mf-manifest.json"],
  ["t3code://app/settings", "t3code://app/plugins/mf-manifest.json"],
  ["t3code-dev://app/settings", "t3code-dev://app/plugins/mf-manifest.json"],
  ["http://localhost:3773/settings", "http://localhost:3773/plugins/mf-manifest.json"],
  ["http://127.0.0.1:3773/settings", "http://127.0.0.1:3773/plugins/mf-manifest.json"],
])("resolves relative provider artifacts from %s", (page, expected) => {
  expect(providerBrowserEntry("/plugins/mf-manifest.json", page)).toBe(expected);
});

it.each([
  "file:///plugins/mf-manifest.json",
  "javascript:void(0)",
  "https://user:password@example.test/mf-manifest.json",
  "t3code://elsewhere/mf-manifest.json",
  "http://plugins.example.test/mf-manifest.json",
  "http://192.168.1.20:3111/mf-manifest.json",
])("rejects unsupported or credentialed provider artifacts at %s", (entry) => {
  expect(() => providerBrowserEntry(entry, "t3code://app/")).toThrow();
});

it("refuses a plain HTTP artifact resolved from a page served on a LAN address", () => {
  expect(() =>
    providerBrowserEntry("/plugins/mf-manifest.json", "http://192.168.1.20:3773/settings"),
  ).toThrow();
});
