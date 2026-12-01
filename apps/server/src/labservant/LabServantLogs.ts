import {
  type LabServantError,
  type LabServantLogCursor,
  type LabServantLogEntry,
  type LabServantLogFile,
  type LabServantQueryResult,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as LabServantCore from "./LabServantCore.ts";

export type LogRead = Extract<LabServantQueryResult, { readonly _tag: "logs.read" }>;

/**
 * Logs under `storage/logs` and `application/logs` only, never through symlinks.
 * Port of LS Manager's `logs.ts`. `target` is an environment id or `"source"`.
 */
export class LabServantLogs extends Context.Service<
  LabServantLogs,
  {
    readonly list: (
      target: string,
    ) => Effect.Effect<ReadonlyArray<LabServantLogFile>, LabServantError>;
    /** ≤200 entries and 256 KB; `after` reads forward from a cursor and detects rotation. */
    readonly read: (
      target: string,
      input: {
        readonly file: string;
        readonly before?: number;
        readonly after?: LabServantLogCursor;
        readonly errorsOnly?: boolean;
      },
    ) => Effect.Effect<LogRead, LabServantError>;
    readonly clear: (target: string, file: string) => Effect.Effect<void, LabServantError>;
    /** Errors logged in the last hour in a checkout, for health. */
    readonly recentErrors: (
      path: string,
    ) => Effect.Effect<
      { readonly count: number; readonly last?: string; readonly message?: string },
      LabServantError
    >;
  }
>()("t3/labservant/LabServantLogs") {}

const LOG_DIRECTORIES = ["storage/logs", "application/logs"] as const;
const LOG_EXTENSION = /\.(log|php)$/;
const READ_BYTES = 256 * 1024;
const MAX_ENTRIES = 200;
const DETAILS_LIMIT = 20_000;
const EPOCH = "1970-01-01T00:00:00.000Z";
const ERROR_LEVEL = /^(ERROR|CRITICAL|ALERT|EMERGENCY)$/;

const LARAVEL_LINE =
  /^\[(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[+-]\d{2}:?\d{2})?)\] ([\w.-]+)\.([A-Z]+): ?(.*)$/;
const LEGACY_LINE = /^([A-Z]+) - (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) --> (.*)$/;
/** A newline followed by the start of a Laravel or CodeIgniter entry. */
const ENTRY_START = /\n(?=\[\d{4}-\d{2}-\d{2}|[A-Z]+ - \d{4})/g;
const ENTRY_START_ONCE = new RegExp(ENTRY_START.source);

/**
 * Entries in file order; `base` is the byte offset of `bytes` in the file. Lines are
 * split on raw bytes so offsets stay exact around invalid or cut UTF-8.
 */
const parseBytes = (bytes: Uint8Array, base: number): Array<LabServantLogEntry> => {
  const entries: Array<{ -readonly [K in keyof LabServantLogEntry]: LabServantLogEntry[K] }> = [];
  let current: (typeof entries)[number] | undefined;
  let offset = base;
  for (const raw of Buffer.from(bytes).toString("latin1").split("\n")) {
    const line = Buffer.from(raw, "latin1").toString("utf8");
    const laravel = LARAVEL_LINE.exec(line);
    const legacy = laravel === null ? LEGACY_LINE.exec(line) : null;
    if (laravel !== null) {
      current = {
        time: laravel[1]!,
        channel: laravel[2]!,
        level: laravel[3]!,
        message: laravel[4]!,
        details: "",
        offset,
      };
      entries.push(current);
    } else if (legacy !== null) {
      current = {
        time: legacy[2]!,
        channel: "legacy",
        level: legacy[1]!,
        message: legacy[3]!,
        details: "",
        offset,
      };
      entries.push(current);
    } else if (current !== undefined) {
      current.details += (current.details ? "\n" : "") + line;
    } else if (line.trim() !== "") {
      current = { time: "", channel: "", level: "INFO", message: line, details: "", offset };
      entries.push(current);
    }
    offset += raw.length + 1;
  }
  for (const entry of entries) {
    // Laravel appends the JSON context to the message line; keep it with the details.
    const context = /^(.*?) (\{".*|\[\].*|\{\}.*)$/.exec(entry.message);
    if (context !== null) {
      entry.message = context[1]!;
      entry.details = `${context[2]}${entry.details ? `\n${entry.details}` : ""}`;
    }
    entry.details = entry.details.trimEnd();
    if (entry.details.length > DETAILS_LIMIT)
      entry.details = `${entry.details.slice(0, DETAILS_LIMIT)}\n…`;
  }
  return entries;
};

/** Entries in file order; `base` is the byte offset of `text` in the file. */
export const parseLog = (text: string, base = 0) => parseBytes(Buffer.from(text), base);

/** The checkout-relative log path, or undefined when `file` is outside the log folders. */
function logRelativePath(path: Path.Path, checkout: string, file: string): string | undefined {
  if (file.includes("\0")) return undefined;
  const rel = path.relative(checkout, path.resolve(checkout, file));
  const parts = rel.split(path.sep);
  if (parts.length !== 3 || !LOG_EXTENSION.test(rel)) return undefined;
  return LOG_DIRECTORIES.some((directory) => rel.startsWith(`${directory}/`)) ? rel : undefined;
}

/** Bytes a forward read may consume: whole entries mid-file, whole lines at the end. */
const forwardLength = (binary: string, atEnd: boolean) => {
  const lines = binary.lastIndexOf("\n") + 1;
  if (atEnd) return lines;
  let cut = 0;
  for (const match of binary.matchAll(ENTRY_START)) cut = match.index + 1;
  // A line longer than the window is taken whole rather than never moving on.
  return cut > 0 ? cut : lines > 0 ? lines : binary.length;
};

// Remembers which file each issued cursor was taken from, so a follow read notices a
// replaced file even when the new one has grown past the old size. Bounded; a cursor
// that is no longer remembered falls back to the size and line-boundary checks.
const IDENTITY_LIMIT = 512;

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const core = yield* LabServantCore.LabServantCore;
  const identities = new Map<string, string>();

  const refuse = (reason: LabServantRefusal["reason"]) => new LabServantRefusal({ reason });
  const missingAsNotFound = (error: PlatformError.PlatformError) =>
    error.reason._tag === "NotFound" ? refuse("not-found") : refuse("redirected-path");

  const checkout = (target: string) =>
    core.workingPath(target, { allowBusy: true }).pipe(Effect.map((working) => working.path));

  const listIn = Effect.fn("LabServantLogs.listIn")(function* (root: string) {
    const files: Array<LabServantLogFile> = [];
    for (const directory of LOG_DIRECTORIES) {
      const names = yield* fileSystem
        .readDirectory(path.join(root, directory))
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const name of names) {
        if (!LOG_EXTENSION.test(name)) continue;
        const info = yield* fileSystem.lstat(path.join(root, directory, name)).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "File") continue;
        files.push({
          path: `${directory}/${name}`,
          size: Number(info.value.size),
          modifiedAt: Option.match(info.value.mtime, {
            onNone: () => EPOCH,
            onSome: (time) => time.toISOString(),
          }),
          kind:
            directory === "application/logs"
              ? "legacy"
              : name.startsWith("laravel")
                ? "laravel"
                : "other",
        });
      }
    }
    return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  });

  /** Resolves a log path and refuses anything outside the log folders or redirected. */
  const resolveLog = Effect.fn("LabServantLogs.resolveLog")(function* (root: string, file: string) {
    const rel = logRelativePath(path, root, file);
    if (rel === undefined) return yield* refuse("invalid-input");
    const full = path.join(root, rel);
    const info = yield* fileSystem.lstat(full).pipe(Effect.mapError(missingAsNotFound));
    if (info.type !== "File") return yield* refuse("redirected-path");
    const [real, realRoot] = yield* Effect.all([
      fileSystem.realPath(full),
      fileSystem.realPath(root),
    ]).pipe(Effect.mapError(missingAsNotFound));
    if (real !== path.join(realRoot, rel)) return yield* refuse("redirected-path");
    return full;
  });

  // `noFollow` closes the gap between the checks above and opening the file.
  const openLog = (full: string, flag: "r" | "r+") =>
    fileSystem.open(full, { flag, noFollow: true }).pipe(Effect.mapError(missingAsNotFound));

  const readBytes = (file: FileSystem.File, position: number, length: number) =>
    length <= 0
      ? Effect.succeed(new Uint8Array())
      : file.readAlloc(length, { position: BigInt(position) }).pipe(
          Effect.map(Option.getOrElse(() => new Uint8Array())),
          Effect.mapError(() => refuse("not-found")),
        );

  const cursorKey = (full: string, cursor: LabServantLogCursor) =>
    `${full}\0${cursor.offset}\0${cursor.size}`;
  const rememberCursor = (full: string, cursor: LabServantLogCursor, identity: string) => {
    identities.set(cursorKey(full, cursor), identity);
    if (identities.size > IDENTITY_LIMIT) identities.delete(identities.keys().next().value!);
  };

  const readLog = Effect.fn("LabServantLogs.readLog")(function* (
    root: string,
    input: {
      readonly file: string;
      readonly before?: number;
      readonly after?: LabServantLogCursor;
      readonly errorsOnly?: boolean;
    },
  ) {
    const full = yield* resolveLog(root, input.file);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* openLog(full, "r");
        const info = yield* handle.stat.pipe(Effect.mapError(() => refuse("not-found")));
        const size = Number(info.size);
        const identity = `${info.dev}:${Option.getOrElse(info.ino, () => 0n)}`;
        const keep = (entries: Array<LabServantLogEntry>) =>
          input.errorsOnly === true
            ? entries.filter((entry) => ERROR_LEVEL.test(entry.level))
            : entries;
        const result = (from: number, entries: Array<LabServantLogEntry>, offset: number) => {
          const cursor = { file: input.file, offset, size };
          rememberCursor(full, cursor, identity);
          return { file: input.file, size, from, entries: entries.reverse(), cursor };
        };

        const after = input.after?.file === input.file ? input.after : undefined;
        let rotated = false;
        if (after !== undefined) {
          const seen = identities.get(cursorKey(full, after));
          // A cursor always ends after a newline; anything else is a different file.
          const boundary =
            after.offset === 0 || (yield* readBytes(handle, after.offset - 1, 1))[0] === 0x0a;
          rotated =
            size < after.size ||
            size < after.offset ||
            (seen !== undefined && seen !== identity) ||
            !boundary;
        }

        if (after !== undefined && !rotated) {
          const start = after.offset;
          const raw = yield* readBytes(handle, start, Math.min(READ_BYTES, size - start));
          const consumed = forwardLength(
            Buffer.from(raw).toString("latin1"),
            start + raw.length >= size,
          );
          let end = start + consumed;
          let entries = keep(parseBytes(raw.subarray(0, consumed), start));
          if (entries.length > MAX_ENTRIES) {
            end = entries[MAX_ENTRIES]!.offset;
            entries = entries.slice(0, MAX_ENTRIES);
          }
          return {
            _tag: "logs.read" as const,
            ...result(start, entries, end),
            truncated: end < size,
            rotated: false,
          };
        }

        const end = Math.min(input.before ?? size, size);
        let start = end - Math.min(READ_BYTES, end);
        let raw = yield* readBytes(handle, start, end - start);
        const binary = Buffer.from(raw).toString("latin1");
        const cursorOffset = start + binary.lastIndexOf("\n") + 1;
        if (start > 0) {
          // Begin at the first complete entry.
          const first = binary.search(ENTRY_START_ONCE);
          const cut = first >= 0 ? first + 1 : binary.indexOf("\n") + 1;
          start += cut;
          raw = raw.subarray(cut);
        }
        let entries = keep(parseBytes(raw, start));
        if (entries.length > MAX_ENTRIES) {
          entries = entries.slice(-MAX_ENTRIES);
          start = entries[0]!.offset;
        }
        return {
          _tag: "logs.read" as const,
          ...result(start, entries, cursorOffset),
          truncated: start > 0,
          rotated,
        };
      }),
    );
  });

  const list = Effect.fn("LabServantLogs.list")(function* (target: string) {
    return yield* listIn(yield* checkout(target));
  });

  const read = Effect.fn("LabServantLogs.read")(function* (
    target: string,
    input: {
      readonly file: string;
      readonly before?: number;
      readonly after?: LabServantLogCursor;
      readonly errorsOnly?: boolean;
    },
  ) {
    return yield* readLog(yield* checkout(target), input);
  });

  const clear = Effect.fn("LabServantLogs.clear")(function* (target: string, file: string) {
    const full = yield* resolveLog(yield* checkout(target), file);
    yield* Effect.scoped(
      openLog(full, "r+").pipe(
        Effect.flatMap((handle) =>
          handle.truncate(0).pipe(Effect.mapError(() => refuse("not-found"))),
        ),
      ),
    );
  });

  const recentErrors = Effect.fn("LabServantLogs.recentErrors")(function* (root: string) {
    const files = (yield* listIn(root)).filter((file) => file.kind === "laravel");
    if (files.length === 0) return { count: 0 };
    const tail = yield* readLog(root, { file: files[0]!.path, errorsOnly: true }).pipe(
      Effect.option,
    );
    if (Option.isNone(tail)) return { count: 0 };
    const since = (yield* Clock.currentTimeMillis) - 60 * 60 * 1000;
    const errors = tail.value.entries.filter(
      (entry) => Date.parse(entry.time.replace(" ", "T")) >= since,
    );
    const [newest] = errors;
    return newest === undefined
      ? { count: 0 }
      : { count: errors.length, last: newest.time, message: newest.message.slice(0, 200) };
  });

  return LabServantLogs.of({ list, read, clear, recentErrors });
});

export const layer = Layer.effect(LabServantLogs, make);
