import { PortSchema } from "@t3tools/contracts";
import { DEFAULT_TAILSCALE_SERVE_PORT, makeTailscaleServeOwner } from "@t3tools/tailscale";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import { FetchHttpClient } from "effect/http";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { buildPairingUrl, renderTerminalQrCode } from "../startupAccess.ts";
import { checkTailscaleServe, type TailscaleServeCheck } from "../tailscaleServe.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliState from "../cloud/CliState.ts";
import { CLOUD_ENDPOINT_RUNTIME_CONFIG, CLOUD_LINK_REVOKED } from "../cloud/config.ts";
import { hasCloudPublicConfig } from "../cloud/publicConfig.ts";
import { compareExactServiceVersions } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import {
  connectSubcommands,
  disconnectCloud,
  headlessFlag,
  prepareConnectLink,
  requireConnectAllowed,
  runCloudCommand,
  waitForReachability,
} from "./connect.ts";
import {
  connectRequestCommand,
  hostRequestFlags,
  requestHostEnrollment,
} from "./connectRequest.ts";
import { resolveHostCliCommand, resolveHostCliHint } from "./invocation.ts";
import * as CliService from "./service.ts";

type Route = "connect" | "tailscale" | "lan";
type Routes = Readonly<Record<Route, boolean>>;

/** How other devices reach this machine now. */
interface Setup {
  readonly service: BootService.BootServiceStatus;
  /** Null in builds without T3 Connect. Off when T3 Connect revoked the link. */
  readonly connect: boolean | null;
  /** T3 Connect revoked the link; `t3 connect` links again. */
  readonly connectRevoked: boolean;
  readonly tailscale: boolean;
  readonly tailscalePort: number;
  readonly lan: boolean;
  /** An installed service with no T3CODE_LAN or T3CODE_HOST keeps the old default: on. */
  readonly lanFromOldDefault: boolean;
  readonly host: string | undefined;
}

/**
 * T3 Connect is on when this CLI asked for a managed link, or when the desktop or
 * web app made one: that saves the tunnel config but no CLI marker. Revoked is off.
 */
export const connectEnabled = (link: {
  readonly cliDesired: boolean;
  readonly cliMode: CliState.CliDesiredLinkMode;
  readonly managedTunnel: boolean;
  readonly revoked: boolean;
}) =>
  // The server starts no tunnel for a CLI publish-only link, even with an old tunnel config.
  !link.revoked && (link.cliDesired ? link.cliMode === "managed" : link.managedTunnel);

const readSetup = Effect.fn("cli.up.read_setup")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const service = yield* (yield* BootService.BootService).status;
  const { entries } = yield* CliService.readServiceEnv(baseDir);
  // Parsed as the server parses it.
  const { lan, tailscale, tailscalePort } = yield* Config.all({
    lan: Config.Boolean("T3CODE_LAN").pipe(Config.option),
    tailscale: Config.Boolean("T3CODE_TAILSCALE_SERVE").pipe(Config.withDefault(false)),
    tailscalePort: Config.Port("T3CODE_TAILSCALE_SERVE_PORT").pipe(
      Config.withDefault(DEFAULT_TAILSCALE_SERVE_PORT),
    ),
  }).parse(ConfigProvider.fromEnv({ env: entries }));
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const connectRevoked =
    hasCloudPublicConfig && Option.isSome(yield* secrets.get(CLOUD_LINK_REVOKED));
  const connect = hasCloudPublicConfig
    ? connectEnabled({
        cliDesired: yield* CliState.readCliDesiredCloudLink,
        cliMode: yield* CliState.readCliDesiredLinkMode,
        managedTunnel: Option.isSome(yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG)),
        revoked: connectRevoked,
      })
    : null;
  // Another home's service doesn't read this home's service.env.
  const servesThisHome = service.installed && service.otherBaseDir === undefined;
  return {
    service,
    connect,
    connectRevoked,
    tailscale,
    tailscalePort,
    lan: Option.getOrElse(lan, () => servesThisHome),
    lanFromOldDefault: Option.isNone(lan) && servesThisHome && entries.T3CODE_HOST === undefined,
    host: entries.T3CODE_HOST,
  } satisfies Setup;
});

/**
 * The routes `t3 up` starts from. With no route flag it asks about every
 * route, starting a machine with no service from T3 Connect. Any route flag
 * means it asks nothing and keeps the routes not named as they are.
 */
export const planRoutes = (
  setup: Pick<Setup, "connect" | "tailscale" | "lan"> & { readonly installed: boolean },
  flags: Readonly<Record<Route, Option.Option<boolean>>>,
) => {
  const ask =
    Option.isNone(flags.connect) && Option.isNone(flags.tailscale) && Option.isNone(flags.lan);
  const start = {
    connect: setup.connect === true || (ask && !setup.installed && setup.connect !== null),
    tailscale: setup.tailscale,
    lan: setup.lan,
  };
  return {
    routes: {
      connect: Option.getOrElse(flags.connect, () => start.connect),
      tailscale: Option.getOrElse(flags.tailscale, () => start.tailscale),
      lan: Option.getOrElse(flags.lan, () => start.lan),
    } satisfies Routes,
    ask: ask
      ? (["connect", "tailscale", "lan"] as const).filter(
          (r) => r !== "connect" || setup.connect !== null,
        )
      : [],
  };
};

const needsRestart = (before: Setup, after: Routes, tailscalePort: number) =>
  after.lan !== before.lan ||
  after.tailscale !== before.tailscale ||
  (after.tailscale && tailscalePort !== before.tailscalePort) ||
  (after.connect && !before.connect);

const CHOICES = {
  connect: { title: "T3 Connect", description: "Creates a tunnel to control your PC." },
  tailscale: {
    title: "Tailscale HTTPS",
    description: "Pair over your tailnet. No T3 account or LAN access needed.",
  },
  lan: { title: "Local network", description: "Pair over HTTP on your LAN or tailnet." },
} satisfies Record<Route, { readonly title: string; readonly description: string }>;

/** The commands hints name, run with the caller's --base-dir and launcher. */
const resolveHints = Effect.fn("cli.up.resolve_hints")(function* (baseDir: Option.Option<string>) {
  const command = (subcommand: string, args: ReadonlyArray<string> = []) =>
    resolveHostCliHint(subcommand, baseDir, args);
  return {
    run: yield* command(""),
    pair: yield* command("pair"),
    up: yield* command("up"),
    upNoLan: yield* command("up", ["--no-lan"]),
    connect: yield* command("connect"),
  };
});
type Hints = Effect.Success<ReturnType<typeof resolveHints>>;

const checkServiceTailscale = Effect.fn("cli.up.checkServiceTailscale")(function* (input: {
  statePath: string;
  port: number;
  environmentId: string;
  waitForStart: boolean;
}) {
  const runtime = yield* readLiveServerRuntimeState(input.statePath).pipe(
    Effect.map((state) => {
      if (Option.isNone(state) || !state.value.serviceManaged) return undefined;
      const serve = state.value.tailscaleServe;
      return serve?.port === input.port && serve.environmentId === input.environmentId
        ? serve
        : undefined;
    }),
    Effect.repeat({
      while: (serve) => !serve || serve.status === "starting",
      times: input.waitForStart ? 60 : 0,
      schedule: Schedule.spaced("500 millis"),
    }),
  );
  return yield* checkTailscaleServe(runtime, true);
});

const formatSetup = (setup: Setup, hints: Hints, check?: TailscaleServeCheck) => {
  const { service } = setup;
  const tailscale = !setup.tailscale
    ? "off"
    : check === undefined
      ? `enabled · port ${setup.tailscalePort}`
      : check.status === "ready"
        ? check.url
        : `not ready · ${check.message}`;
  // A separate service doesn't use this home's settings. A live foreground host still can.
  if (service.otherBaseDir !== undefined) {
    return [
      `  ${"Service".padEnd(17)}installed for another T3 home · ${service.otherBaseDir}`,
      ...(check ? [`  ${"Tailscale HTTPS".padEnd(17)}${tailscale}`] : []),
      "",
      `Pass \`${BootService.formatBootServiceBaseDirOption(service.otherBaseDir)}\` to manage it.`,
    ].join("\n");
  }
  const rows: ReadonlyArray<readonly [string, string]> = [
    [
      "Service",
      !service.supported
        ? "unavailable"
        : service.installed
          ? `installed · t3@${service.installedVersion ?? packageJson.version}`
          : "not installed",
    ],
    ...(setup.connect === null
      ? []
      : [
          [
            "T3 Connect",
            setup.connect
              ? "on · your T3 account"
              : setup.connectRevoked
                ? `off · link revoked. Run \`${hints.connect}\`.`
                : "off",
          ] as const,
        ]),
    ["Tailscale HTTPS", tailscale],
    [
      "Local network",
      setup.host !== undefined
        ? `overridden · T3CODE_HOST=${setup.host}`
        : setup.lanFromOldDefault
          ? "on · kept from an older install"
          : setup.lan
            ? "on · pairing code only"
            : "off",
    ],
  ];
  const notes = [
    ...(setup.host === undefined && setup.lan
      ? ["Anyone on your LAN or tailnet can reach the port. A pairing code is the only lock."]
      : []),
    ...(setup.lanFromOldDefault
      ? [`Older installs keep LAN access on. Turn it off: \`${hints.upNoLan}\`.`]
      : []),
  ];
  return [
    ...rows.map(([label, value]) => `  ${label.padEnd(17)}${value}`),
    ...(notes.length === 0 ? [] : ["", ...notes]),
  ].join("\n");
};

const formatNextSteps = (
  routes: Routes,
  serviceInstalled: boolean,
  hints: Hints,
  offerPair = true,
) =>
  [
    ...(routes.connect
      ? ["On your other device, sign in to T3 Connect with the same account."]
      : []),
    ...(offerPair && ((routes.tailscale && serviceInstalled) || routes.lan)
      ? [`Run \`${hints.pair}\`. Use the code on your other device.`]
      : []),
    ...(routes.connect || routes.lan || routes.tailscale
      ? []
      : [
          serviceInstalled
            ? "Remote access is off. T3 Code still runs here in the background."
            : `Remote access is off. Run \`${hints.run}\` to use T3 Code here.`,
        ]),
  ].join("\n");

const interactiveTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

const setUp = Effect.fn("cli.up")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly connect: Option.Option<boolean>;
  readonly lan: Option.Option<boolean>;
  readonly tailscale: Option.Option<boolean>;
  readonly tailscaleServePort: Option.Option<number>;
  readonly yes: boolean;
  readonly headless: boolean;
}) {
  const { baseDir, stateDir, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  const service = yield* BootService.BootService;
  const baseDirArgs = Option.match(flags.baseDir, {
    onNone: () => [],
    onSome: (dir) => ["--base-dir", dir],
  });
  const hints = yield* resolveHints(flags.baseDir);
  const before = yield* readSetup();
  // Before any question or write: install would refuse only after both.
  if (before.service.otherBaseDir !== undefined) {
    return yield* new BootService.BootServiceOtherBaseDirError({
      installedBaseDir: before.service.otherBaseDir,
      baseDir,
    });
  }
  if (before.connect === null && Option.getOrElse(flags.connect, () => false)) {
    return yield* new CliError.UserError({
      cause: "connect",
      userMessage: "T3 Connect is unavailable in this build.",
    });
  }

  if (Option.isSome(flags.tailscaleServePort) && !Option.getOrElse(flags.tailscale, () => false)) {
    return yield* new CliError.UserError({
      cause: "tailscale-serve-port",
      userMessage: "Use --tailscale-serve-port with --tailscale.",
    });
  }
  const tailscalePort = Option.getOrElse(flags.tailscaleServePort, () => before.tailscalePort);
  const current = {
    connect: before.connect === true,
    tailscale: before.tailscale,
    lan: before.lan,
  };
  // A publish-only link is not "on", but a rollback must put it back.
  const priorPublishOnly =
    hasCloudPublicConfig &&
    (yield* CliState.readCliDesiredCloudLink) &&
    (yield* CliState.readCliDesiredLinkMode) === "publish_only";
  const plan = planRoutes({ ...before, installed: before.service.installed }, flags);
  const interactive = !flags.yes && interactiveTerminal();
  let routes = plan.routes;
  if (plan.ask.length > 0 && interactive) {
    if (before.service.installed)
      yield* Console.log(`Current setup\n${formatSetup(before, hints)}\n`);
    const picked = yield* Prompt.run(
      Prompt.MultiSelect({
        message: "Allow connections through:",
        selectAll: "Select all",
        selectNone: "Clear all",
        inverseSelection: "Invert selection",
        choices: plan.ask.map((route) => ({
          ...CHOICES[route],
          value: route,
          selected: plan.routes[route],
        })),
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(null) }));
    if (picked === null) return yield* Console.log("Nothing changed.");
    routes = {
      connect: picked.includes("connect"),
      tailscale: picked.includes("tailscale"),
      lan: picked.includes("lan"),
    };
  } else if (plan.ask.length > 0 && !flags.yes && !before.service.installed) {
    return yield* new CliError.UserError({
      cause: "routes",
      userMessage: `No terminal. Choose access with ${
        before.connect === null ? "--tailscale or --lan" : "--connect, --tailscale, or --lan"
      }, or use --yes for the default. See \`t3 up --help\`.`,
    });
  }
  // An earlier restart may have been queued or skipped after service.env was saved.
  const running = Option.getOrUndefined(yield* readLiveServerRuntimeState(serverRuntimeStatePath));
  const serveOutOfSync =
    running?.serviceManaged === true &&
    (Option.isSome(flags.tailscale) || (interactive && plan.ask.length > 0)) &&
    running.tailscaleServe?.port !== (routes.tailscale ? tailscalePort : undefined);
  if (routes.connect && !current.connect) yield* requireConnectAllowed;
  if (
    (routes.lan && !current.lan) ||
    (routes.tailscale &&
      (!current.tailscale || before.tailscalePort !== tailscalePort || serveOutOfSync))
  ) {
    const policy = yield* ManagedPolicy.ManagedPolicy;
    if (!ManagedLimits.allowsRemoteClients(policy)) {
      return yield* ManagedLimits.refuseRemoteClients(policy);
    }
  }
  const owner = yield* makeTailscaleServeOwner(stateDir);
  const warned = new Set<string>();
  const retirePort = Effect.fn("cli.up.retirePort")(function* (port: number) {
    const pending = yield* owner.release(port, routes.tailscale ? undefined : "disable");
    for (const address of pending) {
      if (warned.has(address)) continue;
      warned.add(address);
      yield* Console.warn(
        `Tailscale cleanup is pending for ${address}. T3 Code will keep its local port reserved. To remove that route, switch to its Tailscale profile and run \`${hints.up} --no-tailscale\` again.`,
      );
    }
  });
  // The desktop and foreground server can share a home with the service, but each has its own settings.
  const retirePreviousRoute = Effect.fn("cli.up.retirePreviousRoute")(function* () {
    if (
      !serveOutOfSync &&
      (routes.tailscale
        ? tailscalePort === before.tailscalePort
        : !current.tailscale && Option.isNone(flags.tailscale))
    )
      return;
    // Confirmation or browser sign-in may have outlived the original service.
    const active = Option.getOrUndefined(yield* readLiveServerRuntimeState(serverRuntimeStatePath));
    if (active && !active.serviceManaged) {
      if (active.tailscaleServe)
        return yield* new CliError.UserError({
          cause: "foreground",
          userMessage:
            "This host runs Tailscale outside the background service. Turn it off in Sharing & access or stop the foreground server first.",
        });
      return;
    }
    const saved = yield* owner.read;
    const retiring = new Set(saved.map((route) => route.servePort));
    if (routes.tailscale) retiring.delete(tailscalePort);
    for (const port of retiring) yield* retirePort(port);
    return retiring;
  });
  // Nothing to run in the background, but a route left on still gets turned off.
  if (!before.service.installed && !routes.connect && !routes.lan && !routes.tailscale) {
    yield* retirePreviousRoute();
    if (current.connect || before.connectRevoked) {
      yield* disconnectCloud({ clearAuthorization: false });
    }
    if (current.lan || current.tailscale) {
      yield* CliService.writeServiceEnv(baseDir, {
        ...(current.lan ? { T3CODE_LAN: "false" } : {}),
        ...(current.tailscale ? { T3CODE_TAILSCALE_SERVE: "false" } : {}),
      });
    }
    return yield* Console.log(formatNextSteps(routes, false, hints));
  }
  const { installedVersion } = before.service;
  const newer =
    installedVersion !== undefined &&
    compareExactServiceVersions(installedVersion, packageJson.version) > 0;
  // Asked before anything changes, so a declined restart leaves service.env
  // matching what the running service read when it started.
  // A stopped service of this version is not current, so reconcile starts it;
  // a newer one is left alone and needs this restart to start.
  const stopped = before.service.problems?.includes("service-stopped") === true;
  const restart =
    before.service.installed &&
    (before.service.current || newer) &&
    (needsRestart(before, routes, tailscalePort) || serveOutOfSync || stopped);
  // An older or broken service is reinstalled, which restarts it too.
  const update = before.service.installed && !before.service.current && !newer && !stopped;
  if ((restart || update) && interactive && !stopped) {
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({
        message: update
          ? "Update and restart T3 Code? Running agent turns will stop."
          : "Apply changes and restart? Running agent turns will stop.",
        initial: true,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) return yield* Console.log("Nothing changed.");
  }

  // Keep Serve available through sign-in. Only activate Connect once cleanup succeeds.
  const link =
    routes.connect && !current.connect
      ? yield* prepareConnectLink({ headless: flags.headless, installRelayClient: true })
      : undefined;
  if (link === null) return;
  const retiringPorts = yield* retirePreviousRoute();
  if (link) {
    yield* link.activate;
    yield* Console.log(`✓ Signed in to T3 Connect${link.identity ? ` as ${link.identity}` : ""}`);
  }
  // A running server unlinks live; when that fails, only a restart stops its tunnel.
  const unlinkFailed =
    !routes.connect && (current.connect || before.connectRevoked)
      ? (yield* disconnectCloud({ clearAuthorization: false })).status === "failed"
      : false;
  const previous = (yield* CliService.readServiceEnv(baseDir)).entries;
  const changes = {
    T3CODE_LAN: String(routes.lan),
    ...(routes.tailscale !== current.tailscale || Option.isSome(flags.tailscale)
      ? { T3CODE_TAILSCALE_SERVE: String(routes.tailscale) }
      : {}),
    ...(Option.isSome(flags.tailscaleServePort)
      ? { T3CODE_TAILSCALE_SERVE_PORT: String(tailscalePort) }
      : {}),
  };
  // Also with no service manager: the file records the choice that `t3 status` shows.
  yield* CliService.writeServiceEnv(baseDir, changes);
  // Restore only the settings we changed if the service fails to start.
  // A new T3 Connect link is undone too, with any tunnel the failed start saved, so a
  // rerun sees it as a change and restarts. The sign-in stays.
  const restoreServiceEnv = before.service.installed
    ? CliService.writeServiceEnv(
        baseDir,
        Object.fromEntries(Object.keys(changes).map((key) => [key, previous[key]])),
      ).pipe(
        Effect.andThen(
          !routes.connect || current.connect
            ? Effect.void
            : priorPublishOnly
              ? CliState.setCliDesiredCloudLink(true, "publish_only")
              : disconnectCloud({ clearAuthorization: false }).pipe(Effect.asVoid),
        ),
      )
    : Effect.void;
  // A failed update or restart may still have started the service with the new
  // settings, so restart it once more on the old ones.
  const rollBack = before.service.installed
    ? restoreServiceEnv.pipe(Effect.andThen(service.restart.pipe(Effect.ignore)))
    : Effect.void;
  if (before.host !== undefined) {
    yield* Console.warn(
      `T3CODE_HOST=${before.host} in service.env overrides the network choice. Remove it to apply it.`,
    );
  }

  const printServeCommand = Effect.fn(function* (reason: string) {
    const { command } = yield* resolveHostCliCommand("serve", [
      ...baseDirArgs,
      // Explicit either way, so a T3CODE_LAN in the shell cannot override the choice.
      routes.lan ? "--lan" : "--no-lan",
      ...(routes.tailscale
        ? ["--tailscale-serve", "--tailscale-serve-port", String(tailscalePort)]
        : ["--no-tailscale-serve"]),
    ]);
    yield* Console.log(`${reason} Keep this command running:\n  ${command}`);
    // A host wins over --lan and --no-lan, as it does in service.env.
    const shellHost = (yield* HostProcess.Environment).T3CODE_HOST;
    if (shellHost !== undefined) {
      yield* Console.warn(
        `T3CODE_HOST=${shellHost} in this shell overrides that choice. Unset it before you run the command.`,
      );
    }
  });
  let started = false;
  let deferred = false;
  if (!before.service.supported) {
    yield* printServeCommand("Background service unavailable.");
  } else {
    if (newer) {
      yield* Console.log(`Keeping installed service version t3@${installedVersion}.`);
    }
    if (update && !interactive) {
      yield* Console.log("Updating T3 Code. Running agent turns will stop.");
    }
    const result = newer
      ? ({ changed: false } as const)
      : yield* CliService.reconcileService().pipe(
          Effect.catchTags({
            BootServicePrerequisiteError: (error) => Effect.succeed({ failed: error.message }),
            BootServiceUnsupportedError: (error) => Effect.succeed({ failed: error.message }),
          }),
          Effect.tapError(() => rollBack),
        );
    if ("failed" in result && before.service.installed) {
      // The old service still runs, so a foreground server would clash with it.
      yield* restoreServiceEnv;
      yield* Console.log(
        `Service setup failed: ${result.failed} Fix that, then run \`${hints.up}\` again.`,
      );
    } else if ("failed" in result) {
      yield* printServeCommand(`Service setup failed: ${result.failed}`);
    } else if (result.changed) {
      yield* Console.log(CliService.formatServiceChange(result));
      deferred = result.plan.handedOff === true;
      started = !deferred;
    } else if (restart || (unlinkFailed && before.service.installed)) {
      const confirmed =
        restart ||
        !interactive ||
        (yield* Prompt.run(
          Prompt.Confirm({
            message:
              "The running service still has T3 Connect on. Restart it? Running agent turns will stop.",
            initial: true,
          }),
        ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) })));
      if (!confirmed) {
        const { command } = yield* resolveHostCliCommand("service restart", baseDirArgs);
        yield* Console.log(`Run \`${command}\` to turn T3 Connect off.`);
      } else {
        if (!interactive && !stopped) {
          yield* Console.log("Restarting T3 Code. Running agent turns will stop.");
        }
        const outcome = yield* service.restart.pipe(Effect.tapError(() => rollBack));
        if (outcome === "queued") {
          yield* Console.log("Restart queued. This session will disconnect.");
        }
        if (outcome === "skipped") {
          yield* Console.log(
            "The installed service was not restarted. Run `t3 service status` to see why.",
          );
        }
        started = outcome === "restarted";
        deferred = !started;
      }
    }
  }
  if (started && routes.connect && !current.connect) yield* waitForReachability();

  if (started && retiringPorts) {
    for (const port of retiringPorts) yield* retirePort(port);
  }
  const after = yield* readSetup();
  if (deferred) {
    yield* Console.log(
      "Saved access settings will take effect after the service restarts." +
        (after.tailscale ? ` Then run \`${hints.pair}\`.` : ""),
    );
    return;
  }
  const choseTailscale = Option.isSome(flags.tailscale) || (!current.tailscale && interactive);
  let check: TailscaleServeCheck | undefined;
  if (
    choseTailscale &&
    routes.tailscale &&
    after.tailscale &&
    after.service.installed &&
    after.tailscalePort === tailscalePort
  ) {
    yield* Console.log("Checking Tailscale HTTPS...");
    const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
    check = yield* checkServiceTailscale({
      statePath: serverRuntimeStatePath,
      port: tailscalePort,
      environmentId: yield* identity.getEnvironmentId,
      waitForStart: started,
    });
  }
  // A script gets the pair command. Only the setup terminal gets a new credential.
  const offerPair = check === undefined || (!interactive && check.status === "ready");
  const next = formatNextSteps(
    { connect: after.connect === true, tailscale: after.tailscale, lan: after.lan },
    after.service.installed,
    hints,
    offerPair,
  );
  yield* Console.log(
    `\nThis machine\n${formatSetup(after, hints, check)}${next ? "\n\n" + next : ""}`,
  );
  if (interactive && check?.status === "ready") {
    const issued = yield* (yield* EnvironmentAuth.EnvironmentAuth).issuePairingCredential({
      label: "t3 up --tailscale",
    });
    const link = buildPairingUrl(check.url, issued.credential, check.environmentId);
    yield* Console.log(
      [
        "",
        "Scan with T3 Code on another device on your tailnet.",
        renderTerminalQrCode(link),
        "",
        `Pairing URL: ${link}`,
        `App link: ${buildPairingAppLink(link)}`,
        `Expires: ${DateTime.formatIso(issued.expiresAt)}`,
        `For another device, run \`${hints.pair}\`.`,
      ].join("\n"),
    );
  } else if (check && check.status !== "ready") {
    return yield* new CliError.UserError({
      cause: check.status,
      userMessage: `Once Tailscale is ready, run \`${hints.pair}\`.`,
    });
  }
});

export const upCommand = Command.make("up", {
  ...projectLocationFlags,
  connect: Flag.Boolean("connect").pipe(
    Flag.withDescription(
      "Allow access through T3 Connect with your T3 account. Turn off with --no-connect.",
    ),
    Flag.optional,
  ),
  tailscale: Flag.Boolean("tailscale").pipe(
    Flag.withDescription(
      "Pair over Tailscale HTTPS without opening LAN access. Turn off with --no-tailscale.",
    ),
    Flag.optional,
  ),
  tailscaleServePort: Flag.Int("tailscale-serve-port").pipe(
    Flag.withSchema(PortSchema),
    Flag.withDescription("HTTPS port to use with --tailscale. Defaults to 443 on a new machine."),
    Flag.optional,
  ),
  lan: Flag.Boolean("lan").pipe(
    Flag.withDescription(
      "Allow LAN and tailnet connections. Anyone there can reach the port; a pairing code is the only lock. Turn off with --no-lan.",
    ),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription(
      "Ask nothing. Keep the access settings; a new machine gets T3 Connect. A restart stops running agent turns.",
    ),
    Flag.withDefault(false),
  ),
  headless: headlessFlag,
}).pipe(
  Command.withShortDescription("Set up remote access and the T3 Code background service."),
  Command.withDescription(
    "Set up remote access and the T3 Code background service. Access flags skip the question, and routes not named keep their settings. Without a terminal, a needed restart runs without asking and stops running agent turns.",
  ),
  Command.withExamples([
    { command: "t3 up", description: "Choose remote access." },
    { command: "t3 up --connect", description: "Turn on T3 Connect. Keep other settings." },
    { command: "t3 up --tailscale", description: "Set up HTTPS on your tailnet." },
    { command: "t3 up --lan", description: "Allow LAN access with pairing codes." },
    { command: "t3 up --no-lan", description: "Stop LAN access." },
    { command: "t3 up --yes", description: "Take the defaults with no questions." },
    { command: "t3 status --json", description: "Read the settings from a script." },
  ]),
  Command.withHandler((flags) => runCloudCommand(flags, setUp(flags), { quietLogs: true })),
);

export const connectCommand = Command.make("connect", {
  ...projectLocationFlags,
  headless: headlessFlag,
  ...hostRequestFlags,
}).pipe(
  Command.withDescription(
    "Set up T3 Connect for this machine. Same as `t3 up --connect`. With --for, ask a signed-in device to add it instead of signing in here.",
  ),
  Command.withExamples([
    { command: "t3 connect", description: "Sign in here and turn on T3 Connect." },
    {
      command: "t3 connect --for you@example.com --json",
      description: "Ask to join that account. Approve from a signed-in device, even hours later.",
    },
    { command: "t3 connect request status", description: "Check that request." },
  ]),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        if (Option.isSome(flags.for)) {
          return yield* requestHostEnrollment({
            baseDir: flags.baseDir,
            address: flags.for.value,
            json: flags.json,
          });
        }
        if (flags.json) {
          return yield* new CliError.UserError({
            cause: "connect",
            userMessage: "--json needs --for.",
          });
        }
        return yield* setUp({
          ...flags,
          connect: Option.some(true),
          tailscale: Option.none(),
          tailscaleServePort: Option.none(),
          lan: Option.none(),
          yes: false,
        });
      }),
      { quietLogs: true },
    ),
  ),
  Command.withSubcommands([...connectSubcommands, connectRequestCommand]),
);

/** `t3 status --json`, for scripts and agents. */
const setupJson = (setup: Setup, check?: TailscaleServeCheck) =>
  JSON.stringify(
    {
      service: {
        supported: setup.service.supported,
        installed: setup.service.installed,
        installedVersion: setup.service.installedVersion ?? null,
        otherBaseDir: setup.service.otherBaseDir ?? null,
      },
      connect:
        setup.connect === null ? null : { enabled: setup.connect, revoked: setup.connectRevoked },
      tailscale: {
        enabled: setup.tailscale,
        port: setup.tailscalePort,
        ...(check?.status === "ready" ? { status: check.status, url: check.url } : check),
      },
      lan: {
        enabled: setup.lan,
        inheritedDefault: setup.lanFromOldDefault,
        hostOverride: setup.host ?? null,
      },
    },
    null,
    2,
  );

export const statusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print settings and Tailscale HTTPS status as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Show service setup and remote access settings."),
  Command.withExamples([
    { command: "t3 status", description: "Show the settings." },
    { command: "t3 status --json", description: "Print them for scripts and agents." },
  ]),
  Command.withHandler(
    Effect.fn("cli.status")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: flags.json,
      });
      // Only what readSetup reads: no database, unlike the T3 Connect commands.
      const saved = yield* readSetup().pipe(
        Effect.provide(
          Layer.merge(CliService.layer(config), ServerSecretStore.layer).pipe(
            Layer.provideMerge(ServerConfig.layer(config)),
          ),
        ),
      );
      // Desktop and foreground hosts can manage Serve without a service.env file.
      const state = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
      const runtime = Option.getOrUndefined(state)?.tailscaleServe;
      const setup = runtime ? { ...saved, tailscale: true, tailscalePort: runtime.port } : saved;
      const check =
        runtime || (saved.tailscale && saved.service.otherBaseDir === undefined)
          ? yield* checkTailscaleServe(runtime).pipe(Effect.provide(FetchHttpClient.layer))
          : undefined;
      if (flags.json) return yield* Console.log(setupJson(setup, check));
      const hints = yield* resolveHints(flags.baseDir);
      yield* Console.log(
        setup.service.otherBaseDir !== undefined
          ? `This machine\n${formatSetup(setup, hints, check)}`
          : `This machine\n${formatSetup(setup, hints, check)}\n\nChange access: \`${hints.up}\`.`,
      );
    }),
  ),
);
