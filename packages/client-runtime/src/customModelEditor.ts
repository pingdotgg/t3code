import type { ModelCapabilities, ProviderOptionDescriptor } from "@t3tools/contracts";
import { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderInstanceConfig } from "@t3tools/contracts";
import type { ServerProviderModel } from "@t3tools/contracts";
import {
  type CustomModelDefinition,
  createModelCapabilities,
  normalizeCustomModelSlug,
  readCustomModelEntries,
  toCustomModelSetting,
} from "@t3tools/shared/model";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export interface EditorChoice {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly description?: string;
}

export interface EditorDescriptor {
  readonly key: string;
  readonly type: "select" | "boolean";
  readonly id: string;
  readonly label: string;
  readonly choices: ReadonlyArray<EditorChoice>;
  readonly currentBooleanValue?: boolean | undefined;
  readonly description?: string | undefined;
}

export interface CustomModelDraft {
  readonly slug: string;
  readonly name: string;
  readonly descriptors: ReadonlyArray<EditorDescriptor>;
}

/** The table below holds `msg()` messages; `optionPresets` gives them in the UI language. */
export interface DescriptorPreset {
  readonly id: string;
  readonly label: string;
  readonly type: "select" | "boolean";
  readonly choices?: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>;
}

const EFFORT_CHOICES = [
  { id: "low", label: msg("Low", { $context: "reasoning level" }) },
  { id: "medium", label: msg("Medium", { $context: "reasoning level" }), isDefault: true },
  { id: "high", label: msg("High", { $context: "reasoning level" }) },
  { id: "xhigh", label: msg("Extra High", { $context: "reasoning level" }) },
] as const;

const DESCRIPTOR_PRESETS_BY_KIND: Partial<
  Record<ProviderDriverKind, ReadonlyArray<DescriptorPreset>>
> = {
  [ProviderDriverKind.make("codex")]: [
    {
      id: "reasoningEffort",
      label: msg("Reasoning", { $context: "model option name" }),
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "serviceTier",
      label: msg("Speed", { $context: "model option name" }),
      type: "select",
      choices: [
        { id: "default", label: msg("Standard", { $context: "speed tier" }), isDefault: true },
        { id: "fast", label: msg("Fast", { $context: "speed tier" }) },
      ],
    },
  ],
  [ProviderDriverKind.make("claudeAgent")]: [
    {
      id: "effort",
      label: msg("Reasoning", { $context: "model option name" }),
      type: "select",
      choices: [
        { id: "low", label: msg("Low", { $context: "reasoning level" }) },
        { id: "medium", label: msg("Medium", { $context: "reasoning level" }) },
        { id: "high", label: msg("High", { $context: "reasoning level" }), isDefault: true },
        { id: "xhigh", label: msg("Extra High", { $context: "reasoning level" }) },
        { id: "max", label: msg("Max", { $context: "reasoning level" }) },
      ],
    },
    { id: "fastMode", label: msg("Fast Mode", { $context: "model option name" }), type: "boolean" },
    { id: "thinking", label: msg("Thinking", { $context: "model option name" }), type: "boolean" },
  ],
  [ProviderDriverKind.make("cursor")]: [
    {
      id: "reasoning",
      label: msg("Reasoning", { $context: "model option name" }),
      type: "select",
      choices: EFFORT_CHOICES,
    },
    { id: "fastMode", label: msg("Fast Mode", { $context: "model option name" }), type: "boolean" },
    { id: "thinking", label: msg("Thinking", { $context: "model option name" }), type: "boolean" },
  ],
  [ProviderDriverKind.make("grok")]: [
    {
      id: "reasoningEffort",
      label: msg("Reasoning", { $context: "model option name" }),
      type: "select",
      choices: EFFORT_CHOICES,
    },
  ],
  [ProviderDriverKind.make("pi")]: [
    {
      id: "thinking",
      label: msg("Thinking", { $context: "model option name" }),
      type: "select",
      choices: [
        { id: "off", label: msg("Off", { $context: "reasoning level" }) },
        { id: "minimal", label: msg("Minimal", { $context: "reasoning level" }) },
        { id: "low", label: msg("Low", { $context: "reasoning level" }) },
        { id: "medium", label: msg("Medium", { $context: "reasoning level" }), isDefault: true },
        { id: "high", label: msg("High", { $context: "reasoning level" }) },
        { id: "xhigh", label: msg("Extra High", { $context: "reasoning level" }) },
        { id: "max", label: msg("Max", { $context: "reasoning level" }) },
      ],
    },
  ],
  [ProviderDriverKind.make("opencode")]: [
    {
      id: "variant",
      label: msg("Reasoning", { $context: "model option name" }),
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "agent",
      label: msg("Agent", { $context: "model option name" }),
      type: "select",
      choices: [
        { id: "build", label: msg("Build", { $context: "OpenCode agent name" }), isDefault: true },
        { id: "plan", label: msg("Plan", { $context: "OpenCode agent name" }) },
      ],
    },
  ],
};

let nextKey = 0;
function newEditorKey(): string {
  nextKey += 1;
  return `k${nextKey}`;
}

/** A preset with its labels in the UI language, which is what the editor copies into a model. */
function resolveDescriptorPreset(
  preset: DescriptorPreset,
  resolve: MFunctionType = mFallback,
): DescriptorPreset {
  const { choices, ...rest } = preset;
  return {
    ...rest,
    label: resolve(preset.label),
    ...(choices
      ? { choices: choices.map((choice) => ({ ...choice, label: resolve(choice.label) })) }
      : {}),
  };
}

function choiceFromPreset(choice: {
  id: string;
  label: string;
  isDefault?: boolean;
}): EditorChoice {
  return { key: newEditorKey(), id: choice.id, label: choice.label, isDefault: !!choice.isDefault };
}

function descriptorFromPreset(preset: DescriptorPreset): EditorDescriptor {
  return {
    key: newEditorKey(),
    type: preset.type,
    id: preset.id,
    label: preset.label,
    choices: (preset.choices ?? []).map(choiceFromPreset),
  };
}

function emptyEditorDescriptor(): EditorDescriptor {
  return { key: newEditorKey(), type: "select", id: "", label: "", choices: [] };
}

export function emptyEditorChoice(): EditorChoice {
  return { key: newEditorKey(), id: "", label: "", isDefault: false };
}

/** Custom entries lack runtime profiles for prompt-injected choices, so do not store them as ordinary
 * options. */
function descriptorToEditor(descriptor: ProviderOptionDescriptor): EditorDescriptor {
  const promptInjected = new Set(
    descriptor.type === "select" ? (descriptor.promptInjectedValues ?? []) : [],
  );
  const choices =
    descriptor.type === "select"
      ? descriptor.options.filter((option) => !promptInjected.has(option.id))
      : [];
  const defaultChoice =
    choices.find((option) => option.id === descriptor.currentValue) ??
    choices.find((option) => option.isDefault);
  return {
    key: newEditorKey(),
    type: descriptor.type,
    id: descriptor.id,
    label: descriptor.label,
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    ...(descriptor.type === "boolean" && descriptor.currentValue !== undefined
      ? { currentBooleanValue: descriptor.currentValue }
      : {}),
    choices: choices.map((option) => ({
      key: newEditorKey(),
      id: option.id,
      label: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
      isDefault: option === defaultChoice,
    })),
  };
}

export function draftFromDefinition(entry: CustomModelDefinition): CustomModelDraft {
  return {
    slug: entry.slug,
    name: entry.name === entry.slug ? "" : entry.name,
    descriptors: (entry.capabilities?.optionDescriptors ?? []).map(descriptorToEditor),
  };
}

/** Claude context choices require runtime suffix mappings that custom entries do not carry. */
function descriptorsFromCapabilities(
  capabilities: ModelCapabilities | null | undefined,
  driverKind: ProviderDriverKind | null,
): EditorDescriptor[] {
  return (capabilities?.optionDescriptors ?? [])
    .filter((descriptor) => driverKind !== "claudeAgent" || descriptor.id !== "contextWindow")
    .map(descriptorToEditor);
}

export function validateDraft(
  draft: CustomModelDraft,
  resolve: MFunctionType = mFallback,
): string | null {
  const seenIds = new Set<string>();
  for (const [index, descriptor] of draft.descriptors.entries()) {
    const position = index + 1;
    const id = descriptor.id.trim();
    if (!id) return resolve(msg("Option {position} needs an id.", { position }));
    if (seenIds.has(id))
      return resolve(msg('Option {position}: id "{id}" is used twice.', { position, id }));
    seenIds.add(id);
    if (!descriptor.label.trim())
      return resolve(msg("Option {position} needs a label.", { position }));
    if (descriptor.type !== "select") continue;
    if (descriptor.choices.length === 0)
      return resolve(msg("Option {position} needs at least one choice.", { position }));
    const seenChoices = new Set<string>();
    for (const choice of descriptor.choices) {
      const choiceId = choice.id.trim();
      if (!choiceId)
        return resolve(msg("Option {position} has a choice without a value.", { position }));
      if (seenChoices.has(choiceId)) {
        return resolve(
          msg('Option {position}: choice "{choiceId}" is used twice.', { position, choiceId }),
        );
      }
      seenChoices.add(choiceId);
    }
  }
  return null;
}

export function definitionFromDraft(draft: CustomModelDraft): CustomModelDefinition {
  const descriptors: ProviderOptionDescriptor[] = draft.descriptors.map((descriptor) => {
    const id = descriptor.id.trim();
    const label = descriptor.label.trim();
    if (descriptor.type === "boolean") {
      return {
        id,
        label,
        type: "boolean",
        ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
        ...(descriptor.currentBooleanValue !== undefined
          ? { currentValue: descriptor.currentBooleanValue }
          : {}),
      };
    }
    const options = descriptor.choices.map((choice) => ({
      id: choice.id.trim(),
      label: choice.label.trim() || choice.id.trim(),
      ...(choice.description !== undefined ? { description: choice.description } : {}),
      ...(choice.isDefault ? { isDefault: true } : {}),
    }));
    const currentValue = options.find((option) => option.isDefault)?.id;
    return {
      id,
      label,
      type: "select",
      ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
      options,
      ...(currentValue ? { currentValue } : {}),
    };
  });
  const name = draft.name.trim();
  return {
    slug: draft.slug,
    name: name || draft.slug,
    capabilities:
      descriptors.length > 0 ? createModelCapabilities({ optionDescriptors: descriptors }) : null,
  };
}

export const MAX_CUSTOM_MODEL_LENGTH = 256;

const CUSTOM_MODEL_PLACEHOLDER_BY_KIND: Partial<Record<ProviderDriverKind, string>> = {
  [ProviderDriverKind.make("codex")]: "gpt-6.7-codex-ultra-preview",
  [ProviderDriverKind.make("claudeAgent")]: "claude-sonnet-5",
  [ProviderDriverKind.make("cursor")]: "claude-sonnet-4-6",
  [ProviderDriverKind.make("opencode")]: "openai/gpt-5",
  [ProviderDriverKind.make("pi")]: "anthropic/claude-sonnet-5",
};

export const customModelPlaceholder = (driver: ProviderDriverKind | null): string =>
  (driver && CUSTOM_MODEL_PLACEHOLDER_BY_KIND[driver]) ?? "model-slug";

/** Antigravity's models come from its own account only. */
export const supportsCustomModels = (driver: string | null): boolean => driver !== "antigravity";

/** The options AgentVela knows how to pass to a driver, labelled in the UI language. */
export const optionPresets = (
  driver: ProviderDriverKind | null,
  resolve: MFunctionType,
): ReadonlyArray<DescriptorPreset> =>
  (driver ? (DESCRIPTOR_PRESETS_BY_KIND[driver] ?? []) : []).map((preset) =>
    resolveDescriptorPreset(preset, resolve),
  );

export const unusedOptionPresets = (
  draft: CustomModelDraft,
  presets: ReadonlyArray<DescriptorPreset>,
) => presets.filter((preset) => !draft.descriptors.some(({ id }) => id === preset.id));

/** The built-in models whose options a custom one can start from. */
export const optionSources = (models: ReadonlyArray<ServerProviderModel>) =>
  models.filter(
    (model) => !model.isCustom && (model.capabilities?.optionDescriptors?.length ?? 0) > 0,
  );

const EMPTY_CUSTOM_MODEL: CustomModelDraft = { slug: "", name: "", descriptors: [] };

export const withOption = (
  draft: CustomModelDraft,
  key: string,
  patch: Partial<EditorDescriptor>,
): CustomModelDraft => ({
  ...draft,
  descriptors: draft.descriptors.map((descriptor) =>
    descriptor.key === key ? { ...descriptor, ...patch } : descriptor,
  ),
});

export const withoutOption = (draft: CustomModelDraft, key: string): CustomModelDraft => ({
  ...draft,
  descriptors: draft.descriptors.filter((descriptor) => descriptor.key !== key),
});

/** Adds an option from a preset, or an empty one. Its key opens it. */
export function withNewOption(
  draft: CustomModelDraft,
  preset: DescriptorPreset | null,
): { readonly draft: CustomModelDraft; readonly key: string } {
  const added = preset === null ? emptyEditorDescriptor() : descriptorFromPreset(preset);
  return { draft: { ...draft, descriptors: [...draft.descriptors, added] }, key: added.key };
}

/** Makes an option one of the presets, or with null leaves its id for the user to type. */
export const withOptionPreset = (
  draft: CustomModelDraft,
  key: string,
  preset: DescriptorPreset | null,
): CustomModelDraft =>
  withOption(
    draft,
    key,
    preset === null
      ? { id: "" }
      : {
          id: preset.id,
          label: preset.label,
          type: preset.type,
          choices: (preset.choices ?? []).map(choiceFromPreset),
          currentBooleanValue: undefined,
          description: undefined,
        },
  );

/** Only one choice is the default. */
export const withChoice = (
  draft: CustomModelDraft,
  key: string,
  choiceKey: string,
  patch: Partial<EditorChoice>,
): CustomModelDraft => ({
  ...draft,
  descriptors: draft.descriptors.map((descriptor) =>
    descriptor.key !== key
      ? descriptor
      : {
          ...descriptor,
          choices: descriptor.choices.map((choice) =>
            choice.key === choiceKey
              ? { ...choice, ...patch }
              : patch.isDefault
                ? { ...choice, isDefault: false }
                : choice,
          ),
        },
  ),
});

export const withCopiedOptions = (
  draft: CustomModelDraft,
  model: ServerProviderModel,
  driver: ProviderDriverKind | null,
): CustomModelDraft => ({
  ...draft,
  descriptors: descriptorsFromCapabilities(model.capabilities, driver),
});

export function readInstanceCustomModels(
  instance: ProviderInstanceConfig,
): CustomModelDefinition[] {
  const { config } = instance;
  return supportsCustomModels(instance.driver) && config !== null && typeof config === "object"
    ? readCustomModelEntries((config as Record<string, unknown>).customModels)
    : [];
}

/** An empty list is kept: clearing it differs from never having had one. */
export function withCustomModels(
  instance: ProviderInstanceConfig,
  models: ReadonlyArray<CustomModelDefinition>,
): ProviderInstanceConfig {
  const { config } = instance;
  return {
    ...instance,
    config: {
      ...(config !== null && typeof config === "object" ? config : {}),
      customModels: models.map(toCustomModelSetting),
    },
  };
}

/** Why a model can't be added under this ID, or null when it can. */
export function customModelSlugProblem(
  input: string,
  models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isCustom">>,
  customModels: ReadonlyArray<CustomModelDefinition>,
  resolve: MFunctionType,
): string | null {
  const slug = normalizeCustomModelSlug(input);
  if (!slug) return resolve(msg("Enter a model slug."));
  if (models.some((model) => !model.isCustom && model.slug === slug)) {
    return resolve(msg("That model is already built in."));
  }
  if (slug.length > MAX_CUSTOM_MODEL_LENGTH) {
    return resolve(
      msg("Model slugs must be {max} characters or less.", { max: MAX_CUSTOM_MODEL_LENGTH }),
    );
  }
  return customModels.some((entry) => entry.slug === slug)
    ? resolve(msg("That custom model is already saved."))
    : null;
}

/** As the environment reads it back, so a saved one compares equal to what was sent. */
const savedForm = (model: CustomModelDefinition) =>
  JSON.stringify(readCustomModelEntries([toCustomModelSetting(model)]));

export type CustomModelMode =
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly entry: CustomModelDefinition };

export const customModelDraft = (mode: CustomModelMode): CustomModelDraft =>
  mode.kind === "add" ? EMPTY_CUSTOM_MODEL : draftFromDefinition(mode.entry);

/** Whether closing the form would lose something, incomplete options included. */
function customModelDraftChanged(mode: CustomModelMode, draft: CustomModelDraft): boolean {
  const content = ({ slug, name, descriptors }: CustomModelDraft) =>
    JSON.stringify([
      slug,
      name,
      descriptors.map(({ key: _key, choices, ...descriptor }) => [
        descriptor,
        choices.map(({ key: _choiceKey, ...choice }) => choice),
      ]),
    ]);
  return content(draft) !== content(customModelDraft(mode));
}

/** What to ask before the form closes, or null when closing it loses nothing. */
export const customModelCloseQuestion = (
  mode: CustomModelMode,
  draft: CustomModelDraft,
  saving: boolean,
) =>
  saving
    ? {
        title: msg("Close while it's being saved?"),
        message: msg("Closing doesn't stop it. You'll see a message if it fails."),
        stay: msg("Keep open"),
        leave: msg("Close"),
      }
    : customModelDraftChanged(mode, draft)
      ? {
          title: msg("Discard changes?"),
          message: msg("Your unsaved changes will be lost."),
          stay: msg("Keep editing"),
          leave: msg("Discard changes"),
        }
      : null;

export type SettledCustomModel =
  | { readonly kind: "problem"; readonly field: "slug" | "options" | "form"; readonly text: string }
  /** A write whose reply was lost had arrived, so there is nothing left to save. */
  | { readonly kind: "saved" }
  | {
      readonly kind: "write";
      readonly sent: CustomModelDefinition;
      readonly customModels: ReadonlyArray<CustomModelDefinition>;
    };

/** What saving the form does to the models the environment has now. `sent` is the last try. */
export function settleCustomModel(
  mode: CustomModelMode,
  draft: CustomModelDraft,
  models: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<CustomModelDefinition>,
  sent: CustomModelDefinition | null,
  resolve: MFunctionType,
): SettledCustomModel {
  const slug = draft.slug.trim();
  const definition = definitionFromDraft({ ...draft, slug });
  const stored = customModels.find((entry) => entry.slug === slug);
  // An add whose reply was lost has made the entry, so more edits change that one.
  const landed = sent !== null && stored !== undefined && savedForm(stored) === savedForm(sent);
  const optionsProblem = validateDraft(draft, resolve);
  if (landed && optionsProblem === null && savedForm(sent) === savedForm(definition)) {
    return { kind: "saved" };
  }
  if (mode.kind === "add" && !landed) {
    const text = customModelSlugProblem(slug, models, customModels, resolve);
    if (text !== null) return { kind: "problem", field: "slug", text };
  } else if (stored === undefined) {
    return {
      kind: "problem",
      field: "form",
      text: resolve(msg("This custom model no longer exists.")),
    };
  }
  if (optionsProblem !== null) {
    return { kind: "problem", field: "options", text: optionsProblem };
  }
  return {
    kind: "write",
    sent: definition,
    customModels:
      stored === undefined
        ? [...customModels, definition]
        : customModels.map((entry) => (entry.slug === slug ? definition : entry)),
  };
}
