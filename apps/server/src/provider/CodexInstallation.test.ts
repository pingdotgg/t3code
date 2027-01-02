import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as ModelManifest from "./ModelManifest.ts";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";

const archive = Buffer.from(
  "H4sIAAAAAAAC/+3W0W6DIBQGYB/FcD0sKNSkD7J7aom6tmAQtzXL3n3QZM3qdWVt+n8XoCckJp78wLY3q8bu9Ge2HBbUUp7nYD4H8s9zrNdSsCxnWQLT6JULn8ye09K9h/u2/c0/jSM9xqGzo0+bf3Gdf15WQiD/Kdy61/CA+z8dlO9Wrv2387+c5Z9VZY38p7BY0+Gh8t/sVauLt9Ga9Pnnop7ln1e4/6fxRQ7qZCf/qt3YW0M2OX/JyfvljbCCy3XBSaiGH9VqH4tKuaZbC6qG4aDpTrmP3sQV2nh3Gmxvzqsud0vyjaABAAAAAAAAAAAAAAAk8gOq19rvACgAAA==",
  "base64",
);
const asset = {
  version: "0.156.1",
  target: "aarch64-apple-darwin",
  url: "https://github.com/openai/codex/releases/download/test/package.tar.gz",
  archiveBytes: archive.length,
};
const makeHarness = Effect.fn("test.makeCodexInstallation")(function* (
  input: {
    options?: Partial<CodexInstallation.CodexInstallationOptions>;
    /** Builds the layer the server runs, which ignores `options`. */
    production?: boolean;
    manifestCurrent?: Effect.Effect<ModelManifest.ModelManifestData>;
    body?: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>;
    baseDir?: string;
    local?: { version: string; appServerFails?: boolean; versionFails?: boolean };
    spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    environment?: NodeJS.ProcessEnv;
    /** Served by URL instead of the pinned package. */
    responses?: Readonly<Record<string, () => Response>>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir =
    input.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-install-test-" }));
  const localDirectory = `${baseDir}/local`;
  const localBinaryPath = `${localDirectory}/codex`;
  const probeLog = `${baseDir}/local-probes.txt`;
  // A restarted harness on the same baseDir keeps the existing binary, and with it its fingerprint.
  if (input.local && !(yield* fs.exists(localBinaryPath))) {
    yield* fs.makeDirectory(localDirectory, { recursive: true });
    yield* fs.writeFileString(
      localBinaryPath,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${probeLog}'\ncase "$1" in\n--version) ${input.local.versionFails ? "exit 1" : `printf '%s\\n' 'codex-cli ${input.local.version}'`};;\napp-server) exit ${input.local.appServerFails ? "1" : "0"};;\nesac\n`,
      { mode: 0o755 },
    );
  }
  let downloads = 0;
  const digest = yield* Digest.Digest;
  const sha256 = Hex.encode(yield* digest.digest(Digest.sha256, archive).pipe(Effect.orDie));
  const spawner = input.spawner ?? (yield* ChildProcessSpawner.ChildProcessSpawner);
  const build = input.production
    ? Layer.build(CodexInstallation.CodexInstallation.layer).pipe(
        Effect.map(Context.get(CodexInstallation.CodexInstallation)),
      )
    : CodexInstallation.makeCodexInstallation({
        baseDir,
        releaseAsset: { ...asset, sha256 },
        validate: () => Effect.void,
        ...input.options,
      });
  const installation = yield* build.pipe(
    Effect.provide(
      Layer.merge(ServerConfig.layerTest(process.cwd(), baseDir), ServerSettings.layerTest()),
    ),
    Effect.provideService(ModelManifest.ModelManifest, {
      current: input.manifestCurrent ?? Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshInBackground: Effect.void,
    }),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Architecture, "arm64"),
    Effect.provideService(HostProcess.Environment, {
      PATH: input.local ? localDirectory : "",
      ...input.environment,
    }),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          downloads++;
          const respond = input.responses?.[request.url];
          if (respond) return HttpClientResponse.fromWeb(request, respond());
          return Object.defineProperty(
            HttpClientResponse.fromWeb(request, new Response(null)),
            "stream",
            { value: input.body ?? Stream.succeed(archive) },
          );
        }),
      ),
    ),
  );
  return {
    installation,
    fs,
    baseDir,
    localBinaryPath,
    probeLog,
    downloads: () => downloads,
  };
});
const terminalState = (
  installation: Pick<CodexInstallation.CodexInstallation["Service"], "changes">,
) =>
  installation.changes.pipe(
    Stream.filter((state) => ["succeeded", "failed", "cancelled"].includes(state.phase)),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

it.effect.each(["0.156.0"])(
  "reuses installed Codex %s without downloading or taking ownership of it",
  (version) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ local: { version } });
      expect(yield* h.installation.start).toMatchObject({
        source: "local",
        phase: "succeeded",
        installedVersion: version,
        executablePath: h.localBinaryPath,
        canRemove: false,
      });
      expect(yield* h.installation.resolve()).toMatchObject({
        source: "local",
        executablePath: h.localBinaryPath,
        managedVersionDirectory: null,
        version,
      });
      yield* h.installation.acquire().pipe(Effect.scoped);
      expect(h.downloads()).toBe(0);
      expect(yield* h.fs.exists(h.installation.managedDirectory)).toBe(false);
      expect((yield* h.fs.readFileString(h.probeLog)).trim().split("\n")).toEqual([
        "--version",
        "app-server --help",
      ]);
      yield* h.installation.remove();
      expect(yield* h.fs.exists(h.localBinaryPath)).toBe(true);
      expect((yield* h.installation.state).source).toBe("local");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
it.effect("starts no Codex while managed setup is unused, then checks it once for its users", () =>
  Effect.gen(function* () {
    const local = { version: "0.156.0" };
    const h = yield* makeHarness({ local, production: true });
    const launches = h.fs.readFileString(h.probeLog).pipe(
      Effect.map((log) => log.trim().split("\n")),
      Effect.orElseSucceed(() => []),
    );
    expect(yield* launches, "Codex launches while managed setup is unused").toEqual([]);
    const passive = yield* h.installation.passiveChanges.pipe(Stream.runHead, Effect.forkChild);
    // A second home runs its whole check here, so one the listener had started would show.
    yield* makeHarness({ local });
    expect(yield* launches).toEqual([]);

    const [state, change, resolved, acquired] = yield* Effect.all(
      [
        h.installation.state,
        h.installation.changes.pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
        h.installation.resolve(),
        h.installation.acquire().pipe(Effect.scoped),
      ],
      { concurrency: "unbounded" },
    );
    expect(state).toMatchObject({
      source: "local",
      phase: "succeeded",
      installedVersion: local.version,
      executablePath: h.localBinaryPath,
    });
    // The first state a listener gets is the finished one, which refresh listeners skip.
    expect(change).toEqual(state);
    expect(Option.getOrThrow(yield* Fiber.join(passive))).toEqual(state);
    expect(resolved).toMatchObject({ source: "local", executablePath: h.localBinaryPath });
    expect(acquired).toEqual(resolved);
    expect(yield* launches).toEqual(["--version", "app-server --help"]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
it.effect("stops a Codex check that is still running when the server shuts down", () =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const server = yield* Scope.make();
    const h = yield* makeHarness({
      local: { version: "0.156.0" },
      options: { deferDiscovery: true },
      spawner: ChildProcessSpawner.make(() =>
        Effect.acquireRelease(Deferred.succeed(checking, undefined), () =>
          Deferred.succeed(stopped, undefined),
        ).pipe(Effect.andThen(Effect.never)),
      ),
    }).pipe(Scope.provide(server));
    const reader = yield* Effect.forkChild(h.installation.state);
    yield* Deferred.await(checking);
    yield* Scope.close(server, Exit.void);
    expect(yield* Deferred.isDone(stopped)).toBe(true);
    expect(Exit.hasInterrupts(yield* Fiber.await(reader))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
it.effect("probes an installed Codex without the server's AppImage runtime", () =>
  Effect.gen(function* () {
    const nodeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const probeEnvs: Array<ChildProcess.CommandOptions["env"]> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (command._tag === "StandardCommand") probeEnvs.push(command.options.env);
      return nodeSpawner.spawn(command);
    });
    const appDir = "/tmp/.mount_T3-CodXXXX";
    const h = yield* makeHarness({
      local: { version: "0.156.1" },
      spawner,
      environment: { APPIMAGE: "/home/ada/T3-Code.AppImage", APPDIR: appDir },
    });
    expect((yield* h.installation.resolve()).source).toBe("local");
    expect(probeEnvs).toHaveLength(2);
    // The spawn extends process.env, so only an explicit undefined keeps these out of the child.
    for (const env of probeEnvs) {
      expect(env).toHaveProperty("APPIMAGE", undefined);
      expect(env).toHaveProperty("APPDIR", undefined);
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
it.effect.each([
  { version: "0.155.9" },
  { version: "0.156.1", appServerFails: true },
  { version: "0.156.1", versionFails: true },
])("downloads the pinned release when the local CLI is unsupported or broken: %j", (local) =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ local });
    expect((yield* h.installation.state).installedVersion).toBeNull();
    yield* h.installation.start;
    const installed = yield* terminalState(h.installation);
    expect(installed.phase).toBe("succeeded");
    const executable = yield* h.installation.resolve();
    expect(executable.source).toBe("managed");
    expect(installed.executablePath).toBe(executable.executablePath);
    expect(h.downloads()).toBe(1);
    expect(yield* h.fs.exists(h.localBinaryPath)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("recognizes an installed Codex after a temporary local probe failure clears", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-probe-retry-" });
    const packageDirectory = `${baseDir}/npm/lib/node_modules/@openai/codex`;
    const payload = `${packageDirectory}/bin/codex.js`;
    const unavailable = `${baseDir}/unavailable`;
    yield* fs.makeDirectory(`${packageDirectory}/bin`, { recursive: true });
    yield* fs.makeDirectory(`${baseDir}/local`);
    yield* fs.writeFileString(
      `${packageDirectory}/package.json`,
      JSON.stringify({ name: "@openai/codex", version: "0.156.1" }),
    );
    yield* fs.writeFileString(unavailable, "");
    yield* fs.writeFileString(
      payload,
      `#!/bin/sh\n[ -f '${unavailable}' ] && exit 1\ncase "$1" in --version) printf 'codex-cli 0.156.1\\n';; esac\n`,
      { mode: 0o755 },
    );
    yield* fs.symlink(payload, `${baseDir}/local/codex`);
    const h = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
    expect((yield* h.installation.state).installedVersion).toBeNull();

    yield* fs.remove(unavailable);
    yield* TestClock.adjust("10 minutes");
    const recovered = yield* h.installation.resolve().pipe(Effect.option);
    expect(Option.getOrNull(recovered)).toMatchObject({
      source: "local",
      executablePath: h.localBinaryPath,
      version: "0.156.1",
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("re-probes an npm bin symlink after a restart only when its payload changed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-install-test-" });
    const packageDirectory = `${baseDir}/npm/lib/node_modules/@openai/codex`;
    const payload = `${packageDirectory}/bin/codex.js`;
    const install = Effect.fn("test.installPayload")(function* (version: string) {
      yield* fs.makeDirectory(`${packageDirectory}/bin`, { recursive: true });
      yield* fs.writeFileString(
        `${packageDirectory}/package.json`,
        JSON.stringify({ name: "@openai/codex", version }),
      );
      yield* fs.writeFileString(
        payload,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${baseDir}/local-probes.txt'\ncase "$1" in --version) printf 'codex-cli ${version}\\n';; esac\n`,
        { mode: 0o755 },
      );
    });
    yield* install("0.156.1");
    yield* fs.makeDirectory(`${baseDir}/local`);
    yield* fs.symlink(payload, `${baseDir}/local/codex`);
    const first = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
    expect((yield* first.installation.resolve()).source).toBe("local");
    const restarted = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
    expect((yield* restarted.installation.resolve()).source).toBe("local");
    expect((yield* fs.readFileString(first.probeLog)).trim().split("\n")).toHaveLength(2);
    yield* install("0.128.9");
    const upgraded = yield* makeHarness({ baseDir, local: { version: "0.156.1" } });
    expect((yield* upgraded.installation.state).installedVersion).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("rechecks compatibility after the local executable is replaced", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({
      local: { version: "0.156.0" },
      options: { deferDiscovery: true },
    });
    const listening = yield* Deferred.make<void>();
    const passive = yield* h.installation.passiveChanges.pipe(
      Stream.map((state) => state.installedVersion),
      Stream.changes,
      Stream.tap(() => Deferred.succeed(listening, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild,
    );
    expect((yield* h.installation.resolve()).source).toBe("local");
    yield* Deferred.await(listening);
    yield* h.fs.remove(h.localBinaryPath);
    yield* h.fs.writeFileString(h.localBinaryPath, "#!/bin/sh\nprintf 'codex-cli 0.128.9\\n'\n", {
      mode: 0o755,
    });
    yield* h.installation.start;
    expect((yield* terminalState(h.installation)).phase).toBe("succeeded");
    expect(yield* h.installation.resolve()).toMatchObject({
      source: "managed",
      version: "0.156.1",
    });
    // The server refreshes provider snapshots from this one subscription for as long as it runs.
    expect(yield* Fiber.join(passive)).toEqual(["0.156.0", "0.156.1"]);
    expect(h.downloads()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("rechecks a cached local executable when the shared manifest policy changes", () =>
  Effect.gen(function* () {
    let manifest = ModelManifest.BUNDLED_MODEL_MANIFEST;
    const h = yield* makeHarness({
      local: { version: "0.156.0" },
      manifestCurrent: Effect.sync(() => manifest),
    });
    expect((yield* h.installation.resolve()).source).toBe("local");
    manifest = {
      ...manifest,
      compatibility: [
        {
          driver: "codex",
          t3CodeRange: ">=0.0.42",
          ranges: [
            { range: ">=0.156.1", status: "supported" },
            { range: "<0.156.1", status: "broken" },
          ],
        },
      ],
    };
    yield* h.installation.start;
    expect((yield* terminalState(h.installation)).phase).toBe("succeeded");
    expect((yield* h.installation.resolve()).source).toBe("managed");
    expect(h.downloads()).toBe(1);
    expect((yield* h.fs.readFileString(h.probeLog)).trim().split("\n")).toEqual([
      "--version",
      "app-server --help",
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("preserves the invoked name of launcher symlinks", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ local: { version: "0.156.1" } });
    const launcher = `${h.baseDir}/volta-shim`;
    yield* h.fs.writeFileString(
      launcher,
      '#!/bin/sh\ncase "$0" in */codex) ;; *) exit 1;; esac\ncase "$1" in --version) printf "codex-cli 0.156.1\\n";; app-server) exit 0;; esac\n',
      { mode: 0o755 },
    );
    yield* h.fs.remove(h.localBinaryPath);
    yield* h.fs.symlink(launcher, h.localBinaryPath);
    expect(yield* h.installation.start).toMatchObject({ source: "local", phase: "succeeded" });
    expect((yield* h.installation.resolve()).executablePath).toBe(h.localBinaryPath);
    expect(h.downloads()).toBe(0);
    expect(yield* h.fs.exists(`${h.baseDir}/caches/codex-local-probe.json`)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "installs the complete verified package in tools/codex/version and survives a restart",
  () =>
    Effect.gen(function* () {
      const { installation, fs, baseDir } = yield* makeHarness();
      yield* installation.start;
      expect((yield* terminalState(installation)).phase).toBe("succeeded");
      const executable = yield* installation.resolve();
      expect(executable.executablePath).toBe(`${baseDir}/tools/codex/0.156.1/bin/codex`);
      expect(
        yield* fs.readFileString(`${executable.managedVersionDirectory}/bin/codex-code-mode-host`),
      ).toBe("host");
      expect(yield* fs.readFileString(`${executable.managedVersionDirectory}/codex-path/rg`)).toBe(
        "rg",
      );
      const restarted = yield* makeHarness({ baseDir });
      expect((yield* restarted.installation.resolve()).version).toBe("0.156.1");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

/** Restarts on a home whose managed install is `version` instead of the pinned release. */
const restartOnOlderInstall = Effect.fn("test.restartOnOlderInstall")(function* (
  version: string,
  options?: Partial<CodexInstallation.CodexInstallationOptions>,
  manifestCurrent?: Effect.Effect<ModelManifest.ModelManifestData>,
) {
  const { installation, fs, baseDir } = yield* makeHarness();
  yield* installation.start;
  yield* terminalState(installation);
  const executable = yield* installation.resolve();
  const directory = `${installation.managedDirectory}/${version}`;
  yield* fs.rename(executable.managedVersionDirectory!, directory);
  for (const name of ["codex-package.json", ".install-complete.json"]) {
    const file = `${directory}/${name}`;
    yield* fs.writeFileString(
      file,
      (yield* fs.readFileString(file)).replaceAll("0.156.1", version),
    );
  }
  yield* fs.writeFileString(
    `${installation.managedDirectory}/active.json`,
    JSON.stringify({ version }),
  );
  return yield* makeHarness({
    baseDir,
    ...(options ? { options } : {}),
    ...(manifestCurrent ? { manifestCurrent } : {}),
  });
});

it.effect("requires an update before running an older activated managed installation", () =>
  Effect.gen(function* () {
    const restarted = yield* restartOnOlderInstall("0.155.1");
    expect((yield* Effect.flip(restarted.installation.resolve())).detail).toContain(
      "outside the supported range",
    );
    yield* restarted.installation.start;
    expect((yield* terminalState(restarted.installation)).phase).toBe("succeeded");
    expect((yield* restarted.installation.resolve()).version).toBe("0.156.1");
    expect(restarted.downloads()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("updates an older supported managed installation to the pinned release on startup", () =>
  Effect.gen(function* () {
    const restarted = yield* restartOnOlderInstall("0.156.0", { deferDiscovery: true });
    // Only listens, so the update cannot depend on something using managed Codex.
    const updated = yield* terminalState({ changes: restarted.installation.passiveChanges });
    expect(updated.phase).toBe("succeeded");
    expect(updated.operationId).not.toBeNull();
    expect((yield* restarted.installation.resolve()).version).toBe("0.156.1");
    expect(restarted.downloads()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("starts a session and the startup update when the session arrives mid-check", () =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const restarted = yield* restartOnOlderInstall(
      "0.156.0",
      { deferDiscovery: true },
      // Discovery reads the manifest right before it starts the update.
      Deferred.succeed(checking, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(ModelManifest.BUNDLED_MODEL_MANIFEST),
      ),
    );
    yield* Deferred.await(checking);
    const session = yield* restarted.installation
      .acquire()
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    expect((yield* Fiber.join(session)).source).toBe("managed");
    expect(yield* terminalState(restarted.installation)).toMatchObject({
      phase: "succeeded",
      installedVersion: "0.156.1",
    });
    expect(restarted.downloads()).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("rejects corrupted downloads without publishing a runtime", () =>
  Effect.gen(function* () {
    const { installation, fs } = yield* makeHarness({
      options: { releaseAsset: { ...asset, sha256: "0".repeat(64) } },
    });
    yield* installation.start;
    const state = yield* terminalState(installation);
    expect(state).toMatchObject({ phase: "failed", canRemove: false });
    expect(state.message).toContain("SHA-256");
    expect(yield* fs.exists(`${installation.managedDirectory}/active.json`)).toBe(false);
    expect(yield* fs.exists(`${installation.managedDirectory}/0.156.1`)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("cancels an in-flight download and cleans the staging directory", () =>
  Effect.gen(function* () {
    const downloading = yield* Deferred.make<void>();
    const body = Stream.fromEffect(
      Deferred.succeed(downloading, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const { installation, fs } = yield* makeHarness({ body });
    const started = yield* installation.start;
    yield* Deferred.await(downloading);
    expect(yield* installation.cancel(started.operationId!)).toMatchObject({
      phase: "cancelled",
      canRemove: false,
    });
    expect(
      (yield* fs.readDirectory(installation.managedDirectory)).filter((name) =>
        name.startsWith(".install-"),
      ),
    ).toEqual([]);
    expect(yield* fs.exists(`${installation.managedDirectory}/active.json`)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("protects active process leases and removes the runtime after release", () =>
  Effect.gen(function* () {
    const { installation, fs } = yield* makeHarness();
    yield* installation.start;
    yield* terminalState(installation);
    const leaseScope = yield* Scope.make();
    yield* installation.acquire().pipe(Effect.provideService(Scope.Scope, leaseScope));
    expect((yield* Effect.flip(installation.remove())).detail).toContain("Stop Codex sessions");
    yield* Scope.close(leaseScope, Exit.void);
    yield* installation.remove();
    expect(yield* fs.exists(installation.managedDirectory)).toBe(false);
    expect((yield* installation.state).installedVersion).toBeNull();
    expect((yield* installation.state).executablePath).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const upstreamVersion = "0.163.0";
const upstreamArchive = Buffer.from(
  "H4sIAAAAAAACA+3WzY7CIBQF4D5Kw1oqtNQmPoh7rKStP9BQdMaYefcBE43T9RQ1nm8B7Q1Jk94cYN3peW026juZDvOqsrzO3nj2yofnUK9KwZKUJREcByet/2TymabuPby29S3/NIz0EIbWDC5u/sXf/PO8EAL5j+G/ew1vuP/TXrp2bpunnf/5KP+syCvkP4bJmg5vlf96JxuVbQej4+efi2qUf17g/h/Hhezl2RzdStmhM5osUz5Lyen+RljGF0XGiK/6H9UoF4pS2rpdCCr7fq/oRtqvTocVSjt77k2nr6vud0vyg6ABAAAAAAAAAAAAAABE8gvVbjvaACgAAA==",
  "base64",
);
const upstreamChecksum = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  return Hex.encode(yield* digest.digest(Digest.sha256, upstreamArchive).pipe(Effect.orDie));
});
/** A manifest that withdraws the upstream release and still supports the pinned one. */
const upstreamWithdrawn: ModelManifest.ModelManifestData = {
  ...ModelManifest.BUNDLED_MODEL_MANIFEST,
  compatibility: [
    {
      driver: "codex",
      t3CodeRange: ">=0.0.42",
      ranges: [
        { range: ">=0.160.0", status: "unsupported" },
        { range: ">=0.156.0 <0.160.0", status: "supported" },
      ],
    },
  ],
};
const upstreamReleaseUrl = `https://github.com/openai/codex/releases/download/rust-v${upstreamVersion}`;
const upstreamResponses = (checksum: string) => ({
  "https://registry.npmjs.org/@openai/codex/latest": () =>
    Response.json({ version: upstreamVersion }),
  [`${upstreamReleaseUrl}/codex-package_SHA256SUMS`]: () =>
    new Response(
      `${"0".repeat(64)}  codex-package-x86_64-apple-darwin.tar.gz\n${checksum}  codex-package-aarch64-apple-darwin.tar.gz\n`,
    ),
  [`${upstreamReleaseUrl}/codex-package-aarch64-apple-darwin.tar.gz`]: () =>
    new Response(upstreamArchive),
});

it.effect("updates a managed install to OpenAI's newest release and never downgrades it", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ responses: upstreamResponses(yield* upstreamChecksum) });
    yield* h.installation.checkForUpdate;
    // A fresh install still gets the pinned release.
    expect((yield* h.installation.state).version).toBe("0.156.1");
    yield* h.installation.start;
    expect(yield* terminalState(h.installation)).toMatchObject({
      phase: "succeeded",
      installedVersion: "0.156.1",
      version: upstreamVersion,
    });

    const sessionScope = yield* Scope.make();
    const previous = yield* h.installation.acquire().pipe(Scope.provide(sessionScope));
    yield* h.installation.start;
    expect(yield* terminalState(h.installation)).toMatchObject({
      phase: "succeeded",
      installedVersion: upstreamVersion,
      version: upstreamVersion,
    });
    expect((yield* h.installation.resolve()).version).toBe(upstreamVersion);
    // The running session keeps its release until the next start prunes it.
    expect(yield* h.fs.exists(previous.managedVersionDirectory!)).toBe(true);
    yield* Scope.close(sessionScope, Exit.void);

    // Without upstream information the older pin is not offered as a reinstall.
    const restarted = yield* makeHarness({ baseDir: h.baseDir });
    expect(yield* h.fs.exists(previous.managedVersionDirectory!)).toBe(false);
    expect(yield* restarted.installation.state).toMatchObject({
      installedVersion: upstreamVersion,
      version: upstreamVersion,
    });
    yield* restarted.installation.start;
    expect(yield* terminalState(restarted.installation)).toMatchObject({
      phase: "succeeded",
      installedVersion: upstreamVersion,
    });
    expect(restarted.downloads()).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("keeps the managed install when an update fails its published checksum", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ responses: upstreamResponses("f".repeat(64)) });
    yield* h.installation.start;
    yield* terminalState(h.installation);
    yield* h.installation.checkForUpdate;
    yield* h.installation.start;
    expect(yield* terminalState(h.installation)).toMatchObject({
      phase: "failed",
      installedVersion: "0.156.1",
      canRemove: true,
      message: expect.stringContaining("SHA-256"),
    });
    expect((yield* h.installation.resolve()).version).toBe("0.156.1");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not install a cached update the manifest has since withdrawn", () =>
  Effect.gen(function* () {
    let manifest = ModelManifest.BUNDLED_MODEL_MANIFEST;
    const h = yield* makeHarness({
      responses: upstreamResponses(yield* upstreamChecksum),
      manifestCurrent: Effect.sync(() => manifest),
    });
    yield* h.installation.start;
    yield* terminalState(h.installation);
    yield* h.installation.checkForUpdate;
    expect((yield* h.installation.state).version).toBe(upstreamVersion);
    manifest = upstreamWithdrawn;
    const downloads = h.downloads();
    yield* h.installation.start;
    expect(yield* terminalState(h.installation)).toMatchObject({
      phase: "succeeded",
      installedVersion: "0.156.1",
      version: "0.156.1",
    });
    expect(h.downloads()).toBe(downloads);
    expect((yield* h.installation.resolve()).version).toBe("0.156.1");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("returns a managed install the manifest withdraws to the pinned release", () =>
  Effect.gen(function* () {
    let manifest = ModelManifest.BUNDLED_MODEL_MANIFEST;
    const h = yield* makeHarness({
      responses: upstreamResponses(yield* upstreamChecksum),
      manifestCurrent: Effect.sync(() => manifest),
    });
    yield* h.installation.checkForUpdate;
    yield* h.installation.start;
    yield* terminalState(h.installation);
    yield* h.installation.start;
    expect(yield* terminalState(h.installation)).toMatchObject({
      installedVersion: upstreamVersion,
    });

    manifest = upstreamWithdrawn;
    yield* h.installation.checkForUpdate;
    expect(yield* h.installation.state).toMatchObject({
      installedVersion: upstreamVersion,
      version: "0.156.1",
    });
    yield* h.installation.start;
    expect(yield* terminalState(h.installation)).toMatchObject({
      phase: "succeeded",
      installedVersion: "0.156.1",
      version: "0.156.1",
    });
    expect((yield* h.installation.resolve()).version).toBe("0.156.1");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
