import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { targetsWithoutModel } from "./sourceControlWriting.ts";

const codex = ProviderInstanceId.make("codex");
const provider = (supportsTextGeneration?: boolean) =>
  ({
    instanceId: codex,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [
      {
        slug: "writer",
        aliases: ["latest"],
        name: "Writer",
        isCustom: false,
        capabilities: null,
        ...(supportsTextGeneration === undefined ? {} : { supportsTextGeneration }),
      },
    ],
  }) as unknown as ServerProvider;

const target = (label: string) => ({
  environment: { environmentId: EnvironmentId.make(label), label },
  projectId: null,
  settings: DEFAULT_SERVER_SETTINGS,
});

describe("targetsWithoutModel", () => {
  it.each(["sourceControlWriterModelSelection", "reviewGuideModelSelection"] as const)(
    "names the environments whose model can't write text for %s",
    (setting) => {
      const providers = new Map([
        ["Unsaid", provider()],
        ["Writes", provider(true)],
        ["Silent", provider(false)],
      ]);
      for (const model of ["writer", "latest"]) {
        const lacking = targetsWithoutModel(
          [...providers.keys()].map(target),
          (environmentId) => [providers.get(environmentId)!],
          setting,
          { instanceId: codex, model },
        );
        expect(lacking.map(({ environment }) => environment.label)).toEqual(["Silent"]);
      }
    },
  );
});
