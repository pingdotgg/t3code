// @effect-diagnostics nodeBuiltinImport:off -- the fake `op` reads the template the driver wrote.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { windowsPowerShellPath, windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { OnePasswordAccount } from "../shared/definition.ts";
import { driver } from "./driver.ts";

const encoder = new TextEncoder();
const account = OnePasswordAccount.make("my.1password.com");
const serviceAccount = { auth: "linux-service-account" } as const;
const localServiceAccount = { auth: "service-account" } as const;

type OpResult = {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly hang?: boolean;
  readonly delay?: Duration.Input;
};

function fakeOp(
  answer: (args: ReadonlyArray<string>, command: ChildProcess.StandardCommand) => OpResult,
) {
  const invocations: Array<ReadonlyArray<string>> = [];
  const commands: Array<ChildProcess.StandardCommand> = [];
  const spawned = Deferred.makeUnsafe<void>();
  const layer = Layer.mergeAll(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) throw new Error("Unexpected pipeline");
          const args = command.args.map(String);
          invocations.push(args);
          commands.push(command);
          Deferred.doneUnsafe(spawned, Effect.void);
          const result = answer(args, command);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: result.hang
              ? Effect.never
              : Effect.sleep(result.delay ?? 0).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(result.code ?? 0)),
                ),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode(result.stdout ?? "")),
            stderr: Stream.make(encoder.encode(result.stderr ?? "")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    ),
    NodeFileSystem.layer,
    NodeCrypto.layer,
  );
  return { layer, invocations, commands, spawned };
}

// Answers `op inject` by substituting each `{{ reference }}` in the template file it was handed.
const injectFrom =
  (secrets: Readonly<Record<string, string>>) =>
  (args: ReadonlyArray<string>): OpResult => {
    const template = NodeFS.readFileSync(args[args.indexOf("-i") + 1]!, "utf8");
    return { stdout: template.replace(/\{\{ (\S+) \}\}/g, (_, reference) => secrets[reference]!) };
  };

describe("1Password driver", () => {
  it.runIf(isDarwinHost)(
    "round-trips a full service token through the guide's Keychain input",
    () => {
      const guide = NodeFS.readFileSync(
        new URL("../../../../docs/user/secrets-1password-service-account.md", import.meta.url),
        "utf8",
      );
      // Exercise only the literal format string, never a shell command from Markdown.
      const format = guide.match(
        /printf '(add-generic-password -s codeship-1password -a service-account -w %s)\\n' "\$token" \| \/usr\/bin\/security -i/,
      )?.[1];
      assert.isDefined(
        format,
        "Send the token on stdin. The security -w prompt cuts it at 128 characters.",
      );
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cs-op-test-"));
      const token = "ops_" + "x".repeat(846);
      const security = (args: string[], input?: string) =>
        NodeChildProcess.execFileSync("/usr/bin/security", args, {
          cwd: dir,
          encoding: "utf8",
          input,
        });
      const keychain = NodePath.join(dir, "test.keychain-db");
      try {
        security(["create-keychain", "-p", "fixture", keychain]);
        try {
          const command = format!.replace("codeship-1password", "cs-test").replace("%s", token);
          security(["-i"], `${command} "${keychain}"\n`);
          assert.equal(
            security([
              "find-generic-password",
              "-s",
              "cs-test",
              "-a",
              "service-account",
              "-w",
              keychain,
            ]).trim(),
            token,
          );
        } finally {
          security(["delete-keychain", keychain]);
        }
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.live.runIf(isWindowsHost)("reads a full DPAPI token without desktop sign-in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cs-op-test-" });
      const host = yield* HostProcess.Environment;
      const env = {
        SystemRoot: host.SystemRoot || host.SYSTEMROOT || host.windir || "C:\\Windows",
        LOCALAPPDATA: root,
        PSModulePath: windowsSystem32Path(host, String.raw`WindowsPowerShell\v1.0\Modules`),
      };
      const token = "ops_" + "x".repeat(846);
      yield* fs.makeDirectory(NodePath.join(root, "codeship-1password"));
      // PowerShell serializes a SecureString with the same DPAPI helper as ConvertFrom-SecureString.
      const encrypted = NodeChildProcess.execFileSync(
        windowsPowerShellPath(env),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          [
            "$ErrorActionPreference = 'Stop'",
            "$PSModuleAutoLoadingPreference = 'None'",
            "$secret = [System.Net.NetworkCredential]::new('', [Console]::In.ReadToEnd()).SecurePassword",
            "[xml]$xml = [System.Management.Automation.PSSerializer]::Serialize($secret)",
            "[Console]::Out.Write($xml.DocumentElement.InnerText.Trim())",
          ].join("; "),
        ],
        { env, input: token, encoding: "utf8" },
      );
      assert.match(encrypted, /^01000000[0-9a-f]+$/i);
      const file = NodePath.join(root, "codeship-1password", "service-account.dpapi");
      yield* fs.writeFileString(file, `${encrypted}\r\n`);
      const op = fakeOp((args, command) => {
        if (args.includes("read")) return { stdout: "value" };
        assert.equal(command.command, windowsPowerShellPath(env));
        const storeEnv: NodeJS.ProcessEnv = {};
        for (const [key, value] of Object.entries(command.options.env ?? {})) {
          if (typeof value !== "string") throw new Error("Expected a plain PowerShell environment");
          storeEnv[key] = value;
        }
        assert.equal(storeEnv.LOCALAPPDATA, root);
        const result = NodeChildProcess.spawnSync(command.command, args, {
          encoding: "utf8",
          cwd: command.options.cwd,
          env: storeEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        if (result.error) throw result.error;
        return { code: result.status ?? 1, stdout: result.stdout };
      });
      const read = driver
        .read(localServiceAccount, ["op://Vault/Item/key"])
        .pipe(Effect.provide(op.layer), Effect.provideService(HostProcess.Environment, env));
      assert.deepStrictEqual(yield* read, ["value"]);
      assert.deepStrictEqual(op.commands[1]?.options.env, { OP_SERVICE_ACCOUNT_TOKEN: token });
      yield* fs.writeFileString(file, encrypted.slice(0, -2));
      assert.deepStrictEqual(yield* read, [undefined]);
      assert.lengthOf(op.commands, 3);
      assert.equal(op.commands[2]?.command, windowsPowerShellPath(env));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it("offers recovery for the configured authentication method", () => {
    assert.match(driver.readFailureHint?.({ account }) ?? "", /unlock/i);
    assert.match(
      driver.readFailureHint?.(localServiceAccount) ?? "",
      /macOS.*Windows.*CLI.*token/i,
    );
    assert.match(driver.readFailureHint?.(serviceAccount) ?? "", /Linux.*field grant/i);
    assert.isUndefined(driver.readFailureHint?.({ auth: "unknown" }));
  });

  it.effect("reads one reference from the account", () => {
    const op = fakeOp(() => ({ stdout: "sk-live" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({ account }, ["op://Private/OpenAI/credential"]), [
        "sk-live",
      ]);
      assert.deepStrictEqual(op.invocations, [
        [
          "--cache=false",
          "read",
          "--account=my.1password.com",
          "--no-newline",
          "op://Private/OpenAI/credential",
        ],
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("reads a failed reference as undefined", () => {
    const op = fakeOp(() => ({ code: 1, stderr: "[ERROR] account is locked" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({ account }, ["op://Private/OpenAI/credential"]), [
        undefined,
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("reads every reference in a single call", () => {
    const op = fakeOp(
      injectFrom({
        "op://Private/OpenAI/credential": "sk-a",
        "op://Private/Anthropic/key": " sk-b\n",
      }),
    );
    return Effect.gen(function* () {
      const values = yield* driver.read({ account }, [
        "op://Private/OpenAI/credential",
        "op://Private/Anthropic/key",
      ]);

      assert.deepStrictEqual(values, ["sk-a", " sk-b\n"]);
      assert.strictEqual(op.invocations.length, 1);
      assert.deepStrictEqual(op.invocations[0]?.slice(0, 3), [
        "--cache=false",
        "inject",
        "--account=my.1password.com",
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("falls back to one read at a time when the batch fails", () => {
    const op = fakeOp((args) =>
      args.includes("inject")
        ? { code: 1, stderr: '[ERROR] could not resolve "op://Private/Gone/key"' }
        : args.at(-1) === "op://Private/Gone/key"
          ? { code: 1, stderr: "[ERROR] item not found" }
          : { stdout: "sk-a" },
    );
    return Effect.gen(function* () {
      const values = yield* driver.read({ account }, [
        "op://Private/OpenAI/credential",
        "op://Private/Gone/key",
      ]);

      assert.deepStrictEqual(values, ["sk-a", undefined]);
      assert.strictEqual(op.invocations.length, 3);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("does not read one at a time after the batch times out", () => {
    const op = fakeOp(() => ({ hang: true }));
    return Effect.gen(function* () {
      const reading = yield* driver
        .read({ account }, ["op://Private/OpenAI/credential", "op://Private/Anthropic/key"])
        .pipe(Effect.forkChild);
      yield* Deferred.await(op.spawned);
      yield* TestClock.adjust("1 minute");

      assert.deepStrictEqual(yield* Fiber.join(reading), [undefined, undefined]);
      assert.strictEqual(op.invocations.length, 1);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("gives up within the read timeout when a slow batch fails", () => {
    const op = fakeOp((args) =>
      args.includes("inject")
        ? { code: 1, delay: "40 seconds" }
        : { stdout: "sk-a", delay: "40 seconds" },
    );
    // Keeps the temp template off real disk I/O so the virtual clock alone drives the read.
    const templateFile = FileSystem.layerNoop({
      makeTempFileScoped: () => Effect.succeed("/template"),
      writeFileString: () => Effect.void,
    });
    return Effect.gen(function* () {
      const reading = yield* driver
        .read({ account }, ["op://Private/OpenAI/credential", "op://Private/Anthropic/key"])
        .pipe(Effect.andThen(Clock.currentTimeMillis), Effect.forkChild);
      yield* TestClock.adjust("5 minutes");

      assert.isAtMost(yield* Fiber.join(reading), 45_000);
    }).pipe(Effect.provide(Layer.merge(op.layer, templateFile)));
  });

  it.effect.each(["darwin", "win32"] as const)(
    "uses only the host service token for unattended reads on %s",
    (platform) => {
      const reference = "op://CodeShip/Claude/API key";
      const token = "ops_test-token";
      const op = fakeOp((args) =>
        args.includes("read") ? { stdout: " key\n" } : { stdout: token + "\n" },
      );
      return Effect.gen(function* () {
        assert.isTrue(driver.unattended?.(localServiceAccount));
        assert.deepStrictEqual(yield* driver.read(localServiceAccount, [reference]), [" key\n"]);
        assert.lengthOf(op.commands, 2);
        const [store, read] = op.commands;
        assert.match(
          store!.command,
          platform === "darwin" ? /^\/usr\/bin\/security$/ : /powershell\.exe$/i,
        );
        assert.isFalse(store!.options.shell);
        if (platform === "win32") {
          assert.strictEqual(store!.options.stdin, "ignore");
          assert.isFalse(store!.options.extendEnv);
          const script = String(store!.args.at(-1));
          assert.include(script, "$PSModuleAutoLoadingPreference = 'None'");
          assert.notMatch(script, /ConvertTo-SecureString|Import-Module/i);
          assert.deepStrictEqual(store!.options.env, {
            SystemRoot: "C:\\Windows",
            LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
            PSModulePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
          });
        }
        assert.isFalse(read!.options.extendEnv);
        assert.isFalse(read!.options.shell);
        assert.deepStrictEqual(read!.options.env, { OP_SERVICE_ACCOUNT_TOKEN: token });
        assert.include(read!.args, "--cache=false");
        assert.equal(read!.args.at(-1), reference);
        assert.notInclude(JSON.stringify(op.invocations), token);
        assert.notInclude(JSON.stringify(op.invocations), "--account");
      }).pipe(
        Effect.provide(op.layer),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, {
          OP_CONNECT_TOKEN: "wrong",
          OP_SESSION_personal: "wrong",
          OP_SERVICE_ACCOUNT_TOKEN: "wrong",
          PSModulePath: "C:\\untrusted",
          LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
          SystemRoot: "C:\\Windows",
          ProgramFiles: "C:\\Program Files",
        }),
      );
    },
  );

  it.effect(
    "keeps a partial batch on the same service account without prompting or logging credentials",
    () => {
      const references = ["op://CodeShip/Claude/credential", "op://Other/Unknown/credential"];
      const token = "ops_test-token";
      const op = fakeOp((args) => {
        if (args.includes("find-generic-password")) return { stdout: token };
        if (args.at(-1) === references[0]) return { stdout: "first" };
        return { code: 1, stdout: "partial", stderr: token };
      });
      const messages: unknown[] = [];
      const logger = Logger.make(({ message }) => messages.push(message));
      return Effect.gen(function* () {
        assert.deepStrictEqual(yield* driver.read(localServiceAccount, references), [
          "first",
          undefined,
        ]);
        assert.lengthOf(op.commands, 4);
        for (const child of op.commands.slice(1)) {
          assert.deepStrictEqual(child.options.env, { OP_SERVICE_ACCOUNT_TOKEN: token });
          assert.isFalse(child.options.extendEnv);
        }
        assert.notInclude(JSON.stringify(messages), token);
        assert.notInclude(JSON.stringify(messages), "op://");
      }).pipe(
        Effect.provide(Layer.merge(op.layer, Logger.layer([logger], { mergeWithExisting: false }))),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
    },
  );

  it.effect("never tries the desktop account if the host token is unavailable", () => {
    const op = fakeOp(() => ({ code: 44, stdout: "ops_partial", stderr: "private-error" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* driver.read(localServiceAccount, [
          "op://CodeShip/Claude/key",
          "op://CodeShip/Other/key",
        ]),
        [undefined, undefined],
      );
      assert.lengthOf(op.invocations, 1);
      assert.strictEqual(op.commands[0]?.command, "/usr/bin/security");
    }).pipe(Effect.provide(op.layer), Effect.provideService(HostProcess.Platform, "darwin"));
  });

  it.effect("reads each Linux service account reference with an isolated sudo invocation", () => {
    const references = ["op://CodeShip/OpenAI/key", "op://CodeShip/Anthropic/key"];
    const op = fakeOp((args) => ({
      stdout: args.at(-1) === references[0] ? " first\n" : "second",
    }));

    return Effect.gen(function* () {
      const values = yield* driver.read(serviceAccount, references);

      assert.deepStrictEqual(values, [" first\n", "second"]);
      assert.deepStrictEqual(
        op.commands.map(({ command, args, options }) => ({ command, args, options })),
        references.map((reference) => ({
          command: "/usr/bin/sudo",
          args: [
            "-n",
            "-u",
            "codeship-op",
            "--",
            "/usr/bin/op",
            "--cache=false",
            "read",
            "--no-newline",
            reference,
          ],
          options: {
            cwd: "/",
            env: {},
            extendEnv: false,
            forceKillAfter: "1 second" as const,
            shell: false,
          },
        })),
      );
    }).pipe(Effect.provide(op.layer), Effect.provideService(HostProcess.Platform, "linux"));
  });

  it.effect("leaves denied or invalid Linux service account reads unresolved", () => {
    const op = fakeOp(() => ({ code: 1, stdout: "partial-value", stderr: "private-error" }));
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    const deniedReference = "op://CodeShip/OpenAI/key";

    return Effect.gen(function* () {
      const values = yield* driver.read(serviceAccount, [
        deniedReference,
        "op://CodeShip/Open AI/key",
        "op://CodeShip/OpenAI/key?attribute=otp",
        "--version",
      ]);

      assert.deepStrictEqual(values, [undefined, undefined, undefined, undefined]);
      assert.deepStrictEqual(
        op.invocations.map((args) => args.at(-1)),
        [deniedReference],
      );
      assert.include(JSON.stringify(messages), "Could not read secret from 1Password");
      assert.notInclude(JSON.stringify(messages), deniedReference);
      assert.notInclude(JSON.stringify(messages), "partial-value");
      assert.notInclude(JSON.stringify(messages), "private-error");
    }).pipe(
      Effect.provide(Layer.merge(op.layer, Logger.layer([logger], { mergeWithExisting: false }))),
      Effect.provideService(HostProcess.Platform, "linux"),
    );
  });

  it.effect("keeps Linux field grants separate from local service credentials", () => {
    const op = fakeOp(() => ({ stdout: "unexpected" }));
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => messages.push(message));

    return Effect.gen(function* () {
      const values = yield* driver.read(serviceAccount, ["op://CodeShip/OpenAI/key"]);
      assert.deepStrictEqual(
        yield* driver
          .read(localServiceAccount, ["op://CodeShip/OpenAI/key"])
          .pipe(Effect.provideService(HostProcess.Platform, "linux")),
        [undefined],
      );

      assert.deepStrictEqual(values, [undefined]);
      assert.isEmpty(op.invocations);
      assert.lengthOf(messages, 2);
      assert.include(JSON.stringify(messages), "darwin");
      assert.include(JSON.stringify(messages), "linux-service-account");
      assert.notInclude(JSON.stringify(messages), "op://");
    }).pipe(
      Effect.provide(Layer.merge(op.layer, Logger.layer([logger], { mergeWithExisting: false }))),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
  });
});
