import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerSelfUpdateError, type ManagedPolicyDocument } from "@l3tools/contracts";
import * as HostProcess from "@l3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";

interface HarnessOptions {
  readonly mode?: "web" | "desktop";
  readonly managed?: boolean;
  readonly launcherProtocol?: 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly preflight?: "ready" | "blocked";
  readonly preflightDuration?: Duration.Input;
  readonly preflightStarted?: Deferred.Deferred<void>;
  readonly beforeDownload?: Effect.Effect<void>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly requestUpdate?: ServiceLauncherClient.ServiceLauncherClient["Service"]["requestUpdate"];
  readonly policy?: ManagedPolicyDocument;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly desktopAppUpdate?: DesktopAppUpdate.DesktopAppUpdate["Service"];
  readonly env?: Record<string, string>;
}

const unavailableDesktopAppUpdate = DesktopAppUpdate.DesktopAppUpdate.of({
  available: false,
  run: () => Effect.die("unexpected desktop app update"),
  commit: () => Effect.die("unexpected desktop app commit"),
});

const archiveBytes = new TextEncoder().encode("not really a tarball");
const releaseIndex = [
  { tag_name: "v1.3.0", draft: true },
  { tag_name: "v1.2.0", prerelease: true },
  { tag_name: "v1.1.0" },
  { tag_name: "v0.9.0" },
];
const releaseHttpClient = (
  order: string[],
  urls: string[],
  beforeDownload?: Effect.Effect<void>,
  checksum?: string,
) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      urls.push(request.url);
      if (new URL(request.url).host === "api.github.com") {
        return HttpClientResponse.fromWeb(request, Response.json(releaseIndex));
      }
      if (request.url.endsWith("/SHA256SUMS")) {
        const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", archiveBytes));
        const hex =
          checksum ??
          Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
        return HttpClientResponse.fromWeb(
          request,
          new Response(`${hex}  l3-1.1.0-linux-x64.tar.gz\n`),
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
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-self-update-test-" });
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
          const listing = input.args[0] === "-tf" || input.args[0] === "-tvf";
          if (!listing) {
            order.push("extract");
            const stagingDir = input.args[input.args.indexOf("-C") + 1];
            if (stagingDir === undefined) return yield* Effect.die("missing tar target");
            const entry = path.join(stagingDir, "l3");
            yield* fs.writeFileString(entry, "#!/bin/sh\n").pipe(Effect.orDie);
            yield* fs.chmod(entry, 0o755).pipe(Effect.orDie);
          }
          return {
            stdout: !listing
              ? ""
              : input.args[0] === "-tf"
                ? "l3-1.1.0-linux-x64/\nl3-1.1.0-linux-x64/l3\n"
                : "drwxr-xr-x  0 l3 l3  0 Jan  1 00:00 l3-1.1.0-linux-x64/\n-rwxr-xr-x  0 l3 l3  9 Jan  1 00:00 l3-1.1.0-linux-x64/l3\n",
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
        const result =
          options.preflight === "blocked"
            ? { status: "blocked", version: "1.1.0", reason: "local update required" }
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
  const selfUpdate = yield* ServerSelfUpdate.make().pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(ServiceLauncherClient.ServiceLauncherClient, launcher),
    Effect.provideService(
      HttpClient.HttpClient,
      options.httpClient ?? releaseHttpClient(order, urls, options.beforeDownload),
    ),
    Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
    Effect.provideService(HostProcess.Architecture, options.arch ?? "x64"),
    Effect.provideService(
      DesktopAppUpdate.DesktopAppUpdate,
      options.desktopAppUpdate ?? unavailableDesktopAppUpdate,
    ),
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layer({ ...config, mode: options.mode ?? "web" }),
        ManagedPolicy.layerTest(options.policy),
        options.env === undefined
          ? Layer.empty
          : ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.env })),
      ),
    ),
  );
  return { selfUpdate, order, urls, baseDir, preflightProtocols };
});

it.layer(NodeServices.layer)("server self update", (it) => {
  it.effect.each([
    { asset: "checksums", status: 504 },
    { asset: "archive", status: 503 },
    { asset: "checksums", status: 403 },
  ])("reports an HTTP $status downloading $asset and allows retry", ({ asset, status }) =>
    Effect.gen(function* () {
      let failDownload = true;
      const downloadFailed = yield* Deferred.make<void>();
      const { selfUpdate, order, baseDir } = yield* makeHarness({
        httpClient: releaseHttpClient([], []).pipe(
          HttpClient.transform((response, request) => {
            if (
              !failDownload ||
              new URL(request.url).host === "api.github.com" ||
              request.url.endsWith("/SHA256SUMS") !== (asset === "checksums")
            )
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
        `Could not install l3@1.1.0 while downloading the l3 release ${asset} (HTTP ${status} from cdn.example), so l3 was left unchanged.`,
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

  // regression: #5181 make remote updates rollback-safe
  it.effect("rejects invalid versions and desktop-managed servers before staging", () =>
    Effect.gen(function* () {
      const web = yield* makeHarness();
      expect(
        (yield* web.selfUpdate.update({ targetVersion: "latest" }).pipe(Effect.flip)).reason,
      ).toBe("'latest' is not an exact l3 version.");
      const desktop = yield* makeHarness({ mode: "desktop" });
      expect(
        (yield* desktop.selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
      ).toContain("desktop app");
      expect([...web.order, ...desktop.order]).toEqual([]);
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
      const desktop = yield* makeHarness({ mode: "desktop", policy });
      for (const harness of [service, desktop]) {
        expect(
          (yield* harness.selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
        ).toBe("Example Corp manages L3 Code updates.");
      }
      expect([...service.order, ...desktop.order]).toEqual([]);
    }),
  );

  it.effect("reports the newest stable release and checks GitHub once per interval", () =>
    Effect.gen(function* () {
      const { selfUpdate, urls } = yield* makeHarness();
      const expected = {
        currentVersion: packageJson.version,
        latestVersion: "1.1.0",
        updateAvailable: true,
        updater: "boot-service",
      };
      expect(yield* selfUpdate.status).toEqual(expected);
      expect(yield* selfUpdate.status).toEqual(expected);
      expect(urls).toEqual([
        "https://api.github.com/repos/luinbytes/l3code/releases?per_page=100&page=1",
      ]);
    }),
  );

  it.effect.each([
    { name: "a minute", headers: {}, wait: 60 },
    { name: "as long as Retry-After asks", headers: { "retry-after": "120" }, wait: 120 },
    {
      name: "until GitHub's rate limit resets",
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "300" },
      wait: 300,
    },
  ])("reports a failed release check and backs off $name before retrying", ({ headers, wait }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      let calls = 0;
      const { selfUpdate } = yield* makeHarness({
        httpClient: HttpClient.make((request) =>
          Effect.sync(() => {
            calls += 1;
            return HttpClientResponse.fromWeb(
              request,
              new Response("busy", { status: 403, headers }),
            );
          }),
        ),
      });
      const status = yield* selfUpdate.status;
      expect(status).toMatchObject({ latestVersion: null, updateAvailable: false });
      expect(status.checkError).toContain("Could not list L3 Code releases");
      yield* selfUpdate.status;
      yield* TestClock.adjust(Duration.seconds(wait - 1));
      yield* selfUpdate.status;
      expect(calls).toBe(1);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* selfUpdate.status;
      expect(calls).toBe(2);
    }),
  );

  // regression: a client could name any newer version, including a prerelease or a draft
  it.effect("installs only the stable release the server's own check offers", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness();
      for (const targetVersion of ["1.2.0", "1.3.0", "1.1.1"]) {
        expect((yield* selfUpdate.update({ targetVersion }).pipe(Effect.flip)).reason).toBe(
          `l3@${targetVersion} is not the current L3 Code release (1.1.0). Check for updates and confirm again.`,
        );
      }
      expect(order).toEqual([]);
    }),
  );

  // regression: an old L3CODE_RELEASE_BASE_URL setting sent server updates to a mirror
  it.effect(
    "downloads the update from the fork's GitHub releases whatever the environment says",
    () =>
      Effect.gen(function* () {
        const { selfUpdate, urls } = yield* makeHarness({
          env: { L3CODE_RELEASE_BASE_URL: "https://mirror.example.com/l3code" },
        });
        expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
        expect(urls).toEqual([
          "https://api.github.com/repos/luinbytes/l3code/releases?per_page=100&page=1",
          "https://github.com/luinbytes/l3code/releases/download/v1.1.0/SHA256SUMS",
          "https://github.com/luinbytes/l3code/releases/download/v1.1.0/l3-1.1.0-linux-x64.tar.gz",
        ]);
      }),
  );

  it.effect("tells hosts without Linux x64 archives to update manually", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness({ platform: "darwin", arch: "arm64" });
      const status = yield* selfUpdate.status;
      expect(status.updater).toBe("unsupported");
      expect(status.updaterReason).toContain("Update it manually");
      expect(
        (yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
      ).toContain("Linux x64 only");
      expect(order).toEqual([]);
    }),
  );

  it.effect.each([
    { platform: "linux" as const, reason: "Update the desktop app there" },
    { platform: "darwin" as const, reason: "Update it manually" },
  ])("defers a $platform desktop-managed server to its desktop app", ({ platform, reason }) =>
    Effect.gen(function* () {
      const { selfUpdate } = yield* makeHarness({ mode: "desktop", platform });
      const status = yield* selfUpdate.status;
      expect(status.updater).toBe("desktop-managed");
      expect(status.updaterReason).toContain(reason);
    }),
  );

  it.effect("hands a Linux desktop-managed update to the desktop app that runs it", () =>
    Effect.gen(function* () {
      const committed: string[] = [];
      const { selfUpdate, order } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: DesktopAppUpdate.DesktopAppUpdate.of({
          available: true,
          run: (reportProgress) =>
            reportProgress("downloading").pipe(
              Effect.as({
                targetVersion: "1.1.0",
                method: "desktop-app" as const,
                desktopUpdateToken: "prepared-1",
              }),
            ),
          commit: (requestId) =>
            Effect.sync(() => committed.push(requestId)).pipe(
              Effect.andThen(
                Effect.fail(new ServerSelfUpdateError({ reason: "installer refused" })),
              ),
            ),
        }),
      });
      const status = yield* selfUpdate.status;
      expect(status.updater).toBe("desktop-managed");
      expect(status.updaterReason).toBeUndefined();

      const stages: string[] = [];
      expect(
        yield* selfUpdate.update({ targetVersion: "1.1.0" }, (stage) =>
          Effect.sync(() => void stages.push(stage)),
        ),
      ).toEqual({
        targetVersion: "1.1.0",
        method: "desktop-app",
        desktopUpdateToken: "prepared-1",
      });
      expect(stages).toEqual(["downloading"]);
      expect((yield* selfUpdate.commitDesktopUpdate("prepared-1").pipe(Effect.flip)).reason).toBe(
        "installer refused",
      );
      expect(committed).toEqual(["prepared-1"]);
      expect(order).toEqual([]);
    }),
  );

  // regression: the desktop app installed whatever its feed prepared, not the confirmed version
  it.effect("stops a desktop update that prepared another version than the one confirmed", () =>
    Effect.gen(function* () {
      const committed: string[] = [];
      const { selfUpdate } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: DesktopAppUpdate.DesktopAppUpdate.of({
          available: true,
          run: () =>
            Effect.succeed({
              targetVersion: "1.2.0",
              method: "desktop-app" as const,
              desktopUpdateToken: "prepared-2",
            }),
          commit: (requestId) =>
            Effect.sync(() => committed.push(requestId)).pipe(Effect.andThen(Effect.never)),
        }),
      });
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
        "The desktop app prepared L3 Code 1.2.0, not the 1.1.0 you confirmed. A new version is available: check for updates and confirm again.",
      );
      expect(committed).toEqual([]);
    }),
  );

  it.effect("never downgrades or reinstalls the running version", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness();
      for (const targetVersion of ["0.9.0", packageJson.version]) {
        expect((yield* selfUpdate.update({ targetVersion }).pipe(Effect.flip)).reason).toContain(
          "never downgrades",
        );
      }
      expect(order).toEqual([]);
    }),
  );

  it.effect("refuses an archive whose checksum does not match SHA256SUMS", () =>
    Effect.gen(function* () {
      const order: string[] = [];
      const { selfUpdate, baseDir } = yield* makeHarness({
        httpClient: releaseHttpClient(order, [], undefined, "0".repeat(64)),
      });
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
        "Could not install l3@1.1.0 while verifying the l3 release archive checksum, so l3 was left unchanged.",
      );
      expect(order).toEqual(["download"]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions"))).toEqual([]);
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
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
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

  // regression: #28198 a slow staged preflight on a loaded host no longer fails the update
  it.effect("waits for a staged preflight that takes a minute on a loaded host", () =>
    Effect.gen(function* () {
      const preflightStarted = yield* Deferred.make<void>();
      const { selfUpdate, order } = yield* makeHarness({
        preflightDuration: "60 seconds",
        preflightStarted,
      });
      const update = yield* Effect.forkChild(selfUpdate.update({ targetVersion: "1.1.0" }), {
        startImmediately: true,
      });
      yield* Deferred.await(preflightStarted);
      yield* TestClock.adjust("60 seconds");
      const exit = yield* Fiber.await(update);
      expect(exit._tag === "Failure" ? String(exit.cause) : "launcher handoff").toBe(
        "launcher handoff",
      );
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
    }),
  );

  it.effect("keeps preparing after the progress stream closes", () =>
    Effect.gen(function* () {
      const releaseDownload = yield* Deferred.make<void>();
      const sawDownloading = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<void>();
      const { selfUpdate, order } = yield* makeHarness({
        beforeDownload: Deferred.await(releaseDownload),
        requestUpdate: () =>
          Effect.sync(() => {
            order.push("accept");
          }).pipe(Effect.andThen(Deferred.succeed(accepted, undefined)), Effect.as("launcher-id")),
      });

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
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );

      yield* Deferred.succeed(releaseDownload, undefined);
      yield* Deferred.await(accepted);
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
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
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-prune-on-start-" });
    const realHome = path.join(tempDir, "home");
    const baseDir = input.symlinkedHome ? path.join(tempDir, "linked-home") : realHome;
    const versionsDir = path.join(baseDir, "runtime", "versions");
    yield* TestClock.setTime(24 * 60 * 60 * 1000);
    for (const version of [staleVersion, packageJson.version]) {
      const directory = path.join(realHome, "runtime", "versions", version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "l3"), "");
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
      const program = path.join(programHome, "runtime", "versions", input.servicePlistStarts, "l3");
      yield* fs.writeFileString(
        path.join(agentsDir, "com.l3tools.l3code.service.plist"),
        `<plist><dict>\n<key>ProgramArguments</key>\n<array>\n<string>${program}</string>\n<string>__service-launcher</string>\n</array>\n</dict></plist>\n`,
      );
    }
    // Like `process.execPath`, the running runtime is reported by its real path.
    const executablePath =
      input.executable === "own runtime"
        ? yield* fs.realPath(path.join(versionsDir, packageJson.version, "l3"))
        : "/usr/local/bin/node";
    const removed = yield* ServerSelfUpdate.pruneRuntimesOnStart({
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

  // The SSH launcher runs `l3 serve` straight from the pinned runtime, with no boot service.
  it.effect("prunes for a server started from its home's pinned runtime", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "own runtime" });
      expect(removed).toEqual([staleVersion]);
      expect(remaining).toEqual([packageJson.version]);
    }),
  );

  it.effect("recognizes its runtime through a symlinked L3 home", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "own runtime", symlinkedHome: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

  it.effect("prunes for a boot-service server wherever it runs from", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "elsewhere", managed: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

  // In-place updates move the active version but leave the launch agent on the launcher's runtime.
  it.effect.each([
    { name: "", throughLink: false },
    { name: " through a symlinked L3 home", throughLink: true },
  ])("keeps the runtime a stopped service's launch agent starts$name", ({ throughLink }) =>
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
