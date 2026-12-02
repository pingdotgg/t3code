// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off -- The file system under test is Node's own over a temp folder, and the clock is a fixed Date.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import type { IssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";

import * as NotesIssueTracker from "./NotesIssueTracker.ts";

const systemTag = (cause: unknown): PlatformError.SystemErrorTag => {
  switch ((cause as NodeJS.ErrnoException).code) {
    case "ENOENT":
      return "NotFound";
    case "EEXIST":
      return "AlreadyExists";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    default:
      return "Unknown";
  }
};

const node = <A>(method: string, path: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      PlatformError.systemError({
        _tag: systemTag(cause),
        module: "FileSystem",
        method,
        pathOrDescriptor: path,
        cause,
      }),
  });

const toInfo = (stats: NodeFS.Stats): FileSystem.File.Info => ({
  type: stats.isFile()
    ? "File"
    : stats.isDirectory()
      ? "Directory"
      : stats.isSymbolicLink()
        ? "SymbolicLink"
        : "Unknown",
  mtime: Option.some(stats.mtime),
  atime: Option.some(stats.atime),
  birthtime: Option.some(stats.birthtime),
  dev: BigInt(stats.dev),
  ino: Option.some(BigInt(stats.ino)),
  mode: stats.mode,
  nlink: Option.some(BigInt(stats.nlink)),
  uid: Option.some(stats.uid),
  gid: Option.some(stats.gid),
  rdev: Option.some(BigInt(stats.rdev)),
  size: ByteSize.bytes(stats.size),
  blksize: Option.some(ByteSize.bytes(stats.blksize)),
  blocks: Option.some(BigInt(stats.blocks)),
});

// Node's file system behind Effect's service: this package cannot depend on the platform-node
// package without a lockfile change, and every method the tracker uses is a one-line Node call.
// A write takes the test clock's time, as the tracker's clock and the OS agree outside tests.
const nodeFileSystem = (clock: { readonly current: Date }) =>
  FileSystem.makeNoop({
    access: (path) => node("access", path, () => NodeFS.accessSync(path)),
    exists: (path) => Effect.sync(() => NodeFS.existsSync(path)),
    copyFile: (from, to) => node("copyFile", from, () => NodeFS.copyFileSync(from, to)),
    makeDirectory: (path, options) =>
      node("makeDirectory", path, () => {
        NodeFS.mkdirSync(path, { recursive: options?.recursive ?? false });
      }),
    makeTempDirectory: ({ directory = NodeOS.tmpdir(), prefix = "" } = {}) =>
      node("makeTempDirectory", directory, () =>
        NodeFS.mkdtempSync(NodePath.join(directory, prefix)),
      ),
    readDirectory: (path) => node("readDirectory", path, () => NodeFS.readdirSync(path)),
    readFileString: (path) => node("readFileString", path, () => NodeFS.readFileSync(path, "utf8")),
    remove: (path, options) =>
      node("remove", path, () =>
        NodeFS.rmSync(path, {
          recursive: options?.recursive ?? false,
          force: options?.force ?? false,
        }),
      ),
    rename: (from, to) => node("rename", from, () => NodeFS.renameSync(from, to)),
    stat: (path) => node("stat", path, () => toInfo(NodeFS.statSync(path))),
    lstat: (path) => node("lstat", path, () => toInfo(NodeFS.lstatSync(path))),
    realPath: (path) => node("realPath", path, () => NodeFS.realpathSync(path)),
    writeFileString: (path, data) =>
      node("writeFileString", path, () => {
        NodeFS.writeFileSync(path, data);
        NodeFS.utimesSync(path, clock.current, clock.current);
      }),
  });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

const T0 = "2026-11-30T12:00:00.000Z";
const T1 = "2026-11-30T13:00:00.000Z";
const T2 = "2026-11-30T14:00:00.000Z";
const T3 = "2026-11-30T15:00:00.000Z";

/** A random source whose next eight draws spell `digit` eight times in base 36. */
const randomSpelling = (...digits: number[]) => {
  const draws = digits.flatMap((digit) => Array.from({ length: 8 }, () => (digit + 0.5) / 36));
  return () => draws.shift() ?? 0;
};

type NotesApi = IssueTrackerApi &
  Required<
    Pick<IssueTrackerApi, "create" | "update" | "setState" | "listAttachments" | "attachmentPath">
  >;

function setup(
  input: {
    readonly random?: () => number;
    readonly directory?: string;
    readonly fileSystem?: (node: FileSystem.FileSystem) => FileSystem.FileSystem;
  } = {},
) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "notes-tracker-")),
  );
  roots.push(root);
  const notes = NodePath.join(root, "nested", "notes");
  const clock = { current: new Date(T0) };
  const fileSystem = (input.fileSystem ?? ((node) => node))(nodeFileSystem(clock));
  const tracker = NotesIssueTracker.make({
    directory: Effect.succeed(input.directory ?? notes),
    now: () => clock.current,
    random: input.random ?? (() => 0),
  }).pipe(
    Effect.map((api) => api as NotesApi),
    Effect.provide(Layer.merge(Layer.succeed(FileSystem.FileSystem, fileSystem), Path.layer)),
  );
  return { root, notes, clock, tracker };
}

const target = { cwd: "/ignored", host: "notes", scope: "notes" };
const listInput = {
  ...target,
  state: "all",
  involvement: "all",
  limit: 50,
  sort: "updated",
} as const;
const createInput = { ...target, body: "", labels: [], assignees: [] };

const KEY_A = "2026-11-30-00000000";
const KEY_B = "2026-11-30-11111111";
const KEY_C = "2026-11-30-22222222";
const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC",
  "base64",
);

/** Once armed, holds the next file write until `release` completes, after completing `held`. */
const holdNextWrite = () => {
  const hold = {
    armed: false,
    held: Deferred.makeUnsafe<void>(),
    release: Deferred.makeUnsafe<void>(),
    fileSystem: (node: FileSystem.FileSystem): FileSystem.FileSystem => ({
      ...node,
      writeFileString: (path, data, options) => {
        if (!hold.armed) return node.writeFileString(path, data, options);
        hold.armed = false;
        return Deferred.succeed(hold.held, undefined).pipe(
          Effect.andThen(Deferred.await(hold.release)),
          Effect.andThen(node.writeFileString(path, data, options)),
        );
      },
    }),
  };
  return hold;
};

const writeNote = (notes: string, name: string, text: string) => {
  NodeFS.mkdirSync(notes, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(notes, name), text);
};

describe("NotesIssueTracker", () => {
  it.effect("creates a note as one file with its attachments and lists it with every value", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      const shot = NodePath.join(root, "upload-1");
      const log = NodePath.join(root, "upload-2");
      NodeFS.writeFileSync(shot, "png bytes");
      NodeFS.writeFileSync(log, "line one\nline two\n");

      const created = yield* api.create({
        ...createInput,
        title: "Fix login",
        body: "Steps:\n\n1. open\n",
        repository: "acme/app",
        labels: ["bug", "p1"],
        attachments: [
          { name: "screen.png", mimeType: "image/png", path: shot },
          { name: "crash.log", mimeType: "text/plain", path: log },
        ],
      });
      const url = `file://${notes}/${KEY_A}.md`;
      expect(created).toEqual({ key: KEY_A, displayKey: KEY_A, url });
      expect(NodeFS.readdirSync(notes).toSorted()).toEqual([`${KEY_A}.md`, "attachments"]);
      expect(NodeFS.readdirSync(NodePath.join(notes, "attachments"))).toEqual([KEY_A]);
      expect(NodeFS.readFileSync(NodePath.join(notes, `${KEY_A}.md`), "utf8")).toMatch(
        new RegExp(`^---\\nid: ${KEY_A}\\n`, "u"),
      );

      const page = yield* api.listIssues(listInput);
      expect(page).toEqual({
        items: [
          {
            key: KEY_A,
            displayKey: KEY_A,
            title: "Fix login",
            url,
            author: { login: "you", name: null, avatarUrl: null },
            state: { category: "open", name: "Open" },
            createdAt: T0,
            updatedAt: T0,
            closedAt: null,
            assignees: [],
            labels: [
              { name: "bug", color: null },
              { name: "p1", color: null },
            ],
            commentCount: 0,
            attachmentCount: 2,
            repository: "acme/app",
          },
        ],
        nextCursor: null,
      });

      const detail = yield* api.getIssue({ ...target, key: KEY_A });
      expect(detail).toMatchObject({
        key: KEY_A,
        title: "Fix login",
        repository: "acme/app",
        body: "Steps:\n\n1. open\n",
        viewer: "you",
        states: [
          { category: "open", name: "Open" },
          { category: "open", name: "In progress" },
          { category: "closed", name: "Done" },
        ],
        comments: [],
        commentsCursor: null,
        events: [],
        linkedPullRequests: [],
      });
      expect(yield* api.getComments({ ...target, key: KEY_A, cursor: "1" })).toEqual({
        comments: [],
        nextCursor: null,
      });

      const folder = NodePath.join(notes, "attachments", KEY_A);
      expect(yield* api.listAttachments({ ...target, key: KEY_A })).toEqual([
        {
          name: "crash.log",
          mimeType: "text/plain",
          sizeBytes: 18,
          path: NodePath.join(folder, "crash.log"),
        },
        {
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 9,
          path: NodePath.join(folder, "screen.png"),
        },
      ]);
      expect(NodeFS.readFileSync(NodePath.join(folder, "screen.png"), "utf8")).toBe("png bytes");
    }),
  );

  it.effect("keeps a note without a repository free of one", () =>
    Effect.gen(function* () {
      const { tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "No repo" });
      const [item] = (yield* api.listIssues(listInput)).items;
      expect(item).not.toHaveProperty("repository");
      expect(yield* api.listAttachments({ ...target, key: KEY_A })).toEqual([]);
    }),
  );

  it.effect("files each attachment under one safe name inside the note's folder", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      const upload = NodePath.join(root, "upload");
      NodeFS.writeFileSync(upload, "x");
      yield* api.create({
        ...createInput,
        title: "Names",
        attachments: [
          { name: "shot.png", mimeType: "image/png", path: upload },
          { name: "shot.png", mimeType: "image/png", path: upload },
          { name: "../../escape.png", mimeType: "image/png", path: upload },
          { name: "..", mimeType: "application/octet-stream", path: upload },
          { name: "notes", mimeType: "application/octet-stream", path: upload },
        ],
      });
      const listed = yield* api.listAttachments({ ...target, key: KEY_A });
      expect(listed.map((file) => [file.name, file.mimeType])).toEqual([
        ["attachment", "application/octet-stream"],
        ["escape.png", "image/png"],
        ["notes", "application/octet-stream"],
        ["shot-2.png", "image/png"],
        ["shot.png", "image/png"],
      ]);
      expect(NodeFS.existsSync(NodePath.join(notes, "escape.png"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(root, "nested", "escape.png"))).toBe(false);
    }),
  );

  it.effect("shortens a long non-ASCII attachment name to fit a file name in bytes", () =>
    Effect.gen(function* () {
      const { root, tracker } = setup();
      const api = yield* tracker;
      const upload = NodePath.join(root, "upload");
      NodeFS.writeFileSync(upload, "x");
      yield* api.create({
        ...createInput,
        title: "Long",
        attachments: [{ name: `${"画".repeat(150)}.png`, mimeType: "image/png", path: upload }],
      });
      const [file] = yield* api.listAttachments({ ...target, key: KEY_A });
      expect(file?.mimeType).toBe("image/png");
      expect(file?.name.startsWith("画画画")).toBe(true);
      expect(file?.name.endsWith(".png")).toBe(true);
      expect(Buffer.byteLength(file?.name ?? "")).toBeLessThanOrEqual(255);
      expect(NodeFS.readFileSync(file?.path ?? "", "utf8")).toBe("x");
    }),
  );

  it.effect("writes no note and leaves no files when an attachment cannot be copied", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      const upload = NodePath.join(root, "upload");
      NodeFS.writeFileSync(upload, "x");
      const refused = yield* api
        .create({
          ...createInput,
          title: "Half",
          attachments: [
            { name: "ok.png", mimeType: "image/png", path: upload },
            { name: "gone.png", mimeType: "image/png", path: NodePath.join(root, "missing") },
          ],
        })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("failed");
      expect(NodeFS.existsSync(NodePath.join(notes, `${KEY_A}.md`))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(notes, "attachments", KEY_A))).toBe(false);
      expect(yield* api.listIssues(listInput)).toEqual({ items: [], nextCursor: null });
    }),
  );

  it.effect("fails rather than overwrite when every key it tries is taken", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup();
      writeNote(notes, `${KEY_A}.md`, "# Already here\n");
      const api = yield* tracker;
      const refused = yield* api.create({ ...createInput, title: "Clash" }).pipe(Effect.flip);
      expect(refused.reason).toBe("failed");
      expect(NodeFS.readFileSync(NodePath.join(notes, `${KEY_A}.md`), "utf8")).toBe(
        "# Already here\n",
      );
    }),
  );

  it.effect("picks another key when the first one names an existing note", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup({ random: randomSpelling(0, 1) });
      writeNote(notes, `${KEY_A}.md`, "# Already here\n");
      const api = yield* tracker;
      const created = yield* api.create({ ...createInput, title: "Second" });
      expect(created.key).toBe(KEY_B);
      expect(NodeFS.readFileSync(NodePath.join(notes, `${KEY_A}.md`), "utf8")).toBe(
        "# Already here\n",
      );
    }),
  );

  it.effect("moves a note through every state, closed only while Done", () =>
    Effect.gen(function* () {
      const { notes, clock, tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Cycle" });
      const file = NodePath.join(notes, `${KEY_A}.md`);
      const summary = () => api.listIssues(listInput).pipe(Effect.map((page) => page.items[0]!));

      clock.current = new Date(T1);
      yield* api.setState({ ...target, key: KEY_A, state: "In progress" });
      expect(yield* summary()).toMatchObject({
        state: { category: "open", name: "In progress" },
        updatedAt: T1,
        closedAt: null,
      });
      expect(NodeFS.readFileSync(file, "utf8")).toContain("state: in-progress\n");

      clock.current = new Date(T2);
      yield* api.setState({ ...target, key: KEY_A, state: "Done" });
      expect(yield* summary()).toMatchObject({
        state: { category: "closed", name: "Done" },
        updatedAt: T2,
        closedAt: T2,
      });
      expect(NodeFS.readFileSync(file, "utf8")).toContain("state: done\n");

      clock.current = new Date(T3);
      yield* api.setState({ ...target, key: KEY_A, state: "Open" });
      expect(yield* summary()).toMatchObject({
        state: { category: "open", name: "Open" },
        updatedAt: T3,
        closedAt: null,
      });
      expect(NodeFS.readFileSync(file, "utf8")).toContain("state: open\n");
    }),
  );

  it.effect("keeps both a new title and a new state set on one note at the same time", () =>
    Effect.gen(function* () {
      const hold = holdNextWrite();
      const { notes, tracker } = setup({ fileSystem: hold.fileSystem });
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Before" });

      hold.armed = true;
      const rename = yield* api
        .update({ ...target, key: KEY_A, title: "After" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(hold.held);
      const close = yield* api
        .setState({ ...target, key: KEY_A, state: "Done" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(hold.release, undefined);
      yield* Fiber.join(rename);
      yield* Fiber.join(close);

      const text = NodeFS.readFileSync(NodePath.join(notes, `${KEY_A}.md`), "utf8");
      expect(text).toContain("title: After\n");
      expect(text).toContain("state: done\n");
      expect(yield* api.getIssue({ ...target, key: KEY_A })).toMatchObject({
        title: "After",
        state: { category: "closed", name: "Done" },
      });
    }),
  );

  it.effect("edits another note while a write to one note is still in flight", () =>
    Effect.gen(function* () {
      const hold = holdNextWrite();
      const { notes, tracker } = setup({
        random: randomSpelling(0, 1),
        fileSystem: hold.fileSystem,
      });
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "First" });
      yield* api.create({ ...createInput, title: "Second" });

      hold.armed = true;
      const rename = yield* api
        .update({ ...target, key: KEY_A, title: "Renamed" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(hold.held);
      yield* api.setState({ ...target, key: KEY_B, state: "Done" });
      expect(NodeFS.readFileSync(NodePath.join(notes, `${KEY_B}.md`), "utf8")).toContain(
        "state: done\n",
      );
      yield* Deferred.succeed(hold.release, undefined);
      yield* Fiber.join(rename);
      expect(NodeFS.readFileSync(NodePath.join(notes, `${KEY_A}.md`), "utf8")).toContain(
        "title: Renamed\n",
      );
    }),
  );

  it.effect("refuses a state outside Open, In progress and Done and leaves the file alone", () =>
    Effect.gen(function* () {
      const { notes, clock, tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Stay" });
      const file = NodePath.join(notes, `${KEY_A}.md`);
      const before = NodeFS.readFileSync(file, "utf8");
      clock.current = new Date(T1);
      for (const state of ["Closed", "in-progress", "done"]) {
        const refused = yield* api.setState({ ...target, key: KEY_A, state }).pipe(Effect.flip);
        expect(refused.reason).toBe("failed");
      }
      expect(NodeFS.readFileSync(file, "utf8")).toBe(before);

      const missing = yield* api
        .setState({ ...target, key: KEY_B, state: "Done" })
        .pipe(Effect.flip);
      expect(missing.reason).toBe("not-found");
    }),
  );

  it.effect("shows a note edited on disk on the next list and detail", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Before", body: "old" });
      expect((yield* api.listIssues(listInput)).items[0]?.title).toBe("Before");

      const file = NodePath.join(notes, `${KEY_A}.md`);
      const { mtime } = NodeFS.statSync(file);
      NodeFS.writeFileSync(
        file,
        NodeFS.readFileSync(file, "utf8").replace("title: Before", "title: After, longer"),
      );
      // Same modification time as the cached read, so only the changed size can reveal it.
      NodeFS.utimesSync(file, mtime, mtime);
      expect((yield* api.listIssues(listInput)).items[0]?.title).toBe("After, longer");

      // Same size as the last write, so only the changed modification time can reveal it.
      NodeFS.writeFileSync(
        file,
        NodeFS.readFileSync(file, "utf8").replace("After, longer", "Second, edit!"),
      );
      const later = new Date(Date.parse(T0) + 60_000);
      NodeFS.utimesSync(file, later, later);
      expect((yield* api.listIssues(listInput)).items[0]?.title).toBe("Second, edit!");

      NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace(/old$/u, "new body"));
      expect((yield* api.getIssue({ ...target, key: KEY_A })).body).toBe("new body");
    }),
  );

  it.effect("keeps a body edited on disk when only the labels change", () =>
    Effect.gen(function* () {
      const { notes, clock, tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Labels", body: "first", labels: ["a"] });
      const file = NodePath.join(notes, `${KEY_A}.md`);
      NodeFS.writeFileSync(
        file,
        NodeFS.readFileSync(file, "utf8")
          .replace("labels:", "# kept by hand\npriority: high\nlabels:")
          .replace(/first$/u, "edited elsewhere\n"),
      );

      clock.current = new Date(T1);
      yield* api.update({ ...target, key: KEY_A, labels: ["b", "c"] });
      const text = NodeFS.readFileSync(file, "utf8");
      expect(text.endsWith("---\nedited elsewhere\n")).toBe(true);
      expect(text).toContain("# kept by hand\npriority: high\n");
      const detail = yield* api.getIssue({ ...target, key: KEY_A });
      expect(detail).toMatchObject({
        title: "Labels",
        body: "edited elsewhere\n",
        labels: [
          { name: "b", color: null },
          { name: "c", color: null },
        ],
        updatedAt: T1,
        createdAt: T0,
      });
    }),
  );

  it.effect("rewrites the title, body and repository it is given, and clears a repository", () =>
    Effect.gen(function* () {
      const { tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Old", body: "b", repository: "acme/old" });
      yield* api.update({ ...target, key: KEY_A, title: "New", repository: "acme/new" });
      expect(yield* api.getIssue({ ...target, key: KEY_A })).toMatchObject({
        title: "New",
        body: "b",
        repository: "acme/new",
      });
      yield* api.update({ ...target, key: KEY_A, body: "c", repository: null });
      const detail = yield* api.getIssue({ ...target, key: KEY_A });
      expect(detail).toMatchObject({ title: "New", body: "c" });
      expect(detail).not.toHaveProperty("repository");

      const missing = yield* api.update({ ...target, key: KEY_B, title: "x" }).pipe(Effect.flip);
      expect(missing.reason).toBe("not-found");
    }),
  );

  it.effect("lists a hand-written note with no front matter", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup();
      writeNote(notes, "Idea board.md", "Some preamble\n\n# Ship the thing\n\nDetails\n");
      const api = yield* tracker;
      const [item] = (yield* api.listIssues(listInput)).items;
      expect(item).toMatchObject({
        key: "Idea board",
        displayKey: "Idea board",
        title: "Ship the thing",
        state: { category: "open", name: "Open" },
        labels: [],
        closedAt: null,
      });
      expect((yield* api.getIssue({ ...target, key: "Idea board" })).body).toBe(
        "Some preamble\n\n# Ship the thing\n\nDetails\n",
      );
    }),
  );

  it.effect("skips temp, hidden, conflict and unreadable files and still lists the rest", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Good" });
      writeNote(notes, `.${KEY_B}.md.tmp`, "---\ntitle: Temp\n---\n");
      writeNote(notes, ".hidden.md", "# Hidden\n");
      writeNote(notes, "Good.sync-conflict-20261130-120000-ABC.md", "# Conflict\n");
      writeNote(notes, "readme.txt", "# Not a note\n");
      writeNote(notes, "padded .md", "# Padded\n");
      writeNote(notes, "broken.md", "---\ntitle: [unclosed\n---\nBody\n");
      NodeFS.symlinkSync(
        NodePath.join(notes, "missing-target.md"),
        NodePath.join(notes, "gone.md"),
      );
      NodeFS.mkdirSync(NodePath.join(notes, "folder.md"));

      const page = yield* api.listIssues({ ...listInput, sort: "created" });
      expect(page.items.map((item) => [item.key, item.title]).toSorted()).toEqual([
        [KEY_A, "Good"],
        ["broken", "broken"],
      ]);
    }),
  );

  it.effect("lists a missing folder as empty and creates it on the first note", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup();
      const api = yield* tracker;
      expect(yield* api.listIssues(listInput)).toEqual({ items: [], nextCursor: null });
      expect(NodeFS.existsSync(notes)).toBe(false);
      const missing = yield* api.getIssue({ ...target, key: KEY_A }).pipe(Effect.flip);
      expect(missing.reason).toBe("not-found");
      expect(NodeFS.existsSync(notes)).toBe(false);

      yield* api.create({ ...createInput, title: "First" });
      expect(NodeFS.existsSync(NodePath.join(notes, `${KEY_A}.md`))).toBe(true);
      expect((yield* api.listIssues(listInput)).items.map((item) => item.title)).toEqual(["First"]);
    }),
  );

  it.effect("refuses a key that is not one name inside the folder", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Real" });
      writeNote(NodePath.join(root, "nested"), "outside.md", "# Outside\n");
      for (const key of ["../outside", "x/../../outside", "a/b", "..", ".", "a\\b"]) {
        const read = yield* api.getIssue({ ...target, key }).pipe(Effect.flip);
        expect(read.reason).toBe("not-found");
        const files = yield* api.listAttachments({ ...target, key }).pipe(Effect.flip);
        expect(files.reason).toBe("not-found");
        const write = yield* api.update({ ...target, key, title: "Hijack" }).pipe(Effect.flip);
        expect(write.reason).toBe("not-found");
      }
      expect(NodeFS.readFileSync(NodePath.join(root, "nested", "outside.md"), "utf8")).toBe(
        "# Outside\n",
      );
      expect(NodeFS.readdirSync(notes).toSorted()).toEqual([`${KEY_A}.md`]);
    }),
  );

  it.effect("filters by state, labels, text and involvement, sorts and pages", () =>
    Effect.gen(function* () {
      const { clock, tracker } = setup({ random: randomSpelling(0, 1, 2) });
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Alpha", body: "has a NEEDLE", labels: ["bug"] });
      clock.current = new Date(T1);
      yield* api.create({ ...createInput, title: "Beta", labels: ["bug", "ui"] });
      clock.current = new Date(T2);
      yield* api.create({ ...createInput, title: "Gamma needle" });
      clock.current = new Date(T3);
      yield* api.setState({ ...target, key: KEY_A, state: "Done" });

      const keys = (page: { readonly items: ReadonlyArray<{ readonly key: string }> }) =>
        page.items.map((item) => item.key);

      expect(keys(yield* api.listIssues(listInput))).toEqual([KEY_A, KEY_C, KEY_B]);
      expect(keys(yield* api.listIssues({ ...listInput, sort: "created" }))).toEqual([
        KEY_C,
        KEY_B,
        KEY_A,
      ]);
      expect(keys(yield* api.listIssues({ ...listInput, state: "open" }))).toEqual([KEY_C, KEY_B]);
      expect(keys(yield* api.listIssues({ ...listInput, state: "closed" }))).toEqual([KEY_A]);
      expect(keys(yield* api.listIssues({ ...listInput, labels: ["bug"] }))).toEqual([
        KEY_A,
        KEY_B,
      ]);
      expect(keys(yield* api.listIssues({ ...listInput, labels: ["bug", "ui"] }))).toEqual([KEY_B]);
      expect(keys(yield* api.listIssues({ ...listInput, query: "needle" }))).toEqual([
        KEY_A,
        KEY_C,
      ]);
      expect(keys(yield* api.listIssues({ ...listInput, assignee: "you" }))).toEqual([]);

      const viewer = yield* api.getViewer(target);
      expect(
        keys(yield* api.listIssues({ ...listInput, involvement: "authored", viewer })),
      ).toEqual([KEY_A, KEY_C, KEY_B]);
      expect(
        keys(yield* api.listIssues({ ...listInput, involvement: "assigned", viewer })),
      ).toEqual([]);

      const first = yield* api.listIssues({ ...listInput, limit: 2 });
      expect(keys(first)).toEqual([KEY_A, KEY_C]);
      expect(first.nextCursor).not.toBeNull();
      const second = yield* api.listIssues({
        ...listInput,
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second).toMatchObject({ nextCursor: null });
      expect(keys(second)).toEqual([KEY_B]);
      expect(yield* api.listIssues({ ...listInput, limit: 3 })).toMatchObject({
        nextCursor: null,
      });
    }),
  );

  it.effect("neither lists, reads nor rewrites a note that is a link to a file outside", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Real" });
      const secret = NodePath.join(root, "secret.md");
      NodeFS.writeFileSync(secret, "# Secret\n\nprivate key\n");
      const link = NodePath.join(notes, "loot.md");
      NodeFS.symlinkSync(secret, link);

      const page = yield* api.listIssues(listInput);
      expect(page.items.map((item) => item.key)).toEqual([KEY_A]);
      const read = yield* api.getIssue({ ...target, key: "loot" }).pipe(Effect.flip);
      expect(read.reason).toBe("failed");
      expect(read.detail).not.toContain("private key");
      const write = yield* api
        .setState({ ...target, key: "loot", state: "Done" })
        .pipe(Effect.flip);
      expect(write.reason).toBe("failed");
      expect(NodeFS.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(NodeFS.readFileSync(secret, "utf8")).toBe("# Secret\n\nprivate key\n");
    }),
  );

  describe("attachment updates", () => {
    const ref = { ...target, key: KEY_A };

    it.effect(
      "suffixes a clashing name without replacing files, and updates the note timestamp",
      () =>
        Effect.gen(function* () {
          const { root, notes, clock, tracker } = setup();
          const api = yield* tracker;
          yield* api.create({ ...createInput, title: "Sketches" });
          const folder = NodePath.join(notes, "attachments", KEY_A);
          NodeFS.mkdirSync(folder, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(folder, "sketch.png"), "original");
          NodeFS.writeFileSync(NodePath.join(folder, "sketch-2.png"), "other original");
          const upload = NodePath.join(root, "upload");
          NodeFS.writeFileSync(upload, "new sketch");

          clock.current = new Date(T1);
          yield* api.update({
            ...ref,
            addAttachments: [
              { name: "sketch.png", mimeType: "image/png", path: upload },
              { name: "overview.png", mimeType: "image/png", path: upload },
            ],
          });

          expect(NodeFS.readdirSync(folder).toSorted()).toEqual([
            "overview.png",
            "sketch-2.png",
            "sketch-3.png",
            "sketch.png",
          ]);
          expect(NodeFS.readFileSync(NodePath.join(folder, "sketch.png"), "utf8")).toBe("original");
          expect(NodeFS.readFileSync(NodePath.join(folder, "sketch-2.png"), "utf8")).toBe(
            "other original",
          );
          expect(NodeFS.readFileSync(NodePath.join(folder, "sketch-3.png"), "utf8")).toBe(
            "new sketch",
          );
          expect((yield* api.getIssue(ref)).updatedAt).toBe(T1);
        }),
    );

    it.effect("keeps both uploads when concurrent updates ask for the same name", () =>
      Effect.gen(function* () {
        const held = Deferred.makeUnsafe<void>();
        const release = Deferred.makeUnsafe<void>();
        let holdNextCopy = true;
        const { root, notes, tracker } = setup({
          fileSystem: (fs) => ({
            ...fs,
            copyFile: (from, to) => {
              if (!holdNextCopy) return fs.copyFile(from, to);
              holdNextCopy = false;
              return Deferred.succeed(held, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(fs.copyFile(from, to)),
              );
            },
          }),
        });
        const api = yield* tracker;
        yield* api.create({ ...createInput, title: "Sketches" });
        const upload = (name: string) => {
          const file = NodePath.join(root, name);
          NodeFS.writeFileSync(file, name);
          return api.update({
            ...ref,
            addAttachments: [{ name: "draft.png", mimeType: "image/png", path: file }],
          });
        };

        const first = yield* upload("first").pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(Deferred.await(held), Fiber.join(first));
        const second = yield* upload("second").pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);

        const folder = NodePath.join(notes, "attachments", KEY_A);
        expect(NodeFS.readdirSync(folder).toSorted()).toEqual(["draft-2.png", "draft.png"]);
        expect(NodeFS.readFileSync(NodePath.join(folder, "draft.png"), "utf8")).toBe("first");
        expect(NodeFS.readFileSync(NodePath.join(folder, "draft-2.png"), "utf8")).toBe("second");
      }),
    );

    it.effect("deletes only the requested file and refuses a later removal of the same file", () =>
      Effect.gen(function* () {
        const { notes, clock, tracker } = setup();
        const api = yield* tracker;
        yield* api.create({ ...createInput, title: "Sketches" });
        const folder = NodePath.join(notes, "attachments", KEY_A);
        NodeFS.mkdirSync(folder, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(folder, "draft.png"), "old");
        NodeFS.writeFileSync(NodePath.join(folder, "draft-2.png"), "keep");

        clock.current = new Date(T1);
        yield* api.update({ ...ref, removeAttachmentNames: ["draft.png"] });
        const refused = yield* api
          .update({ ...ref, removeAttachmentNames: ["draft.png"] })
          .pipe(Effect.flip);

        expect(refused).toMatchObject({ operation: "update", reason: "not-found" });
        expect(NodeFS.readdirSync(folder)).toEqual(["draft-2.png"]);
        expect(NodeFS.readFileSync(NodePath.join(folder, "draft-2.png"), "utf8")).toBe("keep");
        expect((yield* api.getIssue(ref)).updatedAt).toBe(T1);
      }),
    );

    it.effect.each([
      ["../outside.png", "failed"],
      ["..\\outside.png", "failed"],
      ["link.png", "failed"],
      ["directory.png", "failed"],
      [".DS_Store", "failed"],
      ["missing.png", "not-found"],
    ] as const)("refuses %s before removing any other file", ([name, reason]) =>
      Effect.gen(function* () {
        const { notes, clock, tracker } = setup();
        const api = yield* tracker;
        yield* api.create({ ...createInput, title: "Sketches" });
        const folder = NodePath.join(notes, "attachments", KEY_A);
        const outside = NodePath.join(notes, "attachments", "outside.png");
        NodeFS.mkdirSync(NodePath.join(folder, "directory.png"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(folder, "keep.png"), "keep");
        NodeFS.writeFileSync(NodePath.join(folder, ".DS_Store"), "system");
        NodeFS.writeFileSync(outside, "outside");
        NodeFS.symlinkSync(outside, NodePath.join(folder, "link.png"));

        clock.current = new Date(T1);
        const refused = yield* api
          .update({ ...ref, title: "Changed", removeAttachmentNames: ["keep.png", name] })
          .pipe(Effect.flip);

        expect(refused).toMatchObject({ operation: "update", reason });
        expect(NodeFS.readdirSync(folder).toSorted()).toEqual([
          ".DS_Store",
          "directory.png",
          "keep.png",
          "link.png",
        ]);
        expect(NodeFS.readFileSync(NodePath.join(folder, "keep.png"), "utf8")).toBe("keep");
        expect(NodeFS.readFileSync(outside, "utf8")).toBe("outside");
        expect(yield* api.getIssue(ref)).toMatchObject({ title: "Sketches", updatedAt: T0 });
      }),
    );

    it.effect("refuses a removal through a linked attachment directory", () =>
      Effect.gen(function* () {
        const { root, notes, tracker } = setup();
        const api = yield* tracker;
        yield* api.create({ ...createInput, title: "Sketches" });
        const outside = NodePath.join(root, "outside");
        const file = NodePath.join(outside, "draft.png");
        NodeFS.mkdirSync(outside);
        NodeFS.writeFileSync(file, "outside");
        const attachments = NodePath.join(notes, "attachments");
        NodeFS.mkdirSync(attachments);
        NodeFS.symlinkSync(outside, NodePath.join(attachments, KEY_A));

        const refused = yield* api
          .update({ ...ref, removeAttachmentNames: ["draft.png"] })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ operation: "update", reason: "failed" });
        expect(NodeFS.readFileSync(file, "utf8")).toBe("outside");
      }),
    );

    it.effect("adds and removes in the same edit without reusing the old file name", () =>
      Effect.gen(function* () {
        const { root, notes, tracker } = setup();
        const api = yield* tracker;
        yield* api.create({ ...createInput, title: "Sketches" });
        const folder = NodePath.join(notes, "attachments", KEY_A);
        NodeFS.mkdirSync(folder, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(folder, "sketch.png"), "old bytes");
        const upload = NodePath.join(root, "upload");
        NodeFS.writeFileSync(upload, "new bytes");

        yield* api.update({
          ...ref,
          addAttachments: [{ name: "sketch.png", mimeType: "image/png", path: upload }],
          removeAttachmentNames: ["sketch.png", "sketch.png"],
        });

        expect(NodeFS.readdirSync(folder)).toEqual(["sketch-2.png"]);
        expect(NodeFS.readFileSync(NodePath.join(folder, "sketch-2.png"), "utf8")).toBe(
          "new bytes",
        );
      }),
    );

    it.effect.each(["copying an upload", "writing the note"])(
      "restores the original files when %s fails",
      (stage) =>
        Effect.gen(function* () {
          let failWrite = false;
          const { root, notes, tracker } = setup({
            fileSystem: (fs) => ({
              ...fs,
              writeFileString: (path, data, options) =>
                failWrite
                  ? node("writeFileString", path, () =>
                      NodeFS.writeFileSync(`${path}/missing`, data),
                    )
                  : fs.writeFileString(path, data, options),
            }),
          });
          const api = yield* tracker;
          yield* api.create({ ...createInput, title: "Sketches" });
          const folder = NodePath.join(notes, "attachments", KEY_A);
          NodeFS.mkdirSync(folder, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(folder, "old.png"), "original bytes");
          const upload = NodePath.join(root, "upload");
          NodeFS.writeFileSync(upload, "new bytes");
          failWrite = stage === "writing the note";

          const refused = yield* api
            .update({
              ...ref,
              title: "Changed",
              addAttachments: [
                { name: "sketch.png", mimeType: "image/png", path: upload },
                {
                  name: "overview.png",
                  mimeType: "image/png",
                  path: failWrite ? upload : NodePath.join(root, "missing"),
                },
              ],
              removeAttachmentNames: ["old.png"],
            })
            .pipe(Effect.flip);

          expect(refused).toMatchObject({ operation: "update", reason: "failed" });
          expect(NodeFS.readdirSync(folder)).toEqual(["old.png"]);
          expect(NodeFS.readFileSync(NodePath.join(folder, "old.png"), "utf8")).toBe(
            "original bytes",
          );
          expect((yield* api.getIssue(ref)).title).toBe("Sketches");
        }),
    );
  });

  it.effect("counts only regular attachments, using one directory read per note on the page", () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const { notes, tracker } = setup({
        random: randomSpelling(0, 1, 2),
        fileSystem: (fs) => ({
          ...fs,
          readDirectory: (folder, options) =>
            Effect.sync(() => {
              if (NodePath.basename(NodePath.dirname(folder)) === "attachments") {
                reads.push(NodePath.basename(folder));
              }
            }).pipe(Effect.andThen(fs.readDirectory(folder, options))),
        }),
      });
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Off the page" });
      yield* api.create({ ...createInput, title: "No files" });
      yield* api.create({ ...createInput, title: "With files" });
      const folder = NodePath.join(notes, "attachments", KEY_C);
      NodeFS.mkdirSync(NodePath.join(folder, "directory.png"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(folder, "diagram.png"), "one");
      NodeFS.writeFileSync(NodePath.join(folder, "sketch.png"), "two");
      NodeFS.writeFileSync(NodePath.join(folder, ".DS_Store"), "system");
      NodeFS.symlinkSync("diagram.png", NodePath.join(folder, "link.png"));

      const page = yield* api.listIssues({ ...listInput, limit: 2 });
      expect(page.items.map((item) => [item.key, item.attachmentCount])).toEqual([
        [KEY_C, 2],
        [KEY_B, 0],
      ]);
      expect(page.nextCursor).toBe("2");
      expect(reads.toSorted()).toEqual([KEY_B, KEY_C]);
      const next = yield* api.listIssues({ ...listInput, cursor: "2", limit: 2 });
      expect(next.items.map((item) => [item.key, item.attachmentCount])).toEqual([[KEY_A, 0]]);
      expect(next.nextCursor).toBeNull();
    }),
  );

  it.effect("resolves regular note attachments by their plain file names", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      const name = "diagram.png";
      const upload = NodePath.join(root, name);
      NodeFS.writeFileSync(upload, pngBytes);
      const { key } = yield* api.create({
        ...createInput,
        title: "With an image",
        attachments: [{ name, mimeType: "image/png", path: upload }],
      });
      const folder = NodePath.join(notes, "attachments", key);
      expect(yield* api.attachmentPath({ ...target, key, name })).toBe(NodePath.join(folder, name));

      NodeFS.mkdirSync(NodePath.join(folder, "directory.png"));
      NodeFS.writeFileSync(NodePath.join(folder, "scan..v2.png"), "image bytes");
      NodeFS.writeFileSync(NodePath.join(folder, ".DS_Store"), "system metadata");
      NodeFS.writeFileSync(NodePath.join(notes, "attachments", name), "another file");
      expect(yield* api.attachmentPath({ ...target, key, name: "scan..v2.png" })).toBe(
        NodePath.join(folder, "scan..v2.png"),
      );
      for (const rejected of [
        `../${name}`,
        "..",
        ".",
        "a/b",
        "a\\b",
        "directory.png",
        ".DS_Store",
        "missing.png",
      ]) {
        const error = yield* api
          .attachmentPath({ ...target, key, name: rejected })
          .pipe(Effect.flip);
        expect(error, rejected).toMatchObject({
          _tag: "IssueTrackerError",
          operation: "attachmentPath",
          reason: "failed",
        });
      }
    }),
  );

  it.effect("refuses attachment paths through file and folder symlinks", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      const name = "diagram.png";
      const upload = NodePath.join(root, name);
      NodeFS.writeFileSync(upload, pngBytes);
      const { key } = yield* api.create({
        ...createInput,
        title: "With an image",
        attachments: [{ name, mimeType: "image/png", path: upload }],
      });
      const attachments = NodePath.join(notes, "attachments");
      const folder = NodePath.join(attachments, key);
      NodeFS.symlinkSync(upload, NodePath.join(folder, "link.png"));
      expect(
        yield* api.attachmentPath({ ...target, key, name: "link.png" }).pipe(Effect.flip),
      ).toMatchObject({
        operation: "attachmentPath",
        reason: "failed",
      });

      const movedFolder = NodePath.join(root, "moved-note-attachments");
      NodeFS.renameSync(folder, movedFolder);
      NodeFS.symlinkSync(movedFolder, folder);
      expect(yield* api.attachmentPath({ ...target, key, name }).pipe(Effect.flip)).toMatchObject({
        operation: "attachmentPath",
        reason: "failed",
      });

      NodeFS.unlinkSync(folder);
      NodeFS.renameSync(movedFolder, folder);
      const movedAttachments = NodePath.join(root, "moved-attachments");
      NodeFS.renameSync(attachments, movedAttachments);
      NodeFS.symlinkSync(movedAttachments, attachments);
      expect(yield* api.attachmentPath({ ...target, key, name }).pipe(Effect.flip)).toMatchObject({
        operation: "attachmentPath",
        reason: "failed",
      });
    }),
  );

  it.effect("lists no attachment that is a link, or that sits in a linked folder", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      const upload = NodePath.join(root, "upload");
      NodeFS.writeFileSync(upload, "real");
      yield* api.create({
        ...createInput,
        title: "With file",
        attachments: [{ name: "real.txt", mimeType: "text/plain", path: upload }],
      });
      const outside = NodePath.join(root, "outside");
      NodeFS.mkdirSync(outside);
      NodeFS.writeFileSync(NodePath.join(outside, "id_ed25519"), "secret");
      NodeFS.symlinkSync(
        NodePath.join(outside, "id_ed25519"),
        NodePath.join(notes, "attachments", KEY_A, "loot.txt"),
      );
      NodeFS.symlinkSync(outside, NodePath.join(notes, "attachments", KEY_B));

      const files = yield* api.listAttachments({ ...target, key: KEY_A });
      expect(files.map((file) => file.name)).toEqual(["real.txt"]);
      expect(yield* api.listAttachments({ ...target, key: KEY_B })).toEqual([]);
    }),
  );

  it.effect("copies no file through an attachments folder that links out of the notes", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      const upload = NodePath.join(root, "upload");
      NodeFS.writeFileSync(upload, "bytes");
      const outside = NodePath.join(root, "outside");
      NodeFS.mkdirSync(outside);
      NodeFS.mkdirSync(notes, { recursive: true });
      NodeFS.symlinkSync(outside, NodePath.join(notes, "attachments"));

      const refused = yield* api
        .create({
          ...createInput,
          title: "Escape",
          attachments: [{ name: "a.txt", mimeType: "text/plain", path: upload }],
        })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("failed");
      expect(NodeFS.readdirSync(outside)).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(notes, `${KEY_A}.md`))).toBe(false);
    }),
  );

  it.effect("lists no system, sync, lock or partial file among a note's attachments", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup();
      const api = yield* tracker;
      const folder = NodePath.join(notes, "attachments", KEY_A);
      NodeFS.mkdirSync(folder, { recursive: true });
      for (const name of [
        "report.docx",
        ".DS_Store",
        "Thumbs.db",
        "desktop.ini",
        "~$report.docx",
        ".syncthing.shot.png.tmp",
        "shot.sync-conflict-20261130-120000-ABCDEFG.png",
        ".shot.png.icloud",
        "shot (conflicted copy 2026-11-30).png",
        "video.mp4.crdownload",
        "video.mp4.part",
      ]) {
        NodeFS.writeFileSync(NodePath.join(folder, name), "x");
      }
      const files = yield* api.listAttachments({ ...target, key: KEY_A });
      expect(files.map((file) => file.name)).toEqual(["report.docx"]);
    }),
  );

  it.effect("lists an upload whose name holds a tilde or starts its extension with tmp", () =>
    Effect.gen(function* () {
      const { root, notes, tracker } = setup();
      const api = yield* tracker;
      const upload = NodePath.join(root, "upload");
      NodeFS.writeFileSync(upload, "x");
      yield* api.create({
        ...createInput,
        title: "Uploads",
        attachments: [
          { name: "x~1.png", mimeType: "image/png", path: upload },
          { name: "layout.tmpl", mimeType: "application/octet-stream", path: upload },
        ],
      });
      const folder = NodePath.join(notes, "attachments", KEY_A);
      for (const name of ["x.png~", "~$x.docx", ".x.png.k3.tmp", "x.tmp"]) {
        NodeFS.writeFileSync(NodePath.join(folder, name), "x");
      }
      const files = yield* api.listAttachments({ ...target, key: KEY_A });
      expect(files.map((file) => file.name)).toEqual(["layout.tmpl", "x~1.png"]);
    }),
  );

  it.effect("skips a note file over 1 MiB without failing the list, and refuses to open it", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup();
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Small" });
      const header = "---\ntitle: Big\n---\n";
      const mib = 1024 * 1024;
      writeNote(notes, "at-limit.md", header + "a".repeat(mib - header.length));
      writeNote(notes, "big.md", header + "a".repeat(mib - header.length + 1));
      const big = NodePath.join(notes, "big.md");
      const before = NodeFS.readFileSync(big, "utf8");

      const keys = (yield* api.listIssues(listInput)).items.map((item) => item.key).toSorted();
      expect(keys).toEqual([KEY_A, "at-limit"]);
      const read = yield* api.getIssue({ ...target, key: "big" }).pipe(Effect.flip);
      expect(read.reason).toBe("failed");
      const write = yield* api.update({ ...target, key: "big", title: "x" }).pipe(Effect.flip);
      expect(write.reason).toBe("failed");
      expect(NodeFS.readFileSync(big, "utf8")).toBe(before);
    }),
  );

  it.effect("moves a note edited in another editor up by its file's modification time", () =>
    Effect.gen(function* () {
      const { notes, clock, tracker } = setup({ random: randomSpelling(0, 1) });
      const api = yield* tracker;
      yield* api.create({ ...createInput, title: "Older", body: "v1" });
      clock.current = new Date(T1);
      yield* api.create({ ...createInput, title: "Newer" });

      const file = NodePath.join(notes, `${KEY_A}.md`);
      NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace("v1", "v2"));
      NodeFS.utimesSync(file, new Date(T2), new Date(T2));
      // Restored from a backup: an older file time never hides the later front matter stamp.
      NodeFS.utimesSync(NodePath.join(notes, `${KEY_B}.md`), new Date(T0), new Date(T0));

      const page = yield* api.listIssues(listInput);
      expect(page.items.map((item) => [item.key, item.createdAt, item.updatedAt])).toEqual([
        [KEY_A, T0, T2],
        [KEY_B, T1, T1],
      ]);
    }),
  );

  it.effect("refuses a relative or root notes folder instead of resolving it elsewhere", () =>
    Effect.gen(function* () {
      const scratch = setup();
      const relative = NodePath.relative(process.cwd(), scratch.notes);
      for (const directory of [relative, `~/${relative}`, NodePath.parse(scratch.root).root]) {
        const api = yield* setup({ directory }).tracker;
        const listed = yield* api.listIssues(listInput).pipe(Effect.flip);
        expect(listed.reason).toBe("failed");
        const created = yield* api.create({ ...createInput, title: "Lost" }).pipe(Effect.flip);
        expect(created.reason).toBe("failed");
      }
      expect(NodeFS.existsSync(scratch.notes)).toBe(false);
    }),
  );

  it.effect("refuses to rewrite a note whose front matter is broken YAML", () =>
    Effect.gen(function* () {
      const { notes, tracker } = setup();
      const api = yield* tracker;
      const text = "---\ntitle: Fix: thing\n---\nhello\n";
      writeNote(notes, "typo.md", text);
      const refused = yield* api
        .setState({ ...target, key: "typo", state: "Done" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("failed");
      expect(NodeFS.readFileSync(NodePath.join(notes, "typo.md"), "utf8")).toBe(text);
      expect((yield* api.getIssue({ ...target, key: "typo" })).body).toBe(text);
    }),
  );
});
