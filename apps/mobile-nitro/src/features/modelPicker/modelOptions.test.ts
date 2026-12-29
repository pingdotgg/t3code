import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { buildModelOptions, groupByProvider, resolveModelPickerRail } from "./modelOptions.ts";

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
});

describe("resolveModelPickerRail", () => {
  it("skips the favorites rail when no saved favorite is in the picker options", () => {
    const config = {
      providers: [
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [{ slug: "sonnet", name: "Sonnet", isCustom: false }],
        },
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "a", name: "a", isCustom: false },
            { slug: "c", name: "c", isCustom: false },
          ],
        },
      ],
      settings: {
        providerInstances: {},
        projectSettingsOverrides: {},
        providerModelPreferences: { codex: { hiddenModels: ["c"], modelOrder: [] } },
      },
    } as unknown as ServerConfig;
    const options = buildModelOptions(config, select("a"), null);
    const groups = groupByProvider(options);
    const current = options.find((o) => o.key === "codex:a") ?? null;

    expect(
      resolveModelPickerRail(null, groups, current, new Set(["openrouter:x", "codex:c"])),
    ).toBe("codex");
    expect(resolveModelPickerRail(null, groups, null, new Set(["openrouter:x"]))).toBe(
      "claudeAgent",
    );
    expect(resolveModelPickerRail(null, groups, current, new Set(["codex:a"]))).toBe("favorites");
  });

  it("keeps a pinned rail choice while valid and falls back if a chosen provider disappears", () => {
    const options = buildModelOptions(makeConfig([]), select("a"), null);
    const groups = groupByProvider(options);
    const current = options[0] ?? null;

    expect(resolveModelPickerRail("favorites", groups, current, new Set())).toBe("favorites");
    expect(resolveModelPickerRail("codex", groups, current, new Set(["codex:a"]))).toBe("codex");
    expect(resolveModelPickerRail("removed", groups, current, new Set())).toBe("codex");
    expect(resolveModelPickerRail(null, [], null, new Set())).toBe("favorites");
  });
});
