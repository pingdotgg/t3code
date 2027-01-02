import type {
  ProviderOptionChoice,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
} from "@t3tools/contracts/model";
import type * as EffectAcpSchema from "effect-acp/compat";

export interface AcpSessionMode {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSessionModeState {
  readonly currentModeId: string;
  readonly availableModes: ReadonlyArray<AcpSessionMode>;
}

export type AcpSessionSetupResponse =
  | EffectAcpSchema.ForkSessionResponse
  | EffectAcpSchema.LoadSessionResponse
  | EffectAcpSchema.NewSessionResponse
  | EffectAcpSchema.ResumeSessionResponse;

export function parseSessionModeState(
  sessionResponse: AcpSessionSetupResponse,
): AcpSessionModeState | undefined {
  const modeConfig = sessionResponse.configOptions?.find(
    (option) => option.category === "mode" && option.type === "select",
  );
  const modes =
    sessionResponse.modes ??
    (modeConfig?.type === "select"
      ? {
          currentModeId: modeConfig.currentValue,
          availableModes: modeConfig.options
            .flatMap((option) => ("options" in option ? option.options : [option]))
            .map((option) => ({
              id: option.value,
              name: option.name,
              description: option.description,
            })),
        }
      : undefined);
  if (!modes) return undefined;
  const currentModeId = modes.currentModeId.trim();
  if (!currentModeId) {
    return undefined;
  }
  const availableModes: Array<AcpSessionMode> = [];
  for (const mode of modes.availableModes) {
    const id = mode.id.trim();
    const name = mode.name.trim();
    if (!id || !name) {
      continue;
    }
    const description = mode.description?.trim() || undefined;
    availableModes.push(
      description !== undefined
        ? ({ id, name, description } satisfies AcpSessionMode)
        : ({ id, name } satisfies AcpSessionMode),
    );
  }
  if (availableModes.length === 0) {
    return undefined;
  }
  return {
    currentModeId,
    availableModes,
  };
}

export const ACP_SESSION_MODE_OPTION_ID = "_t3/session-mode";

/** Encodes a valid empty ACP choice as a non-empty T3 ID; map back before applying. */
export const ACP_EMPTY_OPTION_VALUE = "_t3/empty";

const MAX_OPTION_DESCRIPTORS = 16;
const MAX_OPTION_CHOICES = 256;
const MAX_TEXT_LENGTH = 256;
const MAX_DESCRIPTION_LENGTH = 1_024;

const boundedText = (value: string | null | undefined, maximumLength: number): string =>
  (value ?? "").trim().slice(0, maximumLength);

const boundedOpaqueValue = (value: string, maximumLength: number): string | undefined =>
  value.length > 0 && value === value.trim() && value.length <= maximumLength ? value : undefined;

// Longer than MAX_TEXT_LENGTH, so no advertised value is ever offered under this ID.
export const ACP_LITERAL_EMPTY_OPTION_VALUE = `${ACP_EMPTY_OPTION_VALUE}/`.padEnd(257, "_");
/** The T3 choice ID for an ACP select value, or undefined when T3 cannot offer it. */
export const acpChoiceId = (value: string): string | undefined =>
  value === ""
    ? ACP_EMPTY_OPTION_VALUE
    : value === ACP_EMPTY_OPTION_VALUE
      ? ACP_LITERAL_EMPTY_OPTION_VALUE
      : boundedOpaqueValue(value, MAX_TEXT_LENGTH);

/** Mistral Vibe 3.1 sends its reasoning level under `thinking`, a category ACP reserves but never defined. */
export const isAcpThoughtLevelOption = (
  option: Pick<EffectAcpSchema.SessionConfigOption, "category" | "type">,
): boolean =>
  option.category === "thought_level" ||
  (option.category === "thinking" && option.type === "select");

export function flattenSelectChoices(
  options: EffectAcpSchema.SessionConfigSelectOptions,
): ReadonlyArray<EffectAcpSchema.SessionConfigSelectOption> {
  return options.flatMap((candidate) => ("value" in candidate ? [candidate] : candidate.options));
}

function selectChoices(
  candidates: ReadonlyArray<{
    readonly value: string;
    readonly name: string;
    readonly description?: string | null | undefined;
  }>,
  currentValue: string | undefined,
): ReadonlyArray<ProviderOptionChoice> {
  const seen = new Set<string>();
  const choices: Array<ProviderOptionChoice> = [];
  for (const candidate of candidates) {
    const id = acpChoiceId(candidate.value);
    if (id === undefined || seen.has(id)) continue;
    // Past the cap only the active choice is added, as one extra row: replacing a row
    // would make a saved pick of it unknown.
    if (choices.length >= MAX_OPTION_CHOICES && id !== currentValue) continue;
    seen.add(id);
    const description = boundedText(candidate.description, MAX_DESCRIPTION_LENGTH);
    choices.push({
      id,
      label: boundedText(candidate.name, MAX_TEXT_LENGTH) || candidate.value || id,
      ...(description ? { description } : {}),
    });
    if (
      choices.length >= MAX_OPTION_CHOICES &&
      (currentValue === undefined || seen.has(currentValue))
    ) {
      break;
    }
  }
  return choices;
}

// The extra row for an active choice is left out, so the same list with another
// active choice still compares equal.
const cappedChoiceIds = (choices: ReadonlyArray<ProviderOptionChoice>): ReadonlyArray<string> =>
  choices.slice(0, MAX_OPTION_CHOICES).map((choice) => choice.id);

type AcpSelectConfigOption = Extract<EffectAcpSchema.SessionConfigOption, { type: "select" }>;
/** Omit `currentValue` when it is unknown; `""` would claim a valid empty choice. */
type AcpSelectConfigOptionInput = Omit<AcpSelectConfigOption, "currentValue"> & {
  readonly currentValue?: string | undefined;
};

export function acpProviderOptionDescriptors(input: {
  readonly configOptions:
    | ReadonlyArray<EffectAcpSchema.SessionConfigOption | AcpSelectConfigOptionInput>
    | null
    | undefined;
  readonly modeState: AcpSessionModeState | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const descriptors: Array<ProviderOptionDescriptor> = [];
  const seen = new Set<string>();
  const mirroredModeChoiceSets: Array<ReadonlySet<string>> = [];
  let hasModeCategory = false;

  for (const option of input.configOptions ?? []) {
    // Model and collaboration_mode choices use T3 model and interaction controls.
    if (option.category === "model" || option.category === "collaboration_mode") {
      continue;
    }
    const id = boundedOpaqueValue(option.id, MAX_TEXT_LENGTH);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const description = boundedText(option.description, MAX_DESCRIPTION_LENGTH);
    const base = {
      id,
      label: boundedText(option.name, MAX_TEXT_LENGTH) || id,
      ...(description ? { description } : {}),
    } as const;
    if (option.type === "boolean") {
      if (option.category === "mode") hasModeCategory = true;
      descriptors.push({
        ...base,
        type: "boolean",
        currentValue: option.currentValue,
        ...(option.category === "mode" ? { role: "mode" as const } : {}),
      });
      if (descriptors.length === MAX_OPTION_DESCRIPTORS) return descriptors;
      continue;
    }
    const currentValue =
      option.currentValue === undefined ? undefined : acpChoiceId(option.currentValue);
    const choices = selectChoices(flattenSelectChoices(option.options), currentValue);
    if (choices.length === 0) {
      seen.delete(id);
      continue;
    }
    if (option.category === "mode") hasModeCategory = true;
    const isThoughtLevel = isAcpThoughtLevelOption(option);
    if (isThoughtLevel) {
      mirroredModeChoiceSets.push(new Set(cappedChoiceIds(choices)));
    }
    descriptors.push({
      ...base,
      type: "select",
      options: choices,
      ...(currentValue && choices.some((choice) => choice.id === currentValue)
        ? { currentValue }
        : {}),
      ...(isThoughtLevel
        ? { role: "reasoning" as const }
        : option.category === "mode"
          ? { role: "mode" as const }
          : {}),
    });
    if (descriptors.length === MAX_OPTION_DESCRIPTORS) return descriptors;
  }

  const modeState = input.modeState;
  if (modeState !== undefined && !hasModeCategory) {
    const currentValue = acpChoiceId(modeState.currentModeId);
    const choices = selectChoices(
      modeState.availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description,
      })),
      currentValue,
    );
    // Some agents duplicate modes in config options; show each control once.
    const modeIds = cappedChoiceIds(choices);
    const duplicatesKnownModeDescriptor = mirroredModeChoiceSets.some(
      (choiceIds) => choiceIds.size === modeIds.length && modeIds.every((id) => choiceIds.has(id)),
    );
    if (
      choices.length > 1 &&
      !duplicatesKnownModeDescriptor &&
      !seen.has(ACP_SESSION_MODE_OPTION_ID)
    ) {
      descriptors.push({
        id: ACP_SESSION_MODE_OPTION_ID,
        label: "Mode",
        description: "Session mode advertised by the ACP agent.",
        type: "select",
        options: choices,
        ...(currentValue && choices.some((choice) => choice.id === currentValue)
          ? { currentValue }
          : {}),
        role: "mode",
      });
    }
  }

  return descriptors.slice(0, MAX_OPTION_DESCRIPTORS);
}

/** The session's current values under the IDs `acpProviderOptionDescriptors` gives them. */
export function acpSessionOptionValues(input: {
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly modeState: AcpSessionModeState | undefined;
}): ReadonlyArray<ProviderOptionSelection> {
  const values: Array<ProviderOptionSelection> = [];
  const seen = new Set<string>();
  let hasModeCategory = false;
  for (const option of input.configOptions) {
    if (values.length === MAX_OPTION_DESCRIPTORS) return values;
    if (option.category === "model" || option.category === "collaboration_mode") continue;
    const id = boundedOpaqueValue(option.id, MAX_TEXT_LENGTH);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    if (option.category === "mode") hasModeCategory = true;
    const value =
      option.type === "boolean" ? option.currentValue : acpChoiceId(option.currentValue);
    if (value !== undefined) values.push({ id, value });
  }
  const modeId =
    input.modeState === undefined || hasModeCategory || seen.has(ACP_SESSION_MODE_OPTION_ID)
      ? undefined
      : acpChoiceId(input.modeState.currentModeId);
  if (modeId !== undefined && values.length < MAX_OPTION_DESCRIPTORS) {
    values.push({ id: ACP_SESSION_MODE_OPTION_ID, value: modeId });
  }
  return values;
}
