import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  buildModelOptions,
  buildProviderUpdateNotices,
  groupByProvider,
  resolveModelPickerRail,
} from "./modelOptions.ts";

const makeConfig = (hiddenModels: ReadonlyArray<string>) =>
  ({
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: ["a", "b", "c"].map((slug) => ({ slug, name: slug, isCustom: false })),
      },
    ],
    settings: {
      providerInstances: {},
      projectSettingsOverrides: {},
      providerModelPreferences: { codex: { hiddenModels, modelOrder: [] } },
    },
  }) as unknown as ServerConfig;

const select = (model: string) => ({ instanceId: "codex", model }) as ModelSelection;
const keys = (options: ReturnType<typeof buildModelOptions>) => options.map((o) => o.key);

describe("buildModelOptions", () => {
  it("reuses one list across visible selections", () => {
    const config = makeConfig(["c"]);
    const first = buildModelOptions(config, select("a"), null);
    expect(buildModelOptions(config, select("b"), null)).toBe(first);
    expect(keys(first)).toEqual(["codex:a", "codex:b"]);
  });

  it("keeps a selected hidden model listed", () => {
    const config = makeConfig(["c"]);
    buildModelOptions(config, select("a"), null);
    expect(keys(buildModelOptions(config, select("c"), null))).toEqual([
      "codex:a",
      "codex:b",
      "codex:c",
    ]);
    expect(keys(buildModelOptions(config, select("b"), null))).toEqual(["codex:a", "codex:b"]);
  });

  it("preserves official ACP provider icon URLs on options and groups", () => {
    const iconUrl = "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg";
    const config = {
      providers: [
        {
          instanceId: "acpRegistry_devin",
          driver: "acpRegistry",
          displayName: "Devin",
          iconUrl,
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [{ slug: "swe-2-flash", name: "SWE-2 Flash", isCustom: false }],
        },
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [{ slug: "gpt", name: "GPT", isCustom: false }],
        },
      ],
      settings: {
        providerInstances: {
          acpRegistry_devin: { enabled: true, driver: "acpRegistry" },
        },
        projectSettingsOverrides: {},
        providerModelPreferences: {},
      },
    } as unknown as ServerConfig;

    const options = buildModelOptions(config, null, null);
    expect(options.map((o) => [o.providerKey, o.providerIconUrl])).toEqual([
      ["acpRegistry_devin", iconUrl],
      ["codex", null],
    ]);

    const groups = groupByProvider(options);
    expect(groups.map((g) => [g.providerKey, g.providerIconUrl])).toEqual([
      ["acpRegistry_devin", iconUrl],
      ["codex", null],
    ]);
  });

  it("shows CLI update notices when saved favorites only match gated or excluded models", () => {
    const config = {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [],
          updateRequiredModels: [
            { slug: "gpt-6", name: "GPT-6", minVersion: "1.2.0" },
            { slug: "gpt-6-mini", name: "GPT-6 Mini", minVersion: "1.2.0" },
          ],
        },
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false }],
        },
        {
          instanceId: "cursor",
          driver: "cursor",
          displayName: "Cursor",
          enabled: true,
          installed: false,
          auth: { status: "authenticated" },
          models: [],
          updateRequiredModels: [{ slug: "cursor-next", name: "Cursor Next", minVersion: "2.0.0" }],
        },
      ],
      settings: {
        providerInstances: {},
        projectSettingsOverrides: {},
        providerModelPreferences: {},
      },
    } as unknown as ServerConfig;

    const options = buildModelOptions(config, null, null);
    const groups = groupByProvider(options, config, null);
    expect(groups.map((g) => g.providerKey)).toEqual(["codex", "claudeAgent"]);

    // With no selection or favorites, skip a leading update-only provider for one with models.
    expect(
      resolveModelPickerRail({
        railChoice: null,
        config,
        projectId: null,
        groups,
        options,
        favoriteKeys: new Set(),
        current: null,
        selection: null,
      }),
    ).toBe("claudeAgent");

    // When no provider has selectable models, still fall back to the update-only provider.
    expect(
      resolveModelPickerRail({
        railChoice: null,
        config,
        projectId: null,
        groups: groups.slice(0, 1),
        options: [],
        favoriteKeys: new Set(),
        current: null,
        selection: null,
      }),
    ).toBe("codex");

    // Favorited gated model opens on Favorites and shows its update notice.
    const gatedFavoriteKeys = new Set(["codex:gpt-6"]);
    const favoritedGatedRail = resolveModelPickerRail({
      railChoice: null,
      config,
      projectId: null,
      groups,
      options,
      favoriteKeys: gatedFavoriteKeys,
      current: null,
      selection: null,
    });
    expect(favoritedGatedRail).toBe("favorites");
    expect(
      buildProviderUpdateNotices({
        config,
        projectId: null,
        rail: favoritedGatedRail,
        query: "",
        favoriteKeys: gatedFavoriteKeys,
      }),
    ).toEqual([
      {
        instanceId: "codex",
        text: "Update the Codex CLI to v1.2.0 or newer to use GPT-6.",
      },
    ]);

    // Favorites that only match uninstalled providers fall back off the empty Favorites rail.
    const excludedFavoriteKeys = new Set(["cursor:cursor-next"]);
    expect(
      resolveModelPickerRail({
        railChoice: null,
        config,
        projectId: null,
        groups,
        options,
        favoriteKeys: excludedFavoriteKeys,
        current: null,
        selection: null,
      }),
    ).toBe("claudeAgent");
    expect(
      buildProviderUpdateNotices({
        config,
        projectId: null,
        rail: "favorites",
        query: "",
        favoriteKeys: excludedFavoriteKeys,
      }),
    ).toEqual([]);

    // Opening with a gated selection (and no usable favorites) selects that provider's rail.
    const selectedGatedRail = resolveModelPickerRail({
      railChoice: null,
      config,
      projectId: null,
      groups,
      options,
      favoriteKeys: excludedFavoriteKeys,
      current: null,
      selection: { instanceId: "codex", model: "gpt-6" } as ModelSelection,
    });
    expect(selectedGatedRail).toBe("codex");
    expect(
      buildProviderUpdateNotices({
        config,
        projectId: null,
        rail: selectedGatedRail,
        query: "",
        favoriteKeys: excludedFavoriteKeys,
      }),
    ).toEqual([
      {
        instanceId: "codex",
        text: "Update the Codex CLI to v1.2.0 or newer to use GPT-6 and GPT-6 Mini.",
      },
    ]);
  });
});
