import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { targetsWithoutModel } from "./sourceControlWriting.ts";

it("does not save a writing model that cannot generate text", () => {
  const instanceId = ProviderInstanceId.make("pi");
  const provider = {
    instanceId,
    driver: ProviderDriverKind.make("pi"),
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [
      { slug: "openai/normal", name: "Normal", isCustom: false, capabilities: null },
      {
        slug: "demo/extension-only",
        name: "Extension only",
        isCustom: false,
        capabilities: null,
        supportsTextGeneration: false,
      },
    ],
  } as unknown as ServerProvider;
  const target = {
    environment: { environmentId: EnvironmentId.make("laptop"), label: "Laptop" },
    projectId: null,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: { driver: provider.driver, enabled: true } },
    },
  };
  const lacking = (model: string) =>
    targetsWithoutModel([target], () => [provider], "sourceControlWriterModelSelection", {
      instanceId,
      model,
    });

  expect(lacking("openai/normal")).toEqual([]);
  expect(lacking("demo/extension-only")).toEqual([target]);
});
