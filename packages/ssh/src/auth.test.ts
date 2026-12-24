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
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  acquireLiveSshAskpass,
  buildSshChildEnvironment,
  classifyAskpassPrompt,
  isSshAuthFailure,
  prepareSshAskpassClient,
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

  it.effect("tells reusable, one-time and touch prompts apart, and rejects confirmations", () =>
    Effect.sync(() => {
      const cases = [
        ["Are you sure you want to continue connecting (yes/no)? ", "confirm", "reject"],
        ["Are you sure you want to continue connecting (yes/no)? ", "", "reject"],
        ["Confirm user presence for key ED25519-SK SHA256:abc", "none", "notice"],
        ["Confirm user presence for key ED25519-SK SHA256:abc", "", "notice"],
        ["Enter PIN for ED25519-SK key /home/julius/.ssh/id_sk: ", "", "ephemeral-secret"],
        ["(julius@devbox) Verification code: ", "", "ephemeral-secret"],
        ["Enter passphrase for key '/home/julius/.ssh/id_token': ", "", "cacheable-secret"],
        ["julius@otp.example.com's password: ", "", "cacheable-secret"],
        ["(julius@duo.example.com) Password: ", "", "cacheable-secret"],
        ["(julius@devbox) TOTP: ", "", "ephemeral-secret"],
        ["HOTP: ", "", "ephemeral-secret"],
        ["(julius@devbox) One Time Password: ", "", "ephemeral-secret"],
      ] as const;
      for (const [prompt, mode, kind] of cases) {
        assert.equal(classifyAskpassPrompt(prompt, mode), kind, prompt);
      }
    }),
  );

  it.effect("creates askpass env for live prompts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      const env = yield* buildSshChildEnvironment({
        liveAskpassEnv: { T3_SSH_ASKPASS_TOKEN: "token" },
        client: Effect.succeed(yield* prepareSshAskpassClient(directory)),
        baseEnv: {},
      });

      const askpassPath = path.join(directory, "ssh-askpass.sh");
      assert.equal(env.SSH_ASKPASS, askpassPath);
      assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
      assert.equal(env.T3_SSH_ASKPASS_TOKEN, "token");
      assert.equal(env.DISPLAY, "t3code");
      assert.equal(yield* fs.exists(askpassPath), true);
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "linux"))),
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
          askpass: `"C:\\fake\\node.exe" "${dir}\\ssh-askpass.cjs"`,
          runAsNode: "1",
        },
        {
          banner: "OpenSSH_for_Windows_8.1p1, LibreSSL 2.9.2",
          execPath: "C:\\a.exe b\\node.EXE",
          askpass: `"C:\\a.exe b\\node.EXE" "${dir}\\ssh-askpass.cjs"`,
          runAsNode: "1",
        },
        {
          banner: "OpenSSH_10.6p1, OpenSSL 3.5.9 29 Sep 2026",
          askpass: `${dir}\\ssh-askpass.sh`,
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
        const env = yield* prepareSshAskpassClient(dir).pipe(
          Effect.flatMap((client) =>
            buildSshChildEnvironment({
              liveAskpassEnv: { T3_SSH_ASKPASS_TOKEN: "token" },
              client: Effect.succeed(client),
              baseEnv: {},
            }),
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(
            HostProcess.ExecutablePath,
            testCase.execPath ?? "C:\\fake\\node.exe",
          ),
        );

        assert.deepEqual(spawned, [["ssh.exe", "-V"]]);
        assert.equal(env.SSH_ASKPASS, testCase.askpass);
        assert.equal(env.ELECTRON_RUN_AS_NODE, testCase.runAsNode);
        assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
        assert.equal(env.T3_SSH_ASKPASS_TOKEN, "token");
      }

      assert.equal(yield* fs.exists(`${dir}\\ssh-askpass.cmd`), false);
      assert.equal(yield* fs.exists(`${dir}\\ssh-askpass.cjs`), true);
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
        buildSshChildEnvironment({ liveAskpassEnv: {} }).pipe(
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

  it.live("answers each prompt of the ssh helper by its kind", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      const requests: Array<SshPasswordRequest> = [];
      const noticeOpened = yield* Deferred.make<void>();
      const noticeClosed = yield* Deferred.make<void>();
      const passphrase = "Enter passphrase for key '/id_sk': ";
      const pin = "Enter PIN for ED25519-SK key /id_sk: ";
      const cache = new Map([["it's $HOME's password: ", 'a "$b" `c`']]);
      const liveAskpassEnv = yield* acquireLiveSshAskpass({
        destination: "devbox",
        username: "julius",
        cache,
        batchMode: false,
        promptService: {
          isAvailable: true,
          request: (request) => {
            requests.push(request);
            return request.kind === "secret"
              ? Effect.succeed(`answer-${request.attempt}`)
              : Deferred.succeed(noticeOpened, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(noticeClosed, undefined)),
                );
          },
        },
      });
      const env = yield* buildSshChildEnvironment({
        client: Effect.succeed(yield* prepareSshAskpassClient(directory)),
        liveAskpassEnv,
      });
      const isWindows = (yield* HostProcess.Platform) === "win32";
      const execPath = yield* HostProcess.ExecutablePath;
      const spawnHelper = (prompt: string, extraEnv: NodeJS.ProcessEnv = {}) =>
        spawner.spawn(
          ChildProcess.make(
            isWindows ? execPath : env.SSH_ASKPASS!,
            isWindows ? [path.join(directory, "ssh-askpass.cjs"), prompt] : [prompt],
            { env: { ...env, ...extraEnv }, extendEnv: true },
          ),
        );
      const ask = (prompt: string, extraEnv?: NodeJS.ProcessEnv) =>
        spawnHelper(prompt, extraEnv).pipe(
          Effect.flatMap((helper) =>
            Effect.all([
              helper.stdout.pipe(Stream.decodeText(), Stream.mkString),
              helper.exitCode.pipe(Effect.map(Number)),
            ]),
          ),
        );

      assert.deepEqual(yield* ask("it's $HOME's password: "), ['a "$b" `c`\n', 0]);
      assert.deepEqual(yield* ask(passphrase), ["answer-1\n", 0]);
      assert.deepEqual(yield* ask(pin), ["answer-2\n", 0]);
      assert.deepEqual(yield* ask(pin), ["answer-3\n", 0]);
      // A repeated challenge means the remembered answer was rejected.
      assert.deepEqual(yield* ask("it's $HOME's password: "), ["answer-4\n", 0]);
      assert.equal(cache.get(passphrase), "answer-1");
      assert.equal(cache.get("it's $HOME's password: "), "answer-4");
      assert.isFalse(cache.has(pin));
      assert.deepEqual(
        requests.map((request) => request.cacheable),
        [true, false, false, true],
      );
      assert.deepEqual(yield* ask("Continue?", { SSH_ASKPASS_PROMPT: "confirm" }), ["", 1]);
      assert.deepEqual(yield* ask(passphrase, { T3_SSH_ASKPASS_TOKEN: "wrong" }), ["", 1]);
      assert.lengthOf(requests, 4);

      const notice = yield* spawnHelper("Confirm user presence for key ED25519-SK SHA256:abc", {
        SSH_ASKPASS_PROMPT: "none",
      });
      yield* Deferred.await(noticeOpened);
      // ssh ends the helper once the key was touched.
      yield* notice.kill({ killSignal: "SIGTERM" });
      yield* Deferred.await(noticeClosed);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
