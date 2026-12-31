import type { ModelSettingTarget } from "@t3tools/client-runtime/settings-models";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultModelSelectionsAreMixed,
  getCustomModelOptionsByInstance,
} from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  nameUnavailableModels,
  resolveDefaultModelSettingsPresentation,
} from "./ProjectDefaultsSettings.logic";

const claudeId = ProviderInstanceId.make("claudeAgent");
const high = [{ id: "effort", value: "high" }];
const savedClaude = createModelSelection(claudeId, "claude-opus-4-8", high);
function provider(input: {
  instanceId: string;
  driver: string;
  enabled?: boolean;
  availability?: ServerProvider["availability"];
  models: ReadonlyArray<string>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((slug, index) => ({
      slug,
      name: slug,
      isCustom: false,
      ...(index === 0 ? { isDefault: true } : {}),
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

const claudeAndCodex = [
  provider({ instanceId: "codex", driver: "codex", models: ["gpt-5.6"] }),
  provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: ["claude-opus-4-8"] }),
];

function present(
  providers: ReadonlyArray<ServerProvider>,
  overrides: Partial<UnifiedSettings> = {},
  targets: ReadonlyArray<ModelSettingTarget> = [],
) {
  const settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    defaultModelSelection: savedClaude,
    ...overrides,
  };
  return resolveDefaultModelSettingsPresentation({
    entries: providerInstanceEntriesFor(providers, settings, null),
    providers,
    settings,
    projectId: null,
    targets,
  });
}

const claudeOff: Partial<UnifiedSettings> = {
  providerInstances: {
    [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: false },
  },
};

describe("resolveDefaultModelSettingsPresentation", () => {
  it("keeps the saved model and explains why when its provider cannot run", () => {
    const withoutClaude = claudeAndCodex.filter((entry) => entry.instanceId !== claudeId);
    const claudeUnavailable = claudeAndCodex.map((entry) =>
      entry.instanceId === claudeId ? { ...entry, availability: "unavailable" as const } : entry,
    );
    // Settings turn Claude off before the server snapshot reflects it.
    expect(present(claudeAndCodex, claudeOff)).toMatchObject({
      selection: savedClaude,
      providerNote: "Claude is turned off.",
    });
    expect(present(claudeUnavailable)).toMatchObject({
      selection: savedClaude,
      providerNote: "Claude is unavailable.",
    });
    expect(present(withoutClaude)).toMatchObject({
      selection: savedClaude,
      providerNote: "This provider is not available on this environment.",
    });
  });

  it("notes every environment when they all fall back to the same model", () => {
    const [codex, claude] = claudeAndCodex;
    const on = (label: string, providers: ReadonlyArray<ServerProvider>) => ({
      environmentId: EnvironmentId.make(label),
      label,
      projectId: null,
      settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: savedClaude },
      providers,
    });
    const targets = [
      on("Studio", [codex!]),
      on("Laptop", [codex!, { ...claude!, availability: "unavailable" }]),
    ];

    expect(defaultModelSelectionsAreMixed(DEFAULT_CLIENT_SETTINGS, targets)).toBe(false);
    expect(present([codex!], {}, targets).note).toBe(
      "Studio: This provider is not available on this environment. · Laptop: Claude is unavailable.",
    );
  });
});

it("names a saved model that only another environment still lists", () => {
  const openCode = (models: ReadonlyArray<string>) =>
    provider({ instanceId: "opencode", driver: "opencode", models });
  const slug = "openrouter/kimi-k3";
  const shown = openCode(["openrouter/other"]);
  const listed = openCode([slug]);
  const other = {
    ...listed,
    models: listed.models.map((model) => ({ ...model, name: "Kimi K3" })),
  };
  const options = getCustomModelOptionsByInstance(
    DEFAULT_UNIFIED_SETTINGS,
    [shown],
    shown.instanceId,
    slug,
  );

  expect(
    nameUnavailableModels(options, [{ providers: [shown] }, { providers: [other] }]).get(
      shown.instanceId,
    ),
  ).toContainEqual({ slug, name: "Kimi K3", isCustom: false, isUnavailable: true });
});
