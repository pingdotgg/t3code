import type { ModelSettingTarget } from "@t3tools/client-runtime/settings-models";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  nameUnlistedModel,
  retainedModelWhileProviderLocked,
} from "../chat/ProviderModelPicker.logic";
import {
  resolveDefaultModelSettingsPresentation,
  unlistedModelName,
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

  it("notes every selected environment that cannot run the saved model", () => {
    const [codex, claude] = claudeAndCodex;
    const on = (label: string, providers: ReadonlyArray<ServerProvider>) => ({
      environmentId: EnvironmentId.make(label),
      label,
      projectId: null,
      settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: savedClaude },
      providers,
    });
    const laptop = on("Laptop", [codex!, claude!]);

    expect(present(claudeAndCodex, {}, [laptop, on("Studio", [codex!])]).note).toBe(
      "Studio: This provider is not available on this environment.",
    );
    expect(
      present([codex!], {}, [
        on("Studio", [codex!]),
        on("Mini", [codex!, { ...claude!, availability: "unavailable" }]),
      ]).note,
    ).toBe(
      "Studio: This provider is not available on this environment. · Mini: Claude is unavailable.",
    );
  });
});

describe("unlistedModelName", () => {
  const slug = "gateway/team-v2";
  const selection = { instanceId: claudeId, model: slug };
  const claude = (models: ReadonlyArray<string>) =>
    provider({ instanceId: "claudeAgent", driver: "claudeAgent", models });
  const listed = claude([slug]);
  const elsewhere = [
    { ...listed, models: listed.models.map((model) => ({ ...model, name: "Team V2" })) },
  ];

  it("names a model that only another environment lists while its provider is off here", () => {
    const shown = [claude(["claude-opus-4-8"])];
    const [entry] = providerInstanceEntriesFor(
      shown,
      { ...DEFAULT_UNIFIED_SETTINGS, ...claudeOff },
      null,
    );
    const name = unlistedModelName(
      shown,
      [{ providers: shown }, { providers: elsewhere }],
      selection,
    );

    expect(name).toBe("Team V2");
    expect(nameUnlistedModel(retainedModelWhileProviderLocked(entry!, slug), slug, name)).toEqual({
      slug,
      name: "Team V2",
    });
    // Without the provider here, the picker has no model at all to rename.
    expect(nameUnlistedModel(undefined, slug, name)).toEqual({ slug, name: "Team V2" });
  });

  it("leaves a model the shown environment lists to that environment", () => {
    expect(unlistedModelName([listed], [{ providers: elsewhere }], selection)).toBeUndefined();
  });
});
