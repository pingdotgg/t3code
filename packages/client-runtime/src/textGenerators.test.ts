import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  nextTextGeneratorId,
  textGeneratorAdding,
  textGeneratorConnectionLock,
  textGeneratorLock,
} from "./textGenerators.ts";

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

describe("textGeneratorConnectionLock", () => {
  const environment = (canWriteSettings: boolean) =>
    ({ canManage: true, canWriteSettings, config: null }) as unknown as ProvidersEnvironment;

  it("locks adding and editing, which list models, for a session that only manages providers", () => {
    expect(textGeneratorConnectionLock(environment(true))).toBeNull();
    const lock = textGeneratorConnectionLock(environment(false));
    expect(lock).not.toBeNull();
    expect(textGeneratorAdding([environment(false)])).toEqual({ canAdd: false, lock });
    expect(textGeneratorAdding([environment(false), environment(true)]).canAdd).toBe(true);
    // Switching one off and removing it only save settings.
    expect(textGeneratorLock(environment(false))).toBeNull();
  });
});
