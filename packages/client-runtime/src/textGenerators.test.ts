import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type TextGeneratorConfig } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { followMatrixRow, matrixPage } from "./environmentMatrix.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import { buildTextGeneratorRows, nextTextGeneratorId } from "./textGenerators.ts";

const envWithGenerators = (
  id: string,
  textGenerators: Readonly<Record<string, TextGeneratorConfig>>,
): ProvidersEnvironment =>
  ({
    environmentId: EnvironmentId.make(id),
    label: id,
    machine: "laptop",
    online: true,
    canManage: true,
    canWriteSettings: true,
    providers: [],
    config: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        textGenerators,
      },
    },
  }) as unknown as ProvidersEnvironment;

const localGenerator = (label: string, enabled = true): TextGeneratorConfig => ({
  kind: "openaiCompatible",
  baseUrl: "http://127.0.0.1:8080/v1",
  label,
  apiKey: "",
  enabled,
});

describe("nextTextGeneratorId", () => {
  it("skips ids that would make a selection name another target", () => {
    const settings = {
      providerInstances: {
        [ProviderInstanceId.make("openai")]: { driver: ProviderDriverKind.make("codex") },
      },
      textGenerators: {
        [ProviderInstanceId.make("openai-2")]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://api.openai.com/v1",
          apiKey: "",
          enabled: true,
        },
      },
    };
    const providers = [{ instanceId: ProviderInstanceId.make("openai-3") }];

    expect(nextTextGeneratorId("openai", settings, providers)).toBe("openai-4");
    // A driver's default instance id is taken even before it has a snapshot or config.
    expect(nextTextGeneratorId("cursor", settings, [])).toBe("cursor-2");
    expect(nextTextGeneratorId("openrouter", settings, providers)).toBe("openrouter");
  });
});

describe("followMatrixRow with text generators", () => {
  it("keeps following the remembered cell when a sibling inherits the old key", () => {
    const initial = buildTextGeneratorRows([
      envWithGenerators("env-1", {
        local: localGenerator("Local"),
        "local-2": localGenerator("Local"),
      }),
    ]);
    const opened = followMatrixRow(initial, matrixPage(initial[0]!.key));
    expect(opened.row?.cells[0]?.id).toBe("local");
    expect(opened.page.place).toBe("env-1:local");
    expect(followMatrixRow(initial, opened.page).page).toBe(opened.page);

    // Renaming the first copy frees its :1 key, which the second identical copy immediately takes.
    const renamed = buildTextGeneratorRows([
      envWithGenerators("env-1", {
        local: localGenerator("Renamed"),
        "local-2": localGenerator("Local"),
      }),
    ]);
    const siblingWithOldKey = renamed.find((row) => row.key === opened.page.key);
    expect(siblingWithOldKey?.cells[0]?.id).toBe("local-2");

    const followed = followMatrixRow(renamed, opened.page);
    expect(followed.row?.cells[0]?.id).toBe("local");
    expect(followed.page.name).toBe("Renamed");
    expect(followed.page.place).toBe("env-1:local");
  });

  it("falls back to the key when the remembered cell is temporarily absent", () => {
    const initial = buildTextGeneratorRows([
      envWithGenerators("env-1", { local: localGenerator("Local") }),
      envWithGenerators("env-2", { local: localGenerator("Local") }),
    ]);
    const opened = followMatrixRow(initial, matrixPage(initial[0]!.key));
    expect(opened.page.place).toBe("env-1:local");

    const env1Offline = buildTextGeneratorRows([
      envWithGenerators("env-2", { local: localGenerator("Local") }),
    ]);
    const followed = followMatrixRow(env1Offline, opened.page);
    expect(followed.row?.cells[0]?.environment.environmentId).toBe("env-2");
    expect(followed.page.place).toBe("env-2:local");
  });
});
