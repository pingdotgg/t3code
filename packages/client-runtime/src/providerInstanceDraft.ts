import type { ProviderInstanceConfig } from "@t3tools/contracts";

import {
  type ProviderInstanceDescription,
  withProviderAccentColor,
  withProviderConfig,
  withProviderDisplayName,
} from "./providerInstanceSettings.ts";
import {
  commandArgumentsEqual,
  configuredCommandArgs,
  nextProviderConfigWithFieldValue,
  readProviderConfigString,
} from "./providerSettingsForm.ts";
import { normalizeProviderAccentColor } from "./state/providerInstanceDisplay.ts";

const HEX_COLOR = /^#[\da-f]{6}$/i;
let addedArguments = 0;

/** A text setting of the instance page: one of its own, or a driver field by key. */
export type ProviderTextId = "displayName" | "accentColor" | `config.${string}`;

export interface ProviderArgumentRow {
  readonly id: string;
  readonly value: string;
}

/**
 * Text typed on an instance's page and not saved yet. It holds only what differs from the saved
 * settings, and is applied to the latest ones, so a switch saved meanwhile is kept.
 */
export interface ProviderInstanceDraft {
  readonly texts: Readonly<Partial<Record<ProviderTextId, string>>>;
  readonly args: ReadonlyArray<ProviderArgumentRow> | null;
  /** Changes when a text is replaced from outside its input, which then has to be mounted again. */
  readonly revision: number;
}

export const EMPTY_PROVIDER_DRAFT: ProviderInstanceDraft = { texts: {}, args: null, revision: 0 };

export const hasProviderDraft = ({ texts, args }: ProviderInstanceDraft): boolean =>
  args !== null || Object.keys(texts).length > 0;

export const clearedProviderDraft = ({ revision }: ProviderInstanceDraft) => ({
  ...EMPTY_PROVIDER_DRAFT,
  revision: revision + 1,
});

export function savedProviderText(instance: ProviderInstanceConfig, id: ProviderTextId): string {
  if (id === "displayName") return instance.displayName ?? "";
  if (id === "accentColor") return normalizeProviderAccentColor(instance.accentColor) ?? "";
  return readProviderConfigString(instance.config, id.slice("config.".length));
}

export function withProviderDraftText(
  draft: ProviderInstanceDraft,
  instance: ProviderInstanceConfig,
  id: ProviderTextId,
  text: string,
): ProviderInstanceDraft {
  const { [id]: _previous, ...rest } = draft.texts;
  return {
    ...draft,
    texts: text === savedProviderText(instance, id) ? rest : { ...rest, [id]: text },
  };
}

/** Drops one text, such as a typed color once a swatch is picked. */
export function withoutProviderDraftText(
  draft: ProviderInstanceDraft,
  id: ProviderTextId,
): ProviderInstanceDraft {
  const { [id]: _dropped, ...texts } = draft.texts;
  return { ...draft, texts, revision: draft.revision + 1 };
}

const savedArgumentRows = (instance: ProviderInstanceConfig): ReadonlyArray<ProviderArgumentRow> =>
  configuredCommandArgs(instance.config).map((value, index) => ({
    id: `${index}:${value}`,
    value,
  }));

export const providerArgumentRows = (
  draft: ProviderInstanceDraft,
  instance: ProviderInstanceConfig,
): ReadonlyArray<ProviderArgumentRow> => draft.args ?? savedArgumentRows(instance);

export const newProviderArgument = (): ProviderArgumentRow => ({
  id: `added:${addedArguments++}`,
  value: "",
});

export function withProviderDraftArguments(
  draft: ProviderInstanceDraft,
  instance: ProviderInstanceConfig,
  rows: ReadonlyArray<ProviderArgumentRow>,
): ProviderInstanceDraft {
  const saved = savedArgumentRows(instance);
  const unchanged =
    rows.length === saved.length &&
    rows.every((row, index) => row.id === saved[index]?.id && row.value === saved[index]?.value);
  return { ...draft, args: unchanged ? null : rows };
}

/** The texts that cannot be saved. An empty one clears its setting, and a locked one is left out. */
export function providerDraftProblems(
  draft: ProviderInstanceDraft,
  { configFields, locks }: Pick<ProviderInstanceDescription, "configFields" | "locks">,
): ReadonlySet<ProviderTextId> {
  const problems = new Set<ProviderTextId>();
  const color = draft.texts.accentColor?.trim();
  if (color && !HEX_COLOR.test(color)) problems.add("accentColor");
  for (const field of configFields) {
    if (locks?.configKeys.has(field.key)) continue;
    const text = draft.texts[`config.${field.key}`];
    if (text !== undefined && text.trim() !== "" && field.accepts?.(text) === false) {
      problems.add(`config.${field.key}`);
    }
  }
  return problems;
}

/** The latest saved instance with the draft on top. Fields no longer shown, or locked, stay as saved. */
export function applyProviderDraft(
  draft: ProviderInstanceDraft,
  {
    instance,
    configFields,
    hasCommandArguments,
    locks,
  }: Pick<
    ProviderInstanceDescription,
    "instance" | "configFields" | "hasCommandArguments" | "locks"
  >,
): ProviderInstanceConfig {
  const { texts, args } = draft;
  let next = instance;
  if (texts.displayName !== undefined) next = withProviderDisplayName(next, texts.displayName);
  if (texts.accentColor !== undefined) next = withProviderAccentColor(next, texts.accentColor);
  for (const field of configFields) {
    const text = texts[`config.${field.key}`];
    if (text === undefined || locks?.configKeys.has(field.key)) continue;
    next = withProviderConfig(next, nextProviderConfigWithFieldValue(next.config, field, text));
  }
  if (args !== null && hasCommandArguments && !locks?.configKeys.has("commandArgs")) {
    const commandArgs = args.map((row) => row.value).filter((value) => value !== "");
    if (!commandArgumentsEqual(commandArgs, configuredCommandArgs(next.config))) {
      next = withProviderConfig(next, {
        ...(next.config as Record<string, unknown> | undefined),
        commandArgs,
      });
    }
  }
  return next;
}
