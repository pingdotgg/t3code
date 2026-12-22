import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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
  classifySshAskpassPrompt,
  isSshAuthFailure,
  makeSshLiveAskpass,
  type SshPasswordRequest,
} from "./auth.ts";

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

  it.effect("remembers only password and passphrase prompts", () =>
    Effect.sync(() => {
      const kind = (prompt: string, hint = "") => classifySshAskpassPrompt({ hint, prompt });
      assert.equal(kind("julius@devbox's password: "), "cacheable-secret");
      // Words in a user, host or key path say nothing about the prompt.
      assert.equal(kind("coder@otp-token-host's password: "), "cacheable-secret");
      assert.equal(
        kind("Enter passphrase for key '/home/j/.ssh/gitlab_token': "),
        "cacheable-secret",
      );
      assert.equal(kind("(coder@codehost) Password: "), "cacheable-secret");
      assert.equal(kind("(coder@codehost) Verification code: "), "one-time-secret");
      assert.equal(
        kind("Enter passphrase for key '/home/julius/.ssh/id_ed25519_sk': "),
        "cacheable-secret",
      );
      assert.equal(
        kind("Enter PIN for ED25519-SK key /home/julius/.ssh/id_ed25519_sk: "),
        "one-time-secret",
      );
      assert.equal(kind("TOTP: "), "one-time-secret");
      assert.equal(kind("One-time password (OATH) for `julius': "), "one-time-secret");
      assert.equal(kind("Verification code: "), "one-time-secret");
      assert.equal(kind("Confirm user presence for key ED25519-SK SHA256:abc", "none"), "notice");
      assert.equal(kind("Allow use of key?", "confirm"), "reject");
      assert.equal(
        kind("Are you sure you want to continue connecting (yes/no/[fingerprint])? "),
        "reject",
      );
    }),
  );

  it.effect("passes remembered answers and the live endpoint to the askpass helper", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      const env = yield* buildSshChildEnvironment({
        askpass: {
          cached: new Map([["julius@devbox's password: ", "super-secret"]]),
          endpoint: { url: "http://127.0.0.1:1/", token: "token" },
        },
        askpassDirectory: directory,
        baseEnv: {},
      });

      const askpassPath = path.join(directory, "ssh-askpass.sh");
      assert.equal(env.SSH_ASKPASS, askpassPath);
      assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
      assert.equal(env.T3_SSH_ASKPASS_CACHED, "1");
      assert.equal(env.T3_SSH_ASKPASS_PROMPT_0, "julius@devbox's password: ");
      assert.equal(env.T3_SSH_ASKPASS_ANSWER_0, "super-secret");
      assert.equal(env.T3_SSH_ASKPASS_URL, "http://127.0.0.1:1/");
      assert.equal(env.T3_SSH_ASKPASS_TOKEN, "token");
      assert.equal(env.T3_SSH_ASKPASS_SCRIPT, path.join(directory, "ssh-askpass.cjs"));
      assert.equal(env.DISPLAY, "t3code");
      assert.equal(yield* fs.exists(askpassPath), true);
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
    ),
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- The test starts the real POSIX shell helper, which the host must be able to run.
  it.effect.skipIf(process.platform === "win32")(
    "answers each ssh prompt separately through the real helper",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
        const requests: Array<SshPasswordRequest> = [];
        const noticeShown = yield* Deferred.make<void>();
        const noticeDismissed = yield* Deferred.make<void>();
        const responses = new Map<string, string | null>([
          ["Enter PIN for ED25519-SK key /k:", "123456"],
          ["julius@devbox's password:", "typed-password"],
          ["Verification code:", null],
        ]);
        const liveAskpass = yield* makeSshLiveAskpass();
        const session = yield* liveAskpass.openSession({
          target: { alias: "devbox", hostname: "devbox", username: "julius", port: null },
          cached: new Map([["Enter passphrase for key '/k': ", "cached-passphrase"]]),
          prompt: {
            isAvailable: true,
            request: (request) => {
              requests.push(request);
              return request.kind === "notice"
                ? Deferred.succeed(noticeShown, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(noticeDismissed, undefined)),
                  )
                : Effect.succeed(responses.get(request.prompt) ?? null);
            },
          },
        });
        const env = yield* buildSshChildEnvironment({
          askpass: session.askpass,
          askpassDirectory: directory,
          baseEnv: {},
        }).pipe(Effect.provideService(HostProcess.ExecutablePath, process.execPath));
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const helper = (prompt: string, hint?: string) =>
          spawner.spawn(
            ChildProcess.make(env.SSH_ASKPASS ?? "", [prompt], {
              env: { ...env, ...(hint === undefined ? {} : { SSH_ASKPASS_PROMPT: hint }) },
              extendEnv: true,
            }),
          );
        const run = (prompt: string, hint?: string) =>
          Effect.gen(function* () {
            const child = yield* helper(prompt, hint);
            const stdout = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
            return { code: Number(yield* child.exitCode), stdout };
          }).pipe(Effect.scoped);

        // The passphrase is replayed for its own prompt only, without asking.
        assert.deepEqual(yield* run("Enter passphrase for key '/k': "), {
          code: 0,
          stdout: "cached-passphrase\n",
        });
        assert.deepEqual(requests, []);

        assert.deepEqual(yield* run("Enter PIN for ED25519-SK key /k: "), {
          code: 0,
          stdout: "123456\n",
        });
        assert.deepEqual(yield* run("julius@devbox's password: "), {
          code: 0,
          stdout: "typed-password\n",
        });
        assert.deepEqual(
          requests.map((request) => [request.prompt, request.kind, request.cacheable]),
          [
            ["Enter PIN for ED25519-SK key /k:", "secret", false],
            ["julius@devbox's password:", "secret", true],
          ],
        );
        assert.deepEqual(
          [...session.askpass.cached],
          [
            ["Enter passphrase for key '/k': ", "cached-passphrase"],
            ["julius@devbox's password: ", "typed-password"],
          ],
        );

        assert.equal((yield* run("Allow?", "confirm")).code, 1);
        assert.equal(
          (yield* run("Are you sure you want to continue connecting (yes/no)? ")).code,
          1,
        );
        assert.equal(requests.length, 2);

        // ssh ends the helper once the key is touched; the notice goes with it.
        const notice = yield* helper("Confirm user presence for key ED25519-SK SHA256:abc", "none");
        yield* Deferred.await(noticeShown);
        yield* notice.kill({ killSignal: "SIGTERM" });
        yield* Deferred.await(noticeDismissed);
        assert.equal(requests.at(-1)?.kind, "notice");

        assert.equal((yield* run("Verification code: ")).code, 1);
        const cancelled = yield* Effect.flip(session.cancelled);
        assert.include(cancelled.message, "cancelled");
        // After a cancel no further prompt is shown.
        const shown = requests.length;
        assert.equal((yield* run("julius@devbox's password: ")).code, 1);
        assert.equal(requests.length, shown);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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
          askpass: `"C:\\fake\\node.exe" "${dir}\\ssh-askpass.cjs"`,
        },
        {
          banner: "OpenSSH_for_Windows_8.1p1, LibreSSL 2.9.2",
          execPath: "C:\\a.exe b\\node.EXE",
          askpass: `"C:\\a.exe b\\node.EXE" "${dir}\\ssh-askpass.cjs"`,
        },
        {
          banner: "OpenSSH_10.6p1, OpenSSL 3.5.9 29 Sep 2026",
          askpass: `${dir}\\ssh-askpass.sh`,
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
          askpass: { cached: new Map([["Password: ", "super-secret"]]) },
          askpassDirectory: dir,
          baseEnv: {},
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(
            HostProcess.ExecutablePath,
            testCase.execPath ?? "C:\\fake\\node.exe",
          ),
        );

        assert.deepEqual(spawned, [["ssh.exe", "-V"]]);
        assert.equal(env.SSH_ASKPASS, testCase.askpass);
        assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
        assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
        assert.equal(env.T3_SSH_ASKPASS_ANSWER_0, "super-secret");
        assert.equal(env.T3_SSH_ASKPASS_SCRIPT, `${dir}\\ssh-askpass.cjs`);
      }

      assert.equal(yield* fs.exists(`${dir}\\ssh-askpass.cmd`), false);
      assert.equal(yield* fs.exists(`${dir}\\ssh-askpass.sh`), true);
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "win32"))),
    ),
  );

  it.effect("reuses the default askpass directory across interactive commands", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const askpassPath = () =>
        buildSshChildEnvironment({ askpass: { cached: new Map() } }).pipe(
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
