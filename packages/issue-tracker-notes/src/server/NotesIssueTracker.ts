// @effect-diagnostics globalDate:off globalDateInEffect:off -- The options' `now` and the note file API both deal in plain Dates.
/**
 * A folder of Markdown notes as an issue tracker. Each note is `<key>.md` with its files in
 * `attachments/<key>/`. Editors, agents and sync tools change the folder behind this tracker's
 * back, so nothing is held in memory but a parse cache: every call reads the folder again.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import type * as PlatformError from "effect/PlatformError";
import {
  IssueTrackerKind,
  type IssueActor,
  type IssueCapabilities,
  type IssueState,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type TrackerAttachmentFile,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import {
  isNoteFileName,
  newNoteKey,
  parseNoteFile,
  rewriteNote,
  serializeNewNote,
  type NoteDocument,
  type NoteStateValue,
} from "./noteFile.ts";

export const NOTES_TRACKER_KIND = "notes";
export const NOTES_HOST = "notes";
export const NOTES_SCOPE = "notes";

export interface NotesTrackerOptions {
  /** Resolved on every call so a changed setting applies without a restart. */
  readonly directory: Effect.Effect<string>;
  readonly now?: () => Date;
  readonly random?: () => number;
}

const KIND = IssueTrackerKind.make(NOTES_TRACKER_KIND);

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: false,
  labels: true,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: true,
  attachments: true,
};

/** Notes have no accounts: whoever runs this server wrote every one of them. */
const VIEWER: IssueActor = { login: "you", name: null, avatarUrl: null };

const NOTE_STATES: ReadonlyArray<{ readonly value: NoteStateValue; readonly state: IssueState }> = [
  { value: "open", state: { category: "open", name: "Open" } },
  { value: "in-progress", state: { category: "open", name: "In progress" } },
  { value: "done", state: { category: "closed", name: "Done" } },
];

const ATTACHMENTS_FOLDER = "attachments";
const MAX_KEY_ATTEMPTS = 8;
/** In UTF-8 bytes: leaves room under the 255-byte file name limit for a de-duplicating suffix. */
const MAX_ATTACHMENT_NAME_BYTES = 200;

const utf8 = new TextEncoder();
const byteLength = (text: string) => utf8.encode(text).length;

function truncateToBytes(text: string, max: number): string {
  let kept = "";
  let bytes = 0;
  for (const char of text) {
    bytes += byteLength(char);
    if (bytes > max) break;
    kept += char;
  }
  return kept;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  heic: "image/heic",
  pdf: "application/pdf",
  json: "application/json",
  zip: "application/zip",
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  html: "text/html",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

const mimeTypeOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return (
    (dot > 0 ? MIME_TYPES[name.slice(dot + 1).toLowerCase()] : undefined) ??
    "application/octet-stream"
  );
};

const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  cause?: unknown,
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const notFound = (operation: string) =>
  fail(operation, "not-found", "There is no note by that key.");

const failedOn =
  (operation: string) =>
  <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
    Effect.mapError(effect, (cause) => fail(operation, "failed", cause.message, cause));

/**
 * A key names exactly one note file directly inside the folder, never a path out of it. Edge
 * whitespace is refused because the wire trims keys, so such a note could be listed but not opened.
 */
const isNoteKey = (key: string) =>
  key.length > 0 &&
  key.trim() === key &&
  key !== "." &&
  key !== ".." &&
  !/[/\\\0]/u.test(key) &&
  isNoteFileName(`${key}.md`);

function attachmentFileName(raw: string): string {
  const segment = (raw.split(/[/\\]/u).at(-1) ?? "")
    .split("")
    .filter((char) => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f)
    .join("")
    .trim();
  const name = segment === "" || segment === "." || segment === ".." ? "attachment" : segment;
  if (byteLength(name) <= MAX_ATTACHMENT_NAME_BYTES) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  const stem = extension === "" ? name : name.slice(0, dot);
  return truncateToBytes(stem, MAX_ATTACHMENT_NAME_BYTES - byteLength(extension)) + extension;
}

function uniqueName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${stem}-${suffix}${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const isoOfMillis = (millis: number) => new Date(millis).toISOString();

/** Front matter a person wrote may hold any date spelling; the wire wants ISO-8601. */
const isoOr = (value: string, fallback: string) => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed.toISOString();
};

interface CachedNote {
  readonly mtimeMs: number;
  readonly size: number;
  readonly doc: NoteDocument;
}

interface ListedNote {
  readonly summary: TrackerIssueSummary;
  readonly body: string;
}

export const make = (
  options: NotesTrackerOptions,
): Effect.Effect<IssueTrackerApi, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = options.now ?? (() => new Date());
    const random = options.random ?? Math.random;

    const parsed = new Map<string, CachedNote>();
    const warned = new Map<string, string>();

    const directory = options.directory.pipe(Effect.map((folder) => path.resolve(folder)));
    const notePath = (folder: string, key: string) => path.join(folder, `${key}.md`);
    const attachmentsPath = (folder: string, key: string) =>
      path.join(folder, ATTACHMENTS_FOLDER, key);

    const fileUrl = (file: string) =>
      path.toFileUrl(file).pipe(
        Effect.map((url) => url.href),
        Effect.orElseSucceed(() => `file://${file}`),
      );

    const requireKey = (operation: string, key: string) =>
      isNoteKey(key) ? Effect.succeed(key) : Effect.fail(notFound(operation));

    const toNote = Effect.fnUntraced(function* (file: string, key: string, note: CachedNote) {
      const { fields } = note.doc;
      const createdAt = isoOr(fields.created, isoOfMillis(note.mtimeMs));
      const updatedAt = isoOr(fields.updated, createdAt);
      const known = NOTE_STATES.find((entry) => entry.value === fields.state) ?? NOTE_STATES[0]!;
      const repository = fields.repository?.trim();
      const labels = [
        ...new Set(fields.labels.map((label) => label.trim()).filter((label) => label !== "")),
      ];
      const summary: TrackerIssueSummary = {
        key,
        displayKey: key,
        title: fields.title.trim() || key,
        url: yield* fileUrl(file),
        author: VIEWER,
        state: known.state,
        createdAt,
        updatedAt,
        closedAt: known.state.category === "closed" ? updatedAt : null,
        assignees: [],
        labels: labels.map((name) => ({ name, color: null })),
        commentCount: 0,
        ...(repository && repository.length <= 512 ? { repository } : {}),
      };
      return { summary, body: note.doc.body } satisfies ListedNote;
    });

    /** Null when the entry is not a readable note file, so one bad file never fails a listing. */
    const readCached = Effect.fnUntraced(function* (file: string, key: string) {
      const info = yield* fs.stat(file);
      if (info.type !== "File") return null;
      const modified = Option.getOrElse(info.mtime, () => new Date(0));
      const mtimeMs = modified.getTime();
      const size = Number(info.size);
      const cached = parsed.get(file);
      if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) return cached;
      const note: CachedNote = {
        mtimeMs,
        size,
        doc: parseNoteFile(yield* fs.readFileString(file), { key, modified }),
      };
      parsed.set(file, note);
      return note;
    });

    const readListed = Effect.fnUntraced(function* (folder: string, name: string) {
      const key = name.slice(0, -".md".length);
      const file = path.join(folder, name);
      const note = yield* readCached(file, key).pipe(
        Effect.catch((cause) => {
          const signature = cause.message;
          if (warned.get(file) === signature) return Effect.succeed(null);
          warned.set(file, signature);
          return Effect.logWarning("Skipping a note that could not be read", {
            path: file,
            cause: signature,
          }).pipe(Effect.as(null));
        }),
      );
      if (note === null) return null;
      warned.delete(file);
      return yield* toNote(file, key, note);
    });

    const readFolder = Effect.fn("NotesIssueTracker.readFolder")(function* (operation: string) {
      const folder = yield* directory;
      const names = yield* fs.readDirectory(folder).pipe(
        Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
        failedOn(operation),
      );
      const noteNames = names.filter(
        (name) => name.endsWith(".md") && isNoteKey(name.slice(0, -".md".length)),
      );
      const present = new Set(noteNames.map((name) => path.join(folder, name)));
      for (const file of parsed.keys()) {
        if (path.dirname(file) === folder && !present.has(file)) parsed.delete(file);
      }
      const notes = yield* Effect.forEach(noteNames, (name) => readListed(folder, name), {
        concurrency: 16,
      });
      return notes.filter((note) => note !== null);
    });

    const readOne = Effect.fn("NotesIssueTracker.readOne")(function* (
      operation: string,
      rawKey: string,
    ) {
      const key = yield* requireKey(operation, rawKey);
      const file = notePath(yield* directory, key);
      const note = yield* readCached(file, key).pipe(
        Effect.catchIf(isNotFound, () => Effect.succeed(null)),
        failedOn(operation),
      );
      if (note === null) return yield* notFound(operation);
      return yield* toNote(file, key, note);
    });

    /** A reader only ever sees the old file or the whole new one, never half a write. */
    const writeAtomically = Effect.fn("NotesIssueTracker.writeAtomically")(function* (
      operation: string,
      file: string,
      text: string,
    ) {
      const nonce = yield* Random.nextIntBetween(0, 2 ** 31);
      const temp = path.join(
        path.dirname(file),
        `.${path.basename(file)}.${nonce.toString(36)}.tmp`,
      );
      yield* fs.writeFileString(temp, text).pipe(
        Effect.andThen(fs.rename(temp, file)),
        Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
        failedOn(operation),
      );
    });

    /** Read immediately before writing, so a field edited elsewhere since the last read survives. */
    const rewrite = Effect.fn("NotesIssueTracker.rewrite")(function* (
      operation: string,
      rawKey: string,
      changes: Parameters<typeof rewriteNote>[1],
    ) {
      const key = yield* requireKey(operation, rawKey);
      const file = notePath(yield* directory, key);
      const info = yield* fs.stat(file).pipe(
        Effect.catchIf(isNotFound, () => Effect.succeed(null)),
        failedOn(operation),
      );
      if (info === null || info.type !== "File") return yield* notFound(operation);
      const text = yield* fs.readFileString(file).pipe(failedOn(operation));
      const doc = parseNoteFile(text, {
        key,
        modified: Option.getOrElse(info.mtime, () => new Date(0)),
      });
      yield* writeAtomically(
        operation,
        file,
        rewriteNote(doc, { ...changes, updated: now().toISOString() }),
      );
    });

    const freshKey = Effect.fn("NotesIssueTracker.freshKey")(function* (folder: string) {
      for (let attempt = 0; attempt < MAX_KEY_ATTEMPTS; attempt += 1) {
        const key = newNoteKey(now(), random);
        const taken = yield* Effect.all([
          fs.exists(notePath(folder, key)),
          fs.exists(attachmentsPath(folder, key)),
        ]).pipe(failedOn("create"));
        if (!taken.some(Boolean)) return key;
      }
      return yield* fail("create", "failed", "Could not pick an unused name for the note.");
    });

    const api: IssueTrackerApi = {
      kind: KIND,
      capabilities: CAPABILITIES,

      getViewer: () => Effect.succeed(VIEWER.login),

      listIssues: Effect.fn("NotesIssueTracker.listIssues")(function* (input) {
        const notes = yield* readFolder("listIssues");
        const query = input.query?.trim().toLowerCase();
        const labels = (input.labels ?? []).map((label) => label.trim().toLowerCase());
        const involved =
          input.involvement === "all" ||
          (input.involvement === "authored" && input.viewer === VIEWER.login);
        const kept = notes.filter(({ summary, body }) => {
          if (!involved || input.assignee !== undefined) return false;
          if (input.state !== "all" && summary.state.category !== input.state) return false;
          const own = new Set(summary.labels.map((label) => label.name.toLowerCase()));
          if (!labels.every((label) => own.has(label))) return false;
          return (
            query === undefined ||
            query === "" ||
            summary.title.toLowerCase().includes(query) ||
            body.toLowerCase().includes(query)
          );
        });
        const at = (summary: TrackerIssueSummary) =>
          input.sort === "created" ? summary.createdAt : summary.updatedAt;
        const sorted = kept
          .map((note) => note.summary)
          .toSorted(
            (a, b) =>
              Date.parse(at(b)) - Date.parse(at(a)) || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0),
          );
        const start = /^\d+$/u.test(input.cursor ?? "") ? Number(input.cursor) : 0;
        const end = start + input.limit;
        return {
          items: sorted.slice(start, end),
          nextCursor: end < sorted.length ? String(end) : null,
        };
      }),

      getIssue: Effect.fn("NotesIssueTracker.getIssue")(function* (input) {
        const { summary, body } = yield* readOne("getIssue", input.key);
        return {
          ...summary,
          body,
          viewer: VIEWER.login,
          viewerPermissions: {
            setState: true,
            comment: false,
            edit: true,
            labels: true,
            assignees: false,
          },
          states: NOTE_STATES.map((entry) => entry.state),
          comments: [],
          commentsCursor: null,
          events: [],
          linkedPullRequests: [],
        };
      }),

      getComments: () => Effect.succeed({ comments: [], nextCursor: null }),

      create: Effect.fn("NotesIssueTracker.create")(function* (input) {
        const folder = yield* directory;
        yield* fs.makeDirectory(folder, { recursive: true }).pipe(failedOn("create"));
        const key = yield* freshKey(folder);
        const attachments = input.attachments ?? [];
        // Files land before the note, so no reader sees a note naming files not there yet.
        if (attachments.length > 0) {
          const target = attachmentsPath(folder, key);
          const taken = new Set<string>();
          yield* Effect.gen(function* () {
            yield* fs.makeDirectory(target, { recursive: true });
            for (const attachment of attachments) {
              const name = uniqueName(attachmentFileName(attachment.name), taken);
              taken.add(name);
              yield* fs.copyFile(attachment.path, path.join(target, name));
            }
          }).pipe(
            Effect.onError(() =>
              fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore),
            ),
            failedOn("create"),
          );
        }
        const created = now().toISOString();
        const file = notePath(folder, key);
        yield* writeAtomically(
          "create",
          file,
          serializeNewNote(
            {
              id: key,
              title: input.title,
              state: "open",
              repository: input.repository ?? null,
              labels: input.labels.map((label) => label.trim()).filter((label) => label !== ""),
              created,
              updated: created,
            },
            input.body,
          ),
        );
        return { key, displayKey: key, url: yield* fileUrl(file) };
      }),

      update: Effect.fn("NotesIssueTracker.update")(function* (input) {
        if (input.assignees !== undefined && input.assignees.length > 0) {
          return yield* fail("update", "failed", "Notes have no assignees.");
        }
        yield* rewrite("update", input.key, {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
          ...(input.labels === undefined
            ? {}
            : {
                labels: input.labels.map((label) => label.trim()).filter((label) => label !== ""),
              }),
          ...(input.repository === undefined ? {} : { repository: input.repository }),
        });
      }),

      setState: Effect.fn("NotesIssueTracker.setState")(function* (input) {
        const wanted = NOTE_STATES.find((entry) => entry.state.name === input.state);
        if (wanted === undefined) {
          return yield* fail(
            "setState",
            "failed",
            `A note has no state "${input.state}". Use ${NOTE_STATES.map((entry) => `"${entry.state.name}"`).join(", ")}.`,
          );
        }
        yield* rewrite("setState", input.key, { state: wanted.value });
      }),

      listAttachments: Effect.fn("NotesIssueTracker.listAttachments")(function* (input) {
        const key = yield* requireKey("listAttachments", input.key);
        const folder = attachmentsPath(yield* directory, key);
        const names = yield* fs.readDirectory(folder).pipe(
          Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
          failedOn("listAttachments"),
        );
        const files = yield* Effect.forEach(
          names.toSorted(),
          (name) => {
            const file = path.join(folder, name);
            return fs.stat(file).pipe(
              Effect.map((info): TrackerAttachmentFile | null =>
                info.type === "File"
                  ? { name, mimeType: mimeTypeOf(name), sizeBytes: Number(info.size), path: file }
                  : null,
              ),
              // Removed between the listing and the stat: it is no longer the note's.
              Effect.catchIf(isNotFound, () => Effect.succeed(null)),
              failedOn("listAttachments"),
            );
          },
          { concurrency: 16 },
        );
        return files.filter((file) => file !== null);
      }),
    };
    return api;
  });
