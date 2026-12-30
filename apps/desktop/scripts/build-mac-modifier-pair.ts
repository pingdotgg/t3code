#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";

const CLANG_TARGETS = {
  arm64: ["arm64"],
  x64: ["x86_64"],
  universal: ["arm64", "x86_64"],
} as const;

const BUILD_FAILURE_MESSAGES = {
  "not-macos": "The macOS modifier-pair helper can only be built on macOS.",
  "unsupported-arch": "The macOS modifier-pair helper does not support this architecture.",
  "build-failed":
    "Building the macOS modifier-pair helper failed. It needs Xcode Command Line Tools.",
} as const;

export class MacModifierPairBuildError extends Schema.TaggedError<MacModifierPairBuildError>()(
  "MacModifierPairBuildError",
  {
    reason: Schema.Literals(["not-macos", "unsupported-arch", "build-failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return BUILD_FAILURE_MESSAGES[this.reason];
  }
}

const modifiedAt = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
    Effect.orElseSucceed(() => undefined),
  );

const compile = Effect.fn("compileMacModifierPair")(function* (input: {
  readonly source: string;
  readonly output: string;
  readonly targets: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* fs.makeDirectory(path.dirname(input.output), { recursive: true });
  const scratch = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(input.output),
    prefix: ".mac-modifier-pair-",
  });
  const binary = path.join(scratch, "t3-mac-modifier-pair");
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      "xcrun",
      [
        "clang",
        "-std=c11",
        "-O2",
        "-Wall",
        "-Wextra",
        "-Werror",
        ...input.targets.flatMap((target) => ["-arch", target]),
        "-mmacosx-version-min=11.0",
        input.source,
        "-framework",
        "ApplicationServices",
        "-framework",
        "CoreFoundation",
        "-framework",
        "CoreGraphics",
        "-o",
        binary,
      ],
      { stdout: "inherit", stderr: "inherit" },
    ),
  );
  if (exitCode !== 0) {
    return yield* new MacModifierPairBuildError({ reason: "build-failed", cause: exitCode });
  }
  yield* fs.rename(binary, input.output);
}, Effect.scoped);

/** Packaging passes `output` and must not ship without the helper; dev builds fall back to osascript. */
export const buildMacModifierPair = Effect.fn("buildMacModifierPair")(function* (input: {
  readonly output: Option.Option<string>;
  readonly arch: Option.Option<keyof typeof CLANG_TARGETS>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const required = Option.isSome(input.output);

  if ((yield* HostProcess.Platform) !== "darwin") {
    if (required) {
      return yield* new MacModifierPairBuildError({ reason: "not-macos" });
    }
    return;
  }

  const hostArch = yield* HostProcess.Architecture;
  const arch = Option.getOrElse(input.arch, () => hostArch);
  if (!Object.hasOwn(CLANG_TARGETS, arch)) {
    return yield* new MacModifierPairBuildError({ reason: "unsupported-arch" });
  }
  const targets = CLANG_TARGETS[arch as keyof typeof CLANG_TARGETS];
  const root = yield* path.fromFileUrl(
    new URL("../../../native/mac-modifier-pair/", import.meta.url),
  );
  const source = path.join(root, "main.c");
  const output = Option.getOrElse(input.output, () =>
    path.join(root, "build", arch, "t3-mac-modifier-pair"),
  );

  // Only the default output is keyed by architecture.
  if (!required) {
    const builtAt = yield* modifiedAt(fs, output);
    const sourceAt = yield* modifiedAt(fs, source);
    const scriptAt = yield* modifiedAt(fs, yield* path.fromFileUrl(new URL(import.meta.url)));
    if (builtAt !== undefined && builtAt >= Math.max(sourceAt ?? Infinity, scriptAt ?? Infinity)) {
      return;
    }
  }

  const build = compile({ source, output, targets });
  if (required) return yield* build;
  yield* build.pipe(
    Effect.catch(() =>
      Effect.gen(function* () {
        yield* fs.remove(output, { force: true });
        yield* Effect.logWarning(
          "Skipping the macOS modifier-pair helper. SnapShot will fall back to osascript.",
        );
      }),
    ),
  );
});

const command = Command.make(
  "build-mac-modifier-pair",
  {
    output: Flag.String("output").pipe(
      Flag.withDescription("Where to write the helper; when set, a failed build is an error."),
      Flag.optional,
    ),
    arch: Flag.Literals("arch", ["arm64", "x64", "universal"]).pipe(
      Flag.withDescription("arm64, x64 or universal; defaults to the host architecture."),
      Flag.optional,
    ),
  },
  buildMacModifierPair,
).pipe(Command.withDescription("Build the macOS SnapShot modifier-pair helper."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
