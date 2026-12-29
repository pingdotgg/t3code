import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { ServerUpdateRefusal } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { UptimeHistory } from "./alwaysOn.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";

interface HarnessOptions {
  readonly mode?: "web" | "desktop";
  readonly managed?: boolean;
  readonly launcherProtocol?: 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
  /** What the staged release's preflight refuses with; null when it is ready. */
  readonly blocked?: (command: string) => {
    readonly version: string;
    readonly reason: string;
    readonly untilRestart?: boolean;
  } | null;
  readonly preflightDuration?: Duration.Input;
  readonly preflightStarted?: Deferred.Deferred<void>;
  readonly beforeDownload?: Effect.Effect<void>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly requestUpdate?: ServiceLauncherClient.ServiceLauncherClient["Service"]["requestUpdate"];
  readonly desktopAppUpdate?: DesktopAppUpdate.DesktopAppUpdate["Service"];
  readonly policy?: ManagedPolicyDocument;
}

// Three full days before the test clock's start, so background staging runs.
const alwaysOnHistory = new TextEncoder().encode(
  Schema.encodeSync(Schema.fromJsonString(UptimeHistory))({
    since: -864,
    slots: Array.from({ length: 864 }, (_, index) => index - 864),
  }),
);

const archiveBytes = new TextEncoder().encode("not really a tarball");
const releaseHttpClient = (
  order: string[],
  urls: string[],
  beforeDownload?: Effect.Effect<void>,
  versions = ["1.1.0"],
) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      urls.push(request.url);
      if (request.url.endsWith("/SHA256SUMS")) {
        const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", archiveBytes));
        const hex = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            versions.map((version) => `${hex}  t3-${version}-linux-x64.tar.gz\n`).join(""),
          ),
        );
      }
      if (beforeDownload) yield* beforeDownload;
      order.push("download");
      return HttpClientResponse.fromWeb(request, new Response(archiveBytes));
    }),
  );

const makeHarness = Effect.fn("test.make_self_update_harness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-self-update-test-" });
  const order: string[] = [];
  const urls: string[] = [];
  const preflightProtocols: Array<string | undefined> = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        if (input.command === "busctl") {
          // No user bus: the unit directory falls back to XDG_CONFIG_HOME or ~/.config.
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(1),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }
        if (input.command === "tar") {
          order.push("extract");
          const stagingDir = input.args[input.args.indexOf("-C") + 1];
          if (stagingDir === undefined) return yield* Effect.die("missing tar target");
          yield* fs.writeFileString(path.join(stagingDir, "t3"), "#!/bin/sh\n").pipe(Effect.orDie);
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }
        if (options.preflightStarted) yield* Deferred.succeed(options.preflightStarted, undefined);
        if (options.preflightDuration !== undefined) {
          // Like the real runner, fail once the caller's timeout elapses.
          const timeout = Duration.fromInputUnsafe(input.timeout ?? "60 seconds");
          const finished = yield* Effect.sleep(options.preflightDuration).pipe(
            Effect.timeoutOption(timeout),
          );
          if (finished._tag === "None") {
            return yield* new ProcessRunner.ProcessTimeoutError({
              command: input.command,
              argumentCount: input.args.length,
              timeoutMs: Duration.toMillis(timeout),
            });
          }
        }
        order.push("preflight");
        // Like a release, report back the launcher protocol the server named.
        const named = input.args[input.args.indexOf("--launcher-protocol") + 1];
        preflightProtocols.push(named);
        const blocked = options.blocked?.(input.command) ?? null;
        const result =
          blocked !== null
            ? { status: "blocked", ...blocked }
            : { status: "ready", version: "1.1.0", launcherProtocol: Number(named) };
        return {
          stdout: JSON.stringify(result),
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  const managed = options.managed ?? true;
  const launcher = ServiceLauncherClient.ServiceLauncherClient.of({
    managed,
    protocol: managed ? (options.launcherProtocol ?? SERVICE_LAUNCHER_PROTOCOL) : undefined,
    requestUpdate:
      options.requestUpdate ??
      (() =>
        Effect.sync(() => {
          order.push("accept");
          return "launcher-id";
        })),
    prepareTrial: () => Effect.undefined,
  });
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  const secrets = yield* ServerSecretStore.make.pipe(
    Effect.provideService(ServerConfig.ServerConfig, config),
    Effect.provide(NodeCrypto.layer),
  );
  yield* secrets.set("environment-uptime", alwaysOnHistory);
  const refusedUpdates = yield* SubscriptionRef.make<ReadonlyArray<ServerUpdateRefusal>>([]);
  const selfUpdate = yield* ServerSelfUpdate.make().pipe(
    Effect.provideService(ServerSelfUpdate.RefusedUpdates, refusedUpdates),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(ServiceLauncherClient.ServiceLauncherClient, launcher),
    Effect.provideService(
      DesktopAppUpdate.DesktopAppUpdate,
      options.desktopAppUpdate ?? {
        available: false,
        run: () => Effect.die("unexpected desktop app update run"),
      },
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      options.httpClient ?? releaseHttpClient(order, urls, options.beforeDownload),
    ),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provide(
      Layer.merge(
        ServerConfig.layer({ ...config, mode: options.mode ?? "web" }),
        ManagedPolicy.layerTest(options.policy),
      ),
    ),
  );
  return { selfUpdate, refusedUpdates, order, urls, baseDir, preflightProtocols };
});

it.layer(NodeServices.layer)("server self update", (it) => {
  it.effect("never elevates while staging an update for the packaged Arch service", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { selfUpdate, order, urls } = yield* makeHarness({ managed: false }).pipe(
        Effect.provideService(HostProcess.ExecutablePath, "/opt/akcode-cli/t3"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (name, encoding) =>
            name === "/proc/self/cgroup"
              ? Effect.succeed("0::/user.slice/app.slice/akcode.service\n")
              : fs.readFileString(name, encoding),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("Unexpected process spawn")),
        ),
      );
      const result = yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true });
      expect(result.method).toBe("boot-service");
      expect(order).toEqual(["download", "extract", "preflight"]);
      expect(urls).toEqual([
        "https://github.com/akshaynexus/akcode/releases/download/personal-1.1.0/SHA256SUMS",
        "https://github.com/akshaynexus/akcode/releases/download/personal-1.1.0/t3-1.1.0-linux-x64.tar.gz",
      ]);
    }),
  );
  it.effect.each([{ asset: "checksums", status: 504 }])(
    "reports an HTTP $status downloading $asset and allows retry",
    ({ asset, status }) =>
      Effect.gen(function* () {
        let failDownload = true;
        const downloadFailed = yield* Deferred.make<void>();
        const { selfUpdate, order, baseDir } = yield* makeHarness({
          httpClient: releaseHttpClient([], []).pipe(
            HttpClient.transform((response, request) => {
              if (!failDownload || request.url.endsWith("/SHA256SUMS") !== (asset === "checksums"))
                return response;
              Deferred.doneUnsafe(downloadFailed, Effect.void);
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  HttpClientRequest.get("https://user:password@cdn.example/private?token=secret"),
                  new Response("private response body", { status }),
                ),
              );
            }),
          ),
        });
        const failing = yield* selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(downloadFailed);
        // A 5xx is retried after 2, 4, then 8 seconds before the update gives up.
        yield* TestClock.adjust("14 seconds");
        const error = yield* Fiber.join(failing);
        expect(error.reason).toBe(
          `Could not prepare t3@1.1.0 while downloading the t3 release ${asset} (HTTP ${status} from cdn.example).`,
        );
        expect(order).toEqual([]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        expect(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions"))).toEqual([]);
        failDownload = false;
        expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
        expect(order).toEqual(["extract", "preflight", "accept"]);
      }),
  );

  // regression: #34502 a remote update never replaces the launcher, so it can be older than the server
  it.effect("names its launcher's protocol to the staged preflight, not its own", () =>
    Effect.gen(function* () {
      const { selfUpdate, preflightProtocols, baseDir } = yield* makeHarness({
        launcherProtocol: 3,
      });
      yield* TestClock.setTime(5_000);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(preflightProtocols).toEqual(["3"]);
      // That launcher holds no lock between its servers; SSH launches wait on this marker instead.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(
        JSON.parse(
          yield* fs.readFileString(path.join(baseDir, "runtime", "desktop-update-in-progress")),
        ),
      ).toEqual({ startedAt: 5_000, expiresAt: 65_000 });
    }),
  );

  it.effect("refuses every update when the managed policy turns updates off", () =>
    Effect.gen(function* () {
      const policy: ManagedPolicyDocument = {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { updates: { mode: "off" } },
      };
      const service = yield* makeHarness({ policy });
      const desktop = yield* makeHarness({
        mode: "desktop",
        policy,
        desktopAppUpdate: {
          available: true,
          run: () => Effect.die("unexpected desktop app update run"),
          commit: () => Effect.never,
        },
      });
      for (const harness of [service, desktop]) {
        expect(
          (yield* harness.selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
        ).toBe("Example Corp manages T3 Code updates.");
      }
      yield* TestClock.adjust("1 hour");
      expect([...service.urls, ...desktop.urls]).toEqual([]);
      expect([...service.order, ...desktop.order]).toEqual([]);
    }),
  );

  it.effect("lets a user start an update, but only to stable without nightly", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, urls } = yield* makeHarness({
        policy: {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            updates: {
              mode: "auto",
              allowNightly: false,
              feedUrl: "https://updates.example.com/t3code/",
            },
          },
        },
      });
      expect(
        (yield* selfUpdate.update({ targetVersion: "1.2.0-nightly.20261028.1" }).pipe(Effect.flip))
          .reason,
      ).toBe("Example Corp manages T3 Code updates. Only stable releases can be installed.");
      expect(order).toEqual([]);
      // The mirror lists only 1.1.0's archive.
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "Example Corp's update mirror has no t3@1.2.0 for this machine.",
      );
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      // The release comes from the policy's mirror, not GitHub.
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls)
        expect(url).toMatch(/^https:\/\/updates\.example\.com\/t3code\/personal-1\.[12]\.0\//);
    }),
  );

  it.effect("delegates desktop-managed updates to the desktop app when available", () =>
    Effect.gen(function* () {
      const stages: string[] = [];
      const { selfUpdate, order } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: {
          available: true,
          run: (reportProgress, target) => {
            expect(target).toEqual({ targetVersion: "1.1.0" });
            return reportProgress("downloading").pipe(
              Effect.andThen(reportProgress("installing")),
              Effect.as({ targetVersion: "1.2.0", method: "desktop-app" as const }),
            );
          },
          commit: () => Effect.never,
        },
      });
      const result = yield* selfUpdate.update({ targetVersion: "1.1.0" }, (stage) =>
        Effect.sync(() => void stages.push(stage)),
      );
      expect(result).toEqual({ targetVersion: "1.2.0", method: "desktop-app" });
      expect(stages).toEqual(["downloading", "installing"]);
      expect(order).toEqual([]);
    }),
  );

  it.effect("allows only one update at a time", () =>
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<string>();
      const { selfUpdate } = yield* makeHarness({
        requestUpdate: () =>
          Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(accepted))),
      });
      const first = yield* Effect.forkChild(selfUpdate.update({ targetVersion: "1.1.0" }), {
        startImmediately: true,
      });
      yield* Deferred.await(requested);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.1" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
      yield* Deferred.succeed(accepted, "launcher-id");
      expect((yield* Fiber.join(first)).updateId).toBe("launcher-id");
    }),
  );

  it.effect("stages the runtime without asking the launcher to restart", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness();
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true })).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
      });
      expect(order).toEqual(["download", "extract", "preflight"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(order).toEqual(["download", "extract", "preflight", "preflight", "accept"]);
    }),
  );

  it.effect(
    "an update during a background mirror download shares the archive and restarts once",
    () =>
      Effect.gen(function* () {
        const downloading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const transfers: string[] = [];
        const { selfUpdate, order } = yield* makeHarness({
          policy: {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates: { mode: "auto", feedUrl: "https://updates.example.com/" } },
          },
          httpClient: releaseHttpClient(
            transfers,
            [],
            Deferred.succeed(downloading, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ).pipe(
            HttpClient.transform((response, request) =>
              request.url.startsWith("https://updates.example.com/latest")
                ? Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response("version: 1.1.0")),
                  )
                : response,
            ),
          ),
        });
        yield* TestClock.adjust("1 minute");
        yield* Deferred.await(downloading);
        expect(order).toEqual([]);
        const install = yield* Effect.forkChild(selfUpdate.update({ targetVersion: "1.1.0" }), {
          startImmediately: true,
        });
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(install)).updateId).toBe("launcher-id");
        expect(transfers).toEqual(["download"]);
        expect(order).toEqual(["extract", "preflight", "preflight", "accept"]);
      }),
  );

  const stagingFrom = (latest: () => string) => ({
    policy: {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: { updates: { mode: "auto", feedUrl: "https://updates.example.com/" } },
    } as const,
    httpClient: releaseHttpClient([], [], undefined, ["1.1.0", "1.2.0"]).pipe(
      HttpClient.transform((response, request) =>
        request.url.startsWith("https://updates.example.com/latest")
          ? Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(`version: ${latest()}`)),
            )
          : response,
      ),
    ),
  });

  it.effect("reports every release staging refuses until a restart, and downloads each once", () =>
    Effect.gen(function* () {
      let latest = "1.1.0";
      const { refusedUpdates, order } = yield* makeHarness({
        ...stagingFrom(() => latest),
        blocked: () => ({ version: latest, reason: "old launcher", untilRestart: true }),
      });
      const refusedCount = (count: number) =>
        SubscriptionRef.changes(refusedUpdates).pipe(
          Stream.filter((refusals) => refusals.length === count),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      yield* TestClock.adjust("1 minute");
      yield* refusedCount(1);
      yield* TestClock.adjust("1 hour");
      latest = "1.2.0";
      yield* TestClock.adjust("1 hour");
      expect(yield* refusedCount(2)).toEqual([
        { targetVersion: "1.1.0", reason: "old launcher" },
        { targetVersion: "1.2.0", reason: "old launcher" },
      ]);
      expect(order).toEqual(["extract", "preflight", "extract", "preflight"]);
    }),
  );

  // regression: #66309 the releases an old launcher refused were published without `untilRestart`
  it.effect("asks its own preflight whether an unmarked refusal lasts", () =>
    Effect.gen(function* () {
      const { refusedUpdates } = yield* makeHarness({
        ...stagingFrom(() => "1.1.0"),
        blocked: (command) =>
          command.includes(`/versions/${packageJson.version}/`)
            ? { version: packageJson.version, reason: "own reason", untilRestart: true }
            : { version: "1.1.0", reason: "old launcher" },
      });
      yield* TestClock.adjust("1 minute");
      const refusals = yield* SubscriptionRef.changes(refusedUpdates).pipe(
        Stream.filter((refusals) => refusals.length > 0),
        Stream.runHead,
      );
      expect(Option.getOrThrow(refusals)).toEqual([
        { targetVersion: "1.1.0", reason: "old launcher" },
      ]);
    }),
  );

  it.effect("still installs a release that staging could not check", () =>
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      let readable = false;
      const { selfUpdate, refusedUpdates } = yield* makeHarness({
        ...stagingFrom(() => "1.1.0"),
        blocked: () => {
          if (readable) return null;
          readable = true;
          Deferred.doneUnsafe(checked, Effect.void);
          return { version: "1.1.0", reason: "Could not read this database", untilRestart: false };
        },
      });
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(checked);
      // Waits for staging to finish: both hold the runtime's install lock.
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(yield* SubscriptionRef.get(refusedUpdates)).toEqual([]);
    }),
  );

  it.effect("keeps preparing after the progress stream closes", () =>
    Effect.gen(function* () {
      const releaseDownload = yield* Deferred.make<void>();
      const sawDownloading = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<void>();
      const markerPublished = yield* Deferred.make<void>();
      const fs = yield* FileSystem.FileSystem;
      const { selfUpdate, order } = yield* makeHarness({
        beforeDownload: Deferred.await(releaseDownload),
        requestUpdate: () =>
          Effect.sync(() => {
            order.push("accept");
          }).pipe(Effect.andThen(Deferred.succeed(accepted, undefined)), Effect.as("launcher-id")),
      }).pipe(
        // The detached update writes this marker after the handoff; cleanup must not race it.
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            fs
              .rename(from, to)
              .pipe(
                Effect.tap(() =>
                  to.endsWith(DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE)
                    ? Deferred.succeed(markerPublished, undefined)
                    : Effect.void,
                ),
              ),
        }),
      );

      const consumed = yield* ServerSelfUpdate.updateProgressStream(selfUpdate, {
        targetVersion: "1.1.0",
      }).pipe(
        Stream.tap((event) =>
          event.type === "progress" && event.stage === "downloading"
            ? Deferred.succeed(sawDownloading, undefined)
            : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkChild,
      );

      yield* Deferred.await(sawDownloading);
      yield* Fiber.interrupt(consumed);
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );

      yield* Deferred.succeed(releaseDownload, undefined);
      yield* Deferred.await(accepted);
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
      yield* Deferred.await(markerPublished);
    }),
  );
});

it.layer(NodeServices.layer)("pruning runtimes on start", (it) => {
  const staleVersion = "0.0.1";
  const otherProcesses = ProcessRunner.ProcessRunner.of({
    run: () =>
      Effect.succeed({
        stdout: "p42\nftxt\nn/bin/sh\n",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(0),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      }),
  });

  const pruneOnStart = Effect.fn("test.prune_on_start")(function* (input: {
    readonly executable: "own runtime" | "elsewhere";
    readonly managed?: boolean;
    readonly symlinkedHome?: boolean;
    readonly servicePlistStarts?: string;
    readonly servicePlistThroughLink?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-on-start-" });
    const realHome = path.join(tempDir, "home");
    const baseDir = input.symlinkedHome ? path.join(tempDir, "linked-home") : realHome;
    const versionsDir = path.join(baseDir, "runtime", "versions");
    yield* TestClock.setTime(24 * 60 * 60 * 1000);
    for (const version of [
      staleVersion,
      packageJson.version,
      ...(input.managed ? ["1.0.0", "1.1.0"] : []),
    ]) {
      const directory = path.join(realHome, "runtime", "versions", version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "t3"), "");
      const sentinel = path.join(directory, ".install-complete");
      yield* fs.writeFileString(sentinel, `${version}\n`);
      yield* fs.utimes(sentinel, 0, 0);
    }
    if (input.symlinkedHome) yield* fs.symlink(realHome, baseDir);
    const userHome = path.join(tempDir, "user");
    if (input.servicePlistStarts !== undefined) {
      const agentsDir = path.join(userHome, "Library", "LaunchAgents");
      yield* fs.makeDirectory(agentsDir, { recursive: true });
      const programHome = input.servicePlistThroughLink
        ? path.join(tempDir, "alias-home")
        : baseDir;
      if (input.servicePlistThroughLink) yield* fs.symlink(realHome, programHome);
      const program = path.join(programHome, "runtime", "versions", input.servicePlistStarts, "t3");
      yield* fs.writeFileString(
        path.join(agentsDir, "com.t3tools.t3code.service.plist"),
        `<plist><dict>\n<key>ProgramArguments</key>\n<array>\n<string>${program}</string>\n<string>__service-launcher</string>\n</array>\n</dict></plist>\n`,
      );
    }
    // Like `process.execPath`, the running runtime is reported by its real path.
    const executablePath =
      input.executable === "own runtime"
        ? yield* fs.realPath(path.join(versionsDir, packageJson.version, "t3"))
        : "/usr/local/bin/node";
    const removed = yield* ServerSelfUpdate.pruneRuntimes({
      baseDir,
      managed: input.managed ?? false,
    }).pipe(
      Effect.provideService(HostProcess.ExecutablePath, executablePath),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.HomeDirectory, userHome),
      Effect.provideService(ProcessRunner.ProcessRunner, otherProcesses),
    );
    return { removed, remaining: (yield* fs.readDirectory(versionsDir)).toSorted() };
  });

  // The SSH launcher runs `t3 serve` straight from the pinned runtime, with no boot service.
  it.effect("prunes for a server started from its home's pinned runtime", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "own runtime" });
      expect(removed).toEqual([staleVersion]);
      expect(remaining).toEqual([packageJson.version]);
    }),
  );

  it.effect("prunes for a boot-service server wherever it runs from", () =>
    Effect.gen(function* () {
      const { remaining } = yield* pruneOnStart({ executable: "elsewhere", managed: true });
      expect(remaining).toEqual([packageJson.version, "1.1.0"].toSorted());
    }),
  );

  // In-place updates move the active version but leave the launch agent on the launcher's runtime.
  it.effect.each([{ name: "", throughLink: false }])(
    "keeps the runtime a stopped service's launch agent starts$name",
    ({ throughLink }) =>
      Effect.gen(function* () {
        const { removed, remaining } = yield* pruneOnStart({
          executable: "own runtime",
          servicePlistStarts: staleVersion,
          servicePlistThroughLink: throughLink,
        });
        expect(removed).toEqual([]);
        expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
      }),
  );

  it.effect("leaves runtimes alone for an unmanaged server started elsewhere", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "elsewhere" });
      expect(removed).toEqual([]);
      expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
    }),
  );
});

it("a host crosses tracks only to a release that knows its whole database", () => {
  const cross = (
    serverVersion: string,
    targetVersion: string,
    targetDatabaseMigration: number | undefined,
    databaseMigration = 72,
  ) =>
    ServerSelfUpdate.trackSwitchBlockReason({
      serverVersion,
      targetVersion,
      targetDatabaseMigration,
      databaseMigration: () => databaseMigration,
    });
  const nightly = "0.1.4-nightly.20261027.3796";

  expect(cross(nightly, "0.1.4", 72)).toBeNull();
  // Another client moved this host to a newer Nightly after the switch was planned.
  expect(cross(nightly, "0.1.4", 72, 73)).toContain("does not support yet");
  expect(cross(nightly, "0.1.4", undefined)).toContain("Cannot confirm");
  // A Stable tag can carry a migration the latest Nightly lacks.
  expect(cross("0.1.4", nightly, 72, 73)).toContain("does not support yet");
  expect(cross("0.1.3", "0.1.4", undefined)).toBeNull();
  // A database that exists but cannot be read proves nothing.
  expect(
    ServerSelfUpdate.trackSwitchBlockReason({
      serverVersion: nightly,
      targetVersion: "0.1.4",
      targetDatabaseMigration: 72,
      databaseMigration: () => undefined,
    }),
  ).toContain("Cannot confirm");
});
