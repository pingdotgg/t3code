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

function commonPrefixLength(a: string, b: string, limit: number): number {
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function commonSuffixLength(a: string, b: string, limit: number): number {
  let i = 0;
  while (i < limit && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i += 1;
  return i;
}

function isGraphemeBoundary(
  characters: readonly string[],
  offsets: readonly number[],
  rawOffset: number,
): boolean {
  if (rawOffset === 0 || rawOffset === offsets[characters.length]) return true;
  let cp = 0;
  while (cp < characters.length && (offsets[cp] ?? 0) < rawOffset) cp += 1;
  return offsets[cp] === rawOffset && graphemeCutIndex(characters, cp) === cp;
}

function snapPrefixCp(
  characters: readonly string[],
  offsets: readonly number[],
  rawOffset: number,
): number {
  let cp = 0;
  while (cp < characters.length && (offsets[cp + 1] ?? Infinity) <= rawOffset) cp += 1;
  return graphemeCutIndex(characters, cp);
}

function snapSuffixCp(
  characters: readonly string[],
  offsets: readonly number[],
  rawOffset: number,
  minCp: number,
): number {
  let cp = minCp;
  while (cp < characters.length && (offsets[cp] ?? 0) < rawOffset) cp += 1;
  while (cp < characters.length && graphemeCutIndex(characters, cp) !== cp) cp += 1;
  return cp;
}

function normalizeSelection(
  selection: { readonly start: number; readonly end: number },
  textLength: number,
): { readonly rawStart: number; readonly rawSuffixStart: number } | null {
  const rawStart = Math.min(selection.start, selection.end);
  const rawSuffixStart = Math.max(selection.start, selection.end);
  if (
    !Number.isInteger(rawStart) ||
    !Number.isInteger(rawSuffixStart) ||
    rawStart < 0 ||
    rawSuffixStart > textLength
  ) {
    return null;
  }
  return { rawStart, rawSuffixStart };
}

function findReplacementRange(
  text: string,
  proposedText: string,
  replacement: string,
  characters: readonly string[],
  offsets: readonly number[],
  selection?: { readonly start: number; readonly end: number },
): { readonly rawStart: number; readonly rawSuffixStart: number } | null {
  const deleted = text.length + replacement.length - proposedText.length;
  if (deleted < 0 || deleted > text.length) return null;
  const maxKeep = text.length - deleted;
  const maxStart = commonPrefixLength(text, proposedText, maxKeep);
  const minStart = maxKeep - commonSuffixLength(text, proposedText, maxKeep);
  const hint = selection === undefined ? null : normalizeSelection(selection, text.length);
  let bestBoundary: number | null = null;
  let bestBoundaryDistance = Infinity;
  let bestFallback: number | null = null;
  let bestFallbackDistance = Infinity;
  for (let start = minStart; start <= maxStart; start += 1) {
    if (!proposedText.startsWith(replacement, start)) continue;
    const distance =
      hint === null
        ? 0
        : Math.abs(start - hint.rawStart) + Math.abs(start + deleted - hint.rawSuffixStart);
    if (
      isGraphemeBoundary(characters, offsets, start) &&
      isGraphemeBoundary(characters, offsets, start + deleted)
    ) {
      if (hint === null) return { rawStart: start, rawSuffixStart: start + deleted };
      if (distance < bestBoundaryDistance) {
        bestBoundary = start;
        bestBoundaryDistance = distance;
      }
      continue;
    }
    if (distance < bestFallbackDistance) {
      bestFallback = start;
      bestFallbackDistance = distance;
    }
  }
  const chosen = bestBoundary ?? bestFallback;
  return chosen === null ? null : { rawStart: chosen, rawSuffixStart: chosen + deleted };
}

function findSelectionRange(
  text: string,
  proposedText: string,
  selection: { readonly start: number; readonly end: number },
  replacement: string | undefined,
): { readonly rawStart: number; readonly rawSuffixStart: number } | null {
  const normalized = normalizeSelection(selection, text.length);
  if (normalized === null) return null;
  const { rawStart, rawSuffixStart } = normalized;
  const suffixLength = text.length - rawSuffixStart;
  if (
    rawStart + suffixLength > proposedText.length ||
    !proposedText.startsWith(text.slice(0, rawStart)) ||
    !proposedText.endsWith(text.slice(rawSuffixStart))
  ) {
    return null;
  }
  if (
    replacement !== undefined &&
    (proposedText.length - rawStart - suffixLength !== replacement.length ||
      !proposedText.startsWith(replacement, rawStart))
  ) {
    return null;
  }
  return normalized;
}

/**
 * Keeps an environment name field within `ENVIRONMENT_NAME_MAX_LENGTH` UTF-16 code units without
 * splitting a surrogate pair or grapheme cluster, and without deleting text outside the edit.
 */
export function resolveEnvironmentNameEdit(edit: {
  readonly text: string;
  readonly proposedText: string;
  /** What the edit inserts. Missing when an edit ends a composition or comes from onChangeText. */
  readonly replacement?: string;
  /** UTF-16 selection in `text` before the edit; disambiguates repeated text when `replacement` matches multiple offsets. */
  readonly selection?: { readonly start: number; readonly end: number };
}): string {
  const { text, proposedText, replacement, selection } = edit;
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

  const range =
    (selection !== undefined
      ? findSelectionRange(text, proposedText, selection, replacement)
      : null) ??
    (replacement !== undefined
      ? findReplacementRange(text, proposedText, replacement, characters, offsets, selection)
      : null);

  let start: number;
  let end: number;
  if (range !== null) {
    const cpStart = snapPrefixCp(characters, offsets, range.rawStart);
    const cpSuffix = snapSuffixCp(characters, offsets, range.rawSuffixStart, cpStart);
    start = offsets[cpStart] ?? 0;
    end = text.length - (offsets[cpSuffix] ?? text.length);
  } else {
    const rawPrefix = commonPrefixLength(text, proposedText, text.length);
    const rawSuffix = commonSuffixLength(text, proposedText, text.length);
    const prefCp = snapPrefixCp(characters, offsets, rawPrefix);
    const sufCp = snapSuffixCp(characters, offsets, text.length - rawSuffix, 0);
    const prefStart = offsets[prefCp] ?? 0;
    const sufEnd = text.length - (offsets[sufCp] ?? text.length);
    if (prefCp <= sufCp) {
      start = prefStart;
      end = sufEnd;
    } else if (sufEnd >= prefStart) {
      start = text.length - sufEnd;
      end = sufEnd;
    } else {
      start = prefStart;
      end = text.length - prefStart;
    }
  }

  const budget = ENVIRONMENT_NAME_MAX_LENGTH - end;
  if (budget <= start) return text;
  let cut = sliceCodeUnits(proposedText.slice(0, proposedText.length - end), budget);
  const suffix = text.slice(text.length - end);
  if (end > 0 && cut.length > start) {
    const cutChars = Array.from(cut);
    const suffixChars = Array.from(suffix);
    let cutCp = cutChars.length;
    while (cutCp > 0) {
      const safeCp = graphemeCutIndex([...cutChars.slice(0, cutCp), ...suffixChars], cutCp);
      if (safeCp === cutCp) break;
      cutCp = safeCp;
    }
    if (cutCp < cutChars.length) {
      cut = cutChars.slice(0, cutCp).join("");
    }
  }
  if (cut.length <= start) return text;
  return `${cut}${suffix}`;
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
