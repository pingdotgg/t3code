import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 500;
/** Longer text is data, not a brief that can name more files. */
const MAX_BRIEF_BYTES = 100_000;

const UNIX_PATH =
  "(?:~\\/|\\/(?:Users|Applications|Library|Volumes|home|root|tmp|private|var|opt|mnt|srv|etc|usr|nix|data|media|run)\\/)";
const BEFORE_PATH = "(?<![^\\s\"'`(<[=:])";

/** An absolute or home path, or an address only this machine answers. */
export const LOCAL_REFERENCE = new RegExp(
  `${BEFORE_PATH}(?:${UNIX_PATH}|[A-Za-z]:[\\\\/])|\\blocalhost\\b|\\b127\\.0\\.0\\.1\\b|\\[::1\\]`,
);
const LOCAL_PATHS = new RegExp(`${BEFORE_PATH}${UNIX_PATH}[^\\s"'\`()<>[\\],;]*`, "g");

/** Where temporary files lie, macOS's folder per user included. */
const TEMPORARY = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

/**
 * `text` with every path to `from` leading to `to`. A sibling whose name only starts like
 * `from`'s keeps its path.
 */
export const withPath = (text: string, from: string, to: string) =>
  text
    .split(from)
    .reduce((before, rest) => `${before}${/^(?:[\w-]|\.\w)/.test(rest) ? from : to}${rest}`);

/** A file or folder outside every checkout that a task names. */
export interface NamedFile {
  readonly path: string;
  /** Every way to write the path. */
  readonly names: ReadonlyArray<string>;
  /** The files that may go along, `to` relative to a folder's own path, "" for a file. */
  readonly holds: ReadonlyArray<{ readonly from: string; readonly to: string }>;
}

/** `text` with the paths of `files` leading to where `placeOf` has them. */
export const withFiles = (
  text: string,
  files: ReadonlyArray<NamedFile>,
  placeOf: (file: NamedFile, index: number) => string,
) =>
  files
    .flatMap((file, index) => file.names.map((name) => ({ name, place: placeOf(file, index) })))
    // One can lie in another, whose path its own starts with.
    .toSorted((left, right) => right.name.length - left.name.length)
    .reduce((rest, { name, place }) => withPath(rest, name, place), text);

/**
 * The files and folders outside `checkout` that `task` names, and those its briefs name in turn,
 * with all that text in `said`. Undefined when a copy elsewhere would not do for one of them: it is
 * missing, hidden (secrets are), a system file, in a checkout, where an edit has to stay, an empty
 * folder to write to, or too large.
 */
export const filesNamedIn = Effect.fn("TaskPaths.filesNamedIn")(function* (
  task: string,
  checkout: string | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sizes = new Map<string, number>();

  const isIn = (folder: string, file: string) => file === folder || file.startsWith(`${folder}/`);
  const mayLeave = (file: string) => {
    const root = [home, ...TEMPORARY].find((folder) => isIn(folder, file));
    // Secrets are hidden, or on macOS in ~/Library.
    return (
      root !== undefined &&
      file !== root &&
      !/(?:^|\/)\.|^Library(?:\/|$)/.test(file.slice(root.length + 1))
    );
  };
  const isInCheckout = Effect.fnUntraced(function* (file: string) {
    for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
      if (yield* fileSystem.exists(path.join(folder, ".git"))) return true;
      if (folder === path.dirname(folder)) return false;
    }
  });

  /** The files in a file or folder that can go along and the briefs among them, else undefined. */
  const read = Effect.fnUntraced(function* (file: string) {
    if (!mayLeave(file)) return undefined;
    const real = yield* fileSystem.realPath(file);
    if (!mayLeave(real) || (yield* isInCheckout(real))) return undefined;
    const holds: Array<NamedFile["holds"][number]> = [];
    const briefs: Array<string> = [];
    const pending = [""];
    for (let to = pending.pop(); to !== undefined; to = pending.pop()) {
      const from = path.join(real, to);
      const info = yield* fileSystem.lstat(from);
      sizes.set(from, info.type === "File" ? Number(info.size) : 0);
      if (info.type === "Directory") {
        const names = (yield* fileSystem.readDirectory(from)).filter(
          (name) => name !== ".DS_Store",
        );
        if (names.length > MAX_ENTRIES || names.some((name) => name.startsWith("."))) {
          return undefined;
        }
        pending.push(...names.map((name) => path.join(to!, name)));
      } else if (info.type !== "File") {
        return undefined;
      } else {
        holds.push({ from, to });
        if (Number(info.size) <= MAX_BRIEF_BYTES && (to === "" || /\.(?:md|txt)$/i.test(to))) {
          const text = yield* fileSystem.readFileString(from);
          if (!text.includes("\0")) briefs.push(text);
        }
      }
      const bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
      if (sizes.size > MAX_ENTRIES || bytes > MAX_BYTES) return undefined;
    }
    return holds.length === 0 ? undefined : { holds, briefs };
  });

  const files = new Map<string, NamedFile>();
  const texts = [task];
  // Briefs join `texts` while this runs.
  for (const text of texts) {
    for (const match of text.matchAll(LOCAL_PATHS)) {
      const [written] = match;
      // A quoted path that goes on after a space.
      if (
        /["'`]/.test(text.charAt(match.index - 1)) &&
        /\s/.test(text.charAt(match.index + written.length))
      ) {
        return undefined;
      }
      const file = written
        .replace(/[.:!?*]+$/, "")
        .replace(/:\d+(?:[:-]\d+)?$/, "")
        .replace(/\/+$/, "")
        .replace(/^~(?=\/)/, home);
      if (files.has(file) || (checkout !== undefined && isIn(checkout, file))) continue;
      const found = yield* read(file).pipe(Effect.orElseSucceed(() => undefined));
      if (found === undefined) return undefined;
      files.set(file, {
        path: file,
        names: [file, ...(isIn(home, file) ? [`~${file.slice(home.length)}`] : [])],
        holds: found.holds,
      });
      texts.push(...found.briefs);
    }
  }
  const named = [...files.values()];
  return {
    // One in a named folder goes along with that.
    files: named.filter((file) => !named.some((o) => o !== file && isIn(o.path, file.path))),
    said: texts.join("\n\n"),
  };
});
