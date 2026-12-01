import { ModelSelection } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80));
const PresetChange = Schema.Struct({
  id: Schema.Int,
  at: Schema.Number,
  name: Name,
  before: Schema.NullOr(ModelSelection),
  after: Schema.NullOr(ModelSelection),
});
const PresetDocument = Schema.Struct({
  presets: Schema.Array(Schema.Struct({ name: Name, selection: ModelSelection })).check(
    Schema.isMaxLength(30),
  ),
  changes: Schema.Array(PresetChange).check(Schema.isMaxLength(20)),
});
const decodePresetDocument = Schema.decodeUnknownSync(PresetDocument);
const encodePresetDocument = Schema.encodeSync(PresetDocument);
type PresetDocument = typeof PresetDocument.Type;
export type PresetChange = typeof PresetChange.Type;
const retentionMs = 30 * 24 * 60 * 60 * 1000;
const historyLimit = 20;

export function readPresetDocument(stored: string): PresetDocument {
  try {
    return decodePresetDocument(JSON.parse(stored));
  } catch {
    return { presets: [], changes: [] };
  }
}

export function writePresetDocument(document: PresetDocument): string {
  return JSON.stringify(encodePresetDocument(document));
}

function replacePreset(document: PresetDocument, name: string, selection: ModelSelection | null) {
  if (selection === null) return document.presets.filter((preset) => preset.name !== name);
  const replacement = { name, selection };
  return document.presets.some((preset) => preset.name === name)
    ? document.presets.map((preset) => (preset.name === name ? replacement : preset))
    : [...document.presets, replacement];
}

export function savePreset(
  document: PresetDocument,
  name: string,
  selection: ModelSelection | null,
  now: number,
): PresetDocument {
  const id = Math.max(0, ...document.changes.map((change) => change.id)) + 1;
  const before = document.presets.find((preset) => preset.name === name)?.selection ?? null;
  if (Equal.equals(before, selection)) return document;
  return {
    presets: replacePreset(document, name, selection),
    changes: [
      { id, at: now, name, before, after: selection },
      ...document.changes.filter(({ at }) => at > now - retentionMs),
    ].slice(0, historyLimit),
  };
}

export function canUndoPreset(document: PresetDocument, change: PresetChange) {
  const current = document.presets.find((preset) => preset.name === change.name)?.selection ?? null;
  return Equal.equals(current, change.after);
}

export function undoPreset(document: PresetDocument, id: number, now: number): PresetDocument {
  const change = document.changes.find((change) => change.id === id);
  if (
    !change ||
    change.at <= now - retentionMs ||
    change.at > now ||
    !canUndoPreset(document, change)
  ) {
    return document;
  }
  return {
    presets: replacePreset(document, change.name, change.before),
    changes: document.changes.filter((change) => change.id !== id),
  };
}
