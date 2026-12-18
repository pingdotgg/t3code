import { describe, expect, it } from "vite-plus/test";

import {
  decodeUiPluginSelection,
  validateUiPluginIdentity,
  validateUiReleaseCompatibility,
  type UiPluginRelease,
} from "./uiRelease.ts";

const release = (overrides: Partial<UiPluginRelease> = {}): UiPluginRelease => ({
  format: 1,
  pluginId: "example/layout",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
  ],
  artifacts: { web: { entry: "/plugins/layout/mf-manifest.json", expose: "./ui" } },
  ...overrides,
});

describe("UI release selection", () => {
  it("accepts a web-only release without a provider or Node artifact and selects one replacement", () => {
    const selection = {
      format: 1,
      plugins: [{ enabled: true, release: release() }],
      selectedReplacement: "example/layout/compact",
    };
    expect(decodeUiPluginSelection(selection)).toMatchObject({
      selectedReplacement: "example/layout/compact",
      plugins: [
        {
          enabled: true,
          release: {
            pluginId: "example/layout",
            contributions: [
              { localId: "compact", kind: "replacement", slots: ["controls", "toolbar"] },
            ],
            artifacts: { web: { entry: "/plugins/layout/mf-manifest.json", expose: "./ui" } },
          },
        },
      ],
    });
  });

  it.each([
    ["declared by no release", { selectedReplacement: "other/layout/compact" }],
    ["declared by a disabled plugin", { plugins: [{ enabled: false, release: release() }] }],
  ])("drops a replacement %s so the composer keeps its built-in layout", (_, overrides) => {
    const decoded = decodeUiPluginSelection({
      format: 1,
      plugins: [{ enabled: true, release: release() }],
      selectedReplacement: "example/layout/compact",
      ...overrides,
    });
    expect(decoded).not.toHaveProperty("selectedReplacement");
  });

  it.each([
    { contributions: [] },
    { pluginId: "../layout" },
    { contributions: [{ localId: "bad/id", kind: "toolbar", order: 0 }] },
    { contributions: [{ localId: "toolbar", kind: "toolbar", order: Infinity }] },
    { contributions: [{ localId: "compact", kind: "replacement", order: 0, slots: ["toolbar"] }] },
    {
      contributions: [
        { localId: "compact", kind: "replacement", order: 0, slots: ["toolbar", "toolbar"] },
      ],
    },
    {
      contributions: [
        { localId: "same", kind: "toolbar", order: 0 },
        { localId: "same", kind: "decorator", order: 1 },
      ],
    },
    { artifacts: { node: { entry: "/node.js", expose: "./ui" } } },
  ])("rejects malformed declarations before activation: %j", (overrides) => {
    expect(() =>
      decodeUiPluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: { ...release(), ...overrides } }],
      }),
    ).toThrow();
  });

  it("rejects duplicate releases and requires exact UI and React compatibility", () => {
    expect(() =>
      decodeUiPluginSelection({
        format: 1,
        plugins: [
          { enabled: false, release: release() },
          { enabled: true, release: release({ releaseId: "v2" }) },
        ],
      }),
    ).toThrow(Error);
    const host = { hostApiVersion: "1", reactVersion: "19.3.0" };
    expect(() => validateUiReleaseCompatibility(release(), host)).not.toThrow();
    expect(() => validateUiReleaseCompatibility(release({ hostApiVersion: "2" }), host)).toThrow(
      Error,
    );
    expect(() =>
      validateUiReleaseCompatibility(release({ reactVersion: "^19.3.0" }), host),
    ).toThrow(Error);
  });

  it("checks remote release identity and every declared implementation", () => {
    const uiPlugin = {
      pluginId: "example/layout",
      releaseId: "v1",
      hostApiVersion: "1",
      target: "web",
      contributions: [{ localId: "compact", kind: "replacement", Component: () => null }],
    };
    expect(validateUiPluginIdentity({ uiPlugin }, release())).toMatchObject({
      pluginId: "example/layout",
      releaseId: "v1",
      target: "web",
      contributions: [{ localId: "compact", kind: "replacement", Component: expect.any(Function) }],
    });
    expect(() =>
      validateUiPluginIdentity({ uiPlugin: { ...uiPlugin, releaseId: "v2" } }, release()),
    ).toThrow(Error);
    expect(() =>
      validateUiPluginIdentity({ uiPlugin: { ...uiPlugin, contributions: [] } }, release()),
    ).toThrow(Error);
    expect(() =>
      validateUiPluginIdentity(
        {
          uiPlugin: {
            ...uiPlugin,
            contributions: [{ localId: "compact", kind: "toolbar", Component: () => null }],
          },
        },
        release(),
      ),
    ).toThrow(Error);
    expect(() =>
      validateUiPluginIdentity(
        {
          uiPlugin: {
            ...uiPlugin,
            contributions: [{ localId: "compact", kind: "replacement", Component: {} }],
          },
        },
        release(),
      ),
    ).toThrow(Error);
  });
});
