import type { ModelCapabilities, ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  type CustomModelDefinition,
  createModelCapabilities,
  normalizeCustomModelSlug,
  readCustomModelEntries,
  toCustomModelSetting,
} from "@t3tools/shared/model";
import { mSource, msg, type M, type Msg } from "gt-i18n";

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
  /** What the control means to T3 Code. The form doesn't show it. */
  readonly role?: ProviderOptionDescriptor["role"];
  /** The saved option, written back as it was unless something here changed. */
  readonly saved?: ProviderOptionDescriptor;
}

export interface CustomModelDraft {
  readonly slug: string;
  readonly name: string;
  readonly descriptors: ReadonlyArray<EditorDescriptor>;
}

/** `Label` is `string` once the labels are resolved; the table below holds `msg()` messages. */
export interface DescriptorPreset<Label = string> {
  readonly id: string;
  readonly label: Label;
  readonly type: "select" | "boolean";
  readonly choices?: ReadonlyArray<{ id: string; label: Label; isDefault?: boolean }>;
}

const EFFORT_CHOICES = [
  { id: "low", label: msg({ context: "reasoning level" })`Low` },
  { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
  { id: "high", label: msg({ context: "reasoning level" })`High` },
  { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
] as const;

const DESCRIPTOR_PRESETS_BY_KIND: Partial<
  Record<ProviderDriverKind, ReadonlyArray<DescriptorPreset<string | Msg>>>
> = {
  [ProviderDriverKind.make("codex")]: [
    {
      id: "reasoningEffort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "serviceTier",
      label: msg({ context: "model option name" })`Speed`,
      type: "select",
      choices: [
        { id: "default", label: msg({ context: "speed tier" })`Standard`, isDefault: true },
        { id: "fast", label: msg({ context: "speed tier" })`Fast` },
      ],
    },
  ],
  [ProviderDriverKind.make("claudeAgent")]: [
    {
      id: "effort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: [
        { id: "low", label: msg({ context: "reasoning level" })`Low` },
        { id: "medium", label: msg({ context: "reasoning level" })`Medium` },
        { id: "high", label: msg({ context: "reasoning level" })`High`, isDefault: true },
        { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
        { id: "max", label: msg({ context: "reasoning level" })`Max` },
      ],
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  [ProviderDriverKind.make("cursor")]: [
    {
      id: "reasoning",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  [ProviderDriverKind.make("githubCopilot")]: [
    {
      id: "reasoningEffort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
  ],
  [ProviderDriverKind.make("pi")]: [
    {
      id: "thinking",
      label: msg({ context: "model option name" })`Thinking`,
      type: "select",
      choices: [
        { id: "off", label: msg({ context: "reasoning level" })`Off` },
        { id: "minimal", label: msg({ context: "reasoning level" })`Minimal` },
        { id: "low", label: msg({ context: "reasoning level" })`Low` },
        { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
        { id: "high", label: msg({ context: "reasoning level" })`High` },
        { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
        { id: "max", label: msg({ context: "reasoning level" })`Max` },
      ],
    },
  ],
  [ProviderDriverKind.make("opencode")]: [
    {
      id: "variant",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "agent",
      label: msg({ context: "model option name" })`Agent`,
      type: "select",
      choices: [
        { id: "build", label: msg({ context: "OpenCode agent name" })`Build`, isDefault: true },
        { id: "plan", label: msg({ context: "OpenCode agent name" })`Plan` },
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
  preset: DescriptorPreset<string | Msg>,
  resolve: M = mSource,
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
    ...(descriptor.role !== undefined ? { role: descriptor.role } : {}),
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
    descriptors: (entry.capabilities?.optionDescriptors ?? []).map((saved) => ({
      ...descriptorToEditor(saved),
      saved,
    })),
  };
}

/** What the form shows of an option, to tell whether it was edited. */
const optionContent = ({ key: _key, saved: _saved, choices, ...option }: EditorDescriptor) =>
  JSON.stringify([option, choices.map(({ key: _choiceKey, ...choice }) => choice)]);

/** Claude context choices require runtime suffix mappings that custom entries do not carry. */
function descriptorsFromCapabilities(
  capabilities: ModelCapabilities | null | undefined,
  driverKind: ProviderDriverKind | null,
): EditorDescriptor[] {
  return (capabilities?.optionDescriptors ?? [])
    .filter((descriptor) => driverKind !== "claudeAgent" || descriptor.id !== "contextWindow")
    .map(descriptorToEditor);
}

export function validateDraft(draft: CustomModelDraft, resolve: M = mSource): string | null {
  const seenIds = new Set<string>();
  for (const [index, descriptor] of draft.descriptors.entries()) {
    const position = index + 1;
    const id = descriptor.id.trim();
    if (!id) return resolve(msg`Option ${{ position }} needs an id.`);
    if (seenIds.has(id)) return resolve(msg`Option ${{ position }}: id "${{ id }}" is used twice.`);
    seenIds.add(id);
    if (!descriptor.label.trim()) return resolve(msg`Option ${{ position }} needs a label.`);
    if (descriptor.type !== "select") continue;
    if (descriptor.choices.length === 0)
      return resolve(msg`Option ${{ position }} needs at least one choice.`);
    const seenChoices = new Set<string>();
    for (const choice of descriptor.choices) {
      const choiceId = choice.id.trim();
      if (!choiceId) return resolve(msg`Option ${{ position }} has a choice without a value.`);
      if (seenChoices.has(choiceId)) {
        return resolve(msg`Option ${{ position }}: choice "${{ choiceId }}" is used twice.`);
      }
      seenChoices.add(choiceId);
    }
  }
  return null;
}

export function definitionFromDraft(draft: CustomModelDraft): CustomModelDefinition {
  const descriptors: ProviderOptionDescriptor[] = draft.descriptors.map((descriptor) => {
    const { saved, role } = descriptor;
    if (saved && optionContent(descriptor) === optionContent(descriptorToEditor(saved))) {
      return saved;
    }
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
        ...(role === "mode" ? { role } : {}),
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
      ...(role !== undefined ? { role } : {}),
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
  [ProviderDriverKind.make("githubCopilot")]: "claude-sonnet-5.6",
  [ProviderDriverKind.make("pi")]: "anthropic/claude-sonnet-5",
};

export const customModelPlaceholder = (driver: ProviderDriverKind | null): string =>
  (driver && CUSTOM_MODEL_PLACEHOLDER_BY_KIND[driver]) ?? "model-slug";

/** Antigravity's models come from its own account only. */
export const supportsCustomModels = (driver: string | null): boolean => driver !== "antigravity";

/** The options T3 Code knows how to pass to a driver, labelled in the UI language. */
export const optionPresets = (
  driver: ProviderDriverKind | null,
  resolve: M,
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
          role: undefined,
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
  resolve: M,
): string | null {
  const slug = normalizeCustomModelSlug(input);
  if (!slug) return resolve(msg("Enter a model ID."));
  if (models.some((model) => !model.isCustom && model.slug === slug)) {
    return resolve(msg("That model is already built in."));
  }
  if (slug.length > MAX_CUSTOM_MODEL_LENGTH) {
    return resolve(msg`Model IDs must be ${{ max: MAX_CUSTOM_MODEL_LENGTH }} characters or fewer.`);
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
    JSON.stringify([slug, name, descriptors.map(optionContent)]);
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
  resolve: M,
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
