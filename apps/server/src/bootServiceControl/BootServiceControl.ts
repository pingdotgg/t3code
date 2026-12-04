import {
  BootServiceControlError,
  type BootServiceSetEnabledInput,
  type BootServiceStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import packageJson from "../../package.json" with { type: "json" };
import * as CliService from "../cli/service.ts";
import * as BootService from "../cloud/bootService.ts";
import { PinnedRuntimeInstallError } from "../cloud/pinnedRuntime.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";

type UnavailableReason = Extract<BootServiceStatus, { _tag: "unavailable" }>["reason"];
type FailureReason = Extract<BootServiceStatus, { _tag: "failed" }>["reason"];

type ControlState =
  | { readonly _tag: "idle" }
  | { readonly _tag: "installing" }
  | { readonly _tag: "failed"; readonly reason: FailureReason; readonly detail: string | null };

export class BootServiceControl extends Context.Service<
  BootServiceControl,
  {
    readonly status: Effect.Effect<BootServiceStatus>;
    /** Turning on from a server outside the service replies `installing`, then hands this home over to the service and stops this server. */
    readonly setEnabled: (
      input: typeof BootServiceSetEnabledInput.Type,
    ) => Effect.Effect<BootServiceStatus, BootServiceControlError>;
  }
>()("t3/bootServiceControl/BootServiceControl") {}

/** Stops this server as a SIGTERM would, so its shutdown path runs; tests replace it. */
export const ServerExit = Context.Reference<Effect.Effect<void>>(
  "t3/bootServiceControl/BootServiceControl/ServerExit",
  { defaultValue: () => Effect.sync(() => void process.emit("SIGTERM")) },
);

// Long enough for the RPC reply to leave before the socket closes, as DatabaseStorage.requestReclaim does.
const EXIT_AFTER_REPLY = "500 millis";

const unavailableMessages: Record<UnavailableReason, string> = {
  "desktop-app-hosted":
    "The RuCode desktop app runs this server and cannot hand it over to the background service.",
  "dev-server": "A development server never installs the background service.",
  "unsupported-platform":
    "Turning on the background service from the app is not supported on Windows.",
  "no-service-manager": "This machine has no systemd user manager or launchd to run the service.",
};

const isPinnedRuntimeInstallError = Schema.is(PinnedRuntimeInstallError);

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, " ").trim();

const failureReasonOf = (error: BootService.BootServiceError): FailureReason => {
  switch (error._tag) {
    case "BootServicePrerequisiteError":
      return error.problem === "user-manager-unavailable" || error.problem === "linger-unavailable"
        ? error.problem
        : "command-failed";
    case "BootServiceCommandError":
      // Every pinned-runtime step (download, checksum, verify) reaches install wrapped this way.
      return isPinnedRuntimeInstallError(error.cause)
        ? "runtime-download-failed"
        : "command-failed";
    case "BootServiceOtherBaseDirError":
      return "other-home-installed";
    case "BootServiceUpdatePendingError":
      return "update-pending";
    default:
      return "command-failed";
  }
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const bootService = yield* BootService.BootService;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const platform = yield* HostProcess.Platform;
  const serverExit = yield* ServerExit;
  const scope = yield* Effect.scope;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  // Same test as the server's restart hook: only the desktop app passes a bootstrap token.
  const hostingUnavailable: UnavailableReason | undefined =
    config.mode === "desktop" && config.desktopBootstrapToken !== undefined
      ? "desktop-app-hosted"
      : config.devUrl !== undefined
        ? "dev-server"
        : platform === "win32"
          ? "unsupported-platform"
          : undefined;
  const underService = launcher.managed;
  // A macOS service is a launch agent, which starts with the login session.
  const startsAt = platform === "darwin" ? ("login" as const) : ("boot" as const);

  const state = yield* Ref.make<ControlState>({ _tag: "idle" });
  const lock = yield* Semaphore.make(1);

  const failure = (reason: FailureReason, detail: string | null): ControlState => ({
    _tag: "failed",
    reason,
    detail,
  });
  const failureOf = (error: BootService.BootServiceError, logPath: string | undefined) =>
    failure(
      failureReasonOf(error),
      oneLine(logPath === undefined ? error.message : `${error.message} Service log: ${logPath}`),
    );
  const refuse = (reason: UnavailableReason | "busy") =>
    new BootServiceControlError({
      reason,
      message:
        reason === "busy"
          ? "The background service is already being turned on."
          : unavailableMessages[reason],
    });

  const fromBootService = Effect.fn("BootServiceControl.fromBootService")(function* (
    service: BootService.BootServiceStatus,
  ) {
    if (!service.supported) {
      return { _tag: "unavailable", reason: "no-service-manager" } satisfies BootServiceStatus;
    }
    const problems = service.problems ?? [];
    // Before the enabled check: an enabled unit for another home is not a lost hand-over.
    if (service.otherBaseDir !== undefined) {
      return {
        _tag: "failed",
        startsAt,
        reason: "other-home-installed",
        detail: `The RuCode service on this machine serves ${service.otherBaseDir}.`,
        turnOnRestartsServer: !underService,
      } satisfies BootServiceStatus;
    }
    if (!service.installed || problems.includes("service-disabled")) {
      return {
        _tag: "off",
        startsAt,
        turnOnRestartsServer: !underService,
      } satisfies BootServiceStatus;
    }
    if (!underService) {
      return {
        _tag: "failed",
        startsAt,
        reason: "another-server-running",
        detail: `The service is installed, but a RuCode server outside it is using this home. Service log: ${service.logPath}`,
        turnOnRestartsServer: true,
      } satisfies BootServiceStatus;
    }
    if (problems.includes("user-manager-unavailable")) {
      return {
        _tag: "failed",
        startsAt,
        reason: "user-manager-unavailable",
        detail: oneLine(BootService.formatBootServiceProblem("user-manager-unavailable")),
        turnOnRestartsServer: false,
      } satisfies BootServiceStatus;
    }
    if (problems.includes("linger-disabled") || problems.includes("linger-unavailable")) {
      const lingerCommand = yield* bootService.lingerCommand;
      return lingerCommand === null
        ? ({
            _tag: "failed",
            startsAt,
            reason: "linger-unavailable",
            detail: oneLine(BootService.formatBootServiceProblem("linger-unavailable")),
            turnOnRestartsServer: false,
          } satisfies BootServiceStatus)
        : ({
            _tag: "needs-lingering",
            startsAt: "boot",
            lingerCommand,
          } satisfies BootServiceStatus);
    }
    return {
      _tag: "on",
      startsAt,
      version: service.installedVersion ?? packageJson.version,
    } satisfies BootServiceStatus;
  });

  const status: BootServiceControl["Service"]["status"] = Effect.gen(function* () {
    if (hostingUnavailable !== undefined) {
      return { _tag: "unavailable", reason: hostingUnavailable } satisfies BootServiceStatus;
    }
    const current = yield* Ref.get(state);
    if (current._tag === "installing") {
      return { _tag: "installing", startsAt } satisfies BootServiceStatus;
    }
    if (current._tag === "failed") {
      return {
        _tag: "failed",
        startsAt,
        reason: current.reason,
        detail: current.detail,
        turnOnRestartsServer: !underService,
      } satisfies BootServiceStatus;
    }
    return yield* bootService.status.pipe(
      Effect.flatMap(fromBootService),
      Effect.catch((error) =>
        Effect.succeed({
          _tag: "failed",
          startsAt,
          reason: "command-failed",
          detail: oneLine(error.message),
          turnOnRestartsServer: !underService,
        } satisfies BootServiceStatus),
      ),
    );
  }).pipe(Effect.withSpan("BootServiceControl.status"));

  // Without these the service would pick its own port and, when new, listen on the local network.
  const keepListeningAddress = Effect.gen(function* () {
    const { entries } = yield* CliService.readServiceEnv(config.baseDir);
    const address: Record<string, string> = {};
    if (entries.T3CODE_LAN === undefined && entries.T3CODE_HOST === undefined) {
      if (config.privateNetworkOnly === true) address.T3CODE_LAN = "true";
      else if (config.host === undefined || isLocalLoopbackHost(config.host)) {
        address.T3CODE_LAN = "false";
      } else address.T3CODE_HOST = config.host;
    }
    if (entries.T3CODE_PORT === undefined && config.port !== ServerConfig.DEFAULT_PORT) {
      address.T3CODE_PORT = String(config.port);
    }
    yield* CliService.writeServiceEnv(config.baseDir, address);
  }).pipe(
    Effect.provide(files),
    Effect.mapError((cause) => new BootService.BootServiceInstallError({ cause })),
  );

  const handOver = (service: BootService.BootServiceStatus) =>
    keepListeningAddress.pipe(
      // A current unit is already enabled, so it only needs the start scheduled.
      Effect.andThen(
        service.installed && service.current
          ? Effect.void
          : Effect.asVoid(
              bootService.install({ start: false, enable: true, allowWithoutLinger: true }),
            ),
      ),
      // The service can only take this home once this process has released it.
      Effect.andThen(bootService.startAfterExit(process.pid)),
      Effect.andThen(Effect.logInfo("Handing this server over to the background service.")),
      Effect.andThen(serverExit.pipe(Effect.delay(EXIT_AFTER_REPLY))),
      // Not `catch`: a defect or interrupt would leave `installing`, which refuses every retry.
      Effect.onError((cause) =>
        Ref.set(
          state,
          Option.match(Cause.findErrorOption(cause), {
            onNone: () =>
              failure(
                "command-failed",
                `Turning on the background service stopped unexpectedly. Service log: ${service.logPath}`,
              ),
            onSome: (error) => failureOf(error, service.logPath),
          }),
        ).pipe(
          Effect.andThen(Effect.logWarning("Could not turn on the background service.", { cause })),
        ),
      ),
    );

  const turnOn = Effect.gen(function* () {
    const read = yield* bootService.status.pipe(Effect.result);
    if (read._tag === "Failure") {
      yield* Ref.set(state, failureOf(read.failure, undefined));
      return;
    }
    const service = read.success;
    if (!service.supported) return yield* refuse("no-service-manager");
    if (service.otherBaseDir !== undefined) return;
    if (underService) {
      yield* bootService
        .setStartAtBoot(true)
        .pipe(Effect.catch((error) => Ref.set(state, failureOf(error, service.logPath))));
      return;
    }
    yield* Ref.set(state, { _tag: "installing" });
    yield* handOver(service).pipe(Effect.forkIn(scope));
  });

  const turnOff = Effect.gen(function* () {
    const read = yield* bootService.status.pipe(Effect.result);
    if (read._tag === "Failure") {
      yield* Ref.set(state, failureOf(read.failure, undefined));
      return;
    }
    const service = read.success;
    if (!service.supported || !service.installed || service.otherBaseDir !== undefined) return;
    yield* bootService
      .setStartAtBoot(false)
      .pipe(Effect.catch((error) => Ref.set(state, failureOf(error, service.logPath))));
  });

  const setEnabled: BootServiceControl["Service"]["setEnabled"] = Effect.fn(
    "BootServiceControl.setEnabled",
  )(function* (input) {
    if (hostingUnavailable !== undefined) return yield* refuse(hostingUnavailable);
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        // Turning off mid-hand-over would race the enable the install is about to run.
        if ((yield* Ref.get(state))._tag === "installing") return yield* refuse("busy");
        yield* Ref.set(state, { _tag: "idle" });
        yield* input.enabled ? turnOn : turnOff;
      }),
    );
    return yield* status;
  });

  return BootServiceControl.of({ status, setEnabled });
});

export const layer = Layer.effect(BootServiceControl, make);
