import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { LaunchFenceHold, ManagedPolicyDocument } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";

interface HarnessOptions {
  readonly mode?: "web" | "desktop";
  readonly managed?: boolean;
  readonly launcherProtocol?: 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly supportsQuietCheck?: boolean | string;
  readonly preflight?: "ready" | "blocked";
  readonly preflightDuration?: Duration.Input;
  readonly preflightStarted?: Deferred.Deferred<void>;
  readonly beforeDownload?: Effect.Effect<void>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly requestUpdate?: ServiceLauncherClient.ServiceLauncherClient["Service"]["requestUpdate"];
  readonly desktopAppUpdate?: DesktopAppUpdate.DesktopAppUpdate["Service"];
  readonly policy?: ManagedPolicyDocument;
  /** Absent means the host has no restart guard at all. */
  readonly work?: { readonly workingThreads: number; readonly runningParts: number };
  readonly fence?: LaunchFence.LaunchFenceValue;
  readonly protectedWork?: RestartGuard.RestartGuard["Service"]["protectedWork"];
  readonly omitRestartGuard?: boolean;
}

const quietWork = {
  workingThreads: 0,
  runningParts: 0,
  queuedRuns: 0,
  owedWakes: 0,
  scheduledTasksDue: 0,
  pullRequestWatches: 0,
  heldRuns: 0,
  unreadable: false,
} satisfies RestartGuard.ProtectedWork;
const closedFence = { state: "closed" } as const;
const expiredFence = { state: "stale" } as const;
const unreadableFence = { state: "unreadable", reason: "the file is not valid JSON" } as const;
const fenceRefusals = [
  { outcome: "open", hold: null, reason: "no fence is held" },
  { outcome: "expired", hold: expiredFence, reason: "the fence has expired" },
  { outcome: "unreadable", hold: unreadableFence, reason: "the fence record cannot be read" },
] as const;

const fenceWith = (hold: LaunchFenceHold | null, enforced = true) => ({
  enforced,
  read: Effect.succeed(hold),
});

const archiveBytes = new TextEncoder().encode("not really a tarball");
const releaseHttpClient = (order: string[], urls: string[], beforeDownload?: Effect.Effect<void>) =>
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
          new Response(`${hex}  t3-1.1.0-linux-x64.tar.gz\n`),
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
  const guard =
    options.omitRestartGuard === true ||
    (options.work === undefined && options.protectedWork === undefined && !options.fence?.enforced)
      ? (effect: ReturnType<typeof ServerSelfUpdate.make>) => effect
      : Effect.provideService(RestartGuard.RestartGuard, {
          workInProgress:
            options.work === undefined
              ? RestartGuard.idle.workInProgress
              : Effect.succeed(options.work),
          protectedWork: options.protectedWork ?? RestartGuard.idle.protectedWork,
        });
  const selfUpdate = yield* ServerSelfUpdate.make().pipe(
    guard,
    Effect.provideService(LaunchFence.LaunchFence, options.fence ?? fenceWith(null, false)),
    Effect.provideService(HostProcess.Environment, {
      [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify({
        protocol: options.launcherProtocol ?? SERVICE_LAUNCHER_PROTOCOL,
        childVersion: packageJson.version,
        supportsQuietCheck: options.supportsQuietCheck,
      }),
    }),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(ServiceLauncherClient.ServiceLauncherClient, launcher),
    Effect.provideService(
      DesktopAppUpdate.DesktopAppUpdate,
      options.desktopAppUpdate ?? {
        available: false,
        run: () => Effect.die("unexpected desktop app update run"),
        commit: () => Effect.die("unexpected desktop app update commit"),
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
  return { selfUpdate, order, urls, baseDir, preflightProtocols };
});

it.layer(NodeServices.layer)("server self update", (it) => {
<<<<<<< HEAD
  it.effect.each(fenceRefusals)(
    "refuses an enforced update with an $outcome fence before policy or staging",
    ({ hold, reason }) =>
      Effect.gen(function* () {
        const { selfUpdate, order } = yield* makeHarness({
          fence: fenceWith(hold),
          supportsQuietCheck: true,
          policy: {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates: { mode: "off" } },
          },
        });
        for (const force of [false, true]) {
          const error = yield* selfUpdate
            .update({ targetVersion: "1.1.0", force })
            .pipe(Effect.flip);
          expect(error._tag).toBe("ServerSelfUpdateError");
          expect(error.reason).toContain(reason);
          expect(error.launchFence).toEqual(hold ?? undefined);
          if (hold === null) expect(error.cause).toEqual({ state: "open" });
        }
        expect(order).toEqual([]);
      }),
  );

  it.effect("reports a fence refusal through the progress stream before downloading", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, urls } = yield* makeHarness({
        fence: fenceWith(expiredFence),
        supportsQuietCheck: true,
      });
      const error = yield* ServerSelfUpdate.updateProgressStream(selfUpdate, {
        targetVersion: "1.1.0",
        force: true,
      }).pipe(Stream.runDrain, Effect.flip);
      expect(error.launchFence).toEqual(expiredFence);
      expect(error.reason).toContain("expired");
      expect(order).toEqual([]);
      expect(urls).toEqual([]);
    }),
  );

  it.effect.each([
    { field: "workingThreads", count: 1, label: "working threads" },
    { field: "runningParts", count: 1, label: "running parts" },
    { field: "queuedRuns", count: 1, label: "queued runs" },
    { field: "owedWakes", count: 1, label: "owed wakes" },
    { field: "scheduledTasksDue", count: 1, label: "due scheduled tasks" },
    { field: "pullRequestWatches", count: 1, label: "pull request watches" },
    { field: "heldRuns", count: 1, label: "held runs" },
    { field: "queuedRuns", count: Number.MAX_SAFE_INTEGER, label: "queued runs" },
  ])("refuses when $count $label are protected, even when forced", ({ field, count, label }) =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness({
        fence: fenceWith(closedFence),
        supportsQuietCheck: true,
        protectedWork: Effect.succeed({ ...quietWork, [field]: count }),
      });
      for (const force of [false, true]) {
        const error = yield* selfUpdate.update({ targetVersion: "1.1.0", force }).pipe(Effect.flip);
        expect(error.launchFence).toEqual(closedFence);
        expect(error.reason).toContain(`${label} ${count}`);
      }
      expect(order).toEqual([]);
    }),
  );

  it.effect("refuses a forced update when the protected work store is unreadable", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness({
        fence: fenceWith(closedFence),
        supportsQuietCheck: true,
        protectedWork: Effect.succeed({ ...quietWork, unreadable: true }),
      });
      for (const force of [false, true]) {
        const error = yield* selfUpdate.update({ targetVersion: "1.1.0", force }).pipe(Effect.flip);
        expect(error.launchFence).toEqual(closedFence);
        expect(error.reason).toContain("protected work could not be read");
      }
      expect(order).toEqual([]);
    }),
  );

  it.effect("refuses when there is no protected work reader on the enforced profile", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness({
        fence: fenceWith(closedFence),
        supportsQuietCheck: true,
        omitRestartGuard: true,
      });
      const error = yield* selfUpdate
        .update({ targetVersion: "1.1.0", force: true })
        .pipe(Effect.flip);
      expect(error.launchFence).toEqual(closedFence);
      expect(error.reason).toContain("protected work could not be read");
      expect(order).toEqual([]);
    }),
  );

  it.effect.each([
    { work: { owedWakes: 1 }, reason: "owed wakes 1" },
    { work: { queuedRuns: 1 }, reason: "queued runs 1" },
    { work: { scheduledTasksDue: 1 }, reason: "due scheduled tasks 1" },
    { work: { unreadable: true }, reason: "protected work could not be read" },
  ])("checks work after the installing notification and refuses for $reason", ({ work, reason }) =>
    Effect.gen(function* () {
      let protectedWork: RestartGuard.ProtectedWork = quietWork;
      const { selfUpdate, order } = yield* makeHarness({
        fence: fenceWith(closedFence),
        supportsQuietCheck: true,
        protectedWork: Effect.sync(() => protectedWork),
      });
      const error = yield* selfUpdate
        .update({ targetVersion: "1.1.0", force: true }, (stage) =>
          Effect.sync(() => {
            if (stage === "installing") protectedWork = { ...quietWork, ...work };
          }),
        )
        .pipe(Effect.flip);
      expect(error.launchFence).toEqual(closedFence);
      expect(error.reason).toContain(reason);
      expect(order).toEqual(["download", "extract", "preflight"]);
    }),
  );

  it.effect.each(fenceRefusals)(
    "checks again after the installing notification and refuses an $outcome fence",
    ({ hold, reason }) =>
      Effect.gen(function* () {
        let currentFence: LaunchFenceHold | null = closedFence;
        const { selfUpdate, order } = yield* makeHarness({
          fence: { enforced: true, read: Effect.sync(() => currentFence) },
          supportsQuietCheck: true,
        });
        const error = yield* selfUpdate
          .update({ targetVersion: "1.1.0", force: true }, (stage) =>
            Effect.sync(() => {
              if (stage === "installing") currentFence = hold;
            }),
          )
          .pipe(Effect.flip);
        expect(error.launchFence).toEqual(hold ?? undefined);
        expect(error.reason).toContain(reason);
        expect(order).toEqual(["download", "extract", "preflight"]);
        currentFence = closedFence;
        expect(yield* selfUpdate.update({ targetVersion: "1.1.0" })).toEqual({
          targetVersion: "1.1.0",
          method: "boot-service",
          updateId: "launcher-id",
        });
        expect(order).toEqual(["download", "extract", "preflight", "preflight", "accept"]);
      }),
  );

  it.effect.each([undefined, false, "true"])(
    "requires an explicit quiet check advertisement on the current protocol, got %j",
    (supportsQuietCheck) =>
      Effect.gen(function* () {
        const { selfUpdate, order } = yield* makeHarness({
          fence: fenceWith(closedFence),
          ...(supportsQuietCheck === undefined ? {} : { supportsQuietCheck }),
        });
        const error = yield* selfUpdate
          .update({ targetVersion: "1.1.0", force: true })
          .pipe(Effect.flip);
        expect(error.reason).toContain("t3 service install");
        expect(order).toEqual([]);
      }),
  );

  it.effect("rereads the fence after the final protected work read", () =>
    Effect.gen(function* () {
      let currentFence: LaunchFenceHold = closedFence;
      let installing = false;
      const { selfUpdate, order } = yield* makeHarness({
        fence: { enforced: true, read: Effect.sync(() => currentFence) },
        supportsQuietCheck: true,
        protectedWork: Effect.sync(() => {
          if (installing) currentFence = expiredFence;
          return quietWork;
        }),
      });
      const error = yield* selfUpdate
        .update({ targetVersion: "1.1.0" }, (stage) =>
          Effect.sync(() => {
            if (stage === "installing") installing = true;
          }),
        )
        .pipe(Effect.flip);
      expect(error.launchFence).toEqual(expiredFence);
      expect(error.reason).toContain("the fence has expired");
      expect(order).toEqual(["download", "extract", "preflight"]);
    }),
  );

  it.effect(
    "reports new running work with the fence and protected counts on an enforced update",
    () =>
      Effect.gen(function* () {
        const work = { workingThreads: 0, runningParts: 0 };
        const { selfUpdate, order } = yield* makeHarness({
          fence: fenceWith(closedFence),
          supportsQuietCheck: true,
          work,
          protectedWork: Effect.sync(() => {
            const workingThreads = work.workingThreads;
            work.workingThreads = 1;
            return { ...quietWork, workingThreads };
          }),
        });
        const error = yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip);
        expect(error.launchFence).toEqual(closedFence);
        expect(error.reason).toContain("working threads 1");
        expect(order).toEqual(["download", "extract", "preflight"]);
      }),
  );

  it.effect("hands off while closed and quiet with a compatible launcher", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness({
        fence: fenceWith(closedFence),
        supportsQuietCheck: true,
      });
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0" })).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
        updateId: "launcher-id",
      });
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
    }),
  );

  it.effect(
    "updates through an older launcher without reading a fence on an unenforced profile",
    () =>
      Effect.gen(function* () {
        const { selfUpdate, order } = yield* makeHarness({
          launcherProtocol: 3,
          fence: { enforced: false, read: Effect.die("unexpected fence read") },
          protectedWork: Effect.die("unexpected protected work read"),
        });
        expect(yield* selfUpdate.update({ targetVersion: "1.1.0" })).toEqual({
          targetVersion: "1.1.0",
          method: "boot-service",
          updateId: "launcher-id",
        });
        expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      }),
  );

  it.effect("stages on an enforced profile while the fence is open and work is owed", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness({
        fence: fenceWith(null),
        protectedWork: Effect.succeed({ ...quietWork, queuedRuns: 1 }),
      });
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true })).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
      });
      expect(order).toEqual(["download", "extract", "preflight"]);
    }),
  );

  it.effect("forwards desktop staging while the enforced fence is open and work is running", () =>
    Effect.gen(function* () {
      const { selfUpdate } = yield* makeHarness({
        mode: "desktop",
        fence: fenceWith(null),
        work: { workingThreads: 1, runningParts: 0 },
        protectedWork: Effect.succeed({ ...quietWork, workingThreads: 1 }),
        desktopAppUpdate: {
          available: true,
          run: (_reportProgress, _trackSwitch, options) =>
            Effect.sync(() => {
              expect(options).toEqual({ stageOnly: true });
              return {
                targetVersion: "1.1.0",
                method: "desktop-app",
                desktopUpdateToken: "desktop-stage",
              } as const;
            }),
          commit: () => Effect.die("unexpected desktop app update commit"),
        },
      });
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true })).toEqual({
        targetVersion: "1.1.0",
        method: "desktop-app",
        desktopUpdateToken: "desktop-stage",
      });
    }),
  );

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
||||||| 163c174803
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
=======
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
>>>>>>> 48308f146c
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
        ).toBe("Example Corp manages RuCode updates.");
      }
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
      ).toBe("Example Corp manages RuCode updates. Only stable releases can be installed.");
      expect(order).toEqual([]);
      // The mirror lists only 1.1.0's archive.
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "Example Corp's update mirror has no t3@1.2.0 for this machine.",
      );
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      // The release comes from the policy's mirror, not GitHub.
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls)
        expect(url).toMatch(/^https:\/\/updates\.example\.com\/t3code\/v1\.[12]\.0\//);
    }),
  );

  it.effect("delegates desktop-managed updates to the desktop app when available", () =>
    Effect.gen(function* () {
      const stages: string[] = [];
      const { selfUpdate, order } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: {
          available: true,
          run: (reportProgress) =>
            reportProgress("downloading").pipe(
              Effect.andThen(reportProgress("installing")),
              Effect.as({ targetVersion: "1.2.0", method: "desktop-app" as const }),
            ),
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

  it.effect.each([true, false])("allows only one update at a time (enforced %s)", (enforced) =>
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<string>();
      const { selfUpdate } = yield* makeHarness({
        fence: fenceWith(closedFence, enforced),
        supportsQuietCheck: true,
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

<<<<<<< HEAD
  it.effect.each([
    { name: "one thread is waiting on background work", workingThreads: 1, runningParts: 0 },
    { name: "dispatch parts are running", workingThreads: 0, runningParts: 2 },
  ])("refuses an update while $name, unless forced", ({ workingThreads, runningParts }) =>
    Effect.gen(function* () {
      const work = { workingThreads, runningParts };
      const { selfUpdate, order } = yield* makeHarness({ work });
      for (const input of [
        { targetVersion: "1.1.0" },
        { targetVersion: "1.1.0", force: false },
        { targetVersion: "1.1.0", stageOnly: false },
      ]) {
        const error = yield* selfUpdate.update(input).pipe(Effect.flip);
        expect(error.reason).toBe("Work is running on this server.");
        expect(error.workInProgress).toEqual(work);
      }
      expect(order).toEqual([]);
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", force: true })).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
        updateId: "launcher-id",
      });
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
    }),
  );

  it.effect("asks the desktop app to update only when idle or forced", () =>
    Effect.gen(function* () {
      let runs = 0;
      const { selfUpdate } = yield* makeHarness({
        mode: "desktop",
        work: { workingThreads: 1, runningParts: 0 },
        desktopAppUpdate: {
          available: true,
          run: () =>
            Effect.sync(() => {
              runs += 1;
              return { targetVersion: "1.2.0", method: "desktop-app" as const };
            }),
          commit: () => Effect.never,
        },
      });
      const error = yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip);
      expect(error.workInProgress).toEqual({ workingThreads: 1, runningParts: 0 });
      expect(runs).toBe(0);
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", force: true })).toEqual({
        targetVersion: "1.2.0",
        method: "desktop-app",
      });
      expect(runs).toBe(1);
    }),
  );

  it.effect.each([
    { name: "a thread is waiting on background work", workingThreads: 1, runningParts: 0 },
    { name: "a dispatch part is running", workingThreads: 0, runningParts: 1 },
  ])("refuses a desktop stage-only update while $name unless forced", (work) =>
    Effect.gen(function* () {
      let runs = 0;
      const { selfUpdate } = yield* makeHarness({
        mode: "desktop",
        work: { workingThreads: work.workingThreads, runningParts: work.runningParts },
        desktopAppUpdate: {
          available: true,
          run: () =>
            Effect.sync(() => {
              runs += 1;
              return { targetVersion: "1.2.0", method: "desktop-app" as const };
            }),
          commit: () => Effect.never,
        },
      });
      const request = { targetVersion: "1.1.0", stageOnly: true };
      for (const input of [request, { ...request, force: false }]) {
        const error = yield* selfUpdate.update(input).pipe(Effect.flip);
        expect(error.reason).toBe("Work is running on this server.");
        expect(error.workInProgress).toEqual({
          workingThreads: work.workingThreads,
          runningParts: work.runningParts,
        });
        expect(runs).toBe(0);
      }
      expect(yield* selfUpdate.update({ ...request, force: true })).toEqual({
        targetVersion: "1.2.0",
        method: "desktop-app",
      });
      expect(runs).toBe(1);
    }),
  );

  it.effect("allows a desktop stage-only update while idle", () =>
    Effect.gen(function* () {
      const { selfUpdate } = yield* makeHarness({
        mode: "desktop",
        work: { workingThreads: 0, runningParts: 0 },
        desktopAppUpdate: {
          available: true,
          run: () => Effect.succeed({ targetVersion: "1.2.0", method: "desktop-app" }),
          commit: () => Effect.never,
        },
      });
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true })).toEqual({
        targetVersion: "1.2.0",
        method: "desktop-app",
      });
    }),
  );

  it.effect("updates without asking when nothing is working", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness({
        work: { workingThreads: 0, runningParts: 0 },
      });
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
    }),
  );

  it.effect.each([
    { name: "without force", flags: {} },
    { name: "with force disabled", flags: { force: false } },
    { name: "with force enabled", flags: { force: true } },
  ])("stages a boot-service runtime while work is running $name", ({ flags }) =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness({
        work: { workingThreads: 1, runningParts: 0 },
      });
      expect(
        yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true, ...flags }),
      ).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
      });
      expect(order).toEqual(["download", "extract", "preflight"]);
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

||||||| 163c174803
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

=======
>>>>>>> 48308f146c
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
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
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
    readonly fence?: LaunchFence.LaunchFenceValue;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-on-start-" });
    const realHome = path.join(tempDir, "home");
    const baseDir = input.symlinkedHome ? path.join(tempDir, "linked-home") : realHome;
    const versionsDir = path.join(baseDir, "runtime", "versions");
    yield* TestClock.setTime(24 * 60 * 60 * 1000);
    for (const version of [staleVersion, packageJson.version]) {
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
    const removed = yield* ServerSelfUpdate.pruneRuntimesOnStart({
      baseDir,
      managed: input.managed ?? false,
    }).pipe(
      Effect.provideService(LaunchFence.LaunchFence, input.fence ?? fenceWith(null, false)),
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

<<<<<<< HEAD
  it.effect("recognizes its runtime through a symlinked RuCode home", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "own runtime", symlinkedHome: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

||||||| 163c174803
  it.effect("recognizes its runtime through a symlinked RuCode home", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "own runtime", symlinkedHome: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

=======
>>>>>>> 48308f146c
  it.effect("prunes for a boot-service server wherever it runs from", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "elsewhere", managed: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

  it.effect.each([closedFence, expiredFence, unreadableFence])(
    "preserves the restore runtime on an enforced start while the fence is $state",
    (hold) =>
      Effect.gen(function* () {
        const { removed, remaining } = yield* pruneOnStart({
          executable: "elsewhere",
          managed: true,
          fence: fenceWith(hold),
        });
        expect(removed).toEqual([]);
        expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
      }),
  );

  // In-place updates move the active version but leave the launch agent on the launcher's runtime.
<<<<<<< HEAD
  it.effect.each([
    { name: "", throughLink: false },
    { name: " through a symlinked RuCode home", throughLink: true },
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
||||||| 163c174803
  it.effect.each([
    { name: "", throughLink: false },
    { name: " through a symlinked RuCode home", throughLink: true },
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
=======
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
>>>>>>> 48308f146c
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
