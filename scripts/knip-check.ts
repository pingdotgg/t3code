#!/usr/bin/env node
// Runs CI's unused-code check as one cached Knip pass: files and dependencies
// everywhere, unused exports in the workspaces that are kept clean of them.

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const EXPORT_WORKSPACES = [
  "apps/server",
  "apps/desktop",
  "apps/web",
  "packages/client-runtime",
  "packages/contracts",
  "packages/effect-acp",
  "packages/effect-codex-app-server",
  "packages/shared",
  "packages/ssh",
  "packages/tailscale",
  "packages/provider-core",
  "packages/provider-acp",
  "packages/provider-acp-registry",
  "packages/provider-testing",
  "packages/provider-pi",
  "packages/provider-muse",
  "packages/provider-opencode",
  "packages/provider-cursor",
  "packages/provider-fx",
  "packages/provider-grok",
  "packages/provider-kiro",
  "packages/secret-provider-core",
  "packages/secret-provider-definitions",
  "packages/secret-provider-onepassword",
  "packages/source-control-core",
  "packages/source-control-cursor-origin",
  "packages/source-control-definitions",
  "packages/source-control-azure-devops",
  "packages/source-control-bitbucket",
  "packages/source-control-forgejo",
  "packages/source-control-gitcafe",
  "packages/source-control-github",
  "packages/source-control-gitlab",
  "packages/source-control-tanstack-source",
  "packages/source-control-testing",
];

// Files that decide how an import resolves or what Knip reports, beyond the
// source file that holds the import.
const RESOLUTION_FILE =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|knip\.jsonc?|\.gitignore|pnpm-lock\.yaml|pnpm-workspace\.yaml)$|^patches\//;

// Knip's cache and the schema verdicts each trust the contents of the files
// they read, so neither notices an unchanged import resolving elsewhere.
// A symlinked install can change resolution even with identical lockfiles.
const fingerprint = Effect.fn("knipCheck.fingerprint")(function* (
  cwd: string,
  scripts: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Untracked files count and ignored ones do not, as for Knip. A tracked file
  // deleted from disk is listed a second time by --deleted.
  const [files, exitCode] = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "git",
          ["ls-files", "--cached", "--others", "--deleted", "--exclude-standard", "-z"],
          { cwd },
        ),
      );
      return yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        {
          concurrency: 2,
        },
      );
    }),
  ).pipe(Effect.orElseSucceed(() => ["", 1] as const));
  if (exitCode !== 0) return Option.none<string>();

  const fileList = files.split("\0");
  const contents = yield* Effect.forEach(
    [
      ...fileList.filter((file) => RESOLUTION_FILE.test(file)).map((file) => path.join(cwd, file)),
      path.join(cwd, "node_modules/.pnpm/lock.yaml"),
      ...scripts,
    ],
    (file) =>
      fs.readFile(file).pipe(
        Effect.flatMap((bytes) => digest.digestHex(Digest.sha256, bytes)),
        Effect.orElseSucceed(() => "missing"),
        Effect.map((hash) => `${file}\0${hash}`),
      ),
    { concurrency: 32 },
  );
  const installPaths = new Set([
    "node_modules",
    ...fileList
      .filter((file) => file.endsWith("/package.json"))
      .map((file) => path.join(path.dirname(file), "node_modules")),
  ]);
  const installLayouts = yield* Effect.forEach(
    [...installPaths].sort(),
    (install) =>
      fs.lstat(path.join(cwd, install)).pipe(
        Effect.map((stat) => (stat.type === "SymbolicLink" ? "symlink" : "real")),
        Effect.orElseSucceed(() => "missing"),
        Effect.map((layout) => `${install}\0${layout}`),
      ),
    { concurrency: 32 },
  );
  return Option.some(
    yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(`${files}\n${contents.join("\n")}\n${installLayouts.join("\n")}`),
    ),
  );
});

export const knipCheck = Effect.fn("knipCheck")(function* (input: {
  readonly cwd: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cwd = Option.isSome(input.cwd)
    ? path.resolve(input.cwd.value)
    : yield* path.fromFileUrl(new URL("..", import.meta.url));
  const preprocessor = yield* path.fromFileUrl(new URL("knip-schemas.ts", import.meta.url));
  const cli = path.join(
    path.dirname(yield* path.fromFileUrl(new URL(import.meta.resolve("knip")))),
    "cli.js",
  );

  const cacheDir = path.join(cwd, "node_modules/.cache/knip-check");
  const current = yield* fingerprint(cwd, [
    preprocessor,
    yield* path.fromFileUrl(new URL(import.meta.url)),
  ]);
  if (Option.isSome(current)) {
    const stamp = path.join(cacheDir, "fingerprint");
    const previous = yield* fs.readFileString(stamp).pipe(Effect.orElseSucceed(() => ""));
    if (previous !== current.value) {
      yield* fs.remove(cacheDir, { recursive: true, force: true });
      yield* fs.makeDirectory(cacheDir, { recursive: true });
      yield* fs.writeFileString(stamp, current.value);
    }
  }

  const preprocessorOptions = yield* encodeJson({
    exportWorkspaces: EXPORT_WORKSPACES,
    ...(Option.isSome(current) ? { verdicts: path.join(cacheDir, "schemas.json") } : {}),
  });
  const exitCode = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "node",
          [
            cli,
            "--include",
            "files,dependencies",
            "--exports",
            "--no-config-hints",
            "--preprocessor",
            preprocessor,
            "--preprocessor-options",
            preprocessorOptions,
            ...(Option.isSome(current) ? ["--cache", "--cache-location", cacheDir] : []),
          ],
          { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
        ),
      );
      return yield* handle.exitCode;
    }),
  );
  yield* Effect.sync(() => (process.exitCode = exitCode));
});

const command = Command.make(
  "knip-check",
  {
    cwd: Flag.String("cwd").pipe(
      Flag.withDescription("Project to check instead of this repository."),
      Flag.optional,
    ),
  },
  knipCheck,
).pipe(Command.withDescription("Report unused files, dependencies and exports."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
