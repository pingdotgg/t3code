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
import * as Semaphore from "effect/Semaphore";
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
  type TrackerAttachmentUpload,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import {
  hasBrokenFrontMatter,
  isNoteFileName,
  isStrayFileName,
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
/** Far above any note a person writes; a bigger `.md` is a log or a dump that would sit in memory. */
const MAX_NOTE_BYTES = 1024 * 1024;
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

const sameFile = (a: FileSystem.File.Info, b: FileSystem.File.Info) =>
  a.type === b.type &&
  a.dev === b.dev &&
  Option.getOrUndefined(a.ino) === Option.getOrUndefined(b.ino) &&
  Number(a.size) === Number(b.size) &&
  Option.getOrUndefined(Option.map(a.mtime, (date) => date.getTime())) ===
    Option.getOrUndefined(Option.map(b.mtime, (date) => date.getTime()));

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

function cleanAttachmentName(raw: string): string {
  const segment = (raw.split(/[/\\]/u).at(-1) ?? "")
    .split("")
    .filter((char) => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f)
    .join("")
    .trim();
  return segment === "" || segment === "." || segment === ".." ? "attachment" : segment;
}

function attachmentFileName(raw: string): string {
  const name = cleanAttachmentName(raw);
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

export const make = Effect.fn("NotesIssueTracker.make")(function* (
  options: NotesTrackerOptions,
): Effect.fn.Return<IssueTrackerApi, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = options.now ?? (() => new Date());
  const random = options.random ?? Math.random;

  const parsed = new Map<string, CachedNote>();
  const warned = new Map<string, string>();
  const writing = new Map<string, Semaphore.Semaphore>();

  // A relative setting would resolve against the server's working directory, which nobody chose.
  const folderFor = (operation: string) =>
    options.directory.pipe(
      Effect.flatMap((folder) => {
        const resolved = path.resolve(folder);
        return path.isAbsolute(folder) && path.dirname(resolved) !== resolved
          ? Effect.succeed(resolved)
          : Effect.fail(
              fail(
                operation,
                "failed",
                "The notes folder setting must be an absolute path that is not a filesystem root.",
              ),
            );
      }),
    );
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

  /**
   * The folder resolved, or null when a link inside the notes folder leads out of it (a synced
   * folder can carry links to anywhere on the machine).
   */
  const realSubfolder = Effect.fnUntraced(function* (
    root: string,
    ...segments: ReadonlyArray<string>
  ) {
    const [realRoot, real] = yield* Effect.all([
      fs.realPath(root),
      fs.realPath(path.join(root, ...segments)),
    ]);
    return real === path.join(realRoot, ...segments) ? real : null;
  });

  /** Null when no regular file is there. Never follows a link, and never reads an oversized file. */
  const readNoteText = Effect.fnUntraced(function* (operation: string, file: string) {
    const before = yield* fs.lstat(file).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      failedOn(operation),
    );
    if (before === null) return null;
    if (before.type === "SymbolicLink") {
      return yield* fail(operation, "failed", "The note is a link, and notes do not follow links.");
    }
    if (before.type !== "File") return null;
    if (Number(before.size) > MAX_NOTE_BYTES) {
      return yield* fail(operation, "failed", "The note file is over 1 MiB, so it is not read.");
    }
    const text = yield* fs.readFileString(file).pipe(failedOn(operation));
    // The read follows a link swapped in after the first check; this catches the swap.
    const after = yield* fs.lstat(file).pipe(failedOn(operation));
    if (!sameFile(before, after)) {
      return yield* fail(operation, "failed", "The note changed while it was being read.");
    }
    return { text, info: before };
  });

  const toNote = Effect.fnUntraced(function* (file: string, key: string, note: CachedNote) {
    const { fields } = note.doc;
    const createdAt = isoOr(fields.created, isoOfMillis(note.mtimeMs));
    const stamped = isoOr(fields.updated, createdAt);
    // An editor or an agent changes the file without touching its front matter.
    const updatedAt = Date.parse(stamped) >= note.mtimeMs ? stamped : isoOfMillis(note.mtimeMs);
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
      closedAt: known.state.category === "closed" ? stamped : null,
      assignees: [],
      labels: labels.map((name) => ({ name, color: null })),
      commentCount: 0,
      ...(repository && repository.length <= 512 ? { repository } : {}),
    };
    return { summary, body: note.doc.body } satisfies ListedNote;
  });

  /** Null when no regular note file is there. */
  const readCached = Effect.fnUntraced(function* (operation: string, file: string, key: string) {
    const info = yield* fs.lstat(file).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      failedOn(operation),
    );
    if (info === null) return null;
    const cached = parsed.get(file);
    if (cached !== undefined && info.type === "File") {
      const mtimeMs = Option.getOrElse(info.mtime, () => new Date(0)).getTime();
      if (cached.mtimeMs === mtimeMs && cached.size === Number(info.size)) return cached;
    }
    const read = yield* readNoteText(operation, file);
    if (read === null) return null;
    const modified = Option.getOrElse(read.info.mtime, () => new Date(0));
    const note: CachedNote = {
      mtimeMs: modified.getTime(),
      size: Number(read.info.size),
      doc: parseNoteFile(read.text, { key, modified }),
    };
    parsed.set(file, note);
    return note;
  });

  const readListed = Effect.fnUntraced(function* (folder: string, name: string) {
    const key = name.slice(0, -".md".length);
    const file = path.join(folder, name);
    // One bad file is skipped with a warning and never fails the listing.
    const note = yield* readCached("listIssues", file, key).pipe(
      Effect.catch((cause) => {
        const signature = cause.detail;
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

  const readFolder = Effect.fn("NotesIssueTracker.readFolder")(function* (folder: string) {
    const names = yield* fs.readDirectory(folder).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      failedOn("listIssues"),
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
    const file = notePath(yield* folderFor(operation), key);
    const note = yield* readCached(operation, file, key);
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
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${nonce.toString(36)}.tmp`);
    yield* fs.writeFileString(temp, text).pipe(
      Effect.andThen(fs.rename(temp, file)),
      Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
      failedOn(operation),
    );
  });

  const copyAttachments = Effect.fnUntraced(function* (
    attachments: ReadonlyArray<TrackerAttachmentUpload>,
    folder: string,
    taken: Set<string>,
    added?: string[],
  ) {
    for (const attachment of attachments) {
      const name = uniqueName(attachmentFileName(attachment.name), taken);
      const file = path.join(folder, name);
      taken.add(name);
      added?.push(file);
      yield* fs.copyFile(attachment.path, file);
    }
  });

  const updateAttachments = Effect.fn("NotesIssueTracker.updateAttachments")(function* (
    root: string,
    key: string,
    additions: ReadonlyArray<TrackerAttachmentUpload>,
    removals: ReadonlyArray<string>,
    write: Effect.Effect<void, IssueTrackerError>,
  ) {
    if (additions.length === 0 && removals.length === 0) return yield* write;
    if (removals.some((name) => cleanAttachmentName(name) !== name || isStrayFileName(name))) {
      return yield* fail("update", "failed", "An attachment must be named by its plain file name.");
    }
    if (additions.length > 0 && removals.length === 0) {
      yield* fs
        .makeDirectory(path.join(root, ATTACHMENTS_FOLDER), { recursive: true })
        .pipe(failedOn("update"));
      const base = yield* realSubfolder(root, ATTACHMENTS_FOLDER).pipe(failedOn("update"));
      if (base === null) {
        return yield* fail(
          "update",
          "failed",
          "The attachments folder inside the notes folder is a link.",
        );
      }
      yield* fs.makeDirectory(path.join(base, key)).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
        failedOn("update"),
      );
    }
    const folder = yield* realSubfolder(root, ATTACHMENTS_FOLDER, key).pipe(failedOn("update"));
    if (folder === null) {
      return yield* fail("update", "failed", "The note's attachment folder is a link.");
    }
    const taken = new Set(yield* fs.readDirectory(folder).pipe(failedOn("update")));
    const filesToRemove = [...new Set(removals)];
    for (const name of filesToRemove) {
      if (!taken.has(name)) {
        return yield* fail("update", "not-found", "There is no attachment by that name.");
      }
      const info = yield* fs.lstat(path.join(folder, name)).pipe(failedOn("update"));
      if (info.type !== "File") {
        return yield* fail("update", "failed", "Only regular attachment files can be removed.");
      }
    }

    // Keep removed bytes until the note write commits so a failed edit can restore them.
    const added: string[] = [];
    const removed: Array<{ original: string; backup: string }> = [];
    let backupFolder: string | undefined;
    const cleanBackup = Effect.suspend(() =>
      backupFolder === undefined
        ? Effect.void
        : fs.remove(backupFolder, { recursive: true, force: true }),
    );
    yield* Effect.gen(function* () {
      yield* copyAttachments(additions, folder, taken, added).pipe(failedOn("update"));
      if (filesToRemove.length > 0) {
        backupFolder = yield* fs
          .makeTempDirectory({ directory: folder, prefix: ".removed-" })
          .pipe(failedOn("update"));
        for (const name of filesToRemove) {
          const original = path.join(folder, name);
          const backup = path.join(backupFolder, name);
          yield* fs.rename(original, backup).pipe(failedOn("update"));
          removed.push({ original, backup });
        }
      }
      yield* write;
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            added,
            (file) => fs.remove(file, { force: true }).pipe(Effect.ignore),
            { discard: true },
          );
          yield* Effect.forEach(removed, ({ original, backup }) => fs.rename(backup, original), {
            discard: true,
          });
          yield* cleanBackup;
        }).pipe(Effect.ignore),
      ),
      Effect.andThen(cleanBackup.pipe(Effect.ignore)),
      Effect.uninterruptible,
    );
  });

  const readAttachmentFiles = Effect.fnUntraced(function* (
    operation: "listIssues" | "listAttachments",
    root: string,
    key: string,
  ) {
    const names = yield* fs.readDirectory(attachmentsPath(root, key)).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      failedOn(operation),
    );
    const kept = names.filter((name) => !isStrayFileName(name));
    if (kept.length === 0) return [];
    const folder = yield* realSubfolder(root, ATTACHMENTS_FOLDER, key).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      failedOn(operation),
    );
    if (folder === null) return [];
    const listingDetails = operation === "listAttachments";
    const files = yield* Effect.forEach(
      listingDetails ? kept.sort() : kept,
      (name) => {
        const file = path.join(folder, name);
        return fs.lstat(file).pipe(
          Effect.map((info) =>
            info.type === "File" ? { name, sizeBytes: Number(info.size), path: file } : null,
          ),
          Effect.catchIf(isNotFound, () => Effect.succeed(null)),
          failedOn(operation),
        );
      },
      { concurrency: listingDetails ? 16 : 1 },
    );
    return files.filter((file) => file !== null);
  });

  /** Read immediately before writing, so a field edited elsewhere since the last read survives. */
  const rewrite = Effect.fn("NotesIssueTracker.rewrite")(function* (
    operation: string,
    rawKey: string,
    changes: Parameters<typeof rewriteNote>[1],
    additions: ReadonlyArray<TrackerAttachmentUpload> = [],
    removals: ReadonlyArray<string> = [],
  ) {
    const key = yield* requireKey(operation, rawKey);
    const folder = yield* folderFor(operation);
    const file = notePath(folder, key);
    let lock = writing.get(file);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      writing.set(file, lock);
    }
    yield* Effect.gen(function* () {
      const read = yield* readNoteText(operation, file);
      if (read === null) return yield* notFound(operation);
      if (hasBrokenFrontMatter(read.text)) {
        return yield* fail(
          operation,
          "failed",
          "The front matter at the top of this note is not valid YAML. Fix it in the file, then try again.",
        );
      }
      const doc = parseNoteFile(read.text, {
        key,
        modified: Option.getOrElse(read.info.mtime, () => new Date(0)),
      });
      yield* updateAttachments(
        folder,
        key,
        additions,
        removals,
        writeAtomically(
          operation,
          file,
          rewriteNote(doc, { ...changes, updated: now().toISOString() }),
        ),
      );
    }).pipe(Semaphore.withPermit(lock));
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
      const folder = yield* folderFor("listIssues");
      const notes = yield* readFolder(folder);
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
        items: yield* Effect.forEach(
          sorted.slice(start, end),
          (item) =>
            readAttachmentFiles("listIssues", folder, item.key).pipe(
              Effect.map((files) => ({ ...item, attachmentCount: files.length })),
            ),
          { concurrency: 16 },
        ),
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
      const folder = yield* folderFor("create");
      yield* fs.makeDirectory(folder, { recursive: true }).pipe(failedOn("create"));
      const key = yield* freshKey(folder);
      const attachments = input.attachments ?? [];
      // Files land before the note, so no reader sees a note naming files not there yet.
      if (attachments.length > 0) {
        const base = yield* fs
          .makeDirectory(path.join(folder, ATTACHMENTS_FOLDER), { recursive: true })
          .pipe(Effect.andThen(realSubfolder(folder, ATTACHMENTS_FOLDER)), failedOn("create"));
        if (base === null) {
          return yield* fail(
            "create",
            "failed",
            "The attachments folder inside the notes folder is a link out of it, so no files are copied.",
          );
        }
        const target = path.join(base, key);
        // Removed on failure only once made here: a folder that already existed is not this note's.
        yield* fs
          .makeDirectory(target)
          .pipe(
            Effect.andThen(
              copyAttachments(attachments, target, new Set()).pipe(
                Effect.onError(() =>
                  fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore),
                ),
              ),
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
      yield* rewrite(
        "update",
        input.key,
        {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
          ...(input.labels === undefined
            ? {}
            : {
                labels: input.labels.map((label) => label.trim()).filter((label) => label !== ""),
              }),
          ...(input.repository === undefined ? {} : { repository: input.repository }),
        },
        input.addAttachments,
        input.removeAttachmentNames,
      );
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
      const root = yield* folderFor("listAttachments");
      const files = yield* readAttachmentFiles("listAttachments", root, key);
      return files.map((file) => ({ ...file, mimeType: mimeTypeOf(file.name) }));
    }),

    attachmentPath: Effect.fn("NotesIssueTracker.attachmentPath")(function* ({ key, name }) {
      const operation = "attachmentPath";
      yield* requireKey(operation, key);
      if (name.includes("..") || cleanAttachmentName(name) !== name || isStrayFileName(name)) {
        return yield* fail(
          operation,
          "failed",
          "An attachment must be named by its plain file name.",
        );
      }
      const root = yield* folderFor(operation);
      const folder = yield* realSubfolder(root, ATTACHMENTS_FOLDER, key).pipe(failedOn(operation));
      if (folder === null) {
        return yield* fail(operation, "failed", "The note's attachment folder is a link.");
      }
      const file = path.join(folder, name);
      const info = yield* fs.lstat(file).pipe(failedOn(operation));
      if (info.type !== "File") {
        return yield* fail(operation, "failed", "Only regular attachment files can be read.");
      }
      return file;
    }),
  };
  return api;
});
