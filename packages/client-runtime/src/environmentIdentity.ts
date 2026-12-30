import {
  type EnvironmentMachineKind,
  type ExecutionEnvironmentDescriptor,
  ENVIRONMENT_NAME_MAX_LENGTH,
} from "@t3tools/contracts/environment";
import { graphemeCutIndex, sliceCodeUnits, trimToCodeUnits } from "@t3tools/shared/String";
import { mSource, msg, type M, type Msg } from "gt-i18n";

export const ENVIRONMENT_MACHINE_KIND_LABELS: Record<EnvironmentMachineKind, string | Msg> = {
  server: msg({ context: "machine type" })`Server`,
  cloud: msg("Cloud VM"),
  linux: msg("Linux/WSL"),
  desktop: msg({ context: "machine type" })`Desktop`,
  laptop: msg("Laptop"),
  "mac-mini": msg("Mini PC"),
  "mac-studio": msg("Workstation"),
};

interface EnvironmentIdentityAccess {
  /** Null while this device is not connected to the environment. */
  readonly environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null;
  readonly canWriteSettings: boolean;
}

const NO_PERMISSION = msg("Your session on this environment cannot change its settings.");

/** Why the environment can't be renamed from here, or null. */
export function environmentRenameLock(
  { environment, canWriteSettings }: EnvironmentIdentityAccess,
  resolve: M = mSource,
): string | null {
  if (environment === null) return resolve(msg("Connect to this environment to rename it."));
  if (environment.capabilities.environmentName !== true)
    return resolve(msg("Update T3 Code on this environment to rename it."));
  return canWriteSettings ? null : resolve(NO_PERMISSION);
}

/** Why the environment's icon can't be changed from here, or null. */
export function environmentIconLock(
  { environment, canWriteSettings }: EnvironmentIdentityAccess,
  resolve: M = mSource,
): string | null {
  if (environment === null) return resolve(msg("Connect to this environment to change its icon."));
  return canWriteSettings ? null : resolve(NO_PERMISSION);
}

/**
 * Keeps an environment name field within `ENVIRONMENT_NAME_MAX_LENGTH` UTF-16 code units without
 * splitting a surrogate pair or grapheme cluster, and without deleting text outside the edit.
 */
export function resolveEnvironmentNameEdit(edit: {
  readonly text: string;
  readonly proposedText: string;
}): string {
  const { text, proposedText } = edit;
  if (proposedText.length <= ENVIRONMENT_NAME_MAX_LENGTH || proposedText.length <= text.length) {
    return proposedText;
  }
  const characters: string[] = [];
  const offsets: number[] = [0];
  let offset = 0;
  for (const character of text) {
    characters.push(character);
    offset += character.length;
    offsets.push(offset);
  }
  let rawStart = 0;
  while (
    rawStart < text.length &&
    rawStart < proposedText.length &&
    text.charCodeAt(rawStart) === proposedText.charCodeAt(rawStart)
  ) {
    rawStart += 1;
  }
  let cpStart = 0;
  while (cpStart < characters.length && (offsets[cpStart + 1] ?? Infinity) <= rawStart) {
    cpStart += 1;
  }
  cpStart = graphemeCutIndex(characters, cpStart);
  const start = offsets[cpStart] ?? 0;

  let rawEnd = 0;
  while (
    rawEnd < text.length - start &&
    rawEnd < proposedText.length - start &&
    text.charCodeAt(text.length - 1 - rawEnd) ===
      proposedText.charCodeAt(proposedText.length - 1 - rawEnd)
  ) {
    rawEnd += 1;
  }
  const rawSuffixStart = text.length - rawEnd;
  let cpSuffix = cpStart;
  while (cpSuffix < characters.length && (offsets[cpSuffix] ?? 0) < rawSuffixStart) {
    cpSuffix += 1;
  }
  while (cpSuffix < characters.length && graphemeCutIndex(characters, cpSuffix) !== cpSuffix) {
    cpSuffix += 1;
  }
  const end = text.length - (offsets[cpSuffix] ?? text.length);

  const budget = ENVIRONMENT_NAME_MAX_LENGTH - end;
  if (budget <= start) return text;
  const cut = sliceCodeUnits(proposedText.slice(0, proposedText.length - end), budget);
  if (cut.length <= start) return text;
  return `${cut}${text.slice(text.length - end)}`;
}

/**
 * The name to save for what was typed, or null when it changes nothing. An empty name is valid: it
 * gives the environment its machine's name.
 */
export function environmentNameToSave(typed: string, currentLabel: string): string | null {
  const trimmed = typed.trim();
  if (trimmed === currentLabel) return null;
  const name = trimToCodeUnits(trimmed, ENVIRONMENT_NAME_MAX_LENGTH);
  return name === currentLabel ? null : name;
}
