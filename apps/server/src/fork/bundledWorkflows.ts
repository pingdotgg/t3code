/* oxlint-disable effecttsgo/node-builtin-import -- installs bundled workflow files into the workflows directory via Node fs */
/**
 * Installs the release's bundled workflows (`bot.ts`, `lib/`, and upgrades present `pr-loop.ts`/`team.ts`) into the
 * workflows folder, tracking installed hashes in `.bundled-workflows.json` so user edits and deletions are preserved.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const RECORD = ".bundled-workflows.json";
/** The release's other workflows on the same lib/: upgraded with it when present, never installed fresh. */
const SHARERS = ["pr-loop.ts", "team.ts"] as const;
/** As the loader tells a definitions file (WorkflowRuntime.ts, DEFINITION_FILE). */
const SINGLE_FILE = /^[A-Za-z0-9_][\w.-]*\.(ts|mts|js|mjs)$/;
/** How far above the server's own file the release's root may be: src/fork, or dist, under apps/server. */
const LEVELS_UP = 6;

const InstalledRecord = Schema.Struct({ files: Schema.Record(Schema.String, Schema.String) });
const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(InstalledRecord));
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(InstalledRecord));

export interface InstallReport {
  /** Files that weren't there, now put in. */
  readonly installed: ReadonlyArray<string>;
  /** Files still as the server left them, now the release's. */
  readonly upgraded: ReadonlyArray<string>;
  /** Files someone changed, left as they are. */
  readonly kept: ReadonlyArray<string>;
  /** Files with no record that matched the release's, as a copy put in by hand does: the server's from now on. */
  readonly adopted: ReadonlyArray<string>;
  /** Files the server put in that someone took out: left out. */
  readonly stillDeleted: ReadonlyArray<string>;
  /** The PR loop's or team's files someone edited, which hold back the set's upgrades (lib/, bot.ts, the others). */
  readonly heldBackBy: ReadonlyArray<string>;
}

/** What happened to each file, one line apiece, for the zone's log. */
export function installLogLines(report: InstallReport): ReadonlyArray<string> {
  return [
    ...report.installed.map((file) => `${file}: installed`),
    ...report.adopted.map(
      (file) => `${file}: adopted (it matched this release's), upgraded from now on`,
    ),
    ...report.upgraded.map((file) => `${file}: upgraded to this release's`),
    ...report.kept.map((file) => `${file}: kept as edited, not upgraded`),
    ...report.stillDeleted.map((file) => `${file}: deleted, stays deleted`),
    ...(report.heldBackBy.length === 0
      ? []
      : [
          `lib/: held back, as ${report.heldBackBy.join(" and ")} ${report.heldBackBy.length === 1 ? "was" : "were"} edited`,
        ]),
  ];
}

const hash = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** The release's fork/workflows above `file` (the running server's own module), when it carries the bots. */
export function bundledWorkflowsNear(file: string): Option.Option<string> {
  let dir = NodePath.dirname(file);
  for (let level = 0; level <= LEVELS_UP; level++) {
    const candidate = NodePath.join(dir, "fork", "workflows");
    if (NodeFS.existsSync(NodePath.join(candidate, "bot.ts"))) return Option.some(candidate);
    const parent = NodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return Option.none();
}

/** Puts the release's bot.ts and lib/ from `from` into the workflows folder `into`, by the rules above. */
export const installBundledWorkflows = Effect.fn("BundledWorkflows.install")(function* (
  from: string,
  into: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const libFiles = (yield* fs.exists(path.join(from, "lib")))
    ? (yield* fs.readDirectory(path.join(from, "lib"))).toSorted().map((name) => `lib/${name}`)
    : [];
  const sharers: Array<string> = [];
  for (const file of SHARERS) {
    if (yield* fs.exists(path.join(from, file))) sharers.push(file);
  }
  const files = ["bot.ts", ...libFiles, ...sharers];
  const recordPath = path.join(into, RECORD);
  const recorded = (yield* fs.exists(recordPath))
    ? Option.match(decodeRecord(yield* fs.readFileString(recordPath)), {
        onNone: () => ({}) as Readonly<Record<string, string>>,
        onSome: (record) => record.files,
      })
    : {};
  const next: Record<string, string> = { ...recorded };
  const installed: Array<string> = [];
  const upgraded: Array<string> = [];
  const kept: Array<string> = [];
  const adopted: Array<string> = [];
  const stillDeleted: Array<string> = [];
  // A sharer someone edited holds the set back: its upgrades wait until the edit is undone.
  const heldBackBy: Array<string> = [];
  for (const file of sharers) {
    const target = path.join(into, file);
    if (!(yield* fs.exists(target))) continue;
    const present = hash(yield* fs.readFile(target));
    const wanted = hash(yield* fs.readFile(path.join(from, file)));
    if (present !== wanted && recorded[file] !== present) heldBackBy.push(file);
  }
  // Read-only copies left from a read-only release tree (0444 files or 0555 folders owned by this user) must be
  // opened for owner writes before upgrading or adding new helpers beside them. Ignore EPERM on paths owned by another
  // user so the write itself decides whether access is allowed.
  const ensureWritable = Effect.fn("BundledWorkflows.ensureWritable")(function* (target: string) {
    if (!(yield* fs.exists(target))) return;
    const info = yield* fs.stat(target);
    if ((info.mode & 0o200) === 0) {
      yield* fs.chmod(target, (info.mode & 0o777) | 0o200).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "PermissionDenied",
          () => Effect.void,
        ),
      );
    }
  });
  const writeManagedFile = Effect.fn("BundledWorkflows.writeManagedFile")(function* (
    target: string,
    bytes: Uint8Array,
  ) {
    const parent = path.dirname(target);
    yield* ensureWritable(into);
    yield* fs.makeDirectory(parent, { recursive: true });
    yield* ensureWritable(parent);
    yield* ensureWritable(target);
    const temp = path.join(
      parent,
      `.${path.basename(target)}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`,
    );
    yield* fs.writeFile(temp, bytes).pipe(
      Effect.flatMap(() => fs.rename(temp, target)),
      Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
      Effect.catchIf(
        (error) => error.reason._tag === "PermissionDenied",
        (error) =>
          fs
            .exists(target)
            .pipe(
              Effect.flatMap((exists) =>
                exists ? fs.writeFile(target, bytes) : Effect.fail(error),
              ),
            ),
      ),
    );
  });
  for (const file of files) {
    const sharer = sharers.includes(file);
    const source = path.join(from, ...file.split("/"));
    if ((yield* fs.stat(source)).type !== "File") continue;
    const bytes = yield* fs.readFile(source);
    const wanted = hash(bytes);
    const target = path.join(into, ...file.split("/"));
    if (!(yield* fs.exists(target))) {
      // Put in before and gone now: someone took it out.
      if (recorded[file] !== undefined) {
        stillDeleted.push(file);
        continue;
      }
      // The PR loop and team are the owner's to put in; the release only keeps them in step.
      if (sharer) continue;
      yield* writeManagedFile(target, bytes);
      next[file] = wanted;
      installed.push(file);
      continue;
    }
    const present = hash(yield* fs.readFile(target));
    if (present === wanted) {
      if (recorded[file] !== wanted) adopted.push(file);
      next[file] = wanted;
    } else if (recorded[file] === present) {
      if (heldBackBy.length > 0) continue;
      yield* writeManagedFile(target, bytes);
      next[file] = wanted;
      upgraded.push(file);
    } else {
      kept.push(file);
    }
  }
  yield* writeManagedFile(
    recordPath,
    new TextEncoder().encode(yield* encodeRecord({ files: next })),
  );
  return { installed, upgraded, kept, adopted, stillDeleted, heldBackBy } satisfies InstallReport;
});

/**
 * At the server's start, and when workflows are turned on: the release's bots into the workflows folder. Never stops
 * the server: a release without fork/workflows, or a folder that can't be written, is logged and passed over.
 */
export const installBundledWorkflowsHere = (into: string) =>
  // T3CODE_WORKFLOWS may name one definitions file rather than a folder: then there's no folder to put them in.
  SINGLE_FILE.test(NodePath.basename(into))
    ? Effect.logDebug("The workflows are one file, so the release's bots aren't put in", { into })
    : Option.match(bundledWorkflowsNear(NodeURL.fileURLToPath(import.meta.url)), {
        onNone: () => Effect.logDebug("This release carries no bundled workflows", { into }),
        onSome: (from) =>
          installBundledWorkflows(from, into).pipe(
            Effect.tap((report) =>
              Effect.forEach(installLogLines(report), (line) =>
                Effect.logInfo(`The release's bots in the workflows folder: ${line}`, { into }),
              ),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("The release's bots couldn't be put in the workflows folder", {
                into,
                cause,
              }),
            ),
          ),
      });
