// oxlint-disable effecttsgo/node-builtin-import -- the probe must be one raw libuv threadpool request.
import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// A wedged libuv threadpool takes no work while timers still fire: fs, dns.lookup, crypto and
// zlib callbacks never run, so the server stops answering without any event loop stall, and
// nothing recovers it in-process. Dying hands it to launchd, systemd or the desktop to restart.
const PROBE_INTERVAL = Duration.seconds(30);
const DEAD_AFTER = Duration.minutes(3);

export interface ThreadpoolWatchdogOptions {
  /** Starts one threadpool request and calls `done` when it completes, whatever its result. */
  readonly probe: (done: () => void) => void;
  readonly exit: () => void;
  readonly interval?: Duration.Input;
  readonly deadAfter?: Duration.Input;
}

export const run = Effect.fn("ThreadpoolWatchdog.run")(function* (
  options: ThreadpoolWatchdogOptions,
) {
  const deadAfterMs = Duration.toMillis(Duration.fromInputUnsafe(options.deadAfter ?? DEAD_AFTER));
  let outstandingSince: number | undefined;
  const check = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (outstandingSince === undefined) {
      outstandingSince = now;
      options.probe(() => {
        outstandingSince = undefined;
      });
      return false;
    }
    return now - outstandingSince >= deadAfterMs;
  });
  const wait = Effect.sleep(options.interval ?? PROBE_INTERVAL);
  while (!(yield* wait.pipe(Effect.andThen(check)))) {}
  yield* Effect.logError(
    "libuv threadpool stopped running work (file, DNS, crypto and zlib calls hang); exiting so the supervisor restarts the server",
    { outstandingMs: deadAfterMs },
  );
  // stdout is an async pipe on macOS; give the line a moment to leave before exiting.
  yield* Effect.sleep("1 second");
  options.exit();
});

export const layer = Layer.effectDiscard(
  run({
    probe: (done) => NodeFS.stat(process.execPath, () => done()),
    // process.exit joins libuv's workers, so a worker stuck in a syscall would hang it.
    exit: () => process.kill(process.pid, "SIGKILL"),
  }).pipe(Effect.forkScoped),
);
