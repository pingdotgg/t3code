import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  buildSshChildEnvironment,
  decodeSshStderr,
  isSshAuthFailure,
  prepareBatchAskpass,
  type SshSecurityKeyEvent,
} from "./auth.ts";

const noHostAskpass = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));

describe("ssh auth", () => {
  it.effect("detects ssh auth failures from common permission denied messages", () =>
    Effect.sync(() => {
      assert.equal(
        isSshAuthFailure(
          new Error(
            "julius@100.65.180.100: Permission denied (publickey,password,keyboard-interactive).",
          ),
        ),
        true,
      );
      assert.equal(isSshAuthFailure(new Error("Permission denied (publickey).")), true);
      assert.equal(isSshAuthFailure(new Error("Connection timed out")), false);
      assert.equal(isSshAuthFailure(new Error("mkdir: Permission denied")), false);
    }),
  );

  it.effect("creates askpass env for cached password prompts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      const env = yield* buildSshChildEnvironment({
        authSecret: "super-secret",
        interactiveAuth: true,
        askpassDirectory: directory,
        baseEnv: {},
      });

      const askpassPath = path.join(directory, "ssh-askpass.sh");
      assert.equal(env.SSH_ASKPASS, askpassPath);
      assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
      assert.equal(env.T3_SSH_AUTH_SECRET, "super-secret");
      assert.equal(env.DISPLAY, "t3code");
      assert.equal(yield* fs.exists(askpassPath), true);
      assert.include(yield* fs.readFileString(askpassPath), 'printf "%s\\n" "$T3_SSH_AUTH_SECRET"');
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
    ),
  );

  it.effect("does not answer a security key PIN prompt with the cached secret", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      const env = yield* buildSshChildEnvironment({
        authSecret: "key-passphrase",
        interactiveAuth: true,
        askpassDirectory: directory,
        baseEnv: {},
      });

      const output = yield* spawner.string(
        ChildProcess.make(
          "sh",
          [env.SSH_ASKPASS ?? "", "Enter PIN for ED25519-SK key /home/me/.ssh/id_ed25519_sk: "],
          { env, extendEnv: true },
        ),
      );
      assert.notInclude(output, "key-passphrase");
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
    ),
  );

  it.live("reports a security key touch from batch mode until ssh stops waiting", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const events: Array<SshSecurityKeyEvent["_tag"]> = [];
      const touchStarted = yield* Deferred.make<void>();
      const securityKey = {
        batchAskpass: yield* prepareBatchAskpass(),
        pin: null,
        onEvent: (event: SshSecurityKeyEvent) =>
          Effect.sync(() => events.push(event._tag)).pipe(
            Effect.andThen(Deferred.succeed(touchStarted, undefined)),
            Effect.asVoid,
          ),
      };
      const env = yield* buildSshChildEnvironment({ baseEnv: {}, securityKey });
      const helper = yield* spawner.spawn(
        ChildProcess.make(env.SSH_ASKPASS ?? "", ["Confirm user presence for key ED25519-SK"], {
          env: { ...env, SSH_ASKPASS_PROMPT: "none" },
          extendEnv: true,
        }),
      );
      const stderr = yield* decodeSshStderr(helper.stderr, securityKey).pipe(
        Stream.mkString,
        Effect.forkScoped,
      );
      yield* Deferred.await(touchStarted);
      assert.deepEqual(events, ["TouchStarted"]);

      yield* helper.kill({ killSignal: "SIGTERM" });
      assert.equal(yield* Fiber.join(stderr), "");
      assert.deepEqual(events, ["TouchStarted", "TouchEnded"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          noHostAskpass,
          Layer.succeed(HostProcess.Platform, "linux"),
        ),
      ),
    ),
  );

  it.effect("never answers a confirmation with the cached secret", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      for (const platform of ["linux", "win32"] as const) {
        const env = yield* buildSshChildEnvironment({
          authSecret: "yes",
          interactiveAuth: true,
          askpassDirectory: directory,
          baseEnv: {},
        }).pipe(Effect.provideService(HostProcess.Platform, platform));
        const [command, helper] =
          platform === "win32"
            ? [process.execPath, `${directory}\\ssh-askpass.cjs`]
            : ["sh", env.SSH_ASKPASS ?? ""];
        const ask = (prompt: string, hint: string) =>
          spawner.string(
            ChildProcess.make(command, [helper, prompt], {
              env: { T3_SSH_AUTH_SECRET: "yes", SSH_ASKPASS_PROMPT: hint },
              extendEnv: true,
            }),
          );
        assert.equal(yield* ask("me@devbox's password: ", ""), "yes\n");
        assert.equal(yield* ask("Allow use of key id_ed25519?", "confirm"), "");
        for (const prompt of [
          "The authenticity of host 'devbox' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ",
          "Please type 'yes', 'no' or the fingerprint: ",
          "Accept updated hostkeys? (yes/no): ",
          "Add key /home/me/.ssh/id_ed25519 (me@laptop) to agent?",
        ]) {
          assert.equal(yield* ask(prompt, ""), "");
        }
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
    ),
  );

  // The stand-in for ssh is found through /proc.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "leaves a jump host's questions in batch mode to ssh's own askpass",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const directory = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" }),
        );
        const systemAskpass = path.join(directory, "ssh-askpass");
        yield* fs.writeFileString(systemAskpass, '#!/bin/sh\necho "system: $1"\n');
        yield* fs.chmod(systemAskpass, 0o700);
        // Stands in for ssh: the binary that starts the helper, with its askpass path built in.
        const ssh = path.join(directory, "ssh");
        yield* fs.copyFile("/bin/sh", ssh);
        yield* fs.writeFileString(ssh, `\0${systemAskpass}\0`, { flag: "a" });
        const batchAskpass = yield* prepareBatchAskpass();
        const ask = (baseEnv: NodeJS.ProcessEnv) =>
          buildSshChildEnvironment({
            baseEnv,
            securityKey: { batchAskpass, pin: null, onEvent: () => Effect.void },
          }).pipe(
            Effect.flatMap((env) =>
              spawner.string(
                ChildProcess.make(ssh, ["-c", '"$SSH_ASKPASS" "$1"; :', "ssh", "Bastion OTP: "], {
                  env,
                  extendEnv: true,
                }),
              ),
            ),
          );
        for (const baseEnv of [
          { DISPLAY: ":0" },
          { WAYLAND_DISPLAY: "wayland-0" },
          { SSH_ASKPASS_REQUIRE: "force" },
        ]) {
          assert.equal(yield* ask(baseEnv), "system: Bastion OTP: \n");
        }
        assert.equal(yield* ask({}), "");
        assert.equal(yield* ask({ DISPLAY: ":0", SSH_ASKPASS_REQUIRE: "never" }), "");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            noHostAskpass,
            Layer.succeed(HostProcess.Platform, "linux"),
          ),
        ),
      ),
  );

  it.effect("picks the Windows askpass helper that the installed ssh client can start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      const dir = path.join(temp, "askpass");
      const cases = [
        {
          banner: "OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2",
          isExecutable: false,
          askpass: `"C:\\fake\\node.exe" "${dir}\\ssh-askpass.cjs"`,
          nodeOptions: undefined,
          runAsNode: "1",
        },
        {
          banner: "OpenSSH_for_Windows_8.1p1, LibreSSL 2.9.2",
          execPath: "C:\\a.exe b\\node.EXE",
          isExecutable: false,
          askpass: `"C:\\a.exe b\\node.EXE" "${dir}\\ssh-askpass.cjs"`,
          nodeOptions: undefined,
          runAsNode: "1",
        },
        {
          banner: "OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2",
          isExecutable: true,
          askpass: `"C:\\fake\\node.exe" "${dir}\\ssh-askpass.cjs"`,
          nodeOptions: `--require "${dir.replaceAll("\\", "/")}/ssh-askpass.cjs"`,
          runAsNode: "1",
        },
        {
          banner: "OpenSSH_10.6p1, OpenSSL 3.5.9 29 Sep 2026",
          isExecutable: false,
          askpass: `${dir}\\ssh-askpass.sh`,
          nodeOptions: undefined,
          runAsNode: undefined,
        },
      ];
      for (const testCase of cases) {
        const spawned: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            if (command._tag === "StandardCommand") {
              spawned.push([command.command, ...command.args].map(String));
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.empty,
              stderr: Stream.make(new TextEncoder().encode(`${testCase.banner}\r\n`)),
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            });
          }),
        );
        const env = yield* buildSshChildEnvironment({
          authSecret: "super-secret",
          interactiveAuth: true,
          askpassDirectory: dir,
          baseEnv: {},
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.IsExecutable, testCase.isExecutable),
          Effect.provideService(
            HostProcess.ExecutablePath,
            testCase.execPath ?? "C:\\fake\\node.exe",
          ),
        );

        const batchAskpass = yield* prepareBatchAskpass().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        if (testCase.banner.includes("for_Windows")) assert.isNull(batchAskpass);
        else assert.match(batchAskpass ?? "", /ssh-askpass\.sh$/u);

        assert.deepEqual(spawned, [
          ["ssh.exe", "-V"],
          ["ssh.exe", "-V"],
        ]);
        assert.equal(env.SSH_ASKPASS, testCase.askpass);
        assert.equal(env.NODE_OPTIONS, testCase.nodeOptions);
        assert.equal(env.ELECTRON_RUN_AS_NODE, testCase.runAsNode);
        assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
        assert.equal(env.T3_SSH_AUTH_SECRET, "super-secret");
      }

      assert.equal(yield* fs.exists(`${dir}\\ssh-askpass.cmd`), false);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const pinPrompt = "Enter PIN for ED25519-SK key C:\\Users\\me\\.ssh\\id_ed25519_sk: ";
      const askForPin = (pinEnv: Record<string, string>) =>
        spawner.string(
          ChildProcess.make(process.execPath, [`${dir}\\ssh-askpass.cjs`, pinPrompt], {
            env: { T3_SSH_AUTH_SECRET: "super-secret", ...pinEnv },
            extendEnv: true,
          }),
        );
      assert.equal(yield* askForPin({}), "");
      assert.equal(
        yield* askForPin({
          T3_SSH_SECURITY_KEY_PIN_PROMPT: pinPrompt,
          T3_SSH_SECURITY_KEY_PIN: "135790",
        }),
        "135790\n",
      );
      assert.include(
        yield* fs.readFileString(`${dir}\\ssh-askpass.sh`),
        'printf "%s\\n" "$T3_SSH_AUTH_SECRET"',
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          noHostAskpass,
          Layer.succeed(HostProcess.Platform, "win32"),
        ),
      ),
    ),
  );

  it.effect("reuses the default askpass directory across interactive commands", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const askpassPath = () =>
        buildSshChildEnvironment({ interactiveAuth: true, authSecret: "pw" }).pipe(
          Effect.map((env) => env.SSH_ASKPASS ?? ""),
        );
      const runtimeDirectoryOf = (askpass: string) => path.dirname(path.dirname(askpass));

      const first = yield* askpassPath();
      assert.equal(yield* askpassPath(), first);

      yield* fs.remove(runtimeDirectoryOf(first), { recursive: true });
      const recreated = yield* askpassPath();
      assert.notEqual(recreated, first);
      assert.equal(yield* fs.exists(recreated), true);

      const cachedOwner = yield* fs.stat(runtimeDirectoryOf(recreated));
      const otherUser = yield* askpassPath().pipe(
        Effect.provideService(
          HostProcess.UserId,
          (Option.getOrUndefined(cachedOwner.uid) ?? 0) + 1,
        ),
      );
      assert.notEqual(otherUser, recreated);

      yield* fs.remove(runtimeDirectoryOf(recreated), { recursive: true });
      yield* fs.remove(runtimeDirectoryOf(otherUser), { recursive: true });
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
    ),
  );
});
