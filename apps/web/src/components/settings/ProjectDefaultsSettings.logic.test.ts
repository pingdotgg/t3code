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

import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  nameUnlistedModel,
  retainedModelWhileProviderLocked,
} from "../chat/ProviderModelPicker.logic";
import {
  resolveDefaultModelSettingsPresentation,
  savedModelShown,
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
    clientSettings: DEFAULT_CLIENT_SETTINGS,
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

    const studio = on("Studio", [codex!]);
    const studioNote = "Studio: This provider is not available on this environment.";

    // Studio would start Codex, so the effective models differ; the saved one is still shared.
    for (const shown of [claudeAndCodex, [codex!]]) {
      expect(present(shown, {}, [laptop, studio])).toMatchObject({
        selection: savedClaude,
        note: studioNote,
        mixed: false,
        effectiveMixed: true,
      });
    }
    expect(unlistedModelName([codex!], [studio, laptop], savedClaude)).toBe("claude-opus-4-8");
    expect(
      present([codex!], {}, [
        studio,
        on("Mini", [codex!, { ...claude!, availability: "unavailable" }]),
      ]).note,
    ).toBe(`${studioNote} · Mini: Claude is unavailable.`);
  });

  it("shows the saved model where an enabled provider here does not list it", () => {
    const [codex, claude] = claudeAndCodex;
    const saved = createModelSelection(claudeId, "gateway/team-v2", high);
    const lists = { ...claude!, models: [{ ...claude!.models[0]!, slug: saved.model }] };
    const on = (label: string, providers: ReadonlyArray<ServerProvider>) => ({
      environmentId: EnvironmentId.make(label),
      label,
      projectId: null,
      settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: saved },
      providers,
    });

    expect(
      present(claudeAndCodex, { defaultModelSelection: saved }, [
        on("Laptop", claudeAndCodex),
        on("Studio", [codex!, lists]),
      ]),
    ).toMatchObject({ selection: saved, mixed: false, effectiveMixed: true });
  });

  it("reads Mixed when the saved models differ or the automatic ones do", () => {
    const [codex, claude] = claudeAndCodex;
    const on = (label: string, saved: typeof savedClaude | null, providers = claudeAndCodex) => ({
      environmentId: EnvironmentId.make(label),
      label,
      projectId: null,
      settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: saved },
      providers,
    });
    const other = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6", []);

    expect(
      present(claudeAndCodex, {}, [on("Laptop", savedClaude), on("Studio", other)]).mixed,
    ).toBe(true);
    expect(
      present(claudeAndCodex, { defaultModelSelection: null }, [
        on("Laptop", null, [codex!]),
        on("Studio", null, [claude!]),
      ]).mixed,
    ).toBe(true);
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

  it("keeps the saved model ahead of the first model of an enabled provider", () => {
    const shown = [claude(["claude-opus-4-8"])];
    const [entry] = providerInstanceEntriesFor(shown, DEFAULT_UNIFIED_SETTINGS, null);
    const first = { slug: "claude-opus-4-8", name: "Claude Opus" };
    const name = unlistedModelName(
      shown,
      [{ providers: shown }, { providers: elsewhere }],
      selection,
    );

    expect(retainedModelWhileProviderLocked(entry!, slug)).toBeUndefined();
    expect(nameUnlistedModel(undefined, slug, name, first)).toEqual({ slug, name: "Team V2" });
    // With no name known anywhere, the provider's first model stands in as before.
    expect(nameUnlistedModel(undefined, slug, undefined, first)).toBe(first);
  });
});

describe("savedModelShown", () => {
  const slug = "gateway/team-v2";
  const saved = createModelSelection(claudeId, slug, high);
  const codex = provider({ instanceId: "codex", driver: "codex", models: ["gpt-5.6"] });
  const claude = (models: ReadonlyArray<string>) =>
    provider({ instanceId: "claudeAgent", driver: "claudeAgent", models });
  const listed = claude([slug]);
  const elsewhere = [
    { ...listed, models: listed.models.map((model) => ({ ...model, name: "Team V2" })) },
  ];
  const codexSubstitute = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6", []);
  const opusSubstitute = createModelSelection(claudeId, "claude-opus-4-8", []);

  it("shows the saved model where the shown environment would run another one", () => {
    const named = { selection: saved, unlistedName: "Team V2", substituted: true };
    // The shown environment has lost the provider.
    expect(
      savedModelShown({
        shown: [codex],
        targets: [{ providers: [codex] }, { providers: elsewhere }],
        saved,
        resolved: codexSubstitute,
      }),
    ).toEqual(named);
    // Its provider is on but does not list the model.
    const shown = [claude(["claude-opus-4-8"])];
    expect(
      savedModelShown({
        shown,
        targets: [{ providers: shown }, { providers: elsewhere }],
        saved,
        resolved: opusSubstitute,
      }),
    ).toEqual(named);
  });

  it("keeps what the shown environment resolved in every other case", () => {
    const kept = (input: Partial<Parameters<typeof savedModelShown>[0]>) =>
      savedModelShown({
        shown: [codex],
        targets: [{ providers: [codex] }, { providers: elsewhere }],
        saved,
        resolved: codexSubstitute,
        ...input,
      }).selection;

    // Nothing saved or mixed, one environment only, and a model no environment can name.
    expect(kept({ saved: null })).toBe(codexSubstitute);
    expect(kept({ targets: [{ providers: [codex] }] })).toBe(codexSubstitute);
    expect(kept({ targets: [{ providers: [codex] }, { providers: [codex] }] })).toBe(
      codexSubstitute,
    );
    // The shown environment lists the saved model.
    const resolved = { ...saved, options: [] };
    expect(kept({ shown: elsewhere, resolved })).toBe(resolved);
  });
});
