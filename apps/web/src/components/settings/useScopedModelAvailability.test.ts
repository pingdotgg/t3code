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

function codex(instanceId: string, workspaceId: string | null): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth:
      workspaceId === null
        ? { status: "authenticated", type: "apiKey" }
        : { status: "authenticated", email: "me@example.test", workspaceId },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "gpt-6-luna", name: "Luna", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  };
}

function target(label: string, ...instances: ServerProvider[]): ScopedSettingsTarget {
  const environmentId = EnvironmentId.make(label);
  providers.set(environmentId, instances);
  return {
    environmentId,
    label,
    projectId: null,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        instances.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
      ),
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

it("does not offer the same ID where it is another account or an API key", () => {
  const work = target("Work laptop", codex("codex", "work"));
  const model = {
    defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" },
  };
  const shared = target("Server", codex("codex", "personal"), codex("codex_work", "work"));
  expect(targetsLackingModel([work, shared], work, model, providersFor)).toEqual([]);
  const other = target("Server", codex("codex", "personal"));
  expect(targetsLackingModel([work, other], work, model, providersFor)).toEqual([other]);
  const keyed = target("Server", codex("codex", null));
  expect(targetsLackingModel([work, keyed], work, model, providersFor)).toEqual([keyed]);
});

it("does not offer an API key's model where the same ID is a subscription", () => {
  const keyed = target("Keyed laptop", codex("codex", null));
  const subscribed = target("Server", codex("codex", "work"));
  const model = {
    defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" },
  };
  expect(targetsLackingModel([keyed, subscribed], keyed, model, providersFor)).toEqual([
    subscribed,
  ]);
});
