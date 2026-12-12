import type { ModelCapabilities, ProviderOptionDescriptor } from "@t3tools/contracts";
import { type CustomModelDefinition, createModelCapabilities } from "@t3tools/shared/model";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { M, Msg } from "gt-i18n";

// apps/web's customModelEditor.logic. Keys come from a counter kept in the draft, so a draft in
// the Model stays plain data and restores the same way.

export const EditorChoice = Schema.Struct({
  key: Schema.String,
  id: Schema.String,
  label: Schema.String,
  isDefault: Schema.Boolean,
  description: Schema.optionalKey(Schema.String),
});
export type EditorChoice = typeof EditorChoice.Type;

export const EditorDescriptor = Schema.Struct({
  key: Schema.String,
  type: Schema.Literals(["select", "boolean"]),
  id: Schema.String,
  label: Schema.String,
  choices: Schema.Array(EditorChoice),
  currentBooleanValue: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
});
export type EditorDescriptor = typeof EditorDescriptor.Type;

export const CustomModelDraft = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  descriptors: Schema.Array(EditorDescriptor),
  nextKey: Schema.Number,
});
export type CustomModelDraft = typeof CustomModelDraft.Type;

/** `Label` is `string` once resolved; the table below holds `msg()` messages. */
export interface DescriptorPreset<Label = string> {
  readonly id: string;
  readonly label: Label;
  readonly type: "select" | "boolean";
  readonly choices?: ReadonlyArray<{
    readonly id: string;
    readonly label: Label;
    readonly isDefault?: boolean;
  }>;
}

const EFFORT_CHOICES = [
  { id: "low", label: msg({ context: "reasoning level" })`Low` },
  { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
  { id: "high", label: msg({ context: "reasoning level" })`High` },
  { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
] as const;

const DESCRIPTOR_PRESETS_BY_KIND: Partial<
  Record<string, ReadonlyArray<DescriptorPreset<string | Msg>>>
> = {
  codex: [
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
  claudeAgent: [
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
  cursor: [
    {
      id: "reasoning",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  pi: [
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
  opencode: [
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

/** The driver's presets with labels in the UI language, which is what a model stores. */
export function descriptorPresets(
  driver: string,
  m: M = mFallback,
): ReadonlyArray<DescriptorPreset> {
  return (DESCRIPTOR_PRESETS_BY_KIND[driver] ?? []).map(({ choices, ...preset }) => ({
    ...preset,
    label: m(preset.label),
    ...(choices
      ? { choices: choices.map((choice) => ({ ...choice, label: m(choice.label) })) }
      : {}),
  }));
}

/** Runs `build` with a fresh key and returns the draft with its counter moved on. */
const withKeys = <A>(
  draft: CustomModelDraft,
  build: (key: () => string) => A,
): { readonly value: A; readonly nextKey: number } => {
  let next = draft.nextKey;
  const value = build(() => `k${next++}`);
  return { value, nextKey: next };
};

const choiceFromPreset = (
  key: () => string,
  choice: { readonly id: string; readonly label: string; readonly isDefault?: boolean },
): EditorChoice => ({
  key: key(),
  id: choice.id,
  label: choice.label,
  isDefault: !!choice.isDefault,
});

const descriptorFromPreset = (key: () => string, preset: DescriptorPreset): EditorDescriptor => ({
  key: key(),
  type: preset.type,
  id: preset.id,
  label: preset.label,
  choices: (preset.choices ?? []).map((choice) => choiceFromPreset(key, choice)),
});

/** Custom entries lack runtime profiles for prompt-injected choices, so they aren't stored. */
function descriptorToEditor(
  key: () => string,
  descriptor: ProviderOptionDescriptor,
): EditorDescriptor {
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
    key: key(),
    type: descriptor.type,
    id: descriptor.id,
    label: descriptor.label,
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    ...(descriptor.type === "boolean" && descriptor.currentValue !== undefined
      ? { currentBooleanValue: descriptor.currentValue }
      : {}),
    choices: choices.map((option) => ({
      key: key(),
      id: option.id,
      label: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
      isDefault: option === defaultChoice,
    })),
  };
}

export function draftFromDefinition(entry: CustomModelDefinition): CustomModelDraft {
  const { value, nextKey } = withKeys(
    { slug: entry.slug, name: "", descriptors: [], nextKey: 0 },
    (key) =>
      (entry.capabilities?.optionDescriptors ?? []).map((descriptor) =>
        descriptorToEditor(key, descriptor),
      ),
  );
  return {
    slug: entry.slug,
    name: entry.name === entry.slug ? "" : entry.name,
    descriptors: value,
    nextKey,
  };
}

/** Claude context choices need runtime suffix mappings that custom entries don't carry. */
export function copyDescriptorsFrom(
  draft: CustomModelDraft,
  capabilities: ModelCapabilities | null | undefined,
  driver: string,
): CustomModelDraft {
  const { value, nextKey } = withKeys(draft, (key) =>
    (capabilities?.optionDescriptors ?? [])
      .filter((descriptor) => driver !== "claudeAgent" || descriptor.id !== "contextWindow")
      .map((descriptor) => descriptorToEditor(key, descriptor)),
  );
  return { ...draft, descriptors: value, nextKey };
}

/** Appends a preset's option, or an empty custom one when `preset` is null. */
export function addDescriptor(
  draft: CustomModelDraft,
  preset: DescriptorPreset | null,
): CustomModelDraft {
  const { value, nextKey } = withKeys(draft, (key) =>
    preset === null
      ? { key: key(), type: "select" as const, id: "", label: "", choices: [] }
      : descriptorFromPreset(key, preset),
  );
  return { ...draft, descriptors: [...draft.descriptors, value], nextKey };
}

export function updateDescriptor(
  draft: CustomModelDraft,
  key: string,
  patch: Partial<Omit<EditorDescriptor, "key">>,
): CustomModelDraft {
  return {
    ...draft,
    descriptors: draft.descriptors.map((descriptor) =>
      descriptor.key === key ? { ...descriptor, ...patch } : descriptor,
    ),
  };
}

/** apps/web's applyPresetId: a preset fills the option, "Custom…" clears its id. */
export function applyPreset(
  draft: CustomModelDraft,
  key: string,
  preset: DescriptorPreset | null,
): CustomModelDraft {
  if (preset === null) return updateDescriptor(draft, key, { id: "" });
  const { value, nextKey } = withKeys(draft, (mint) =>
    (preset.choices ?? []).map((choice) => choiceFromPreset(mint, choice)),
  );
  // A preset replaces the option whole, dropping what the old one carried.
  return {
    ...draft,
    descriptors: draft.descriptors.map((descriptor) =>
      descriptor.key === key
        ? { key, id: preset.id, label: preset.label, type: preset.type, choices: value }
        : descriptor,
    ),
    nextKey,
  };
}

export function removeDescriptor(draft: CustomModelDraft, key: string): CustomModelDraft {
  return {
    ...draft,
    descriptors: draft.descriptors.filter((descriptor) => descriptor.key !== key),
  };
}

export function addChoice(draft: CustomModelDraft, descriptorKey: string): CustomModelDraft {
  const { value, nextKey } = withKeys(draft, (key) => ({
    key: key(),
    id: "",
    label: "",
    isDefault: false,
  }));
  const descriptor = draft.descriptors.find((entry) => entry.key === descriptorKey);
  return descriptor === undefined
    ? draft
    : {
        ...updateDescriptor(draft, descriptorKey, { choices: [...descriptor.choices, value] }),
        nextKey,
      };
}

/** Marking a choice the default unmarks the others. */
export function updateChoice(
  draft: CustomModelDraft,
  descriptorKey: string,
  choiceKey: string,
  patch: Partial<Omit<EditorChoice, "key">>,
): CustomModelDraft {
  return {
    ...draft,
    descriptors: draft.descriptors.map((descriptor) =>
      descriptor.key !== descriptorKey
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
  };
}

export function removeChoice(
  draft: CustomModelDraft,
  descriptorKey: string,
  choiceKey: string,
): CustomModelDraft {
  const descriptor = draft.descriptors.find((entry) => entry.key === descriptorKey);
  return descriptor === undefined
    ? draft
    : updateDescriptor(draft, descriptorKey, {
        choices: descriptor.choices.filter((choice) => choice.key !== choiceKey),
      });
}

export function validateDraft(draft: CustomModelDraft, m: M = mFallback): string | null {
  const seenIds = new Set<string>();
  for (const [index, descriptor] of draft.descriptors.entries()) {
    const position = index + 1;
    const id = descriptor.id.trim();
    if (!id) return m(msg`Option ${{ position }} needs an id.`);
    if (seenIds.has(id)) return m(msg`Option ${{ position }}: id "${{ id }}" is used twice.`);
    seenIds.add(id);
    if (!descriptor.label.trim()) return m(msg`Option ${{ position }} needs a label.`);
    if (descriptor.type !== "select") continue;
    if (descriptor.choices.length === 0) {
      return m(msg`Option ${{ position }} needs at least one choice.`);
    }
    const seenChoices = new Set<string>();
    for (const choice of descriptor.choices) {
      const choiceId = choice.id.trim();
      if (!choiceId) return m(msg`Option ${{ position }} has a choice without a value.`);
      if (seenChoices.has(choiceId)) {
        return m(msg`Option ${{ position }}: choice "${{ choiceId }}" is used twice.`);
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
