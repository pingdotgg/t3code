import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { expect, it } from "vite-plus/test";

import type { ScopedSettingsTarget } from "./scopedSettings";
import { targetsLackingModel } from "./useScopedModelAvailability";

const providers = new Map<EnvironmentId, readonly ServerProvider[]>();
const providersFor = (environmentId: EnvironmentId) => providers.get(environmentId);

function codex(instanceId: string, workspaceId: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "me@example.test", workspaceId },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "gpt-6-luna", name: "Luna", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  };
}

function target(label: string, provider: ServerProvider): ScopedSettingsTarget {
  const environmentId = EnvironmentId.make(label);
  providers.set(environmentId, [provider]);
  return {
    environmentId,
    label,
    projectId: null,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [provider.instanceId]: { driver: provider.driver, enabled: true } },
    },
    sources: resolveProjectSettings(DEFAULT_SERVER_SETTINGS, null).sources,
  };
}

const laptop = target("Laptop", codex("codex_laptop", "work"));
const patch = {
  defaultModelSelection: {
    instanceId: ProviderInstanceId.make("codex_laptop"),
    model: "gpt-6-luna",
  },
  textGenerationModelSelection: {
    instanceId: ProviderInstanceId.make("codex_laptop"),
    model: "gpt-6-luna",
  },
};

// regression: #30270 the picker called a shared account's model unavailable on the other machine
it("offers a model on a machine that has the same account under its own ID", () => {
  const server = target("Server", codex("codex_server", "work"));
  expect(targetsLackingModel([laptop, server], laptop, patch, providersFor)).toEqual([]);
});

it("still reports a machine signed in to another workspace", () => {
  const server = target("Server", codex("codex_server", "personal"));
  expect(targetsLackingModel([laptop, server], laptop, patch, providersFor)).toEqual([
    server,
    server,
  ]);
});
