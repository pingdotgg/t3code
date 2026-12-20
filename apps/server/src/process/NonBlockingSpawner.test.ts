import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";

const hostPath = process.env.PATH;

const wrapped = NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer));

/** What a caller sees of a command: its output, or the error of a spawn that failed. */
const outcome = (command: ChildProcess.Command) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.string(command)).pipe(
    Effect.match({
      onSuccess: (output) => ({ output }),
      onFailure: (error) => ({ reason: error.reason._tag, message: error.message }),
    }),
    Effect.catchDefect((defect) =>
      Effect.succeed({
        defect: defect instanceof Error ? { ...defect, message: defect.message } : defect,
      }),
    ),
  );

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("NonBlockingSpawner", () => {
  it.live("gives callers what the native spawner gives them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      for (const [file, mode] of [
        ["stale/tool", 0o644],
        ["fresh/tool", 0o755],
        ["target/bin/tool", 0o755],
        // GNU env reads a lone `-` as -i and `NAME=value` as an assignment, even after `--`.
        ["fresh/-", 0o755],
        ["fresh/launch=stable", 0o755],
      ] as const) {
        yield* fileSystem.makeDirectory(`${root}/${file.slice(0, file.lastIndexOf("/"))}`, {
          recursive: true,
        });
        yield* fileSystem.writeFileString(`${root}/${file}`, `#!/bin/sh\necho ${file} "$@"\n`);
        yield* fileSystem.chmod(`${root}/${file}`, mode);
      }
      yield* fileSystem.writeFileString(`${root}/orphan`, `#!${root}/missing-interpreter\n`);
      yield* fileSystem.chmod(`${root}/orphan`, 0o755);
      for (const [file, target] of [
        ["hop-missing", `${root}/missing-interpreter`],
        ["wrap-missing", `${root}/hop-missing`],
        ["hop-non-exec", `${root}/stale/tool`],
        ["wrap-non-exec", `${root}/hop-non-exec`],
        ["hop-dir", `${root}/dironly/tool`],
        ["wrap-dir", `${root}/hop-dir`],
        ["chain-0", "/bin/sh"],
        ["mchain-0", `${root}/missing-interpreter`],
        ...[1, 2, 3, 4, 5].flatMap((i) => [
          [`chain-${i}`, `${root}/chain-${i - 1}`] as const,
          [`mchain-${i}`, `${root}/mchain-${i - 1}`] as const,
        ]),
      ] as const) {
        yield* fileSystem.writeFileString(`${root}/${file}`, `#!${target}\n`);
        yield* fileSystem.chmod(`${root}/${file}`, 0o755);
      }
      // Linux reads 256 bytes and refuses an interpreter cut off there, so execvp runs `wrap-long`
      // with the shell.
      yield* fileSystem.writeFileString(`${root}/long-hop`, `#!${"/long".repeat(53)}/sh\n`);
      yield* fileSystem.writeFileString(`${root}/wrap-long`, `#!${root}/long-hop\necho outer\n`);
      yield* fileSystem.chmod(`${root}/long-hop`, 0o755);
      yield* fileSystem.chmod(`${root}/wrap-long`, 0o755);
      yield* fileSystem.makeDirectory(`${root}/target/subdir`);
      yield* fileSystem.makeDirectory(`${root}/dironly/tool`, { recursive: true });
      yield* fileSystem.makeDirectory(`${root}/no-exec`);
      yield* fileSystem.chmod(`${root}/no-exec`, 0o600);
      yield* fileSystem.symlink(`${root}/target/subdir`, `${root}/link`);
      const PATH = `${root}/stale:${root}/fresh`;
      const directory = ChildProcess.make(`${root}/dironly/tool`, []);
      // Kernels refuse to exec a directory with EACCES, which the spawner mirrors, or with
      // EISDIR, which no access check can predict.
      const directoryOutcome = yield* outcome(directory).pipe(Effect.provide(NodeServices.layer));
      const directoryDenied =
        "reason" in directoryOutcome && directoryOutcome.reason === "PermissionDenied";
      const directoryCases = directoryDenied
        ? {
            "a directory in PATH": ChildProcess.make("tool", [], {
              env: { PATH: `${root}/dironly` },
            }),
            "a directory before an executable in PATH": ChildProcess.make("tool", [], {
              env: { PATH: `${root}/dironly:${root}/fresh` },
            }),
            "an explicit path to a directory": directory,
          }
        : {};

      const chainedMissing = ChildProcess.make(`${root}/wrap-missing`, []);
      // Some hosts fail a script whose interpreter is a script with an errno other than the
      // ENOENT, EACCES and ELOOP Linux gives, which no access check can predict.
      const chainedMissingOutcome = yield* outcome(chainedMissing).pipe(
        Effect.provide(NodeServices.layer),
      );
      const chainedCases =
        "reason" in chainedMissingOutcome && chainedMissingOutcome.reason === "NotFound"
          ? {
              "a script chained to a missing interpreter": chainedMissing,
              "a script chained to a non-executable interpreter": ChildProcess.make(
                `${root}/wrap-non-exec`,
                [],
              ),
              "a six-script shebang chain": ChildProcess.make(`${root}/chain-5`, []),
              "a script chained to a truncated interpreter": ChildProcess.make(
                `${root}/wrap-long`,
                [],
              ),
              "a six-script chain to a missing interpreter": ChildProcess.make(
                `${root}/mchain-5`,
                [],
              ),
              ...(directoryDenied
                ? {
                    "a script chained to a directory interpreter": ChildProcess.make(
                      `${root}/wrap-dir`,
                      [],
                    ),
                  }
                : {}),
            }
          : {};

      const commands = {
        "enters the cwd": ChildProcess.make("pwd", ["-P"], { cwd: root }),
        "keeps argv": ChildProcess.make(
          "printf",
          ["%s\\n", "-n", "--", "a b", `it's "quoted"`, "$HOME", "; exit 3", "", "A=b"],
          { cwd: root },
        ),
        // dash would drop the exported function and add PWD and OLDPWD.
        "keeps the environment": ChildProcess.make("env", [], {
          cwd: root,
          env: { PATH: hostPath, A: "1", "BASH_FUNC_x%%": "() {  echo exported\n}" },
        }),
        "skips a non-executable PATH entry": ChildProcess.make("tool", [], { env: { PATH } }),
        "resolves `..` in PATH after a symlink": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/link/../bin` },
        }),
        "searches PATH relative to the cwd": ChildProcess.make("tool", [], {
          cwd: root,
          env: { PATH: "fresh" },
        }),
        "a command named -": ChildProcess.make("-", [], { cwd: root, env: { PATH } }),
        "a command containing =": ChildProcess.make("launch=stable", [], { env: { PATH } }),
        "shell mode": ChildProcess.make('pwd -P; echo "$0" "a  b"', [], { cwd: root, shell: true }),
        "a pipeline": ChildProcess.make("printf", ["a\\nb\\n"], { cwd: root }).pipe(
          ChildProcess.pipeTo(ChildProcess.make("tail", ["-n", "1"])),
        ),
        "a missing command": ChildProcess.make("t3code-missing-command", ["--version"]),
        "a missing command with a regular file in PATH": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/fresh/tool:${root}/target` },
        }),
        "a missing command with a regular file last in PATH": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/target:${root}/fresh/tool` },
        }),
        "an explicit path through a regular file": ChildProcess.make(`${root}/fresh/tool/x`, []),
        "a NUL argument takes precedence over ENOTDIR": ChildProcess.make(`${root}/fresh/tool/x`, [
          "invalid\0argument",
        ]),
        "a redacted NUL argument takes precedence over ENOTDIR": ChildProcess.make(
          `${root}/fresh/tool/x`,
          [Redacted.make("invalid\0argument")],
        ),
        "a NUL cwd": ChildProcess.make("true", [], { cwd: `${root}/invalid\0cwd` }),
        "a NUL env value takes precedence over ENOTDIR": ChildProcess.make(
          `${root}/fresh/tool/x`,
          [],
          { env: { INVALID: "invalid\0value" } },
        ),
        "a NUL env value takes precedence over a missing cwd": ChildProcess.make("true", [], {
          cwd: `${root}/missing`,
          env: { INVALID: "invalid\0value" },
        }),
        "a redacted NUL env value takes precedence over ENOTDIR": ChildProcess.make(
          `${root}/fresh/tool/x`,
          [],
          { env: { INVALID: Redacted.make("invalid\0value") } },
        ),
        "a NUL env key": ChildProcess.make("true", [], {
          env: { "INVALID\0KEY": "1" },
        }),
        "a NUL env key takes precedence over a missing command": ChildProcess.make(
          "t3code-missing-command",
          [],
          { env: { "INVALID\0KEY": "1" } },
        ),
        "a NUL env key with an undefined value is ignored": ChildProcess.make("true", [], {
          env: { "INVALID\0KEY": undefined },
        }),
        "a missing command in a cwd": ChildProcess.make("t3code-missing-command", [], {
          cwd: root,
        }),
        "a non-executable command": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/stale` },
        }),
        "a script whose interpreter is missing": ChildProcess.make(`${root}/orphan`, []),
        "a missing explicit path": ChildProcess.make("./missing", [], { cwd: root }),
        "a non-executable explicit path": ChildProcess.make(`${root}/stale/tool`, []),
        "a missing cwd": ChildProcess.make("true", [], { cwd: `${root}/missing` }),
        // The native check sees `missing`, although the path resolves to an existing directory.
        "a cwd through a missing directory": ChildProcess.make("true", [], {
          cwd: `${root}/missing/..`,
        }),
        "a regular file cwd": ChildProcess.make("true", [], { cwd: `${root}/fresh/tool` }),
        "an unsearchable cwd": ChildProcess.make("true", [], { cwd: `${root}/no-exec` }),
        ...directoryCases,
        ...chainedCases,
      };
      for (const [name, command] of Object.entries(commands)) {
        const native = yield* outcome(command).pipe(Effect.provide(NodeServices.layer));
        expect(yield* outcome(command).pipe(Effect.provide(wrapped)), name).toEqual(native);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("hands the native spawner only `env`, never a cwd or a command to look up", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const received: Array<ChildProcess.StandardCommand> = [];
      const record = (command: ChildProcess.Command): void => {
        if (command._tag === "StandardCommand") received.push(command);
        else [command.left, command.right].forEach(record);
      };
      const recording = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (native) =>
          ChildProcessSpawner.make((command) => {
            record(command);
            return native.spawn(command);
          }),
        ),
      ).pipe(Layer.provideMerge(NodeServices.layer));
      const commands = [
        ChildProcess.make("true", [], { cwd: directory }),
        ChildProcess.make("true", []),
        ChildProcess.make("/bin/true", []),
        ChildProcess.make("t3code-missing-command", []),
        ChildProcess.make("true", [], { cwd: directory, shell: true }),
        ChildProcess.make("printf", ["a"], { cwd: directory }).pipe(
          ChildProcess.pipeTo(ChildProcess.make("cat", [], { cwd: directory })),
        ),
        ChildProcess.make("true", [], {
          cwd: directory,
          env: { "INVALID\0KEY": undefined },
        }),
      ];
      yield* Effect.forEach(commands, (command) =>
        ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.exitCode(command)).pipe(
          Effect.exit,
        ),
      ).pipe(Effect.provide(NonBlockingSpawner.layer.pipe(Layer.provide(recording))));

      expect(received.map((command) => [command.command, command.options.cwd])).toEqual(
        Array.from({ length: 7 }, () => ["/usr/bin/env", undefined]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
