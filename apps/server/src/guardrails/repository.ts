import { isAbsolutePath } from "@t3tools/shared/path";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as ProcessRunner from "../processRunner.ts";
import { AuditError } from "./evidence.ts";
import { AuditConfig } from "./schemas.ts";

const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(AuditConfig));
const limit = 32 * 1024 * 1024;
const readError =
  "Could not read the Git snapshot within the audit limits. Check local refs and permissions or narrow the scope.";
export const relativePath = (value: string) =>
  !isAbsolutePath(value) &&
  !value.includes("\\") &&
  !value.split("/").includes("..") &&
  !value.includes("\0");

export const makeOpenRepo = Effect.gen(function* () {
  const pathService = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  return Effect.fn("GuardrailAudit.openRepo")(function* (directory: string, ref?: string) {
    if (!pathService.isAbsolute(directory))
      return yield* new AuditError({
        message: "repoPath must be absolute. Use the local Git checkout directory.",
      });
    const git = Effect.fn("GuardrailAudit.git")(function* (
      cwd: string,
      args: string[],
      stdin?: string,
    ) {
      const result = yield* runner
        .run({
          command: "git",
          cwd,
          args: [
            "--no-optional-locks",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.quotePath=false",
            ...args,
          ],
          env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
          stdin,
          timeout: "25 seconds",
          maxOutputBytes: limit,
        })
        .pipe(Effect.mapError((cause) => new AuditError({ message: readError, cause })));
      if (result.code !== 0) return yield* new AuditError({ message: readError });
      return result.stdout;
    });
    const root = (yield* git(directory, ["rev-parse", "--show-toplevel"])).trimEnd();
    const resolve = Effect.fn("GuardrailAudit.resolve")(function* (rev: string) {
      if (rev.startsWith("-") || /[\s:\0]/.test(rev))
        return yield* new AuditError({
          message: "Invalid Git revision. Supply a branch, tag or commit SHA.",
        });
      return (yield* git(root, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        rev + "^{commit}",
      ])).trim();
    });
    const commit = ref === undefined ? undefined : yield* resolve(ref);

    const local = Effect.fn("GuardrailAudit.local")(
      function* (path: string) {
        const full = pathService.resolve(root, path);
        const real = yield* fs.realPath(full);
        const stat = yield* fs.stat(real);
        if (
          (!pathService.isAbsolute(path) &&
            !relativePath(pathService.relative(root, real).split(pathService.sep).join("/"))) ||
          stat.type !== "File" ||
          Number(stat.size) > limit
        ) {
          return yield* new AuditError({
            message: "Expected a regular repository file under 32 MiB. Check paths and symlinks.",
          });
        }
        return yield* fs.readFileString(real);
      },
      Effect.mapError((cause) => new AuditError({ message: readError, cause })),
    );

    const configPath = ".t3/guardrails.json";
    const configured = commit
      ? (yield* git(root, ["ls-tree", "--name-only", commit, "--", configPath])).trim() !== ""
      : yield* fs
          .exists(pathService.join(root, configPath))
          .pipe(Effect.mapError((cause) => new AuditError({ message: readError, cause })));
    const config: AuditConfig = configured
      ? yield* decodeConfig(
          commit ? yield* git(root, ["show", commit + ":" + configPath]) : yield* local(configPath),
          { onExcessProperty: "error" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new AuditError({
                message: "Invalid .t3/guardrails.json. Check the arrays and extraPatterns fields.",
                cause,
              }),
          ),
        )
      : {};

    const diff = Effect.fn("GuardrailAudit.diff")(function* (
      base?: string,
      mergeBase?: boolean,
      paths: readonly string[] = [],
    ) {
      const range = base ? (yield* resolve(base)) + (mergeBase ? "..." : "..") + commit : "HEAD";
      return yield* git(root, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--find-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        range,
        "--",
        ...paths,
      ]);
    });

    const list = Effect.fn("GuardrailAudit.list")(function* (scope: string) {
      const paths = scope ? [scope] : [];
      const output = yield* git(
        root,
        commit
          ? ["ls-tree", "-rz", "--name-only", commit, "--", ...paths]
          : ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths],
      );
      return [...new Set(output.split("\0").filter(Boolean))].toSorted();
    });

    const read = Effect.fn("GuardrailAudit.read")(function* (paths: string[]) {
      const files = new Map<string, string>();
      if (paths.length > 15000 || paths.some((path) => /[\n\r]/.test(path)))
        return yield* new AuditError({
          message: "Too many files or unsupported line breaks in paths. Narrow the audit scope.",
        });
      if (commit && paths.length) {
        // A single batch keeps historical audits independent of checkout state and file count.
        const buffer = Buffer.from(
          yield* git(
            root,
            ["cat-file", "--batch"],
            paths.map((p) => commit + ":" + p + "\n").join(""),
          ),
        );
        let offset = 0;
        for (const path of paths) {
          const end = buffer.indexOf("\n", offset);
          const header = buffer.toString("ascii", offset, end).match(/^\w+ blob (\d+)$/);
          if (!header) return yield* new AuditError({ message: readError });
          offset = end + 1 + Number(header[1]);
          files.set(path, buffer.toString("utf8", end + 1, offset));
          offset++;
        }
      } else {
        let bytes = 0;
        yield* Effect.forEach(
          paths,
          function (path) {
            return Effect.gen(function* () {
              if (!(yield* fs.exists(pathService.join(root, path)))) return;
              const text = yield* local(path);
              bytes += Buffer.byteLength(text);
              if (bytes > limit) return yield* new AuditError({ message: readError });
              files.set(path, text);
            });
          },
          { concurrency: 8, discard: true },
        ).pipe(Effect.mapError((cause) => new AuditError({ message: readError, cause })));
      }
      return files;
    });
    return { root, config, diff, list, read, local };
  });
});
