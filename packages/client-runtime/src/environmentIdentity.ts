import {
  type EnvironmentMachineKind,
  type ExecutionEnvironmentDescriptor,
  ENVIRONMENT_NAME_MAX_LENGTH,
} from "@t3tools/contracts/environment";
import { sliceCodeUnits, trimToCodeUnits } from "@t3tools/shared/String";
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
 * The text a name field accepts for an edit. An edit past the limit keeps the text around it and as
 * much of what it inserts as fits in whole graphemes. The platforms' own length limits cut flags,
 * joined emoji and, on Android, surrogate pairs in half. Spaces around the name do not count, since
 * saving drops them.
 */
export function resolveEnvironmentNameEdit({
  text,
  proposedText,
  replacement,
  afterCaret,
  selectionBefore,
}: {
  readonly text: string;
  readonly proposedText: string;
  /** What the edit inserts, where the platform reports it. */
  readonly replacement?: string | null;
  /** How much of `proposedText` follows the caret. */
  readonly afterCaret?: number;
  /** Last reported selection in `text`, before the change event. */
  readonly selectionBefore?: { readonly start: number; readonly end: number } | null;
}): string {
  const proposedLength = proposedText.trim().length;
  if (proposedLength <= ENVIRONMENT_NAME_MAX_LENGTH || proposedLength <= text.trim().length) {
    return proposedText;
  }
  const added = proposedText.length - text.length;
  let end = text.length;
  while (end > 0 && text[end - 1] === proposedText[end - 1 + added]) end -= 1;
  // An insert can end like the text before it. Without a hint, all the text that can follow the edit
  // is kept, so none of the name is lost.
  if (afterCaret !== undefined) {
    end = Math.max(end, text.length - afterCaret);
  } else if (replacement) {
    while (end < text.length && !proposedText.slice(0, end + added).endsWith(replacement)) end += 1;
  }
  // The replacement can start with the same emoji it replaces, then add a modifier.
  const editStart =
    replacement && proposedText.endsWith(replacement, end + added)
      ? end + added - replacement.length
      : selectionBefore?.end === end
        ? selectionBefore.start
        : undefined;
  // Different emoji can share a surrogate, so both ends of the edit move out to whole graphemes.
  while (sliceCodeUnits(text, end).length !== end) end += 1;
  let start = 0;
  while (start < (editStart ?? end) && text[start] === proposedText[start]) start += 1;
  start = sliceCodeUnits(text, start).length;
  // Without a range, only protect whole shared graphemes unless this was a pure insertion.
  if (editStart === undefined && start < end) start = sliceCodeUnits(proposedText, start).length;

  const suffix = text.slice(end);
  const leadingSpace = proposedText.length - proposedText.trimStart().length;
  const kept = sliceCodeUnits(
    proposedText.slice(0, proposedText.length - suffix.length),
    leadingSpace + ENVIRONMENT_NAME_MAX_LENGTH - suffix.trimEnd().length,
  );
  return (kept.length > start ? kept : text.slice(0, start)) + suffix;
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
