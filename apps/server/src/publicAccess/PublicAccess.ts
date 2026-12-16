/**
 * PublicAccess - the one public base URL of this host: a URL set by hand, or the URL of a tunnel
 * the server started from a CLI the user installed. Webhook URLs and pairing links use it.
 * Fork-owned; replaces T3 Connect's public address.
 *
 * @module PublicAccess
 */
import {
  type PublicAccessSettings,
  PublicAccessTunnelProvider,
  PublicAccessTunnelSettings,
  type PublicAccessStatus,
  ServerPublicAccess,
} from "@t3tools/contracts";
import { normalizePublicUrl } from "@t3tools/shared/publicUrl";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readTailscaleStatus } from "@t3tools/tailscale";

import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  describeTunnelExit,
  foregroundTunnelCommand,
  funnelNeedsApproval,
  funnelOffArgs,
  funnelOnArgs,
  funnelPort,
  funnelUrlFor,
  normalizePublicAccess,
  parseFunnelUrl,
  parseTunnelUrl,
  readZrokUrl,
  validatePublicAccess,
  type ForegroundTunnel,
  type LocalTarget,
  type TunnelCommand,
} from "./tunnelProviders.ts";

/** The file `t3 status` and `t3 pair` read while the server runs. */
export const PUBLIC_ACCESS_STATE_FILE = "public-access.json";
/** The Funnel port this host opened; Funnel outlives the server. */
export const FUNNEL_MARKER_FILE = "public-access-funnel.json";
const CHILD_MARKER_FILE = "public-access-child.json";

const URL_WAIT = Duration.seconds(45);
const MAX_CONSECUTIVE_FAILURES = 5;
const HEALTHY_RUN = Duration.minutes(1);
const FUNNEL_TIMEOUT = Duration.seconds(30);

/** The arguments let a later start tell the CLI it ran from another process that reuses the PID. */
const ChildMarker = Schema.Struct({
  pid: Schema.Int,
  provider: PublicAccessTunnelProvider,
  args: Schema.Array(Schema.String),
});
const encodeChildMarker = Schema.encodeEffect(Schema.fromJsonString(ChildMarker));
const decodeChildMarker = Schema.decodeEffect(Schema.fromJsonString(ChildMarker));
const encodeStateJson = Schema.encodeEffect(Schema.fromJsonString(ServerPublicAccess));
const sameStatus = Schema.toEquivalence(ServerPublicAccess);
const sameTunnel = Schema.toEquivalence(Schema.UndefinedOr(PublicAccessTunnelSettings));

export class PublicAccessError extends Schema.TaggedError<PublicAccessError>()(
  "PublicAccessError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const isMissingCli = (cause: unknown) =>
  PlatformError.isPlatformError(cause)
    ? cause.reason._tag === "NotFound" ||
      (cause.reason._tag === "BadResource" &&
        cause.reason.cause instanceof Error &&
        "code" in cause.reason.cause &&
        cause.reason.cause.code === "ENOTDIR")
    : cause instanceof Error && "code" in cause && cause.code === "ENOTDIR";

export class PublicAccess extends Context.Service<
  PublicAccess,
  {
    /** The URL webhooks and pairing links use, or none. */
    readonly resolveUrl: Effect.Effect<Option.Option<string>>;
    readonly status: Effect.Effect<ServerPublicAccess>;
    /** The status now, then every change. */
    readonly changes: Stream.Stream<ServerPublicAccess>;
    /** Writes the setting; `null` clears it. A tunnel starts or stops by itself. */
    readonly set: (
      value: PublicAccessSettings | null,
    ) => Effect.Effect<
      ServerPublicAccess,
      PublicAccessError | ManagedLimits.ManagedPolicyRefusedError
    >;
    /**
     * Keeps the configured tunnel pointed at `local` until the scope closes, then stops it and
     * turns off the Funnel it opened.
     */
    readonly supervise: (local: LocalTarget) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/publicAccess/PublicAccess") {}

/** What the config stream reads; without a server (in tests) public access is off. */
export class PublicAccessFeed extends Context.Reference<{
  readonly status: Effect.Effect<ServerPublicAccess>;
  readonly changes: Stream.Stream<ServerPublicAccess>;
}>("t3/publicAccess/PublicAccessFeed", {
  defaultValue: () => ({
    status: Effect.succeed<ServerPublicAccess>({ tunnel: { state: "off" } }),
    changes: Stream.empty,
  }),
}) {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const allowed = ManagedLimits.allowsPublicAccess(policy);
  const tunnelState = yield* SubscriptionRef.make<PublicAccessStatus>({ state: "off" });
  const stateFile = path.join(config.stateDir, PUBLIC_ACCESS_STATE_FILE);
  const funnelMarker = path.join(config.stateDir, FUNNEL_MARKER_FILE);
  const childMarker = path.join(config.stateDir, CHILD_MARKER_FILE);

  const readSetting = settings.getSettings.pipe(
    Effect.map((value) => value.publicAccess),
    Effect.orElseSucceed(() => undefined),
  );

  const snapshotOf = (
    setting: PublicAccessSettings | undefined,
    tunnel: PublicAccessStatus,
  ): ServerPublicAccess => {
    if (!allowed) {
      return {
        tunnel: { state: "off" },
        refusedBy: policy.document?.organization ?? "Your organization",
      };
    }
    // A tunnel wins over a manual URL; with one configured and not running there is no URL.
    const effective =
      setting?.tunnel !== undefined
        ? tunnel.state === "running"
          ? tunnel.url
          : undefined
        : setting?.url === undefined
          ? undefined
          : (() => {
              const parsed = normalizePublicUrl(setting.url);
              return parsed.ok ? parsed.url : undefined;
            })();
    return {
      ...(effective === undefined ? {} : { effectiveUrl: effective }),
      tunnel: setting?.tunnel === undefined ? { state: "off" } : tunnel,
    };
  };

  const status = Effect.all([readSetting, SubscriptionRef.get(tunnelState)]).pipe(
    Effect.map(([setting, tunnel]) => snapshotOf(setting, tunnel)),
  );

  const changes = Stream.merge(
    Stream.fromEffect(Effect.void),
    Stream.merge(
      settings.streamChanges.pipe(Stream.map(() => undefined)),
      SubscriptionRef.changes(tunnelState).pipe(Stream.map(() => undefined)),
    ),
  ).pipe(
    Stream.mapEffect(() => status),
    Stream.changesWith(sameStatus),
  );

  const writeStateFile = Effect.fn("PublicAccess.writeStateFile")(function* (
    value: ServerPublicAccess,
  ) {
    const text = yield* encodeStateJson(value);
    yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
    yield* fileSystem.writeFileString(stateFile, `${text}\n`);
  });

  const setTunnel = (value: PublicAccessStatus) => SubscriptionRef.set(tunnelState, value);

  const spawnFirst = Effect.fn("PublicAccess.spawnFirst")(function* (
    candidates: TunnelCommand["candidates"],
  ) {
    for (const candidate of candidates) {
      const spawned = yield* spawner
        .spawn(ChildProcess.make(candidate.executable, [...candidate.args], { stdin: "ignore" }))
        .pipe(
          Effect.map((handle) => Option.some({ handle, args: candidate.args })),
          Effect.catchDefect((cause) =>
            isMissingCli(cause) ? Effect.succeedNone : Effect.die(cause),
          ),
          Effect.catchIf(isMissingCli, () => Effect.succeedNone),
        );
      if (Option.isSome(spawned)) return spawned;
    }
    return Option.none();
  });

  /** One run of a foreground tunnel CLI: resolves with how it ended. */
  const runOnce = Effect.fn("PublicAccess.runOnce")(function* (
    tunnel: ForegroundTunnel,
    local: LocalTarget,
  ) {
    const command = foregroundTunnelCommand(tunnel, local);
    const spawned = yield* spawnFirst(command.candidates);
    if (Option.isNone(spawned)) return { kind: "cli-missing" as const };
    const child = spawned.value.handle;
    yield* encodeChildMarker({
      pid: Number(child.pid),
      provider: tunnel.provider,
      args: spawned.value.args,
    }).pipe(
      Effect.flatMap((text) => fileSystem.writeFileString(childMarker, text)),
      Effect.ignore,
    );
    yield* Effect.addFinalizer(() => fileSystem.remove(childMarker).pipe(Effect.ignore));
    const found = yield* Deferred.make<string>();
    const zrok = { armed: false };
    const onLine = (line: string) => {
      const url =
        tunnel.provider === "zrok"
          ? readZrokUrl(zrok, line)
          : parseTunnelUrl(tunnel.provider, line);
      return url === null
        ? Effect.void
        : Deferred.succeed(found, url).pipe(
            Effect.andThen(setTunnel({ state: "running", provider: tunnel.provider, url })),
            Effect.asVoid,
          );
    };
    const lines = (stream: Stream.Stream<Uint8Array, unknown>) =>
      stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(onLine), Effect.ignore);
    yield* Effect.forkScoped(lines(child.stdout));
    yield* Effect.forkScoped(lines(child.stderr));
    const startedAt = yield* Clock.currentTimeMillis;
    const exited = child.exitCode.pipe(
      Effect.map((code) => ({ kind: "exited" as const, code: Number(code) })),
      Effect.orElseSucceed(() => ({ kind: "exited" as const, code: -1 })),
    );
    const urlOrExit = yield* Effect.raceFirst(
      Deferred.await(found).pipe(Effect.as({ kind: "url" as const })),
      exited,
    ).pipe(Effect.timeoutOption(URL_WAIT));
    if (Option.isNone(urlOrExit)) return { kind: "no-url" as const };
    if (urlOrExit.value.kind === "exited") {
      return { kind: "exited" as const, code: urlOrExit.value.code, ranMs: 0 };
    }
    const end = yield* exited;
    return { ...end, ranMs: (yield* Clock.currentTimeMillis) - startedAt };
  }, Effect.scoped);

  const runForeground = Effect.fn("PublicAccess.runForeground")(function* (
    tunnel: ForegroundTunnel,
    local: LocalTarget,
  ) {
    let failures = 0;
    while (true) {
      yield* setTunnel({ state: "starting", provider: tunnel.provider });
      const outcome = yield* runOnce(tunnel, local).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("Tunnel helper could not start", { cause }).pipe(
              Effect.as({ kind: "spawn-failed" as const }),
            ),
        ),
      );
      if (outcome.kind === "cli-missing") {
        return yield* setTunnel({ state: "cli-missing", provider: tunnel.provider });
      }
      if (outcome.kind === "exited" && outcome.ranMs >= Duration.toMillis(HEALTHY_RUN)) {
        failures = 0;
      }
      failures += 1;
      const error =
        outcome.kind === "no-url"
          ? `Did not report a public URL within ${Duration.toSeconds(URL_WAIT)} seconds.`
          : outcome.kind === "exited"
            ? describeTunnelExit(tunnel, outcome.code)
            : "Could not be started.";
      yield* setTunnel({ state: "failed", provider: tunnel.provider, error });
      if (failures >= MAX_CONSECUTIVE_FAILURES) return;
      yield* Effect.sleep(Duration.seconds(Math.min(2 ** failures, 30)));
    }
  });

  const tailscaleExecutable = platform === "win32" ? "tailscale.exe" : "tailscale";

  const runTailscale = Effect.fn("PublicAccess.runTailscale")(
    function* (args: ReadonlyArray<string>) {
      const spawned = yield* spawnFirst([{ executable: tailscaleExecutable, args }]);
      if (Option.isNone(spawned)) return Option.none<{ code: number; output: string }>();
      const child = spawned.value.handle;
      const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
        stream.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (acc, chunk) => acc + chunk,
          ),
          Effect.orElseSucceed(() => ""),
        );
      const [stdout, stderr, code] = yield* Effect.all(
        [collect(child.stdout), collect(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      return Option.some({ code: Number(code), output: `${stdout}\n${stderr}` });
    },
    Effect.scoped,
    Effect.timeout(FUNNEL_TIMEOUT),
  );

  /** Funnel is configured once and detaches, so the port this server opened is remembered. */
  const readFunnelMarker = fileSystem.readFileString(funnelMarker).pipe(
    Effect.map((text) => {
      const port = Number.parseInt(text.trim(), 10);
      return Number.isInteger(port) ? port : null;
    }),
    Effect.orElseSucceed(() => null),
  );

  const reconcileFunnel = Effect.fn("PublicAccess.reconcileFunnel")(function* (
    wanted: number | null,
  ) {
    const previous = yield* readFunnelMarker;
    if (previous === null || previous === wanted) return;
    // Only the port this server opened: Tailscale Serve and other routes stay as they are.
    yield* runTailscale(funnelOffArgs(previous)).pipe(Effect.ignore);
    yield* fileSystem.remove(funnelMarker).pipe(Effect.ignore);
  });

  const stopOwnFunnel = Effect.gen(function* () {
    const port = yield* readFunnelMarker;
    if (port === null) return;
    yield* runTailscale(funnelOffArgs(port)).pipe(Effect.ignore);
    yield* fileSystem.remove(funnelMarker).pipe(Effect.ignore);
  });

  const runFunnel = Effect.fn("PublicAccess.runFunnel")(function* (
    tunnel: PublicAccessTunnelSettings,
    local: LocalTarget,
  ) {
    const port = funnelPort(tunnel);
    const fail = (error: string) =>
      setTunnel({ state: "failed", provider: "tailscale-funnel", error });
    yield* setTunnel({ state: "starting", provider: "tailscale-funnel" });
    if (config.tailscaleServeEnabled && port === config.tailscaleServePort) {
      return yield* fail(
        `Port ${port} is used by Tailscale Serve. Pick another Funnel port (8443 or 10000).`,
      );
    }
    // Remembered before Funnel turns on: a run cut short or timed out may still have turned it
    // on, and turning off a port nothing serves is harmless.
    yield* fileSystem.writeFileString(funnelMarker, String(port)).pipe(Effect.ignore);
    const ran = yield* runTailscale(funnelOnArgs(tunnel, local)).pipe(
      Effect.map(
        Option.match({
          onNone: () => ({ kind: "cli-missing" as const }),
          onSome: (result) => ({ kind: "ran" as const, ...result }),
        }),
      ),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.succeed(
            Cause.findErrorOption(cause).pipe(Option.exists(Cause.isTimeoutError))
              ? { kind: "timeout" as const }
              : { kind: "error" as const },
          ),
      ),
    );
    if (ran.kind === "cli-missing") {
      yield* fileSystem.remove(funnelMarker).pipe(Effect.ignore);
      return yield* setTunnel({ state: "cli-missing", provider: "tailscale-funnel" });
    }
    const approval = `Funnel may need approval for this device: run \`tailscale funnel ${port}\` once in a terminal.`;
    if (ran.kind === "timeout") {
      return yield* fail(
        `Tailscale did not answer within ${Duration.toSeconds(FUNNEL_TIMEOUT)} seconds. ${approval}`,
      );
    }
    if (ran.kind === "error") return yield* fail("Tailscale could not be started.");
    if (funnelNeedsApproval(ran.output)) {
      return yield* fail(`Funnel is not enabled for this device yet. ${approval}`);
    }
    if (ran.code !== 0) {
      return yield* fail(
        "Tailscale could not turn on Funnel. Check that you are signed in and that Funnel is allowed for this device in your tailnet's access controls.",
      );
    }
    const url =
      parseFunnelUrl(ran.output) ??
      (yield* readTailscaleStatus.pipe(
        Effect.map((tailscale) =>
          tailscale.magicDnsName === null ? null : funnelUrlFor(tailscale.magicDnsName, port),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.orElseSucceed(() => null),
      ));
    if (url === null) {
      return yield* fail("Funnel is on, but Tailscale did not report this device's public name.");
    }
    yield* setTunnel({ state: "running", provider: "tailscale-funnel", url });
  });

  const runTunnelFor = Effect.fn("PublicAccess.runTunnelFor")(
    function* (setting: PublicAccessSettings | undefined, local: LocalTarget) {
      const tunnel = allowed ? setting?.tunnel : undefined;
      const problem = tunnel === undefined ? null : validatePublicAccess({ tunnel });
      yield* reconcileFunnel(
        tunnel?.provider === "tailscale-funnel" && problem === null ? funnelPort(tunnel) : null,
      );
      if (tunnel === undefined) return yield* setTunnel({ state: "off" });
      if (problem !== null) {
        return yield* setTunnel({ state: "failed", provider: tunnel.provider, error: problem });
      }
      if (tunnel.provider === "tailscale-funnel") {
        yield* runFunnel(tunnel, local);
      } else {
        yield* runForeground({ ...tunnel, provider: tunnel.provider }, local);
      }
      // A tunnel that ended stays in its final state until the setting changes.
      return yield* Effect.never;
    },
    (effect) => Effect.ignoreCause(effect),
  );

  /**
   * A server killed outright leaves its tunnel CLI running and the port public. Stop that one
   * process, by the PID recorded when it was started, if it still looks like that CLI.
   */
  const reapStaleChild = Effect.gen(function* () {
    if (platform === "win32") return;
    const text = yield* fileSystem.readFileString(childMarker).pipe(Effect.orElseSucceed(() => ""));
    if (text === "") return;
    yield* fileSystem.remove(childMarker).pipe(Effect.ignore);
    const marker = yield* decodeChildMarker(text).pipe(Effect.option);
    if (Option.isNone(marker) || marker.value.pid <= 1 || marker.value.args.length === 0) return;
    const { pid, provider, args } = marker.value;
    if (provider === "tailscale-funnel") return;
    const names = foregroundTunnelCommand(
      { provider },
      { host: "127.0.0.1", port: 0 },
    ).candidates.map((candidate) => candidate.executable);
    const ps = yield* spawner
      .spawn(
        ChildProcess.make("ps", ["-ww", "-o", "command=", "-p", String(pid)], { stdin: "ignore" }),
      )
      .pipe(
        Effect.flatMap((handle) =>
          handle.stdout.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (acc, chunk) => acc + chunk,
            ),
          ),
        ),
        Effect.scoped,
        Effect.orElseSucceed(() => ""),
      );
    const command = ps.trim();
    const executable = command.split(/\s+/u)[0]?.split("/").at(-1) ?? "";
    if (!names.includes(executable) || !command.includes(args.join(" "))) return;
    yield* Effect.try({
      try: () => process.kill(pid, "SIGTERM"),
      catch: (cause) => new PublicAccessError({ detail: String(cause) }),
    }).pipe(Effect.ignore);
    yield* Effect.logInfo("Stopped a tunnel left running by an earlier server", { provider, pid });
  });

  const supervise = Effect.fn("PublicAccess.supervise")(function* (local: LocalTarget) {
    yield* reapStaleChild;
    // Added before the fibers below, so it runs after they stop. A server killed outright leaves
    // the Funnel to the reconcile on its next start.
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(stateFile).pipe(Effect.ignore, Effect.andThen(stopOwnFunnel)),
    );
    const changed = yield* settings.subscribeChanges;
    const initial = yield* readSetting;
    yield* Stream.concat(
      Stream.make(initial),
      changed.pipe(Stream.map((next) => next.publicAccess)),
    ).pipe(
      Stream.changesWith((a, b) => sameTunnel(a?.tunnel, b?.tunnel)),
      Stream.switchMap((setting) => Stream.fromEffect(runTunnelFor(setting, local))),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* changes.pipe(
      Stream.runForEach((value) => writeStateFile(value).pipe(Effect.ignore)),
      Effect.forkScoped,
    );
  });

  const set = Effect.fn("PublicAccess.set")(function* (value: PublicAccessSettings | null) {
    if (!allowed) return yield* ManagedLimits.refusePublicAccess(policy);
    const normalized = value === null ? null : normalizePublicAccess(value);
    if (normalized !== null && !normalized.ok) {
      return yield* new PublicAccessError({ detail: normalized.reason });
    }
    yield* settings
      .updateSettings({ publicAccess: normalized === null ? null : normalized.value })
      .pipe(Effect.mapError((cause) => new PublicAccessError({ detail: cause.message })));
    return yield* status;
  });

  return PublicAccess.of({
    resolveUrl: status.pipe(Effect.map((value) => Option.fromNullishOr(value.effectiveUrl))),
    status,
    changes,
    set,
    supervise,
  });
});

export const layer = Layer.effect(PublicAccess, make);

export const layerFeed = Layer.effect(
  PublicAccessFeed,
  Effect.gen(function* () {
    const { status, changes } = yield* PublicAccess;
    return { status, changes };
  }),
);
