import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { VendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

const claudeCli = `#!/bin/sh\nprintf '%s\\n' '2.1.400 (Claude Code)'\n`;

/** A temp HOME and a fake vendor script; the service runs `sh <script>` in place of the vendor's. */
const makeHarness = Effect.fn("VendorCliInstallation.test.makeHarness")(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vendor-install-" });
  const scriptPath = `${home}/install.sh`;
  yield* fs.writeFileString(scriptPath, script.replaceAll("$T3_TEST_HOME", home));
  const service = yield* VendorCliInstallation.make({
    scriptCommand: () => ({ command: "/bin/sh", args: [scriptPath] }),
  }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
  // Only the tools the fixtures use, so a real CLI on this machine never answers the verify.
  const tools = `${home}/tools`;
  yield* fs.makeDirectory(tools);
  for (const tool of ["cat", "chmod", "mkdir", "sleep", "touch"]) {
    const target = (yield* fs.exists(`/bin/${tool}`)) ? `/bin/${tool}` : `/usr/bin/${tool}`;
    yield* fs.symlink(target, `${tools}/${tool}`);
  }
  const env = yield* withVendorCliInstallPath({ HOME: home, PATH: tools }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
  );
  const finished = (driver: VendorCliInstallDriver, operationId: string | null) =>
    service.changes(driver).pipe(
      Stream.filter((state) => state.operationId === operationId && isTerminal(state)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return { fs, home, service, env, finished };
});

// Every case runs a POSIX shell script.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("VendorCliInstallation", () => {
  it.live("runs the vendor script and finds the CLI it put in ~/.local/bin", () =>
    Effect.gen(function* () {
      const { home, service, env } = yield* makeHarness(
        `mkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/claude" <<'EOF'\n${claudeCli}EOF\nchmod +x "$HOME/.local/bin/claude"\n`,
      );
      const phases: Array<ProviderInstallState["phase"]> = [];
      const subscribed = yield* Deferred.make<void>();
      const watching = yield* service.changes("claudeAgent").pipe(
        Stream.tap((state) =>
          Effect.sync(() => phases.push(state.phase)).pipe(
            Effect.andThen(Deferred.succeed(subscribed, undefined)),
          ),
        ),
        Stream.filter((state) => isTerminal(state)),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const started = yield* service.start({ driver: "claudeAgent", env });
      const done = yield* Fiber.join(watching);
      assert.strictEqual(done.operationId, started.operationId);
      assert.deepInclude(done, {
        driver: ProviderDriverKind.make("claudeAgent"),
        phase: "succeeded",
        source: "local",
        executablePath: `${home}/.local/bin/claude`,
        installedVersion: "2.1.400",
      });
      assert.includeMembers(phases, ["downloading", "verifying", "succeeded"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("never reruns the script while a usable CLI is on PATH", () =>
    Effect.gen(function* () {
      const { fs, home, service, env, finished } = yield* makeHarness(
        `touch "$T3_TEST_HOME/script-ran"\n`,
      );
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.writeFileString(`${home}/.local/bin/claude`, claudeCli, { mode: 0o755 });
      const started = yield* service.start({ driver: "claudeAgent", env });
      assert.strictEqual((yield* finished("claudeAgent", started.operationId)).phase, "succeeded");
      assert.isFalse(yield* fs.exists(`${home}/script-ran`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails with the script's last output, without URL credentials or queries", () =>
    Effect.gen(function* () {
      const { service, env, finished } = yield* makeHarness(
        `echo "Downloading https://downloads.example/cli?token=hunter2"\necho "Proxy http://alice:hunter3@proxy.example:8080 refused"\necho "Unsupported platform" >&2\nexit 3\n`,
      );
      const started = yield* service.start({ driver: "codex", env });
      const done = yield* finished("codex", started.operationId);
      assert.strictEqual(done.phase, "failed");
      assert.include(done.message, "exit code 3");
      assert.include(done.message, "https://downloads.example/cli");
      assert.include(done.message, "Unsupported platform");
      assert.notInclude(done.message, "hunter2");
      assert.include(done.message, "Proxy http://proxy.example:8080 refused");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancel stops the script and the processes it started", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, home, service, env, finished } = yield* makeHarness(
        `sleep 600 &\necho $! > "$T3_TEST_HOME/ready"\nwait\n`,
      );
      // A FIFO, so the test reads the pid once the script wrote it, without polling.
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${home}/ready`]));
      const started = yield* service.start({ driver: "antigravity", env });
      const pid = Number((yield* fs.readFileString(`${home}/ready`)).trim());
      const cancelled = yield* service.cancel("antigravity", started.operationId!);
      assert.strictEqual(cancelled.phase, "cancelled");
      assert.strictEqual((yield* finished("antigravity", started.operationId)).phase, "cancelled");
      assert.throws(() => process.kill(pid, 0));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("hands a failed script to the fallback under the same operation", () =>
    Effect.gen(function* () {
      const { service, env, finished } = yield* makeHarness("exit 1\n");
      const fallbackState = yield* SubscriptionRef.make<ProviderInstallState>({
        driver: ProviderDriverKind.make("antigravity"),
        operationId: null,
        phase: "idle",
        downloadedBytes: 0,
        totalBytes: null,
        version: null,
        installedVersion: null,
        canRemove: false,
        message: null,
      });
      const fallback: VendorCliInstallation.VendorCliFallback = {
        start: SubscriptionRef.updateAndGet(fallbackState, (state) => ({
          ...state,
          operationId: "managed-1",
          phase: "downloading" as const,
        })).pipe(
          Effect.tap(() =>
            SubscriptionRef.update(fallbackState, (state) => ({
              ...state,
              phase: "succeeded" as const,
              source: "managed" as const,
              installedVersion: "1.5.8",
              executablePath: "/managed/agy",
              canRemove: true,
            })).pipe(Effect.forkDetach),
          ),
        ),
        state: SubscriptionRef.get(fallbackState),
        changes: SubscriptionRef.changes(fallbackState),
        cancel: () => Effect.void,
      };
      const started = yield* service.start({
        driver: "antigravity",
        env,
        verify: Effect.fail(
          new VendorCliInstallation.VendorCliInstallationError({
            driver: "antigravity",
            operation: "verify",
            detail: "No compatible CLI.",
          }),
        ),
        fallback,
      });
      const done = yield* finished("antigravity", started.operationId);
      assert.deepInclude(done, {
        phase: "succeeded",
        source: "managed",
        installedVersion: "1.5.8",
        executablePath: "/managed/agy",
        canRemove: true,
      });
      const supersededBy = Effect.fnUntraced(function* (
        operationId: string | null,
        change: (state: ProviderInstallState) => ProviderInstallState,
      ) {
        yield* finished("antigravity", operationId);
        const idle = yield* service.changes("antigravity").pipe(
          Stream.filter((state) => state.phase === "idle"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* SubscriptionRef.update(fallbackState, change);
        yield* Fiber.join(idle);
      });
      // A later managed remove supersedes the result, so Settings stops offering Remove.
      yield* supersededBy(started.operationId, (state) => ({
        ...state,
        operationId: null,
        phase: "idle" as const,
        canRemove: false,
      }));
      // The same holds for a script install next to an older managed runtime, whose remove and
      // update checks leave its operation id unchanged.
      yield* SubscriptionRef.update(fallbackState, (state) => ({
        ...state,
        canRemove: true,
        installedVersion: "1.5.7",
      }));
      const verify = Effect.succeed({ executablePath: "/usr/local/bin/agy", version: "1.6.0" });
      const local = yield* service.start({
        driver: "antigravity",
        env: { ...env, RUN: "local" },
        verify,
        fallback,
      });
      yield* supersededBy(local.operationId, (state) => ({
        ...state,
        canRemove: false,
        installedVersion: null,
      }));
      const checked = yield* service.start({
        driver: "antigravity",
        env: { ...env, RUN: "checked" },
        verify,
        fallback,
      });
      yield* supersededBy(checked.operationId, (state) => ({ ...state, version: "1.6.1" }));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("joins a running install and refuses one with another environment", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, home, service, env, finished } = yield* makeHarness(
        `[ -e "$T3_TEST_HOME/ran" ] && exit 0\ntouch "$T3_TEST_HOME/ran"\necho ready > "$T3_TEST_HOME/ready"\nread _ < "$T3_TEST_HOME/gate"\nmkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/claude" <<'EOF'\n${claudeCli}EOF\nchmod +x "$HOME/.local/bin/claude"\n`,
      );
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${home}/gate`, `${home}/ready`]));
      const first = yield* service.start({ driver: "claudeAgent", env });
      yield* fs.readFileString(`${home}/ready`);
      const joined = yield* service.start({ driver: "claudeAgent", env });
      assert.strictEqual(joined.operationId, first.operationId);
      // Without the vendor folder on PATH, the CLI the script installs stays out of reach.
      const other = { HOME: home, PATH: `${home}/empty` };
      const refused = yield* Effect.flip(service.start({ driver: "claudeAgent", env: other }));
      assert.strictEqual(
        refused.message,
        "Another Claude Code install is running on this computer. Try again when it finishes.",
      );
      yield* Effect.flip(service.cancel("codex", first.operationId!));
      const firstDone = yield* finished("claudeAgent", first.operationId).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* fs.writeFileString(`${home}/gate`, "go\n");
      assert.strictEqual((yield* Fiber.join(firstDone)).phase, "succeeded");
      // Afterwards it verifies on its own PATH; the first install's success never covers it.
      const later = yield* service.start({ driver: "claudeAgent", env: other });
      assert.strictEqual((yield* finished("claudeAgent", later.operationId)).phase, "failed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
