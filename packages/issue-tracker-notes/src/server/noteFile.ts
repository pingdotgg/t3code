// @effect-diagnostics globalDate:off -- The note API takes plain Dates so it stays pure and callable outside Effect.
/**
 * A note is one Markdown file: YAML front matter, then the body. People and sync tools edit these
 * files too, so reading never throws, and rewriting edits the original YAML in place so keys,
 * order and comments a person added survive.
 */
import { isMap, parseDocument, stringify, type Document } from "yaml";

export type NoteStateValue = "open" | "in-progress" | "done";

export interface NoteFields {
  readonly id: string;
  readonly title: string;
  readonly state: NoteStateValue;
  readonly repository: string | null;
  readonly labels: ReadonlyArray<string>;
  /** ISO-8601 UTC. */
  readonly created: string;
  /** ISO-8601 UTC. */
  readonly updated: string;
}

export interface NoteDocument {
  readonly fields: NoteFields;
  readonly body: string;
  /** The text the document was parsed from, which `rewriteNote` edits. */
  readonly source: string;
}

const NOTE_STATES: ReadonlyArray<NoteStateValue> = ["open", "in-progress", "done"];

// A folded long title would stop being greppable and make diffs noisy.
const YAML_OPTIONS = { lineWidth: 0 } as const;

const FENCE = /^---[ \t]*\r?$/;
const HEADING = /^# +(\S.*?)[ \t]*$/m;
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";

interface FrontMatter {
  readonly yaml: Document.Parsed;
  readonly values: Record<string, unknown>;
  readonly bodyStart: number;
}

function readFrontMatter(text: string): FrontMatter | null {
  const lineEnd = (from: number) => {
    const at = text.indexOf("\n", from);
    return at === -1 ? text.length : at;
  };
  const firstEnd = lineEnd(0);
  if (!FENCE.test(text.slice(0, firstEnd))) return null;
  const yamlStart = firstEnd + 1;
  for (let pos = yamlStart; pos < text.length; pos = lineEnd(pos) + 1) {
    const end = lineEnd(pos);
    if (!FENCE.test(text.slice(pos, end))) continue;
    try {
      const yaml = parseDocument(text.slice(yamlStart, pos));
      if (yaml.errors.length > 0 || !isMap(yaml.contents)) return null;
      const values: unknown = yaml.toJS();
      if (typeof values !== "object" || values === null || Array.isArray(values)) return null;
      return {
        yaml,
        values: values as Record<string, unknown>,
        bodyStart: Math.min(end + 1, text.length),
      };
    } catch {
      return null;
    }
  }
  return null;
}

const isoOrEpoch = (date: Date) =>
  Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

const stringList = (value: unknown): ReadonlyArray<string> | null =>
  Array.isArray(value) && value.every((item): item is string => typeof item === "string")
    ? value
    : null;

export function parseNoteFile(
  text: string,
  fallback: { readonly key: string; readonly modified: Date },
): NoteDocument {
  const front = readFrontMatter(text);
  const body = front === null ? text : text.slice(front.bodyStart);
  const values = front?.values ?? {};
  const modified = isoOrEpoch(fallback.modified);
  return {
    fields: {
      id: nonEmptyString(values["id"]) ?? fallback.key,
      title: nonEmptyString(values["title"]) ?? HEADING.exec(body)?.[1] ?? fallback.key,
      state: NOTE_STATES.find((state) => state === values["state"]) ?? "open",
      repository: nonEmptyString(values["repository"]),
      labels: stringList(values["labels"]) ?? [],
      created: nonEmptyString(values["created"]) ?? modified,
      updated: nonEmptyString(values["updated"]) ?? modified,
    },
    body,
    source: text,
  };
}

export function serializeNewNote(fields: NoteFields, body: string): string {
  const yaml = stringify(
    {
      id: fields.id,
      title: fields.title,
      state: fields.state,
      repository: fields.repository,
      labels: fields.labels,
      created: fields.created,
      updated: fields.updated,
    },
    YAML_OPTIONS,
  );
  return `---\n${yaml}---\n${body}`;
}

/**
 * Applies `changes` to the note's own text. `updated` is stamped with the current time unless
 * given. A source without usable front matter keeps its whole text as the body behind a new block.
 */
export function rewriteNote(
  doc: NoteDocument,
  changes: Partial<Omit<NoteFields, "id" | "created">> & { readonly body?: string },
): string {
  const { body, ...fieldChanges } = changes;
  const edits: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fieldChanges)) {
    if (value !== undefined) edits[key] = value;
  }
  edits["updated"] ??= new Date().toISOString();

  const front = readFrontMatter(doc.source);
  if (front === null) {
    return serializeNewNote({ ...doc.fields, ...edits } as NoteFields, body ?? doc.source);
  }
  for (const [key, value] of Object.entries(edits)) front.yaml.setIn([key], value);
  return `---\n${front.yaml.toString(YAML_OPTIONS)}---\n${body ?? doc.source.slice(front.bodyStart)}`;
}

export function isNoteFileName(name: string): boolean {
  return (
    name.endsWith(".md") &&
    !name.startsWith(".") &&
    !name.includes(".tmp") &&
    !name.includes("~") &&
    !name.includes(".sync-conflict-") &&
    !name.includes(" (conflicted copy")
  );
}

export function newNoteKey(now: Date, random: () => number): string {
  const suffix = Array.from(
    { length: 8 },
    () => BASE36[Math.min(BASE36.length - 1, Math.floor(random() * BASE36.length))],
  ).join("");
  return `${now.toISOString().slice(0, 10)}-${suffix}`;
}

const GENERATED_KEY = /^\d{4}-\d{2}-\d{2}-[0-9a-z]{8}$/u;

/** True for the shape `newNoteKey` writes; a note a person named by hand has another stem. */
export function isGeneratedNoteKey(key: string): boolean {
  return GENERATED_KEY.test(key);
}
