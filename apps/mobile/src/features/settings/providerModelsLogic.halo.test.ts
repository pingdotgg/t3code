import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelCapabilities,
  type ModelSelection,
  type ProviderInstanceConfig,
  type ServerConfig,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";

import type { ModelOption } from "../../lib/modelOptions";
import {
  applyModelPresetOptionChange,
  buildEnvironmentProviderEntries,
  customModelsKey,
  definitionFromDraft,
  deriveProviderModelsForDisplay,
  describeModelCapabilities,
  describeModelPresetOptions,
  descriptorsFromCapabilities,
  draftFromDefinition,
  groupModelsForDisplay,
  modelPresetOptionDescriptors,
  moveModelInGroup,
  nextConfigBlobWithCustomModels,
  nextHiddenModelsForBulkToggle,
  nextInstanceWithEnabled,
  pendingCustomModelSaves,
  settleCustomModelSave,
  validateCustomModelDraft,
  validateNewCustomModelSlug,
  type CustomModelSave,
} from "./providerModelsLogic.halo";

const id = (value: string) => ProviderInstanceId.make(value);
const model = (slug: string, extra: Partial<ServerProviderModel> = {}): ServerProviderModel => ({
  slug,
  name: slug.toUpperCase(),
  isCustom: false,
  capabilities: null,
  ...extra,
});

function provider(instanceId: string, driver: string, extra: Record<string, unknown> = {}) {
  return {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [model(`${instanceId}-a`), model(`${instanceId}-b`)],
    ...extra,
  };
}

function config(input: {
  providers: ReadonlyArray<Record<string, unknown>>;
  settings?: Record<string, unknown>;
  managedPolicy?: unknown;
}): ServerConfig {
  return {
    providers: input.providers,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...input.settings },
    ...(input.managedPolicy ? { managedPolicy: input.managedPolicy } : {}),
  } as unknown as ServerConfig;
}

const effortCapabilities: ModelCapabilities = {
  optionDescriptors: [
    {
      id: "effort",
      label: "Effort",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "high", label: "High", isDefault: true },
        { id: "ultrathink", label: "Ultrathink" },
      ],
      promptInjectedValues: ["ultrathink"],
    },
    { id: "fastMode", label: "Fast", type: "boolean" },
    {
      id: "contextWindow",
      label: "Context",
      type: "select",
      options: [
        { id: "200k", label: "200k", isDefault: true },
        { id: "1m", label: "1M" },
      ],
    },
  ],
};

describe("buildEnvironmentProviderEntries", () => {
  it("merges live and configured instances, ready ones first in server order", () => {
    const entries = buildEnvironmentProviderEntries(
      config({
        providers: [
          provider("codex", "codex", { auth: { status: "unauthenticated" } }),
          provider("claudeAgent", "claudeAgent"),
          provider("cursor", "cursor"),
        ],
        settings: {
          providerInstances: {
            cursor: { driver: "cursor", config: { customModels: ["my-model"] } },
            opencode_work: { driver: "opencode", enabled: false },
          },
          favorites: [
            { provider: "claudeAgent", model: "claudeAgent-b" },
            { provider: "codex", model: "codex-a" },
          ],
          providerModelPreferences: {
            claudeAgent: { hiddenModels: ["claudeAgent-a"], modelOrder: ["claudeAgent-b"] },
          },
        },
      }),
    );

    expect(entries.map((entry) => entry.instanceId)).toEqual([
      "claudeAgent",
      "cursor",
      "codex",
      "opencode_work",
    ]);
    const [claude, cursor, codex, opencode] = entries;
    expect(claude).toMatchObject({
      hiddenModels: ["claudeAgent-a"],
      favoriteModels: ["claudeAgent-b"],
      modelOrder: ["claudeAgent-b"],
      statusSummary: "Signed in",
      canManageCustomModels: true,
    });
    expect(cursor?.customModels.map((entry) => entry.slug)).toEqual(["my-model"]);
    expect(cursor?.modelsForDisplay.map((entry) => entry.slug)).toEqual([
      "cursor-a",
      "cursor-b",
      "my-model",
    ]);
    expect(codex?.statusSummary).toBe("Not signed in");
    expect(opencode).toMatchObject({
      enabled: false,
      liveProvider: undefined,
      statusSummary: "Turned off",
    });
  });

  it("never offers custom models on Antigravity, whose server ignores them", () => {
    const [entry] = buildEnvironmentProviderEntries(
      config({
        providers: [provider("antigravity", "antigravity")],
        settings: {
          providerInstances: {
            antigravity: { driver: "antigravity", config: { customModels: ["ignored"] } },
          },
        },
      }),
    );
    expect(entry?.canManageCustomModels).toBe(false);
    expect(entry?.customModels).toEqual([]);
    expect(entry?.modelsForDisplay.map((item) => item.slug)).toEqual([
      "antigravity-a",
      "antigravity-b",
    ]);
  });

  it("reports drivers the policy leaves out and instances it locks", () => {
    const entries = buildEnvironmentProviderEntries(
      config({
        providers: [provider("codex", "codex"), provider("claudeAgent", "claudeAgent")],
        managedPolicy: {
          lockedSettings: ["providerInstances.claudeAgent"],
          limits: { providers: { allowedDrivers: ["claudeAgent"] } },
        },
      }),
    );
    expect(entries.map((entry) => entry.instanceId)).toEqual(["claudeAgent", "codex"]);
    expect(entries[0]).toMatchObject({ managedDisallowed: false, managedInstanceLocked: true });
    expect(entries[1]).toMatchObject({
      managedDisallowed: true,
      managedInstanceLocked: false,
      statusSummary: "Provider not allowed",
    });
  });

  it("reads favorites from the legacy list until the server owns them", () => {
    const [entry] = buildEnvironmentProviderEntries(
      config({ providers: [provider("codex", "codex")], settings: { favorites: null } }),
      { legacyFavorites: [{ provider: id("codex"), model: "codex-b" }] },
    );
    expect(entry?.favoriteModels).toEqual(["codex-b"]);
  });
});

describe("deriveProviderModelsForDisplay", () => {
  it("keeps live custom capabilities and drops customs that collide with built-ins", () => {
    const liveCapabilities: ModelCapabilities = { optionDescriptors: [] };
    const models = deriveProviderModelsForDisplay({
      liveModels: [
        model("built-in"),
        model("custom-a", { isCustom: true, capabilities: liveCapabilities }),
      ],
      customModels: [
        { slug: "built-in", name: "built-in", capabilities: null },
        { slug: "custom-a", name: "Custom A", capabilities: null },
      ],
    });
    expect(models).toEqual([
      model("built-in"),
      { slug: "custom-a", name: "Custom A", isCustom: true, capabilities: liveCapabilities },
    ]);
  });
});

describe("groupModelsForDisplay", () => {
  const models = [model("a"), model("b"), model("c"), model("d", { isCustom: true })];

  it("lists favorites, visible, then hidden models with stubs for unreported favorites", () => {
    const grouped = groupModelsForDisplay(models, {
      favoriteModels: ["c", "gone"],
      hiddenModels: ["a", "d"],
      modelOrder: ["b"],
    });
    expect(grouped.displayModels.map((entry) => entry.slug)).toEqual(["c", "gone", "b", "d", "a"]);
    expect(grouped.groupOf(model("d", { isCustom: true }))).toBe("visible");
    expect(grouped.favoriteCount).toBe(2);
    expect(grouped.hiddenCount).toBe(1);
  });

  it("keeps a single toggled row in place until its hold is cleared", () => {
    const held = groupModelsForDisplay(models, {
      favoriteModels: [],
      hiddenModels: ["b"],
      modelOrder: [],
      heldPlacements: new Map([["b", false]]),
    });
    expect(held.displayModels.map((entry) => entry.slug)).toEqual(["a", "b", "c", "d"]);
    expect(held.hiddenCount).toBe(1);
    const released = groupModelsForDisplay(models, {
      favoriteModels: [],
      hiddenModels: ["b"],
      modelOrder: [],
    });
    expect(released.displayModels.map((entry) => entry.slug)).toEqual(["a", "c", "d", "b"]);
  });
});

describe("bulk toggle and moves", () => {
  const models = [model("a"), model("b"), model("c", { isCustom: true })];

  it("hides every built-in model, then shows them all, leaving others untouched", () => {
    const hidden = nextHiddenModelsForBulkToggle(models, ["other"]);
    expect(hidden).toEqual(["other", "a", "b"]);
    expect(nextHiddenModelsForBulkToggle(models, hidden)).toEqual(["other"]);
  });

  it("moves within a group and refuses to cross into another", () => {
    const grouped = groupModelsForDisplay(models, {
      favoriteModels: ["a"],
      hiddenModels: [],
      modelOrder: [],
    });
    expect(moveModelInGroup(grouped.displayModels, grouped.groupOf, "c", -1)).toEqual([
      "a",
      "c",
      "b",
    ]);
    expect(moveModelInGroup(grouped.displayModels, grouped.groupOf, "b", -1)).toBeNull();
    expect(moveModelInGroup(grouped.displayModels, grouped.groupOf, "c", 1)).toBeNull();
  });

  it("labels fast mode and a missing reasoning control", () => {
    const fast = model("fast", {
      capabilities: { optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }] },
    });
    expect(describeModelCapabilities(fast, true)).toEqual(["Fast mode", "No reasoning"]);
    expect(describeModelCapabilities(fast, false)).toEqual(["Fast mode"]);
    expect(describeModelCapabilities(model("default", { capabilities: {} }), true)).toEqual([]);
  });
});

describe("custom model writes", () => {
  const builtIns = [model("gpt-6")];
  const customs = [{ slug: "mine" }];

  it("validates a new slug", () => {
    expect(validateNewCustomModelSlug("  ", builtIns, customs)).toEqual({
      ok: false,
      error: "Enter a model slug.",
    });
    expect(validateNewCustomModelSlug("gpt-6", builtIns, customs)).toEqual({
      ok: false,
      error: "That model is already built in.",
    });
    expect(validateNewCustomModelSlug("x".repeat(257), builtIns, customs)).toMatchObject({
      ok: false,
    });
    expect(validateNewCustomModelSlug("mine", builtIns, customs)).toEqual({
      ok: false,
      error: "That custom model is already saved.",
    });
    expect(validateNewCustomModelSlug(" new-model ", builtIns, customs)).toEqual({
      ok: true,
      slug: "new-model",
    });
  });

  it("replaces only the custom model list in the instance config", () => {
    const instance = {
      driver: ProviderDriverKind.make("codex"),
      displayName: "Work",
      enabled: true,
      config: { binaryPath: "/bin/codex", customModels: ["old"] },
    } as ProviderInstanceConfig;
    expect(
      nextConfigBlobWithCustomModels(instance, [
        { slug: "a", name: "a", capabilities: null },
        { slug: "b", name: "Bee", capabilities: null },
      ]),
    ).toEqual({
      driver: "codex",
      displayName: "Work",
      enabled: true,
      config: { binaryPath: "/bin/codex", customModels: ["a", { slug: "b", name: "Bee" }] },
    });
  });

  it("saves the enabled flag, creating an entry for a default instance", () => {
    const driver = ProviderDriverKind.make("codex");
    expect(nextInstanceWithEnabled(undefined, driver, false)).toEqual({ driver, enabled: false });
    expect(nextInstanceWithEnabled({ driver, config: { binaryPath: "x" } }, driver, true)).toEqual({
      driver,
      config: { binaryPath: "x" },
      enabled: true,
    });
  });
});

describe("custom model save coalescing", () => {
  const list = (...slugs: string[]): CustomModelDefinition[] =>
    slugs.map((slug) => ({ slug, name: slug, capabilities: null }));
  const save = (models: CustomModelDefinition[]): CustomModelSave => ({
    models,
    key: customModelsKey(models),
  });

  it("settles a save and every earlier one when its echo arrives", () => {
    const first = save(list("a"));
    const second = save(list("a", "b"));
    const replied = settleCustomModelSave([first, second], first, true);
    expect(replied[0]?.replied).toBe(true);
    expect(pendingCustomModelSaves(replied, first.key)).toEqual([second]);
    expect(pendingCustomModelSaves(replied, second.key)).toEqual([]);
  });

  it("marks in-flight saves raced on another writer's change and drops them on reply", () => {
    const sent = save(list("a"));
    const raced = pendingCustomModelSaves([sent], customModelsKey(list("z")));
    expect(raced).toEqual([{ ...sent, raced: true }]);
    expect(settleCustomModelSave(raced, sent, true)).toEqual([]);
  });

  it("drops a failed save and replied saves another writer overtook", () => {
    const sent = save(list("a"));
    expect(settleCustomModelSave([sent], sent, false)).toEqual([]);
    const replied = settleCustomModelSave([sent], sent, true);
    expect(pendingCustomModelSaves(replied, customModelsKey(list("z")))).toEqual([]);
  });
});

describe("custom model editor", () => {
  it("round-trips a definition through a draft", () => {
    const entry: CustomModelDefinition = {
      slug: "mine",
      name: "Mine",
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
            ],
            currentValue: "high",
          },
          { id: "fastMode", label: "Fast", type: "boolean", currentValue: true },
        ],
      },
    };
    const draft = draftFromDefinition(entry);
    expect(draft.name).toBe("Mine");
    expect(validateCustomModelDraft(draft)).toBeNull();
    expect(definitionFromDraft(draft)).toEqual(entry);
  });

  it("reports the first invalid option", () => {
    const draft = draftFromDefinition({ slug: "x", name: "x", capabilities: null });
    expect(draft.name).toBe("");
    const descriptor = { key: "k", type: "select" as const, id: "a", label: "A", choices: [] };
    expect(validateCustomModelDraft({ ...draft, descriptors: [descriptor] })).toBe(
      "Option 1 needs at least one choice.",
    );
    expect(
      validateCustomModelDraft({
        ...draft,
        descriptors: [
          { ...descriptor, type: "boolean" },
          { ...descriptor, key: "j", type: "boolean" },
        ],
      }),
    ).toBe('Option 2: id "a" is used twice.');
  });

  it("copies options without Claude's context window or prompt-injected choices", () => {
    const claude = descriptorsFromCapabilities(effortCapabilities, "claudeAgent");
    expect(claude.map((descriptor) => descriptor.id)).toEqual(["effort", "fastMode"]);
    expect(claude[0]?.choices.map((choice) => choice.id)).toEqual(["low", "high"]);
    expect(
      descriptorsFromCapabilities(effortCapabilities, "cursor").map((descriptor) => descriptor.id),
    ).toEqual(["effort", "fastMode", "contextWindow"]);
  });
});

describe("model preset options", () => {
  const selection: ModelSelection = { instanceId: id("claudeAgent"), model: "claude" };
  const option = {
    key: "claudeAgent:claude",
    slug: "claude",
    label: "Claude",
    subtitle: "",
    providerKey: "claudeAgent",
    providerLabel: "Claude",
    providerDriver: "claudeAgent",
    isDefault: false,
    isLegacy: false,
    capabilities: {
      optionDescriptors: [
        effortCapabilities.optionDescriptors![1]!,
        effortCapabilities.optionDescriptors![0]!,
        {
          id: "agent",
          label: "Mode",
          type: "select",
          options: [
            { id: "ask", label: "Ask", isDefault: true },
            { id: "code", label: "Code" },
          ],
        },
      ],
    },
    selection,
  } satisfies ModelOption;

  it("lists every option, reasoning first, without prompt-injected choices", () => {
    const descriptors = modelPresetOptionDescriptors(option, selection);
    expect(descriptors.map((descriptor) => descriptor.id)).toEqual(["effort", "fastMode", "agent"]);
    const effort = descriptors[0];
    expect(effort?.type === "select" && effort.options.map((choice) => choice.id)).toEqual([
      "low",
      "high",
    ]);
  });

  it("changes one option and keeps the others", () => {
    const withEffort = applyModelPresetOptionChange(option, selection, {
      id: "effort",
      value: "low",
    });
    const withFast = applyModelPresetOptionChange(option, withEffort, {
      id: "fastMode",
      value: true,
    });
    const withMode = applyModelPresetOptionChange(option, withFast, {
      id: "agent",
      value: "code",
    });
    expect(withMode.options).toEqual([
      { id: "effort", value: "low" },
      { id: "fastMode", value: true },
      { id: "agent", value: "code" },
    ]);
    expect(
      applyModelPresetOptionChange(option, withMode, { id: "effort", value: "ultrathink" }),
    ).toBe(withMode);
    expect(applyModelPresetOptionChange(option, withMode, { id: "fastMode", value: "yes" })).toBe(
      withMode,
    );
    expect(describeModelPresetOptions(option, withMode)).toBe("Low · Fast · Code");
  });

  it("describes only the effort while other options stay at their defaults", () => {
    expect(describeModelPresetOptions(option, selection)).toBe("High");
    const fastOff = applyModelPresetOptionChange(option, selection, {
      id: "fastMode",
      value: false,
    });
    expect(describeModelPresetOptions(option, fastOff)).toBe("High");
  });
});
