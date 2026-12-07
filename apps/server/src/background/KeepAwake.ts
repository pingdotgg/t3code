import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";

// Bridges gaps between back-to-back runs, so a long-idle machine does not sleep mid-queue.
const RELEASE_GRACE = Duration.seconds(60);
const NO_ASK_PASSWORD_FLAG = "--no-ask-password";
const UNSUPPORTED_NO_ASK_PASSWORD_PATTERN = /unrecognized option.*no-ask-password/i;
// Matches `systemd-inhibit` (`inhibit.c`) + `bus-polkit.c` denial errors under LC_ALL=C.
const AUTHORIZATION_DENIED_PATTERN =
  /Failed to inhibit:.*(?:Interactive authentication required|Access denied|Permission denied|Operation not permitted)/i;

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by the calling thread until the script ends.
const WINDOWS_HOLD_SCRIPT = `$t = Add-Type -Name Power -Namespace T3 -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; [void]$t::SetThreadExecutionState([uint32]2147483649); [Console]::Out.WriteLine()`;

interface InhibitorCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: "ignore" | "pipe";
}

/**
 * Each command writes a line to stdout once it holds its inhibitor, holds it until it exits, and
 * exits on its own if the server dies.
 */
export function inhibitorCommand(
  platform: NodeJS.Platform,
  serverPid: number,
  isWsl: boolean,
  env: NodeJS.ProcessEnv,
): InhibitorCommand | undefined {
  // logind inside the WSL VM cannot block Windows sleep. Windows cannot wait on a Linux pid, so
  // the hold ends when its stdin pipe closes, which also happens if the server dies.
  if (isWsl) {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `${WINDOWS_HOLD_SCRIPT}; [void][Console]::In.ReadToEnd()`,
      ],
      stdin: "pipe",
    };
  }
  switch (platform) {
    case "darwin":
      return {
        command: "sh",
        args: ["-c", 'echo && exec caffeinate -i -w "$0"', String(serverPid)],
        stdin: "ignore",
      };
    case "linux":
      return {
        command: "systemd-inhibit",
        args: [
          // Prevent systemd v257+ from triggering interactive polkit password prompts.
          NO_ASK_PASSWORD_FLAG,
          "--what=sleep",
          "--who=T3 Code",
          "--why=Agents are working",
          "--mode=block",
          // systemd-inhibit starts this only after logind grants the lock.
          "sh",
          "-c",
          'echo && exec tail --pid="$0" -f /dev/null',
          String(serverPid),
        ],
        stdin: "ignore",
      };
    case "win32":
      return {
        command: windowsPowerShellPath(env),
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `${WINDOWS_HOLD_SCRIPT}; Wait-Process -Id ${serverPid}`,
        ],
        stdin: "ignore",
      };
    default:
      return undefined;
  }
}

/**
 * Runs `hold` while `wanted` is true and for `grace` after it turns false; a true inside the
 * grace keeps the same hold. `hold` runs until interrupted.
 */
export const holdWhileWanted = <E, R>(
  wanted: Stream.Stream<boolean, E, R>,
  hold: Effect.Effect<void>,
  grace: Duration.Input = RELEASE_GRACE,
) =>
  wanted.pipe(
    Stream.changes,
    Stream.switchMap((on) =>
      on ? Stream.succeed(true) : Stream.fromEffect(Effect.as(Effect.sleep(grace), false)),
    ),
    Stream.changes,
    Stream.switchMap((on) => (on ? Stream.fromEffect(hold) : Stream.empty)),
    Stream.runDrain,
  );

export const holdWhileEnabled = <E1, R1, E2, R2, R3>(
  enabled: Stream.Stream<boolean, E1, R1>,
  active: Stream.Stream<boolean, E2, R2>,
  makeHold: Effect.Effect<Effect.Effect<void>, never, R3>,
  grace: Duration.Input = RELEASE_GRACE,
) =>
  enabled.pipe(
    Stream.changes,
    Stream.switchMap((on) =>
      on
        ? Stream.fromEffect(
            Effect.flatMap(makeHold, (hold) => holdWhileWanted(active, hold, grace)),
          )
        : Stream.empty,
    ),
    Stream.runDrain,
  );

const isSystemdInhibit = (command: InhibitorCommand): boolean =>
  command.command === "systemd-inhibit";

const withoutNoAskPassword = (command: InhibitorCommand): InhibitorCommand => ({
  ...command,
  args: command.args.filter((arg) => arg !== NO_ASK_PASSWORD_FLAG),
});

const isUnsupportedNoAskPassword = (
  command: InhibitorCommand,
  exitCode: number,
  stderr: string,
): boolean =>
  isSystemdInhibit(command) &&
  command.args.includes(NO_ASK_PASSWORD_FLAG) &&
  exitCode !== 0 &&
  UNSUPPORTED_NO_ASK_PASSWORD_PATTERN.test(stderr);

const isPolkitAuthorizationDenied = (
  command: InhibitorCommand,
  exitCode: number,
  stderr: string,
): boolean =>
  isSystemdInhibit(command) && exitCode !== 0 && AUTHORIZATION_DENIED_PATTERN.test(stderr);

// Reads, the event subscription and the inhibitor retry until they succeed; the cap keeps a
// host without an inhibitor (e.g. no logind) from retrying and warning constantly.
const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(10))),
  ),
);
const retryWithBackoff =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logWarning(message, { cause })),
      Effect.retry(backoff),
    );

class KeepAwakeInhibitorExited extends Schema.TaggedError<KeepAwakeInhibitorExited>()(
  "KeepAwakeInhibitorExited",
  { exitCode: Schema.Number, stderr: Schema.String },
) {
  override get message(): string {
    return `sleep inhibitor exited with code ${this.exitCode}${this.stderr ? `: ${this.stderr}` : ""}`;
  }
}

export const makeInhibitorHold = Effect.fn("KeepAwake.makeInhibitorHold")(function* (
  command: InhibitorCommand,
  noAskPassword: Ref.Ref<boolean>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const denied = yield* Ref.make(false);

  const spawnOnce = Effect.fn("KeepAwake.spawnInhibitorOnce")(function* (
    currentCommand: InhibitorCommand,
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(currentCommand.command, currentCommand.args, {
        detached: false,
        shell: false,
        stdin: currentCommand.stdin,
        stdout: "pipe",
        stderr: "pipe",
        ...(isSystemdInhibit(currentCommand) ? { env: { LC_ALL: "C" }, extendEnv: true } : {}),
      }),
    );
    const stderr = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.forkScoped,
    );
    const held = yield* Ref.make(false);
    yield* Effect.addFinalizer(() =>
      Effect.when(Effect.logInfo("keep-awake released sleep inhibitor"), Ref.get(held)),
    );
    const stdout = yield* child.stdout.pipe(
      Stream.take(1),
      Stream.runForEach(() =>
        Ref.set(held, true).pipe(
          Effect.andThen(
            Effect.logInfo("keep-awake holding sleep inhibitor", { pid: Number(child.pid) }),
          ),
        ),
      ),
      Effect.forkScoped,
    );
    const exitCode = Number(yield* child.exitCode);
    yield* Fiber.await(stdout);
    const stderrText = (yield* Fiber.join(stderr)).trim();
    const wasHeld = yield* Ref.get(held);
    return { exitCode, stderr: stderrText, wasHeld };
  }, Effect.scoped);

  const holdOnce = Effect.gen(function* () {
    if (yield* Ref.get(denied)) return;

    while (true) {
      const useNoAskPassword = yield* Ref.get(noAskPassword);
      const currentCommand =
        isSystemdInhibit(command) && !useNoAskPassword ? withoutNoAskPassword(command) : command;
      const { exitCode, stderr, wasHeld } = yield* spawnOnce(currentCommand);
      // systemd < 257 rejects --no-ask-password and already refuses interactive polkit prompts.
      if (!wasHeld && isUnsupportedNoAskPassword(currentCommand, exitCode, stderr)) {
        yield* Ref.set(noAskPassword, false);
        continue;
      }
      if (!wasHeld && isPolkitAuthorizationDenied(currentCommand, exitCode, stderr)) {
        yield* Ref.set(denied, true);
        yield* Effect.logWarning(
          "keep-awake sleep inhibitor denied by polkit; pausing keep-awake until the setting is toggled or the server restarts. Grant org.freedesktop.login1.inhibit-block-sleep via a polkit rule, run inside a user session, or turn off Keep awake while agents work.",
          { exitCode, stderr: stderr.slice(0, 500) },
        );
        return;
      }
      return yield* new KeepAwakeInhibitorExited({ exitCode, stderr });
    }
  });

  return holdOnce.pipe(retryWithBackoff("keep-awake sleep inhibitor stopped"), Effect.ignore);
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const fileSystem = yield* FileSystem.FileSystem;
    // Services started by systemd lack WSL_DISTRO_NAME and WSL_INTEROP; the kernel release does not.
    const isWsl =
      platform === "linux" &&
      (yield* fileSystem.readFileString("/proc/sys/kernel/osrelease").pipe(
        Effect.map((release) => release.toLowerCase().includes("microsoft")),
        Effect.orElseSucceed(() => false),
      ));
    const command = inhibitorCommand(platform, process.pid, isWsl, yield* HostProcess.Environment);
    if (command === undefined) return;
    const settings = yield* Settings.ServerSettingsService;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;

    const hasActiveRun = sql<{ readonly active: number }>`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing', 'starting', 'running')
      ) AS active
    `.pipe(
      Effect.map((rows) => rows[0]?.active === 1),
      retryWithBackoff("keep-awake could not read active runs"),
    );
    // Read the cursor before the snapshot so a run changing in between is replayed, not missed.
    const active = Stream.unwrap(
      events.latestApplicationSequence.pipe(
        retryWithBackoff("keep-awake could not read the event cursor"),
        Effect.map((afterSequence) =>
          Stream.concat(
            Stream.succeed(undefined),
            events
              .streamApplicationEvents({ afterSequence })
              .pipe(
                Stream.filter(
                  (stored) =>
                    "event" in stored &&
                    (stored.event.type === "run.created" || stored.event.type === "run.updated"),
                ),
              ),
          ),
        ),
      ),
    ).pipe(
      Stream.mapEffect(() => hasActiveRun),
      // A failed subscription resubscribes, which re-reads the cursor and the snapshot.
      Stream.tapCause((cause) =>
        Effect.logWarning("keep-awake run event stream failed", { cause }),
      ),
      Stream.retry(backoff),
    );
    const enabled = Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const current = yield* settings.getSettings.pipe(
          Effect.map((value) => value.keepAwakeWhileAgentsWork),
          Effect.orElseSucceed(() => true),
        );
        return Stream.concat(
          Stream.succeed(current),
          Stream.map(changes, (value) => value.keepAwakeWhileAgentsWork),
        );
      }),
    );

    const noAskPassword = yield* Ref.make(true);

    yield* forkParked(
      holdWhileEnabled(enabled, active, makeInhibitorHold(command, noAskPassword)).pipe(
        Effect.catchCause((cause) => Effect.logWarning("keep-awake stopped", { cause })),
      ),
    );
  }),
);
