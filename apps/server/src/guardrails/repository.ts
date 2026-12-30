import * as NodeBuffer from "node:buffer";
import { isAbsolutePath } from "@t3tools/shared/path";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as ProcessRunner from "../processRunner.ts";
import { createTwoFilesPatch } from "diff";
import { AuditError, under } from "./evidence.ts";
import { AuditConfig } from "./schemas.ts";

const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(AuditConfig));
const limit = 32 * 1024 * 1024;
const readError =
  "Could not read the Git snapshot within the audit limits. Check local refs and permissions or narrow the scope.";
export const relativePath = (value: string) =>
  !isAbsolutePath(value) &&
  !value.includes("\\") &&
  !value.split("/").some((part) => /^[a-z]:/i.test(part)) &&
  !value.split("/").includes("..") &&
  !value.includes("\0");

export const makeOpenRepo = Effect.gen(function* () {
  const pathService = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  return Effect.fn("GuardrailAudit.openRepo")(function* (
    directory: string,
    ref?: string,
    scan = false,
  ) {
    if (!pathService.isAbsolute(directory))
      return yield* new AuditError({
        kind: "invalid_request",
        message: "repoPath must be absolute. Use the local Git checkout directory.",
      });
    const git = Effect.fn("GuardrailAudit.git")(function* (
      cwd: string,
      args: string[],
      stdin?: string,
      chunks?: Uint8Array[],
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
          onStdoutChunk: chunks
            ? (chunk) => {
                chunks.push(chunk);
              }
            : undefined,
          timeout: "25 seconds",
          maxOutputBytes: limit,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AuditError({
                kind: cause._tag === "ProcessTimeoutError" ? "timed_out" : "orchestration_error",
                message:
                  cause._tag === "ProcessTimeoutError"
                    ? "Git timed out. Narrow the scope and retry."
                    : readError,
                cause,
              }),
          ),
        );
      if (result.code !== 0)
        return yield* new AuditError({
          kind: "orchestration_error",
          message: readError,
          cause: result.stderr,
        });
      return result.stdout;
    });
    const root = (yield* git(directory, ["rev-parse", "--show-toplevel"])).trimEnd();
    const resolve = Effect.fn("GuardrailAudit.resolve")(function* (rev: string) {
      if (rev.startsWith("-") || /[\s:\0]/.test(rev))
        return yield* new AuditError({
          kind: "invalid_request",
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
    const configCommit = scan && !commit ? yield* resolve("HEAD") : commit;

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
            kind: "invalid_request",
            message: "Expected a regular repository file under 32 MiB. Check paths and symlinks.",
          });
        }
        return yield* fs.readFileString(real);
      },
      Effect.mapError(
        (cause) => new AuditError({ kind: "orchestration_error", message: readError, cause }),
      ),
    );

    const configPath = ".t3/guardrails.json";
    const configured = configCommit
      ? (yield* git(root, ["ls-tree", "--name-only", configCommit, "--", configPath])).trim() !== ""
      : yield* fs
          .exists(pathService.join(root, configPath))
          .pipe(
            Effect.mapError(
              (cause) => new AuditError({ kind: "orchestration_error", message: readError, cause }),
            ),
          );
    const config: AuditConfig = configured
      ? yield* decodeConfig(
          configCommit
            ? yield* git(root, ["show", configCommit + ":" + configPath])
            : yield* local(configPath),
          { onExcessProperty: "error" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new AuditError({
                kind: "invalid_request",
                message: "Invalid .t3/guardrails.json. Check the arrays and extraPatterns fields.",
                cause,
              }),
          ),
        )
      : {};

    const diff = Effect.fn("GuardrailAudit.diff")(function* (
      revision?: string,
      mergeBase?: boolean,
      paths: readonly string[] = [],
    ) {
      const head = revision ? yield* resolve(revision) : undefined;
      const range = head ? configCommit + (mergeBase ? "..." : "..") + head : configCommit!;
      let patch = yield* git(root, [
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
      const warnings: string[] = [];
      let ignored = 0;
      let skipped = 0;
      if (!head) {
        const untracked = (yield* git(root, [
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
          "--",
          ...paths,
        ]))
          .split("\0")
          .filter(Boolean)
          .toSorted();
        let bytes = Buffer.byteLength(patch);
        const additions: string[] = [];
        for (const [index, path] of untracked.entries()) {
          if (index >= 2000 || bytes >= 8 * 1024 * 1024) {
            skipped += untracked.length - index;
            break;
          }
          if (config.ignorePaths?.some((prefix) => under(path, prefix))) {
            ignored++;
            continue;
          }
          const full = pathService.join(root, path);
          const info = yield* fs.lstat(full).pipe(Effect.orElseSucceed(() => null));
          if (/[\r\n\t]/.test(path) || info?.type !== "File") {
            skipped++;
            continue;
          }
          const size = Number(info.size);
          if (size > 1024 * 1024 || size + bytes > 8 * 1024 * 1024) {
            skipped++;
            continue;
          }
          const data = yield* fs.readFile(full).pipe(Effect.orElseSucceed(() => null));
          if (!data || !NodeBuffer.isUtf8(data) || data.includes(0)) {
            skipped++;
            continue;
          }
          const addition = createTwoFilesPatch(
            "/dev/null",
            "b/" + path,
            "",
            Buffer.from(data).toString("utf8"),
          );
          bytes += Buffer.byteLength(addition);
          if (bytes > 8 * 1024 * 1024) {
            skipped++;
            continue;
          }
          additions.push(addition);
        }
        patch += additions.join("");
      }
      if (skipped)
        warnings.push(
          "Skipped " +
            skipped +
            " untracked files (symlink, binary, unreadable or over budget). Narrow paths or inspect separately.",
        );
      return { patch, warnings, ignored, head };
    });

    const list = Effect.fn("GuardrailAudit.list")(function* (scope: string, snapshot = commit) {
      const paths = scope ? [scope] : [];
      const output = yield* git(
        root,
        snapshot
          ? ["ls-tree", "-rz", snapshot, "--", ...paths]
          : ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths],
      );
      const entries = output.split("\0").filter(Boolean);
      return [
        ...new Set(
          snapshot
            ? entries.filter((e) => e.startsWith("100")).map((e) => e.slice(e.indexOf("\t") + 1))
            : entries,
        ),
      ].toSorted();
    });

    const read = Effect.fn("GuardrailAudit.read")(function* (paths: string[], partial = false) {
      const files = new Map<string, string>();
      let skipped = 0;
      if (paths.length > 15000 || paths.some((path) => /[\n\r]/.test(path)))
        return yield* new AuditError({
          kind: "invalid_request",
          message: "Too many files or unsupported line breaks in paths. Narrow the audit scope.",
        });
      if (commit && paths.length) {
        // A single batch keeps historical audits independent of checkout state and file count.
        const chunks: Uint8Array[] = [];
        yield* git(
          root,
          ["cat-file", "--batch"],
          paths.map((p) => commit + ":" + p + "\n").join(""),
          chunks,
        );
        const buffer = Buffer.concat(chunks);
        let offset = 0;
        for (const path of paths) {
          const end = buffer.indexOf("\n", offset);
          if (end < 0)
            return yield* new AuditError({ kind: "orchestration_error", message: readError });
          const metadata = buffer.toString("utf8", offset, end);
          if (metadata.endsWith(" missing")) {
            skipped++;
            offset = end + 1;
            continue;
          }
          const header = metadata.match(/^\w+ blob (\d+)$/);
          if (!header)
            return yield* new AuditError({ kind: "orchestration_error", message: readError });
          offset = end + 1 + Number(header[1]);
          if (buffer[offset] !== 10)
            return yield* new AuditError({ kind: "orchestration_error", message: readError });
          const data = buffer.subarray(end + 1, offset);
          if (!NodeBuffer.isUtf8(data) || data.includes(0)) skipped++;
          else files.set(path, data.toString("utf8"));
          offset++;
        }
      } else {
        let bytes = 0;
        yield* Effect.forEach(
          paths,
          function (path) {
            return Effect.gen(function* () {
              const full = pathService.join(root, path);
              if (!(yield* fs.exists(full))) return;
              const info = yield* fs.lstat(full);
              if (info.type !== "File") return;
              const real = yield* fs.realPath(full);
              if (!relativePath(pathService.relative(root, real).split(pathService.sep).join("/")))
                return yield* new AuditError({
                  kind: "orchestration_error",
                  message:
                    "A file resolves outside the repository. Remove the symlink or narrow the scope.",
                });
              if (Number(info.size) > limit)
                return yield* new AuditError({ kind: "orchestration_error", message: readError });
              const data = yield* fs.readFile(real);
              if (!NodeBuffer.isUtf8(data) || data.includes(0)) {
                skipped++;
                return;
              }
              const text = Buffer.from(data).toString("utf8");
              bytes += Buffer.byteLength(text);
              if (bytes > limit)
                return yield* new AuditError({ kind: "orchestration_error", message: readError });
              files.set(path, text);
            });
          },
          { concurrency: 8, discard: true },
        ).pipe(
          Effect.mapError(
            (cause) => new AuditError({ kind: "orchestration_error", message: readError, cause }),
          ),
        );
      }
      if (skipped && !partial)
        return yield* new AuditError({
          kind: "orchestration_error",
          message:
            "Snapshot contains missing or binary blobs. Fetch them or narrow scope before exporting rules.",
        });
      return { files, skipped };
    });
    return { root, config, diff, list, read, local };
  });
});
