import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ServerSelfUpdateError,
  type DesktopUpdateState,
  type DesktopUpdateStatusReport,
  type LaunchFenceHold,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as DesktopAppUpdate from "./DesktopAppUpdate.ts";

const encodeServerSelfUpdateError = Schema.encodeEffect(ServerSelfUpdateError);

function makeState(overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    enabled: true,
    status: "idle",
    channel: "latest",
    currentVersion: "1.2.3",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    omittedReleaseCount: 0,
    ...overrides,
  };
}

function report(
  requestId: string,
  state: DesktopUpdateState,
  terminal?: {
    readonly outcome: DesktopUpdateStatusReport["outcome"];
    readonly reason?: string;
    readonly preparedRequestId?: string;
  },
): DesktopUpdateStatusReport {
  return {
    version: 1,
    type: "desktopUpdateStatus",
    requestId,
    ...(terminal?.outcome === undefined ? {} : { outcome: terminal.outcome }),
    ...(terminal?.reason === undefined ? {} : { reason: terminal.reason }),
    ...(terminal?.preparedRequestId === undefined
      ? {}
      : { preparedRequestId: terminal.preparedRequestId }),
    state,
  };
}

interface HarnessOptions {
  readonly mode?: "web" | "desktop";
  readonly controlFd?: number | undefined;
  readonly reports?: (requestId: string) => readonly DesktopUpdateStatusReport[];
  readonly keepOpen?: boolean;
  readonly fence?: LaunchFence.LaunchFenceValue;
  readonly protectedWork?: RestartGuard.RestartGuard["Service"]["protectedWork"];
  readonly onSubscribe?: Effect.Effect<void>;
}

const closedFence = { state: "closed" } as const;
const expiredFence = { state: "stale" } as const;
const unreadableFence = { state: "unreadable", reason: "the file is empty" } as const;
const fenceRefusals = [
  { outcome: "open", hold: null, reason: "no fence is held" },
  { outcome: "expired", hold: expiredFence, reason: "the fence has expired" },
  { outcome: "unreadable", hold: unreadableFence, reason: "the fence record cannot be read" },
] as const;
const preparedReport = (requestId: string) =>
  report(requestId, makeState({ status: "downloaded", downloadedVersion: "1.2.4" }), {
    outcome: "ready-to-install",
  });
const failedInstall = (requestId: string) =>
  report(requestId, makeState({ status: "downloaded" }), {
    outcome: "failed",
    reason: "installer refused",
  });

const makeHarness = Effect.fn("test.make_desktop_app_update_harness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-app-update-test-" });
  const requestIdDeferred = yield* Deferred.make<string>();
  const requests: string[] = [];
  const commits: string[] = [];
  const baseConfig = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  const config: ServerConfig.ServerConfig["Service"] = {
    ...baseConfig,
    mode: options.mode ?? "desktop",
    ...("controlFd" in options
      ? { desktopTelemetryControlFd: options.controlFd }
      : { desktopTelemetryControlFd: 5 }),
  };
  const reportsForRun = options.reports ?? (() => []);
  const changes = Stream.unwrap(
    Deferred.await(requestIdDeferred).pipe(
      Effect.map((requestId) => {
        const emitted = Stream.fromIterable(reportsForRun(requestId));
        return options.keepOpen ? Stream.concat(emitted, Stream.never) : emitted;
      }),
    ),
  );

  const service = yield* DesktopAppUpdate.make().pipe(
    Effect.provideService(
      LaunchFence.LaunchFence,
      options.fence ?? { enforced: false, read: Effect.succeed(null) },
    ),
    Effect.provideService(RestartGuard.RestartGuard, {
      ...RestartGuard.idle,
      protectedWork: options.protectedWork ?? RestartGuard.idle.protectedWork,
    }),
    Effect.provide(
      Layer.mergeAll(
        DesktopTelemetryReceiver.layerTest({
          requestDesktopUpdate: (requestId) =>
            Effect.sync(() => requests.push(requestId)).pipe(
              Effect.andThen(Deferred.succeed(requestIdDeferred, requestId)),
              Effect.asVoid,
            ),
          commitDesktopUpdate: (requestId) => Effect.sync(() => void commits.push(requestId)),
          desktopUpdates: (options.onSubscribe ?? Effect.void).pipe(
            Effect.as({ latest: Option.none<DesktopUpdateStatusReport>(), changes }),
          ),
        }),
        ServerConfig.layer(config),
      ),
    ),
  );
  return { service, requests, commits };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("desktop app update", (it) => {
  it.effect.each(fenceRefusals)(
    "refuses prepare and commit with an $outcome enforced fence before reading protected work",
    ({ hold, reason }) =>
      Effect.gen(function* () {
        const { service, requests, commits } = yield* makeHarness({
          fence: { enforced: true, read: Effect.succeed(hold) },
          protectedWork: Effect.die("An invalid fence must refuse before reading protected work"),
          reports: (requestId) => [preparedReport(requestId)],
        });
        for (const operation of [service.run(() => Effect.void), service.commit("prepared")]) {
          const error = yield* operation.pipe(Effect.flip);
          const encoded = yield* encodeServerSelfUpdateError(error);
          expect(encoded._tag).toBe("ServerSelfUpdateError");
          expect(encoded.reason).toContain(reason);
          expect(encoded.launchFence).toEqual(hold ?? undefined);
          if (hold === null) expect(encoded.cause).toEqual({ state: "open" });
        }
        expect(requests).toEqual([]);
        expect(commits).toEqual([]);
      }),
  );

  it.effect.each([
    { work: { queuedRuns: 1, owedWakes: 2 }, reasons: ["queued runs 1", "owed wakes 2"] },
    { work: { unreadable: true }, reasons: ["protected work could not be read"] },
  ])(
    "reads the fence before reading protected work at commit and refuses for $reasons",
    ({ work, reasons }) =>
      Effect.gen(function* () {
        const quiet = yield* RestartGuard.idle.protectedWork;
        let protectedWork = quiet;
        let prepared = false;
        const reads: string[] = [];
        const { service, requests, commits } = yield* makeHarness({
          fence: {
            enforced: true,
            read: Effect.sync(() => {
              reads.push("fence");
              return closedFence;
            }),
          },
          protectedWork: Effect.sync(() => {
            reads.push("protected work");
            return protectedWork;
          }),
          onSubscribe: Effect.sync(() => {
            if (prepared) protectedWork = { ...quiet, ...work };
          }),
          reports: (requestId) => [preparedReport(requestId), failedInstall(requestId)],
        });
        const token = (yield* service.run(() => Effect.void)).desktopUpdateToken ?? "missing";
        prepared = true;
        reads.length = 0;
        const accepted: string[] = [];
        const commit = service.commit(token, () => Effect.sync(() => void accepted.push(token)));
        const error = yield* commit.pipe(Effect.flip);
        expect(reads).toEqual(["fence", "protected work"]);
        expect(error.launchFence).toEqual(closedFence);
        for (const reason of reasons) expect(error.reason).toContain(reason);
        expect(commits).toEqual([]);
        expect(accepted).toEqual([]);

        prepared = false;
        protectedWork = quiet;
        expect((yield* commit.pipe(Effect.flip)).reason).toBe("installer refused");
        expect(commits).toEqual(requests);
        expect(accepted).toEqual(requests);
      }),
  );

  it.effect.each(fenceRefusals)(
    "rereads the fence after subscribing for commit and refuses an $outcome fence",
    ({ hold, reason }) =>
      Effect.gen(function* () {
        let currentFence: LaunchFenceHold | null = closedFence;
        let prepared = false;
        const { service, commits } = yield* makeHarness({
          fence: { enforced: true, read: Effect.sync(() => currentFence) },
          onSubscribe: Effect.sync(() => {
            if (prepared) currentFence = hold;
          }),
          reports: (requestId) => [preparedReport(requestId), failedInstall(requestId)],
        });
        const token = (yield* service.run(() => Effect.void)).desktopUpdateToken ?? "missing";
        prepared = true;
        const error = yield* service.commit(token).pipe(Effect.flip);
        expect(error.reason).toContain(reason);
        expect(error.launchFence).toEqual(hold ?? undefined);
        expect(commits).toEqual([]);
      }),
  );

  it.effect("refuses desktop preparation when the closed fence has work owed", () =>
    Effect.gen(function* () {
      const quiet = yield* RestartGuard.idle.protectedWork;
      const { service, requests } = yield* makeHarness({
        fence: { enforced: true, read: Effect.succeed(closedFence) },
        protectedWork: Effect.succeed({ ...quiet, owedWakes: 1 }),
        reports: (requestId) => [preparedReport(requestId)],
      });
      const error = yield* service.run(() => Effect.void).pipe(Effect.flip);
      expect(error.reason).toContain("owed wakes 1");
      expect(error.launchFence).toEqual(closedFence);
      expect(requests).toEqual([]);
    }),
  );

  it.effect("allows explicit desktop staging with an open fence and still refuses commit", () =>
    Effect.gen(function* () {
      const { service, requests, commits } = yield* makeHarness({
        fence: { enforced: true, read: Effect.succeed(null) },
        reports: (requestId) => [preparedReport(requestId), failedInstall(requestId)],
      });
      const staged = yield* service.run(() => Effect.void, undefined, { stageOnly: true });
      expect(staged).toEqual({
        targetVersion: "1.2.4",
        method: "desktop-app",
        desktopUpdateToken: requests[0],
      });
      const error = yield* service.commit(staged.desktopUpdateToken ?? "missing").pipe(Effect.flip);
      expect(error.reason).toContain("no fence is held");
      expect(commits).toEqual([]);
    }),
  );

  it.effect.each([
    { enforced: true, hold: closedFence, unreadable: false },
    { enforced: false, hold: unreadableFence, unreadable: true },
  ])("passes through the prepared token when permitted (enforced $enforced)", (input) =>
    Effect.gen(function* () {
      const quiet = yield* RestartGuard.idle.protectedWork;
      const { service, requests, commits } = yield* makeHarness({
        fence: { enforced: input.enforced, read: Effect.succeed(input.hold) },
        protectedWork: Effect.succeed({ ...quiet, unreadable: input.unreadable }),
        reports: (requestId) => [preparedReport(requestId), failedInstall(requestId)],
      });
      const token = (yield* service.run(() => Effect.void)).desktopUpdateToken ?? "missing";
      const accepted: string[] = [];
      const error = yield* service
        .commit(token, () => Effect.sync(() => void accepted.push(token)))
        .pipe(Effect.flip);
      expect(error.reason).toBe("installer refused");
      expect(requests).toHaveLength(1);
      expect(commits).toEqual(requests);
      expect(accepted).toEqual(requests);
    }),
  );

  it.effect("collapses state reports into progress stages and succeeds on installing", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness({
        reports: (requestId) => [
          report(requestId, makeState({ status: "checking" })),
          report(requestId, makeState({ status: "available", availableVersion: "1.2.4" })),
          report(requestId, makeState({ status: "downloading", downloadPercent: 40 })),
          report("other-run", makeState({ status: "error", message: "unrelated" })),
          report(requestId, makeState({ status: "downloaded", downloadedVersion: "1.2.4" }), {
            outcome: "ready-to-install",
          }),
        ],
      });
      const stages: string[] = [];
      const result = yield* service.run((stage) => Effect.sync(() => void stages.push(stage)));
      expect(result).toEqual({
        targetVersion: "1.2.4",
        method: "desktop-app",
        desktopUpdateToken: expect.any(String),
      });
      expect(stages).toEqual(["downloading", "installing"]);

      const retry = yield* service.run(() => Effect.void).pipe(Effect.flip);
      expect(retry.reason).not.toBe("A desktop app update is already in progress.");
    }),
  );

  it.effect("commits the original preparation when a retry joins its downloaded update", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness({
        reports: (requestId) => [
          report(requestId, makeState({ status: "downloaded", downloadedVersion: "1.2.4" }), {
            outcome: "ready-to-install",
            preparedRequestId: "original-preparation",
          }),
          report("original-preparation", makeState({ status: "downloaded" }), {
            outcome: "failed",
            reason: "installer refused",
          }),
        ],
      });
      const prepared = yield* service.run(() => Effect.void);
      expect(prepared.desktopUpdateToken).toBe("original-preparation");
      expect(
        (yield* service.commit(prepared.desktopUpdateToken ?? "missing").pipe(Effect.flip)).reason,
      ).toBe("installer refused");
    }),
  );

  it.effect("succeeds without an install when a track switch finds the host current", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness({
        reports: (requestId) => [
          report(requestId, makeState({ status: "up-to-date", currentVersion: "1.2.3" }), {
            outcome: "up-to-date",
          }),
        ],
      });
      const trackSwitch = { channel: "latest" as const, targetVersion: "1.2.3" };

      expect(yield* service.run(() => Effect.void, trackSwitch)).toEqual({
        targetVersion: "1.2.3",
        method: "desktop-app",
      });
    }),
  );

  it.effect("replays a retained commit failure for the preparation token", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness({
        reports: (requestId) => [
          report(requestId, makeState({ status: "downloaded", downloadedVersion: "1.2.4" }), {
            outcome: "ready-to-install",
          }),
          report(
            requestId,
            makeState({
              status: "downloaded",
              downloadedVersion: "1.2.4",
              errorContext: "install",
              message: "installer refused",
            }),
            { outcome: "failed", reason: "installer refused" },
          ),
        ],
      });
      const prepared = yield* service.run(() => Effect.void);

      expect(
        (yield* service.commit(prepared.desktopUpdateToken ?? "missing").pipe(Effect.flip)).reason,
      ).toBe("installer refused");
    }),
  );

  it.effect.each([true, false])(
    "carries the track mismatch only for its own failure (%s)",
    (matchingReason) =>
      Effect.gen(function* () {
        const mismatch = "This Stable build can't update from the Nightly track on its own.";
        const reason = matchingReason ? mismatch : "The desktop update was cancelled.";
        const { service } = yield* makeHarness({
          reports: (requestId) => [
            report(
              requestId,
              makeState({
                status: "error",
                channel: "nightly",
                message: mismatch,
                errorContext: "check",
                trackMismatch: { buildChannel: "latest" },
              }),
              { outcome: "failed", reason },
            ),
          ],
        });
        const error = yield* service.run(() => Effect.void).pipe(Effect.flip);
        expect(error.reason).toBe(reason);
        expect(error.trackMismatch).toEqual(
          matchingReason ? { buildChannel: "latest", savedChannel: "nightly" } : undefined,
        );
      }),
  );

  it.effect("fails when the desktop stops reporting before a terminal outcome", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness({
        reports: (requestId) => [report(requestId, makeState({ status: "checking" }))],
      });
      expect((yield* service.run(() => Effect.void).pipe(Effect.flip)).reason).toBe(
        "The desktop app stopped reporting its update.",
      );
    }),
  );

  it.effect("allows only one desktop update at a time", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness({ reports: () => [], keepOpen: true });
      const first = yield* Effect.forkChild(
        service.run(() => Effect.void),
        {
          startImmediately: true,
        },
      );
      expect((yield* service.run(() => Effect.void).pipe(Effect.flip)).reason).toBe(
        "A desktop app update is already in progress.",
      );
      yield* Fiber.interrupt(first);

      const retry = yield* Effect.forkChild(
        service.run(() => Effect.void),
        {
          startImmediately: true,
        },
      );
      yield* Effect.yieldNow;
      expect((yield* service.run(() => Effect.void).pipe(Effect.flip)).reason).toBe(
        "A desktop app update is already in progress.",
      );
      yield* Fiber.interrupt(retry);
    }),
  );
});
