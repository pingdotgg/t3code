import type { ModelSelection, ProjectId, ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildModelOptions,
  groupByProvider,
  isModelSelectionUnavailable,
  modelSelectionStartFailure,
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

describe("isModelSelectionUnavailable", () => {
  const reason = "Driver 'codex' failed to create instance: shadow home conflict.";
  const configWith = (projectSettingsOverrides: object) =>
    ({
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          availability: "unavailable",
          unavailableReason: reason,
          models: [],
        },
      ],
      settings: { providerInstances: {}, projectSettingsOverrides },
    }) as unknown as ServerConfig;
  const projectId = "project-1" as ProjectId;

  it("flags a thread's saved model whose provider is on but failed to start", () => {
    const config = configWith({});
    expect(isModelSelectionUnavailable(config, select("a"), projectId)).toBe(true);
    expect(modelSelectionStartFailure(config, select("a"), projectId)?.unavailableReason).toBe(
      reason,
    );
  });

  it("reports a provider turned off for the project as off, not as a start failure", () => {
    const config = configWith({
      [projectId]: { providerInstances: { codex: { enabled: false } } },
    });
    expect(isModelSelectionUnavailable(config, select("a"), projectId)).toBe(true);
    expect(modelSelectionStartFailure(config, select("a"), projectId)).toBeUndefined();
  });
});
