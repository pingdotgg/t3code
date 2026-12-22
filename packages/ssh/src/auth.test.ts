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
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  acquireLiveSshAskpass,
  buildSshChildEnvironment,
  classifyAskpassPrompt,
  isSshAuthFailure,
  normalizeAskpassPromptKey,
  SshPasswordPrompt,
  type SshPasswordRequest,
} from "./auth.ts";
import { SshPasswordPromptError } from "./errors.ts";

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

  it.effect(
    "classifies askpass prompts across confirm, notice, ephemeral, and cacheable kinds",
    () =>
      Effect.sync(() => {
        assert.equal(normalizeAskpassPromptKey("  Enter passphrase:  \n"), "Enter passphrase:");

        assert.equal(classifyAskpassPrompt("Anything here", "confirm"), "reject");
        assert.equal(classifyAskpassPrompt("Anything here", "CONFIRM"), "reject");
        assert.equal(
          classifyAskpassPrompt(
            "The authenticity of host 'example.com (1.2.3.4)' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ",
          ),
          "reject",
        );
        assert.equal(
          classifyAskpassPrompt("Add key /home/julius/.ssh/id_ed25519 to agent?"),
          "reject",
        );

        assert.equal(classifyAskpassPrompt("Touch your key or enter token", "none"), "notice");
        assert.equal(
          classifyAskpassPrompt(
            "Confirm user presence for key ED25519-SK SHA256:abc123",
            undefined,
          ),
          "notice",
        );

        for (const ephemeralPrompt of [
          "Enter PIN for ED25519-SK key /Users/me/.ssh/id_ed25519_sk: ",
          "Verification code: ",
          "Security code: ",
          "Enter SMS code: ",
          "One-time password: ",
          "Enter OTP: ",
          "Passcode or option (1-1): ",
          "Hardware token code: ",
          "2FA code: ",
          "MFA code: ",
          "Authenticator code: ",
          "Duo two-factor login for julius",
          "Challenge: ",
          "Response: ",
        ]) {
          assert.equal(classifyAskpassPrompt(ephemeralPrompt), "ephemeral-secret", ephemeralPrompt);
        }

        for (const cacheablePrompt of [
          "Enter passphrase for key '/Users/me/.ssh/id_ed25519_sk': ",
          "julius@devbox's password: ",
          "Password: ",
        ]) {
          assert.equal(classifyAskpassPrompt(cacheablePrompt), "cacheable-secret", cacheablePrompt);
        }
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
      assert.equal(yield* fs.exists(path.join(directory, "ssh-askpass.cjs")), true);
      assert.include(yield* fs.readFileString(askpassPath), 'printf "%s\\n" "$T3_SSH_AUTH_SECRET"');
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

        assert.deepEqual(spawned, [["ssh.exe", "-V"]]);
        assert.equal(env.SSH_ASKPASS, testCase.askpass);
        assert.equal(env.NODE_OPTIONS, testCase.nodeOptions);
        assert.equal(env.ELECTRON_RUN_AS_NODE, testCase.runAsNode);
        assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
        assert.equal(env.T3_SSH_AUTH_SECRET, "super-secret");
      }

      assert.equal(yield* fs.exists(`${dir}\\ssh-askpass.cmd`), false);
      const nodeScript = yield* fs.readFileString(`${dir}\\ssh-askpass.cjs`);
      assert.include(nodeScript, "T3_SSH_ASKPASS_URL");
      assert.include(nodeScript, "T3_SSH_AUTH_SECRET");
      assert.include(
        yield* fs.readFileString(`${dir}\\ssh-askpass.sh`),
        'printf "%s\\n" "$T3_SSH_AUTH_SECRET"',
      );
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(HostProcess.Platform, "win32"))),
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

  describe("live loopback askpass bridge", () => {
    const runHelper = (input: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env: NodeJS.ProcessEnv;
    }) =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const handle = yield* spawner.spawn(
          ChildProcess.make(input.command, [...input.args], {
            env: input.env,
            extendEnv: false,
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode.pipe(Effect.map(Number)),
          ],
          { concurrency: "unbounded" },
        );
        return { stdout, stderr, exitCode };
      }).pipe(Effect.scoped);

    it.live(
      "serves cacheable passphrases and separate non-cached PINs through ssh-askpass.cjs and ssh-askpass.sh",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const execPath = yield* HostProcess.ExecutablePath;
          const platform = yield* HostProcess.Platform;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-askpass-" });

          const requests: Array<SshPasswordRequest> = [];
          const cache = new Map<string, string>();
          const promptService = SshPasswordPrompt.of({
            isAvailable: true,
            request: (request) =>
              Effect.sync(() => {
                requests.push(request);
                if (request.prompt.includes("PIN")) {
                  return `pin-${request.attempt}`;
                }
                return "key-passphrase";
              }),
          });

          const session = yield* acquireLiveSshAskpass({
            destination: "devbox",
            username: "julius",
            cache,
            promptService,
          });
          const childEnv = yield* buildSshChildEnvironment({
            interactiveAuth: true,
            askpassDirectory: dir,
            liveAskpassEnv: session.env,
            baseEnv: { PATH: (yield* HostProcess.Environment).PATH ?? "" },
          });
          const nodeScriptPath = path.join(dir, "ssh-askpass.cjs");

          const passphrasePrompt = "Enter passphrase for key '/home/julius/.ssh/id_ed25519_sk': ";
          const pinPrompt = "Enter PIN for ED25519-SK key /home/julius/.ssh/id_ed25519_sk: ";

          // 1. Direct ssh-askpass.cjs invocation for cacheable passphrase
          const passphraseResult = yield* runHelper({
            command: execPath,
            args: [nodeScriptPath, passphrasePrompt],
            env: childEnv,
          });
          assert.equal(passphraseResult.exitCode, 0);
          assert.equal(passphraseResult.stdout, "key-passphrase\n");
          assert.equal(cache.get(normalizeAskpassPromptKey(passphrasePrompt)), "key-passphrase");

          // 2. Separate non-cached PIN in same session (via ssh-askpass.sh on POSIX, .cjs on win32)
          const pinCommand =
            platform === "win32"
              ? { command: execPath, args: [nodeScriptPath, pinPrompt] }
              : { command: childEnv.SSH_ASKPASS!, args: [pinPrompt] };
          const firstPinResult = yield* runHelper({
            ...pinCommand,
            env: childEnv,
          });
          assert.equal(firstPinResult.exitCode, 0);
          assert.equal(firstPinResult.stdout, "pin-2\n");
          assert.equal(cache.has(normalizeAskpassPromptKey(pinPrompt)), false);

          // 3. Second PIN prompt must prompt again and never replay passphrase or first PIN
          const secondPinResult = yield* runHelper({
            ...pinCommand,
            env: childEnv,
          });
          assert.equal(secondPinResult.exitCode, 0);
          assert.equal(secondPinResult.stdout, "pin-3\n");

          assert.deepEqual(
            requests.map((entry) => ({
              prompt: entry.prompt,
              attempt: entry.attempt,
              kind: entry.kind,
              cacheable: entry.cacheable,
            })),
            [
              { prompt: passphrasePrompt, attempt: 1, kind: "secret", cacheable: true },
              { prompt: pinPrompt, attempt: 2, kind: "secret", cacheable: false },
              { prompt: pinPrompt, attempt: 3, kind: "secret", cacheable: false },
            ],
          );
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live(
      "supports cache-only mode serving cached passphrases at most once and rejecting misses, PINs, and notices",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const execPath = yield* HostProcess.ExecutablePath;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-askpass-cache-only-" });

          const passphrasePrompt = "Enter passphrase for key '/home/julius/.ssh/id_ed25519': ";
          const cache = new Map<string, string>([
            [normalizeAskpassPromptKey(passphrasePrompt), "cached-pass"],
          ]);

          const session = yield* acquireLiveSshAskpass({
            destination: "devbox",
            username: "julius",
            cache,
            promptService: null,
          });
          const childEnv = yield* buildSshChildEnvironment({
            interactiveAuth: true,
            askpassDirectory: dir,
            liveAskpassEnv: session.env,
            baseEnv: { PATH: (yield* HostProcess.Environment).PATH ?? "" },
          });
          const nodeScriptPath = path.join(dir, "ssh-askpass.cjs");

          // First hit serves cached passphrase
          const firstHit = yield* runHelper({
            command: execPath,
            args: [nodeScriptPath, passphrasePrompt],
            env: childEnv,
          });
          assert.equal(firstHit.exitCode, 0);
          assert.equal(firstHit.stdout, "cached-pass\n");
          assert.deepEqual(
            [...session.servedCacheKeys],
            [normalizeAskpassPromptKey(passphrasePrompt)],
          );

          // Second hit for same key in same session is rejected (at-most-once)
          const secondHit = yield* runHelper({
            command: execPath,
            args: [nodeScriptPath, passphrasePrompt],
            env: childEnv,
          });
          assert.equal(secondHit.exitCode, 1);

          // Uncached prompt, PIN, and notice are all rejected with exit 1
          const miss = yield* runHelper({
            command: execPath,
            args: [nodeScriptPath, "julius@devbox's password: "],
            env: childEnv,
          });
          assert.equal(miss.exitCode, 1);

          const pin = yield* runHelper({
            command: execPath,
            args: [nodeScriptPath, "Enter PIN for ED25519-SK key /id_sk: "],
            env: childEnv,
          });
          assert.equal(pin.exitCode, 1);

          const notice = yield* runHelper({
            command: execPath,
            args: [nodeScriptPath, "Confirm user presence for key ED25519-SK SHA256:abc"],
            env: { ...childEnv, SSH_ASKPASS_PROMPT: "none" },
          });
          assert.equal(notice.exitCode, 1);
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live(
      "interrupts active notice prompt fiber on SIGTERM without recording cancellation, and rejects confirm / pre-8.4 host-key / bad auth",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const execPath = yield* HostProcess.ExecutablePath;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const httpClient = yield* HttpClient.HttpClient;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-askpass-notice-" });

          const noticeStarted = yield* Deferred.make<SshPasswordRequest>();
          const noticeInterrupted = yield* Deferred.make<void>();
          let promptCalls = 0;

          const promptService = SshPasswordPrompt.of({
            isAvailable: true,
            request: (request) => {
              promptCalls += 1;
              if (request.kind === "notice") {
                return Deferred.succeed(noticeStarted, request).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(noticeInterrupted, undefined).pipe(Effect.asVoid),
                  ),
                );
              }
              return Effect.succeed(null);
            },
          });

          const session = yield* acquireLiveSshAskpass({
            destination: "devbox",
            username: "julius",
            cache: new Map(),
            promptService,
          });
          const childEnv = yield* buildSshChildEnvironment({
            interactiveAuth: true,
            askpassDirectory: dir,
            liveAskpassEnv: session.env,
            baseEnv: { PATH: (yield* HostProcess.Environment).PATH ?? "" },
          });
          const nodeScriptPath = path.join(dir, "ssh-askpass.cjs");

          // 1. SSH_ASKPASS_PROMPT=confirm exits 1 without prompting
          const confirmRes = yield* runHelper({
            command: execPath,
            args: [nodeScriptPath, "Are you sure you want to continue connecting (yes/no)? "],
            env: { ...childEnv, SSH_ASKPASS_PROMPT: "confirm" },
          });
          assert.equal(confirmRes.exitCode, 1);
          assert.equal(promptCalls, 0);

          // 2. Pre-8.4 host-key prompt with empty SSH_ASKPASS_PROMPT exits 1 without prompting
          const pre84Res = yield* runHelper({
            command: execPath,
            args: [
              nodeScriptPath,
              "The authenticity of host 'devbox' can't be established. Are you sure you want to continue connecting (yes/no)? ",
            ],
            env: childEnv,
          });
          assert.equal(pre84Res.exitCode, 1);
          assert.equal(promptCalls, 0);

          // 3. HTTP protocol validation: 401 bad token, 405 GET, 400 malformed JSON
          const url = session.env.T3_SSH_ASKPASS_URL!;
          const badTokenRes = yield* httpClient.execute(
            HttpClientRequest.post(url).pipe(
              HttpClientRequest.setHeader("authorization", "Bearer wrong-token"),
              HttpClientRequest.bodyText('{"prompt":"Password:"}', "application/json"),
            ),
          );
          assert.equal(badTokenRes.status, 401);

          const badMethodRes = yield* httpClient.execute(
            HttpClientRequest.get(url).pipe(
              HttpClientRequest.setHeader(
                "authorization",
                `Bearer ${session.env.T3_SSH_ASKPASS_TOKEN}`,
              ),
            ),
          );
          assert.equal(badMethodRes.status, 405);

          const badJsonRes = yield* httpClient.execute(
            HttpClientRequest.post(url).pipe(
              HttpClientRequest.setHeader(
                "authorization",
                `Bearer ${session.env.T3_SSH_ASKPASS_TOKEN}`,
              ),
              HttpClientRequest.bodyText("not-json", "application/json"),
            ),
          );
          assert.equal(badJsonRes.status, 400);
          assert.equal(promptCalls, 0);

          // 4. SSH_ASKPASS_PROMPT=none notice interrupted by SIGTERM
          const noticeHandle = yield* spawner.spawn(
            ChildProcess.make(
              execPath,
              [nodeScriptPath, "Confirm user presence for key ED25519-SK SHA256:xyz"],
              {
                env: { ...childEnv, SSH_ASKPASS_PROMPT: "none" },
                extendEnv: false,
              },
            ),
          );
          const startedRequest = yield* Deferred.await(noticeStarted);
          assert.equal(startedRequest.kind, "notice");
          assert.equal(startedRequest.cacheable, false);
          assert.equal(
            startedRequest.prompt,
            "Confirm user presence for key ED25519-SK SHA256:xyz",
          );

          yield* noticeHandle.kill({ killSignal: "SIGTERM" });
          yield* Deferred.await(noticeInterrupted);
          const exitCode = Number(yield* noticeHandle.exitCode);
          assert.notEqual(exitCode, 0);
          assert.equal(session.getCancellationError(), null);

          // 5. User cancelling a secret prompt records cancellation error and returns exit 1
          const cancelRes = yield* runHelper({
            command: execPath,
            args: [nodeScriptPath, "julius@devbox's password: "],
            env: childEnv,
          });
          assert.equal(cancelRes.exitCode, 1);
          assert.instanceOf(session.getCancellationError(), SshPasswordPromptError);
        }).pipe(Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
    );

    it.live(
      "stops opening dialogs after user cancel and never replays a mistyped fresh secret in the same session",
      () =>
        Effect.gen(function* () {
          const httpClient = yield* HttpClient.HttpClient;
          const post = (
            session: { readonly env: Readonly<Record<string, string>> },
            prompt: string,
          ) =>
            httpClient.execute(
              HttpClientRequest.post(session.env.T3_SSH_ASKPASS_URL!).pipe(
                HttpClientRequest.setHeader(
                  "authorization",
                  `Bearer ${session.env.T3_SSH_ASKPASS_TOKEN}`,
                ),
                HttpClientRequest.bodyJsonUnsafe({ prompt }),
              ),
            );

          // 1. After cancel on prompt 1, subsequent prompts return 409 without opening more dialogs
          let cancelDialogs = 0;
          const cancelSession = yield* acquireLiveSshAskpass({
            destination: "devbox",
            username: "julius",
            cache: new Map([["julius@devbox's password:", "cached-pass"]]),
            promptService: SshPasswordPrompt.of({
              isAvailable: true,
              request: () =>
                Effect.sync(() => {
                  cancelDialogs += 1;
                  return null;
                }),
            }),
          });

          const c1 = yield* post(cancelSession, "Enter passphrase for key '/id_a': ");
          const c2 = yield* post(cancelSession, "Enter passphrase for key '/id_b': ");
          const c3 = yield* post(cancelSession, "julius@devbox's password: ");
          assert.equal(c1.status, 409);
          assert.equal(c2.status, 409);
          assert.equal(c3.status, 409);
          assert.equal(cancelDialogs, 1);
          assert.instanceOf(cancelSession.getCancellationError(), SshPasswordPromptError);

          // 2. Mistyped fresh secret is never replayed on a repeated identical prompt in the same session
          const freshAnswers = ["typo-1", "typo-2"];
          let freshDialogs = 0;
          const freshCache = new Map<string, string>();
          const freshSession = yield* acquireLiveSshAskpass({
            destination: "devbox",
            username: "julius",
            cache: freshCache,
            promptService: SshPasswordPrompt.of({
              isAvailable: true,
              request: () =>
                Effect.sync(() => {
                  const answer = freshAnswers[freshDialogs] ?? null;
                  freshDialogs += 1;
                  return answer;
                }),
            }),
          });

          const r1 = yield* post(freshSession, "u@h's password: ");
          assert.equal(r1.status, 200);
          assert.equal(yield* r1.text, '{"secret":"typo-1"}');

          const r2 = yield* post(freshSession, "u@h's password: ");
          assert.equal(r2.status, 200);
          assert.equal(yield* r2.text, '{"secret":"typo-2"}');

          assert.equal(freshDialogs, 2);
          assert.equal(freshCache.get("u@h's password:"), "typo-2");
          assert.equal(freshSession.servedCacheKeys.size, 0);
        }).pipe(Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
    );
  });
});
