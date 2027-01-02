import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  buildModelOptions,
  groupByProvider,
  optionDescriptors,
  shownOptionValue,
  type ModelOption,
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
});

// regression: #71137 an untouched thread showed the values another thread's session published
describe("the options a thread's picker shows", () => {
  const levels = ["low", "high"].map((id) => ({ id, label: id }));
  // The shared catalog as thread B's session left it.
  const model = {
    capabilities: {
      optionDescriptors: [
        { id: "autonomy", label: "Autonomy", type: "select", options: levels, currentValue: "low" },
        { id: "effort", label: "Effort", type: "select", options: levels, currentValue: "low" },
        { id: "search", label: "Search", type: "boolean", currentValue: true },
      ],
    },
  } as unknown as ModelOption;
  const reportOfA = {
    ...select("a"),
    options: [
      { id: "autonomy", value: "high" },
      { id: "effort", value: "low" },
      { id: "search", value: false },
    ],
  } as ModelSelection;
  const shown = (selection: ModelSelection, reported: ModelSelection | null) =>
    Object.fromEntries(
      optionDescriptors(model, selection, reported).map((descriptor) => [
        descriptor.id,
        shownOptionValue(descriptor, selection, reported),
      ]),
    );

  it("shows what the thread's own session runs for options it never set", () => {
    expect(shown(select("a"), reportOfA)).toEqual({
      autonomy: "high",
      effort: "low",
      search: false,
    });
  });

  it("keeps the thread's own pick, and the catalog where its session reports nothing", () => {
    const picked = {
      ...select("a"),
      options: [{ id: "autonomy", value: "low" }],
    } as ModelSelection;
    expect(shown(picked, reportOfA).autonomy).toBe("low");
    expect(shown(select("a"), null)).toEqual({ autonomy: "low", effort: "low", search: true });
    // A report for another model says nothing about this one.
    expect(shown(select("b"), reportOfA).autonomy).toBe("low");
  });
});
