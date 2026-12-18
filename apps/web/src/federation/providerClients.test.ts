import { PROVIDER_PREPARATION_ENV, ProviderDriverKind } from "@t3tools/contracts";
import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import { getProviderPluginClients } from "@t3tools/client-runtime/provider-plugins";
import type { ProviderPreparationDeclaration } from "@t3tools/plugin-api/provider-preparation";
import type { BrowserProviderRelease, ProviderPluginRelease } from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  initializeFederatedProviderClients,
  initializeInstalledProviderClients,
  providerBrowserEntry,
} from "./providerClients";
import { isInstalledProviderEntry } from "./host";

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
const moduleFor = (selected: BrowserProviderRelease, definition = client) => ({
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

describe("provider preparation options", () => {
  const cursor = ProviderDriverKind.make("cursor");
  const declaration: ProviderPreparationDeclaration = {
    localId: "route",
    version: "1",
    driverKinds: [cursor],
    order: 0,
    optIn: true,
    configFields: [],
    environmentNames: ["PREP_ROUTE", PROVIDER_PREPARATION_ENV],
  };
  const selected: ProviderPluginRelease = {
    ...release,
    format: 2,
    providers: [],
    preparations: [declaration],
  };
  const field = { name: "PREP_ROUTE", label: "Route", sensitive: false };
  const option = { localId: "route", label: "Fixture route", environmentFields: [field] };
  const remote = (plugin: BrowserProviderRelease, preparations: unknown = [option]) => ({
    providerPlugin: { ...moduleFor(plugin).providerPlugin, preparations },
  });

  it("adds the option only to declared drivers and removes it when disabled", async () => {
    using harness = setup();
    await initializeFederatedProviderClients(selectionFor(selected), async () => remote(selected));
    expect(providerClients.get(cursor)).toEqual({
      ...harness.original.get(cursor),
      preparations: [
        { pluginId: selected.pluginId, label: option.label, environmentFields: [field] },
      ],
    });
    expect(providerClients.get(ProviderDriverKind.make("codex"))?.preparations).toBeUndefined();
    expect(getProviderPluginClients()).toMatchObject([{ available: true, driverKinds: [] }]);

    const load = vi.fn();
    await initializeFederatedProviderClients(selectionFor(selected, false), load);
    expect(load).not.toHaveBeenCalled();
    expect(providerClients.definitions).toEqual(harness.original.definitions);
    expect(getProviderPluginClients()[0]?.available).toBe(false);
  });

  it.each([
    ["missing export", []],
    ["blank label", [{ ...option, label: " " }]],
    ["undeclared local ID", [{ ...option, localId: "other" }]],
    ["overridden drivers", [{ ...option, driverKinds: ["codex"] }]],
    ["undeclared field", [{ ...option, environmentFields: [{ ...field, name: "UNKNOWN" }] }]],
    [
      "reserved field",
      [{ ...option, environmentFields: [{ ...field, name: PROVIDER_PREPARATION_ENV }] }],
    ],
    ["sensitive field", [{ ...option, environmentFields: [{ ...field, sensitive: true }] }]],
    [
      "implicit sensitivity",
      [{ ...option, environmentFields: [{ name: field.name, label: field.label }] }],
    ],
  ] as const)("isolates an invalid preparation with %s", async (_name, options) => {
    using harness = setup();
    await initializeFederatedProviderClients(selectionFor(selected), async () =>
      remote(selected, options),
    );
    expect(providerClients.definitions).toEqual(harness.original.definitions);
    expect(getProviderPluginClients()[0]?.available).toBe(false);
  });

  it("rejects preparations in format 1 before loading the artifact", async () => {
    using _harness = setup();
    const load = vi.fn();
    await expect(
      initializeFederatedProviderClients(selectionFor({ ...selected, format: 1 }), load),
    ).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
  });

  it("does not let a preparation replace a driver's field, even with another casing", async () => {
    using harness = setup();
    const name = "cursor_api_key";
    const plugin: ProviderPluginRelease = {
      ...selected,
      preparations: [{ ...declaration, environmentNames: [name] }],
    };
    await initializeFederatedProviderClients(selectionFor(plugin), async () =>
      remote(plugin, [{ ...option, environmentFields: [{ ...field, name }] }]),
    );
    expect(providerClients.get(cursor)).toEqual(harness.original.get(cursor));
    expect(getProviderPluginClients()[0]?.available).toBe(false);
  });

  it("keeps the first owner of a field shared by two preparations", async () => {
    using _harness = setup();
    const plugins = [selected, { ...selected, pluginId: "test/second" }].map((release) => ({
      enabled: true,
      release,
    }));
    await initializeFederatedProviderClients({ format: 1, plugins }, async (plugin) =>
      remote(plugin),
    );
    expect(providerClients.get(cursor)?.preparations?.map(({ pluginId }) => pluginId)).toEqual([
      selected.pluginId,
    ]);
    expect(getProviderPluginClients().map(({ available }) => available)).toEqual([true, false]);
  });
});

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

it("loads installed providers on a LAN only from the client's own verified web subtree", () => {
  const origin = "http://192.168.1.20:3773";
  const root = `/federation/installed/${"a".repeat(64)}`;
  const entry = `${root}/web/mf-manifest.json`;
  expect(providerBrowserEntry(entry, `${origin}/settings`)).toBe(origin + entry);
  expect(isInstalledProviderEntry(`https://other.example${entry}`)).toBe(false);
  expect(isInstalledProviderEntry(`${root}/web/../node/mf-manifest.json`)).toBe(false);
  expect(isInstalledProviderEntry(`${root}/web/%2e%2e/node/mf-manifest.json`)).toBe(false);
});

describe("serving-origin provider selection", () => {
  const live = "https://cdn.example.test/release-1/web/mf-manifest.json";
  const browserRelease = ({ artifacts, ...rest }: ProviderPluginRelease, entry: string) => ({
    ...rest,
    artifacts: { web: { ...artifacts.web, entry } },
  });
  const remoteSelection = (entry: string) => ({
    format: 2,
    plugins: [{ enabled: true, release: browserRelease(release, entry) }],
  });

  it("loads an operator-selected live web target from the tagged payload", async () => {
    using _harness = setup();
    const load = vi.fn(async () => moduleFor(release));
    await initializeInstalledProviderClients(remoteSelection(live), load);
    expect(load).toHaveBeenCalledWith(browserRelease(release, live), 0);
    expect(providerClients.get(fixtureDriver)?.label).toBe(client.label);
    expect(getProviderPluginClients()[0]?.available).toBe(true);
  });

  it.each([
    [
      "the legacy payload",
      selectionFor({
        ...release,
        artifacts: { ...release.artifacts, web: { ...release.artifacts.web, entry: live } },
      }),
    ],
    ["plain HTTP off loopback", remoteSelection("http://192.168.1.20:3111/mf-manifest.json")],
    ["credentials", remoteSelection("https://user:secret@cdn.example.test/mf-manifest.json")],
    ["a fragment", remoteSelection(`${live}#chunk`)],
    ["a wildcard host", remoteSelection("https://*.example.test/mf-manifest.json")],
    ["an unnormalized URL", remoteSelection("HTTPS://cdn.example.test/a/../mf-manifest.json")],
    ["a relative page path", remoteSelection("/plugins/release-1/web/mf-manifest.json")],
  ])("loads no remote script from %s", async (_name, selection) => {
    using harness = setup();
    const load = vi.fn(async () => moduleFor(release));
    await initializeInstalledProviderClients(selection, load);
    expect(load).not.toHaveBeenCalled();
    expect(providerClients.definitions).toEqual(harness.original.definitions);
    expect(getProviderPluginClients()[0]?.available).toBe(false);
  });

  it("rejects a tagged payload that carries a Node artifact", async () => {
    using _harness = setup();
    const load = vi.fn();
    await expect(
      initializeInstalledProviderClients(
        {
          format: 2,
          plugins: [
            {
              enabled: true,
              release: {
                ...release,
                artifacts: { ...release.artifacts, web: { ...release.artifacts.web, entry: live } },
              },
            },
          ],
        },
        load,
      ),
    ).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
  });
});
