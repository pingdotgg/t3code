import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

// One round takes about 4 seconds of polling, so this only trips when osascript itself hangs.
const ROUND_TIMEOUT = Duration.seconds(8);
const LIST_TIMEOUT = Duration.seconds(2);
const ROUND_KILL_GRACE = Duration.seconds(1);

// ShipIt waits on every app registered with this bundle id and URL, which includes any
// AppKit-loading descendant. Read that same listing, ask each stray to quit, then SIGKILL:
// forceTerminate reports success on these children but leaves them running.
// Zero-argument selectors are property reads in JXA.
const REAP_SCRIPT = `
ObjC.import("AppKit");
ObjC.bindFunction("kill", ["int", ["int", "int"]]);
function run(argv) {
  const excluded = new Set(argv.map(Number));
  excluded.add($.NSProcessInfo.processInfo.processIdentifier);
  const owner = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
  if (!owner || owner.isNil() || owner.bundleIdentifier.isNil() || owner.bundleURL.isNil()) {
    return JSON.stringify({ found: false });
  }
  const bundleId = owner.bundleIdentifier.js;
  const bundleUrl = owner.bundleURL.URLByStandardizingPath.absoluteString.js;
  const strays = () => {
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId);
    const result = [];
    for (let i = 0; i < apps.count; i++) {
      const app = apps.objectAtIndex(i);
      if (excluded.has(app.processIdentifier) || app.bundleURL.isNil()) continue;
      if (app.bundleURL.URLByStandardizingPath.absoluteString.js !== bundleUrl) continue;
      result.push(app);
    }
    return result;
  };
  const nameOf = (app) =>
    !app.executableURL.isNil()
      ? app.executableURL.lastPathComponent.js
      : app.localizedName.isNil() ? "unknown" : app.localizedName.js;
  const waitUntilGone = (seconds) => {
    const deadline = Date.now() + seconds * 1000;
    let left = strays();
    while (left.length > 0 && Date.now() < deadline) {
      $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
      left = strays();
    }
    return left;
  };
  const matched = strays();
  if (matched.length === 0) return JSON.stringify({ found: true, matched: 0, survivors: [] });
  for (const app of matched) app.terminate;
  let left = waitUntilGone(2);
  for (const app of left) $.kill(app.processIdentifier, 9);
  left = waitUntilGone(2);
  return JSON.stringify({ found: true, matched: matched.length, survivors: left.map(nameOf) });
}`;

const RoundReport = Schema.Union([
  Schema.Struct({ found: Schema.Literal(false) }),
  Schema.Struct({
    found: Schema.Literal(true),
    matched: Schema.Int,
    survivors: Schema.Array(Schema.String),
  }),
]);
const decodeRoundReport = Schema.decodeUnknownEffect(Schema.fromJsonString(RoundReport));

export type StrayAppReapOutcome = "skipped" | "failed" | "clean" | "reaped" | "survivors";

export interface StrayAppReapResult {
  readonly outcome: StrayAppReapOutcome;
  readonly matched: number;
  /** Executable names only, so the result is safe to show remote clients. */
  readonly survivors: ReadonlyArray<string>;
  readonly rounds: number;
}

export class DesktopStrayAppReaper extends Context.Service<
  DesktopStrayAppReaper,
  {
    /** Ends processes that would keep the macOS updater from installing. Never fails. */
    readonly reap: Effect.Effect<StrayAppReapResult>;
  }
>()("@t3tools/desktop/updates/DesktopStrayAppReaper") {}

const result = (
  outcome: StrayAppReapOutcome,
  rounds: number,
  matched = 0,
  survivors: ReadonlyArray<string> = [],
): StrayAppReapResult => ({ outcome, matched, survivors, rounds });

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Only a packaged macOS build installs through ShipIt.
  const enabled = environment.platform === "darwin" && environment.isPackaged;

  const run = Effect.fn("DesktopStrayAppReaper.run")(
    function* (command: string, args: ReadonlyArray<string>, _timeout: Duration.Duration) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(command, args, {
              stdin: "ignore",
              stdout: "pipe",
              stderr: "ignore",
              killSignal: "SIGTERM",
              forceKillAfter: ROUND_KILL_GRACE,
            }),
          );
          return yield* Effect.all(
            [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
            { concurrency: 2 },
          );
        }),
      );
    },
    (effect, _command, _args, timeout) =>
      effect.pipe(
        Effect.timeout(timeout),
        Effect.flatMap(([stdout, exitCode]) =>
          exitCode === 0 ? Effect.succeed(stdout) : Effect.fail("nonzero-exit" as const),
        ),
      ),
  );

  // T3 Code's own long-lived helpers (snapshot workers, settings window watcher) are direct
  // children of this process and are stopped by its quit. Strays descend from stopped backends.
  const helperProcessIds = run("/bin/ps", ["-A", "-o", "pid=,ppid="], LIST_TIMEOUT).pipe(
    Effect.map((listing) =>
      listing.split("\n").flatMap((line) => {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        return ppid === process.pid && pid !== undefined ? [String(pid)] : [];
      }),
    ),
  );

  const runRound = Effect.gen(function* () {
    const helpers = yield* helperProcessIds;
    return yield* run(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", REAP_SCRIPT, String(process.pid), ...helpers],
      ROUND_TIMEOUT,
    );
  }).pipe(
    Effect.flatMap((stdout) => decodeRoundReport(stdout.trim())),
    Effect.map((report) => (report.found ? Option.some(report) : Option.none())),
    Effect.orElseSucceed(() => Option.none()),
  );

  const reap = Effect.gen(function* () {
    if (!enabled) return result("skipped", 0);
    const first = yield* runRound;
    if (Option.isNone(first)) return result("failed", 1);
    const { matched } = first.value;
    if (matched === 0) return result("clean", 1);
    if (first.value.survivors.length === 0) return result("reaped", 1, matched);
    // A second pass absorbs LaunchServices lag; once a blocker was seen, a failed re-check
    // still counts as blocked rather than as permission to install.
    const second = yield* runRound;
    if (Option.isNone(second)) return result("survivors", 2, matched, first.value.survivors);
    if (second.value.survivors.length > 0) {
      return result("survivors", 2, matched, second.value.survivors);
    }
    return result("reaped", 2, matched);
  }).pipe(
    Effect.tap((reaped) =>
      Effect.annotateCurrentSpan({
        outcome: reaped.outcome,
        matched: reaped.matched,
        survivors: reaped.survivors.length,
        rounds: reaped.rounds,
      }),
    ),
    Effect.withSpan("desktop.updates.reapStrayApps"),
  );

  return DesktopStrayAppReaper.of({ reap });
});

export const layer = Layer.effect(DesktopStrayAppReaper, make);
