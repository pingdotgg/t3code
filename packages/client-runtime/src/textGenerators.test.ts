import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "vite-plus/test";

import { nextTextGeneratorId, textGeneratorLock } from "./textGenerators.ts";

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

describe("textGeneratorLock", () => {
  it("offers the form only to a connection that can also list models, which saving does first", () => {
    const lock = textGeneratorLock({
      environmentId: EnvironmentId.make("environment"),
      label: "Environment",
      machine: "server",
      online: true,
      config: null,
      providers: [],
      canManage: true,
      canWriteSettings: false,
    });
    const canListModels = clientRpcRequiredScopes(
      WS_METHODS.serverListTextGeneratorModels,
      undefined,
    ).every((scope) => scope === AuthProvidersManageScope);

    expect(lock === null).toBe(canListModels);
  });
});
