import { ProviderDriverKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  BUILT_IN_PROVIDER_PLUGIN_ID,
  PROVIDER_PLUGIN_API_VERSION,
  decodeProviderPluginSelection,
  planProviderOwnership,
  resolveRemoteProviderRelease,
  validateProviderPluginIdentity,
  validateProviderReleaseCompatibility,
  validateRemoteProviderUrl,
  type ProviderOwnership,
  type ProviderPluginRelease,
  type ProviderPluginSelection,
} from "./release.ts";

const fixtureDriver = ProviderDriverKind.make("fixtureProvider");
const grokDriver = ProviderDriverKind.make("grok");
const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");

const release = (overrides: Partial<ProviderPluginRelease> = {}): ProviderPluginRelease => ({
  format: 1,
  pluginId: "example/provider",
  releaseId: "fixture-v1",
  hostApiVersion: PROVIDER_PLUGIN_API_VERSION,
  effectVersion: "4.1.6",
  providers: [{ localId: "fixture", driverKind: fixtureDriver, driverOrder: 20 }],
  artifacts: {
    node: { entry: "http://127.0.0.1:3101/mf-manifest.json", expose: "./provider" },
    web: { entry: "/federation/fixture/mf-manifest.json", expose: "./provider" },
  },
  ...overrides,
});

const selection = (releases: ReadonlyArray<ProviderPluginRelease>): ProviderPluginSelection => ({
  format: 1,
  plugins: releases.map((selected) => ({ enabled: true, release: selected })),
});

describe("provider release selection", () => {
  it("loads an opt-in proxy preparation with presets without claiming either driver", () => {
    const preparation = {
      localId: "route",
      version: "1",
      order: 100,
      optIn: true,
      presets: true,
      driverKinds: [codexDriver, claudeDriver],
      configFields: ["setupMode", "launchArgs", "customModels"],
      environmentNames: [
        "T3_CLI_PROXY_API_KEY",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "OPENAI_BASE_URL",
        "ACCESS_TOKEN",
        "T3CODE_CODEX_LAUNCH_ARGS",
        "T3CODE_CLAUDE_PIN_ROUTE",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_CUSTOM_HEADERS",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
      ],
    };
    const decoded = decodeProviderPluginSelection({
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            ...release(),
            format: 2,
            providers: [],
            preparations: [preparation],
          },
        },
      ],
    });
    expect(decoded.plugins[0]?.release).toMatchObject({
      providers: [],
      preparations: [preparation],
    });
    expect(planProviderOwnership(decoded, [], [codexDriver, claudeDriver])).toEqual(
      [codexDriver, claudeDriver].map((driverKind) => ({
        pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
        localId: driverKind,
        driverKind,
      })),
    );
  });

  it("decodes a new provider and retains disabled release reservations", () => {
    const input = {
      format: 1,
      plugins: [{ enabled: false, release: release() }],
    };
    expect(planProviderOwnership(decodeProviderPluginSelection(input), [], [grokDriver])).toEqual([
      { pluginId: BUILT_IN_PROVIDER_PLUGIN_ID, localId: "grok", driverKind: grokDriver },
      { pluginId: "example/provider", localId: "fixture", driverKind: fixtureDriver },
    ]);
  });

  it.each([
    { ...release(), format: 3 },
    { ...release(), pluginId: " example/provider" },
    { ...release(), pluginId: "../provider" },
    { ...release(), releaseId: "" },
    { ...release(), providers: [] },
    {
      ...release(),
      providers: [{ localId: "fixture", driverKind: "example/provider", driverOrder: 1 }],
    },
    {
      ...release(),
      providers: [{ localId: "fixture", driverKind: "fixtureProvider", driverOrder: Infinity }],
    },
    { ...release(), artifacts: { node: release().artifacts.node } },
  ])("rejects malformed release metadata before loading", (invalidRelease) => {
    expect(() =>
      decodeProviderPluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: invalidRelease }],
      }),
    ).toThrow(Schema.SchemaError);
  });

  it("requires exact provider API and Effect compatibility", () => {
    const host = { hostApiVersion: PROVIDER_PLUGIN_API_VERSION, effectVersion: "4.1.6" };
    expect(() => validateProviderReleaseCompatibility(release(), host)).not.toThrow();
    for (const hostApiVersion of ["0.0.0", "2", "^1"]) {
      expect(() => validateProviderReleaseCompatibility(release({ hostApiVersion }), host)).toThrow(
        Error,
      );
    }
    for (const effectVersion of ["4.1.5", "4.2.0", "^4.1.6"]) {
      expect(() => validateProviderReleaseCompatibility(release({ effectVersion }), host)).toThrow(
        Error,
      );
    }
  });
});

describe("remote provider releases", () => {
  const source = "https://publisher.example/releases/v1/provider.json";

  it("resolves relative entries and preserves independent artifact origins", () => {
    const descriptor = release({
      format: 2,
      artifacts: {
        node: { entry: "./node/mf-manifest.json", expose: "./provider" },
        web: { entry: "https://WEB.example:443/v1/mf-manifest.json", expose: "./provider" },
      },
    });

    expect(resolveRemoteProviderRelease(descriptor, source)).toEqual({
      ...descriptor,
      artifacts: {
        node: {
          entry: "https://publisher.example/releases/v1/node/mf-manifest.json",
          expose: "./provider",
        },
        web: { entry: "https://web.example/v1/mf-manifest.json", expose: "./provider" },
      },
    });
    expect(
      resolveRemoteProviderRelease(
        {
          ...descriptor,
          artifacts: { ...descriptor.artifacts, node: { entry: "../node.json", expose: "./node" } },
        },
        "http://localhost:3101/releases/provider.json",
      ).artifacts.node.entry,
    ).toBe("http://localhost:3101/node.json");
  });

  it("rejects unknown descriptor fields and unsafe entries in either target", () => {
    const descriptor = release();
    expect(() =>
      resolveRemoteProviderRelease({ ...descriptor, permissions: [] }, source),
    ).toThrow();
    for (const target of ["node", "web"] as const) {
      for (const entry of [
        "http://cdn.example/manifest.json",
        "./manifest.json#",
        "//user@cdn.example/manifest.json",
      ]) {
        expect(() =>
          resolveRemoteProviderRelease(
            {
              ...descriptor,
              artifacts: {
                ...descriptor.artifacts,
                [target]: { ...descriptor.artifacts[target], entry },
              },
            },
            source,
          ),
        ).toThrow();
      }
    }
  });

  it.each([
    "./provider.json",
    "file:///provider.json",
    "https:publisher.example/provider.json",
    "https:///publisher.example/provider.json",
    "https://user:password@publisher.example/provider.json",
    "https://@publisher.example/provider.json",
    "https://*.publisher.example/provider.json",
    "https://publisher.example;script-src/provider.json",
    "https://publisher.example/provider.json#",
    "https://publisher.example\\provider.json",
    "http://localhost.publisher.example/provider.json",
  ])("rejects an unsafe source URL %s", (url) => {
    expect(() => validateRemoteProviderUrl(url)).toThrow();
  });
});

describe("provider ownership", () => {
  it("permits an explicitly selected built-in replacement and preserves its stored ID", () => {
    const replacement = release({
      pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
      providers: [{ localId: "grok", driverKind: grokDriver, driverOrder: 3, usageOrder: 2 }],
    });
    expect(planProviderOwnership(selection([replacement]), [], [grokDriver])).toEqual([
      { pluginId: BUILT_IN_PROVIDER_PLUGIN_ID, localId: "grok", driverKind: grokDriver },
    ]);
    const retained = {
      pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
      localId: "grok",
      driverKind: grokDriver,
      secretFields: ["replacementCredential"],
    };
    expect(planProviderOwnership(selection([replacement]), [retained], [grokDriver])).toEqual([
      retained,
    ]);
    expect(planProviderOwnership(selection([]), [retained], [grokDriver])).toEqual([retained]);
  });

  it("rejects claims to built-in IDs and spoofed built-in local identities", () => {
    expect(() =>
      planProviderOwnership(
        selection([
          release({ providers: [{ localId: "fixture", driverKind: grokDriver, driverOrder: 1 }] }),
        ]),
        [],
        [grokDriver],
      ),
    ).toThrow(Error);
    for (const invalid of [
      release({ pluginId: BUILT_IN_PROVIDER_PLUGIN_ID }),
      release({
        pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
        providers: [{ localId: "alias", driverKind: grokDriver, driverOrder: 1 }],
      }),
    ]) {
      expect(() => planProviderOwnership(selection([invalid]), [], [grokDriver])).toThrow(Error);
    }
  });

  it("rejects duplicate selected releases, local IDs and driver IDs", () => {
    expect(() =>
      planProviderOwnership(selection([release(), release({ releaseId: "fixture-v2" })]), [], []),
    ).toThrow(Error);
    for (const second of [
      { localId: "fixture", driverKind: ProviderDriverKind.make("anotherDriver"), driverOrder: 21 },
      { localId: "other", driverKind: fixtureDriver, driverOrder: 21 },
    ]) {
      expect(() =>
        planProviderOwnership(
          selection([
            release({
              providers: [
                { localId: "fixture", driverKind: fixtureDriver, driverOrder: 20 },
                second,
              ],
            }),
          ]),
          [],
          [],
        ),
      ).toThrow(Error);
    }
  });

  it("retains disabled and removed owners across restart and rejects account reassignment", () => {
    const disabled: ProviderPluginSelection = {
      format: 1,
      plugins: [{ enabled: false, release: release() }],
    };
    const retained = planProviderOwnership(disabled, [], [grokDriver]);
    const afterRemoval = planProviderOwnership(selection([]), retained, [grokDriver]);
    expect(afterRemoval).toEqual([
      { pluginId: "t3/builtin", localId: "grok", driverKind: "grok" },
      { pluginId: "example/provider", localId: "fixture", driverKind: "fixtureProvider" },
    ]);
    expect(planProviderOwnership(selection([release()]), afterRemoval, [grokDriver])).toEqual(
      retained,
    );
    expect(() =>
      planProviderOwnership(selection([release({ pluginId: "other/provider" })]), afterRemoval, [
        grokDriver,
      ]),
    ).toThrow(Error);
    expect(() =>
      planProviderOwnership(
        selection([
          release({
            providers: [
              {
                localId: "fixture",
                driverKind: ProviderDriverKind.make("differentDriver"),
                driverOrder: 20,
              },
            ],
          }),
        ]),
        afterRemoval,
        [grokDriver],
      ),
    ).toThrow(Error);
  });

  it("reserves disabled releases before any other plugin can claim their driver", () => {
    const conflicting: ProviderPluginSelection = {
      format: 1,
      plugins: [
        { enabled: false, release: release() },
        { enabled: true, release: release({ pluginId: "other/provider" }) },
      ],
    };
    expect(() => planProviderOwnership(conflicting, [], [])).toThrow(Error);
  });

  it("rejects a corrupt retained owner ledger and duplicate built-ins", () => {
    const owner: ProviderOwnership = {
      pluginId: "example/provider",
      localId: "fixture",
      driverKind: fixtureDriver,
    };
    expect(() => planProviderOwnership(selection([]), [owner, owner], [])).toThrow(Error);
    expect(() =>
      planProviderOwnership(selection([]), [owner, { ...owner, pluginId: "other/provider" }], []),
    ).toThrow(Error);
    expect(() => planProviderOwnership(selection([]), [], [grokDriver, grokDriver])).toThrow(Error);
  });
});

describe("provider module identity", () => {
  const nodeModule = () => ({
    providerPlugin: {
      pluginId: "example/provider",
      releaseId: "fixture-v1",
      hostApiVersion: PROVIDER_PLUGIN_API_VERSION,
      target: "node",
      providers: [
        { localId: "fixture", driverKind: fixtureDriver, driver: { driverKind: fixtureDriver } },
      ],
    },
  });

  it("accepts the selected release for each target", () => {
    const node = nodeModule();
    expect(() => validateProviderPluginIdentity(node, release(), "node")).not.toThrow();
    const web = {
      providerPlugin: {
        ...node.providerPlugin,
        target: "web",
        providers: [
          { localId: "fixture", driverKind: fixtureDriver, client: { driverKind: fixtureDriver } },
        ],
      },
    };
    expect(() => validateProviderPluginIdentity(web, release(), "web")).not.toThrow();
  });

  it("rejects another release, owner, API or target", () => {
    for (const changed of [
      { pluginId: "other/provider" },
      { releaseId: "fixture-v2" },
      { hostApiVersion: "2" },
      { target: "web" },
    ]) {
      const remote = { providerPlugin: { ...nodeModule().providerPlugin, ...changed } };
      expect(() => validateProviderPluginIdentity(remote, release(), "node")).toThrow(Error);
    }
  });

  it("rejects missing, extra and undeclared providers and a mismatched implementation", () => {
    for (const providers of [
      [],
      [{ localId: "undeclared", driverKind: fixtureDriver, driver: { driverKind: fixtureDriver } }],
      [{ localId: "fixture", driverKind: fixtureDriver, driver: { driverKind: grokDriver } }],
      [{ localId: "fixture", driverKind: fixtureDriver, client: { driverKind: fixtureDriver } }],
      [...nodeModule().providerPlugin.providers, ...nodeModule().providerPlugin.providers],
    ]) {
      const remote = { providerPlugin: { ...nodeModule().providerPlugin, providers } };
      expect(() => validateProviderPluginIdentity(remote, release(), "node")).toThrow();
    }
  });
});
