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

type NameSelection = { start: number; end: number; collapsedFrom?: number };

/** Android's Paste action moves the caret to the end of the selection before replacing it. */
export function trackNameSelection(prev: NameSelection | null, next: NameSelection): NameSelection {
  return next.start === next.end && prev?.end === next.end
    ? { ...next, collapsedFrom: prev.collapsedFrom ?? prev.start }
    : next;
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
  readonly selectionBefore?: NameSelection | null;
}): string {
  const proposedLength = proposedText.trim().length;
  if (proposedLength <= ENVIRONMENT_NAME_MAX_LENGTH || proposedLength <= text.trim().length) {
    return proposedText;
  }
  const added = proposedText.length - text.length;
  let end = text.length;
  const earliest = Math.max(0, text.length - (afterCaret ?? text.length));
  while (end > earliest && text[end - 1] === proposedText[end - 1 + added]) end -= 1;
  const atBoundary = (offset: number) => sliceCodeUnits(text, offset).length === offset;
  while (!atBoundary(end)) end += 1;

  // A paste can repeat part of the name. Only match ranges that leave whole characters on both sides.
  let start = selectionBefore?.end === end ? selectionBefore.start : undefined;
  if (replacement && replacement.length >= added) {
    const removed = replacement.length - added;
    const last = afterCaret === undefined ? text.length : end;
    for (let to = Math.max(end, removed); to <= last; to += 1) {
      const from = to - removed;
      if (proposedText.startsWith(replacement, from) && atBoundary(from) && atBoundary(to)) {
        start = from;
        end = to;
        break;
      }
    }
  }
  // A keyboard may collapse the selection before reporting a replacement behind the caret.
  let commonPrefix = 0;
  while (commonPrefix < end && text[commonPrefix] === proposedText[commonPrefix]) commonPrefix += 1;
  if (start === end && start > commonPrefix) start = selectionBefore?.collapsedFrom;
  if (start === undefined || start > commonPrefix || !atBoundary(start)) {
    start = sliceCodeUnits(text, commonPrefix).length;
    // Without a range, only protect whole shared graphemes unless this was a pure insertion.
    if (start < end) start = sliceCodeUnits(proposedText, start).length;
  }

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
