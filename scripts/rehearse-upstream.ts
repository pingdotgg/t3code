#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { mergeCatalog, mergeCode, mergeManifest } from "./upstream-resolutions.ts";

export class RehearsalError extends Schema.TaggedError<
  RehearsalError,
  { readonly brand: unique symbol }
>()("RehearsalError", { message: Schema.String }) {}

export const git = Effect.fn("rehearse.git")(function* (
  cwd: string,
  args: readonly string[],
  protocol: "" | "https" = "",
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { PATH, SystemRoot } = yield* HostProcess.Environment;
  const child = yield* spawner.spawn(
    ChildProcess.make("git", args, {
      cwd,
      env: {
        PATH,
        SystemRoot,
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: protocol,
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_OPTIONAL_LOCKS: "0",
      },
      stdin: "ignore",
    }),
  );
  const [stdout, stderr, code] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (code !== 0 && !((args[0] === "merge-tree" || args[2] === "merge-tree") && code === 1)) {
    return yield* new RehearsalError({
      message: `git ${args[0]} failed (${code}). ${stderr.trim()}`,
    });
  }
  return { stdout, code };
}, Effect.scoped);

function migrationCollisions(files: string[]) {
  const entries = new Map<string, string[]>();
  for (const file of files) {
    const match =
      /^apps\/server\/src\/persistence\/(T4Migrations|Migrations)\/(\d+)_[^.]+\.ts$/.exec(file);
    if (!match) continue;
    const key = `${match[1]}/${Number(match[2])}`;
    const paths = entries.get(key) ?? [];
    paths.push(file);
    entries.set(key, paths);
  }
  return Array.from(entries.values()).filter((paths) => paths.length > 1);
}

function category(path: string, record: string) {
  if (/^apps\/server\/src\/persistence\/(T4)?Migrations[./]/.test(path)) return "migrations";
  if (/^packages\/contracts\//.test(path)) return "contracts";
  if (
    /^(scripts\/|\.github\/)|(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(path)
  )
    return "buildAndDependencies";
  if (/^apps\/server\//.test(path)) return "server";
  if (
    /^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(record) &&
    /^apps\/(web|mobile)\/src\/i18n\/translations\/[a-z]{2}(?:-[A-Z]{2})?\.json$/.test(path)
  )
    return "translations";
  return "other";
}

interface RehearsalInput {
  readonly cwd: string;
  readonly t4: string;
  readonly upstream: string;
  readonly stable?: string | undefined;
  readonly resolve?: boolean | undefined;
}

export const prepareRehearsal = Effect.fn("prepareRehearsal")(function* (input: RehearsalInput) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolve = (ref: string) =>
    git(input.cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
    );
  const t4 = yield* resolve(input.t4);
  const upstream = yield* resolve(input.upstream);
  const stable = input.stable === undefined ? t4 : yield* resolve(input.stable);
  const objects = (yield* git(input.cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
  ])).stdout.trimEnd();
  const format = (yield* git(input.cwd, ["rev-parse", "--show-object-format"])).stdout.trim();

  // merge-tree writes blobs even on conflict. Only the disposable repository receives those
  // writes, and it does not inherit the checkout's merge drivers, hooks or remotes.
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t4-rehearsal-" });
  yield* git(dir, ["init", "--bare", "--quiet", "--template=", `--object-format=${format}`]);
  yield* fs.writeFileString(path.join(dir, "objects", "info", "alternates"), objects + "\n");
  return { dir, t4, upstream, stable, resolve: input.resolve };
});

const resolveConflicts = Effect.fn("resolveConflicts")(function* (
  dir: string,
  tree: string,
  refs: readonly [base: string, upstream: string, t4: string],
  files: string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = path.join(dir, "proposed");
  const resolved: string[] = [];
  const candidates = files.filter((file) => /^[a-zA-Z0-9_./-]+\.(?:tsx?|json)$/.test(file));
  if (!candidates.length) return { tree, resolved };
  const regular = yield* Effect.forEach([...refs, tree], (ref) =>
    git(dir, ["--literal-pathspecs", "ls-tree", "-z", ref, "--", ...candidates]).pipe(
      Effect.map(
        ({ stdout }) =>
          new Set(
            stdout
              .split("\0")
              .filter((row) => row.startsWith("100644 blob "))
              .map((row) => row.split("\t")[1]),
          ),
      ),
    ),
  );
  yield* git(dir, ["read-tree", tree]);
  const blob = (ref: string, file: string) =>
    git(dir, ["cat-file", "blob", ref + ":" + file]).pipe(Effect.map(({ stdout }) => stdout));
  const english = yield* Effect.cached(
    blob(refs[2], "apps/web/src/i18n/translations/en.json").pipe(Effect.option),
  );
  for (const file of candidates) {
    if (!regular.every((set) => set.has(file))) continue;
    let proposal;
    const merged = yield* blob(tree, file);
    if (!merged.includes("<<<<<<< ")) continue;
    if (file.endsWith(".json")) {
      const catalog = /^apps\/(web|mobile)\/src\/i18n\/translations\/[\w-]+\.json$/.test(file);
      if (!catalog && !file.endsWith("/package.json")) continue;
      const inputs = yield* Effect.forEach(refs, (ref) => blob(ref, file));
      if (inputs.some((s) => s.includes("\uFFFD"))) continue;
      const [base, upstream, t4] = inputs;
      const seed = catalog && file.startsWith("apps/web/") ? yield* english : undefined;
      proposal = catalog
        ? mergeCatalog(base!, upstream!, t4!, seed?._tag === "Some" ? seed.value : undefined)
        : mergeManifest(base!, upstream!, t4!);
    } else {
      proposal = mergeCode(file, merged);
    }
    if (proposal === undefined || proposal.includes("\uFFFD") || proposal.includes("\0")) continue;
    yield* fs.writeFileString(scratch, proposal);
    const id = (yield* git(dir, ["hash-object", "--no-filters", "-w", scratch])).stdout.trim();
    yield* git(dir, ["update-index", "--cacheinfo", "100644", id, file]);
    resolved.push(file);
  }
  return { tree: (yield* git(dir, ["write-tree"])).stdout.trim(), resolved };
});

export const assessMerge = Effect.fn("assessMerge")(function* ({
  dir,
  t4,
  upstream,
  stable,
  resolve,
}: {
  readonly dir: string;
  readonly t4: string;
  readonly upstream: string;
  readonly stable: string;
  readonly resolve?: boolean | undefined;
}) {
  const base = (yield* git(dir, ["merge-base", upstream, t4])).stdout.trim();
  const merge = yield* git(dir, [
    ...(resolve ? ["-c", "merge.conflictStyle=diff3"] : []),
    "merge-tree",
    "--write-tree",
    "--no-messages",
    "--name-only",
    "-z",
    upstream,
    t4,
  ]);
  const [rawTree, ...paths] = merge.stdout.split("\0");
  if (!rawTree || !/^[a-f0-9]+$/.test(rawTree))
    return yield* new RehearsalError({ message: "Git returned no candidate tree." });
  const original = paths.filter(Boolean).sort();
  const { tree, resolved } =
    resolve && original.length
      ? yield* resolveConflicts(dir, rawTree, [base, upstream, t4], original)
      : { tree: rawTree, resolved: [] };
  const conflicts = original.filter((file) => !resolved.includes(file));
  const migrationFiles = yield* git(dir, [
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    tree,
    "apps/server/src/persistence/Migrations",
    "apps/server/src/persistence/T4Migrations",
  ]);
  const collisions = migrationCollisions(migrationFiles.stdout.split("\0"));
  const diff = yield* git(dir, ["diff-tree", "-r", "--raw", "--no-renames", "-z", stable, tree]);
  const records = diff.stdout.split("\0");
  const changes: Record<ReturnType<typeof category>, string[]> = {
    migrations: [],
    contracts: [],
    buildAndDependencies: [],
    server: [],
    other: [],
    translations: [],
  };
  for (let i = 0; i < records.length - 1; i += 2) {
    const file = records[i + 1]!;
    changes[category(file, records[i]!)].push(file);
  }
  const changedPaths = Object.values(changes).reduce((n, group) => n + group.length, 0);
  const assessment =
    (merge.code !== 0 && (conflicts.length > 0 || resolved.length === 0)) || collisions.length > 0
      ? "blocked"
      : resolved.length > 0
        ? "owner-review"
        : changedPaths === 0
          ? "unchanged"
          : changes.translations.length === changedPaths
            ? "translation-only"
            : "owner-review";
  return {
    t4,
    upstream,
    base,
    stable,
    tree,
    assessment,
    resolved,
    conflicts,
    migrationCollisions: collisions,
    changedPaths,
    changes,
  };
});

export const resolvedPatch = Effect.fn("resolvedPatch")(function* (input: RehearsalInput) {
  const repo = yield* prepareRehearsal({ ...input, resolve: true });
  const { tree, resolved } = yield* assessMerge(repo);
  if (!resolved.length) return "";
  return (yield* git(repo.dir, [
    "--literal-pathspecs",
    "diff",
    "--binary",
    "--full-index",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    repo.t4,
    tree,
    "--",
    ...resolved,
  ])).stdout;
}, Effect.scoped);

export const rehearse = Effect.fn("rehearse")(function* (input: RehearsalInput) {
  return yield* assessMerge(yield* prepareRehearsal(input));
}, Effect.scoped);

const encodeReport = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));
const command = Command.make(
  "rehearse-upstream",
  {
    t4: Flag.String("t4").pipe(Flag.withDefault("HEAD")),
    upstream: Flag.String("upstream").pipe(Flag.withDefault("refs/remotes/upstream/main")),
    stable: Flag.String("stable").pipe(Flag.optional),
    patch: Flag.Boolean("resolved-patch").pipe(Flag.withDefault(false)),
    resolve: Flag.Boolean("resolve").pipe(Flag.withDefault(false)),
    json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
  },
  Effect.fn("rehearse.command")(function* ({ t4, upstream, stable, json, resolve, patch }) {
    const input = {
      cwd: yield* HostProcess.WorkingDirectory,
      t4,
      upstream,
      resolve,
      stable: stable._tag === "Some" ? stable.value : undefined,
    };
    if (patch) return yield* Console.log(yield* resolvedPatch(input));
    const report = yield* rehearse(input);
    if (json) return yield* Console.log(yield* encodeReport(report));
    yield* Console.log(
      [
        `T4 ${report.t4}  T3 ${report.upstream}`,
        `Merge base ${report.base}  Comparison baseline ${report.stable}`,
        `Assessment ${report.assessment} · Changed paths ${report.changedPaths} · Conflicts ${report.conflicts.length} · Migration collisions ${report.migrationCollisions.length}`,
        Object.entries(report.changes)
          .map(([group, files]) => `${group} ${files.length}`)
          .join(" · "),
        ...report.migrationCollisions.map(
          (files) => `Duplicate migration ID   ${files.join(" and ")}`,
        ),
        ...(report.resolved.length
          ? [`Proposed resolutions ${report.resolved.length} · owner review required`]
          : []),
        ...report.resolved.map((file) => `Proposed resolution   ${file}`),
        ...report.conflicts.map((file) => `Conflict   ${file}`),
        "Committed trees only. No release checks or publication performed.",
      ].join("\n"),
    );
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
