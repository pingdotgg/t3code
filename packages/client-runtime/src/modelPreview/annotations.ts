import { composerFileLinkPath } from "@t3tools/shared/composerTrigger";
import { modelPreviewKind } from "@t3tools/shared/filePreview";
import {
  markdownFileLinkDestination,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
  safeDecodeURIComponent,
  splitMarkdownLinkSearchAndHash,
} from "@t3tools/shared/markdownLinks";

export type Vec3 = readonly [number, number, number];

/** An orbit camera: where it sits and the point it turns around, in scene coordinates. */
export interface ModelCameraView {
  readonly position: Vec3;
  readonly target: Vec3;
}

/** A numbered note on a surface point, in the model's own coordinates. */
export interface ModelNote {
  readonly id: string;
  /** Kept after a deletion so a sent capture's numbers still match. */
  readonly number: number;
  readonly text: string;
  readonly point: Vec3;
  readonly normal: Vec3;
  /** Placed on an earlier revision of the file, so the point may no longer be on the surface. */
  readonly stale: boolean;
}

const VIEW_HASH_PREFIX = "#view=";

/** Writes each coordinate in full, so the link reopens the camera exactly where it was. */
export function formatModelViewHash(view: ModelCameraView): string {
  return VIEW_HASH_PREFIX + [...view.position, ...view.target].map(String).join(",");
}

/** Reads a `#view=` fragment as `formatModelViewHash` writes it; null for anything else. */
export function parseModelViewHash(hash: string): ModelCameraView | null {
  const decoded = safeDecodeURIComponent(hash);
  if (!decoded.startsWith(VIEW_HASH_PREFIX)) return null;
  const parts = decoded.slice(VIEW_HASH_PREFIX.length).split(",");
  if (parts.length !== 6 || parts.some((part) => part.trim() === "")) return null;
  const values = parts.map(Number);
  if (!values.every(Number.isFinite)) return null;
  const [px, py, pz, tx, ty, tz] = values as [number, number, number, number, number, number];
  // A camera on its own target has no direction to look in.
  if (px === tx && py === ty && pz === tz) return null;
  return { position: [px, py, pz], target: [tx, ty, tz] };
}

/** A markdown destination that opens the workspace model `path` at `view`. */
export function modelViewHref(path: string, view: ModelCameraView): string {
  return markdownFileLinkDestination(path) + formatModelViewHash(view);
}

/** The workspace model and camera a `modelViewHref` link names; null for any other link. */
export function modelViewFromHref(
  href: string,
): { readonly path: string; readonly view: ModelCameraView } | null {
  const destination = normalizeMarkdownLinkDestination(href);
  const view = parseModelViewHash(splitMarkdownLinkSearchAndHash(destination).hash);
  const target = view ? parseMarkdownFileLink(destination) : null;
  if (!view || !target || !modelPreviewKind({ name: target.path })) return null;
  const encodedPath = destination.slice(0, destination.indexOf("#"));
  return { path: composerFileLinkPath(encodedPath, target.path), view };
}

// Chat attachments have no workspace path to reopen, so their notes name the file under a
// scheme that never parses as a file link.
const ATTACHMENT_URL_PREFIX = "model-attachment:";

/** Where a model annotation points: a workspace link with its camera, or a chat attachment. */
export function modelAnnotationUrl(input: {
  readonly name: string;
  readonly path: string | null;
  readonly view: ModelCameraView;
}): string {
  return input.path === null
    ? ATTACHMENT_URL_PREFIX + encodeURIComponent(input.name)
    : modelViewHref(input.path, input.view);
}

export interface ModelAnnotationTarget {
  readonly path: string | null;
  readonly name: string;
  readonly view: ModelCameraView | null;
}

/** The file a model annotation's URL names; null when the annotation is not a model's. */
export function modelAnnotationTarget(pageUrl: string): ModelAnnotationTarget | null {
  if (pageUrl.startsWith(ATTACHMENT_URL_PREFIX)) {
    const name = safeDecodeURIComponent(pageUrl.slice(ATTACHMENT_URL_PREFIX.length));
    return modelPreviewKind({ name }) ? { path: null, name, view: null } : null;
  }
  const link = modelViewFromHref(pageUrl);
  if (!link) return null;
  const name = link.path.slice(
    Math.max(link.path.lastIndexOf("/"), link.path.lastIndexOf("\\")) + 1,
  );
  return { ...link, name };
}

/** The longest note a pin keeps; the editors stop typing here. */
export const MODEL_NOTE_MAX_CHARS = 500;
// Matches the composer's preview annotation comment limit in `@t3tools/contracts`.
const MODEL_NOTES_MAX_CHARS = 8_000;

// The agent reads these lines, so they stay English.
const STALE_PLACE = "placed on an earlier version of the model; the point may have moved";
const NOTE_LINE = /^(\d+)\. (.*) \((at model point [^()]*|stale: [^()]*)\)$/;
const pointNumber = (value: number) => String(Number(value.toPrecision(4)));

const singleLine = (text: string) =>
  text
    .split(/[\r\n\v\f\u0085\u2028\u2029]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");

function noteLine(note: ModelNote, stale: boolean) {
  const where = stale
    ? `stale: ${STALE_PLACE}`
    : `at model point ${note.point.map(pointNumber).join(", ")}`;
  return `${note.number}. ${singleLine(note.text).slice(0, MODEL_NOTE_MAX_CHARS)} (${where})`;
}

/**
 * Whether `formatModelNotes` keeps every note, even once each has gone stale. Editors check this
 * before saving a note, so the rows a draft shows are the rows the agent receives.
 */
export function modelNotesFit(notes: ReadonlyArray<ModelNote>): boolean {
  let length = -1;
  for (const note of notes) {
    length += 1 + Math.max(noteLine(note, true).length, noteLine(note, false).length);
  }
  return length <= MODEL_NOTES_MAX_CHARS;
}

/**
 * Numbered note lines for the agent, each naming its surface point or that it went stale. Rows
 * stay whole: a row that would pass the message limit is left out rather than cut.
 */
export function formatModelNotes(notes: ReadonlyArray<ModelNote>): string {
  const lines: string[] = [];
  let length = 0;
  for (const note of notes) {
    const line = noteLine(note, note.stale);
    length += line.length + (lines.length > 0 ? 1 : 0);
    if (length > MODEL_NOTES_MAX_CHARS) break;
    lines.push(line);
  }
  return lines.join("\n");
}

/**
 * The notes `formatModelNotes` wrote, for showing a sent message; null when it wrote none. A
 * comment cut short elsewhere keeps its complete rows and drops only the cut last one.
 */
export function parseModelNotes(
  comment: string,
): ReadonlyArray<Pick<ModelNote, "number" | "text" | "stale">> | null {
  if (comment.trim() === "") return [];
  const notes = comment.split("\n").map((line) => {
    const match = NOTE_LINE.exec(line);
    if (!match) return null;
    const number = Number(match[1]);
    return Number.isSafeInteger(number) && number > 0
      ? { number, text: match[2]!, stale: match[3]!.startsWith("stale:") }
      : null;
  });
  const complete = notes.at(-1) === null && notes.length > 1 ? notes.slice(0, -1) : notes;
  return complete.every((note) => note !== null) ? complete : null;
}

/** Once the file changes, a point can sit on a different surface: keep each note but mark it. */
export function markModelNotesStale(notes: ReadonlyArray<ModelNote>): ReadonlyArray<ModelNote> {
  return notes.map((note) => (note.stale ? note : { ...note, stale: true }));
}
