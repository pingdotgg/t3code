import { type EnvironmentId, PeerLinkError, type PeerLinkWakeResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import * as PeerLinks from "./PeerLinks.ts";

const COMMAND_TIMEOUT = Duration.minutes(2);
/** A started machine boots and brings its server up before it answers. */
const ANSWER_TIMEOUT = Duration.minutes(3);
const ANSWER_INTERVAL = Duration.seconds(3);
const LAST_LINE_MAX_LENGTH = 300;
const MAX_REPORTED_ROUTES = 8;

/**
 * Starts the machine of a linked environment that does not answer, by running the command its
 * link carries. Only a person opening a thread there asks for this: a start can be metered by
 * the machine's host, so nothing that reads in the background may call it.
 */
export class PeerLinkWake extends Context.Service<
  PeerLinkWake,
  {
    readonly wake: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<PeerLinkWakeResult, PeerLinkError>;
  }
>()("t3/peer/PeerLinkWake") {}

/** The last line a command printed, which is where a failing one says why. */
const lastLine = (output: ProcessRunner.ProcessRunOutput) => {
  const lines = `${output.stdout}\n${output.stderr}`
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.at(-1)?.slice(0, LAST_LINE_MAX_LENGTH);
};

/**
 * The addresses a wake command printed for the machine it started: its http and https words.
 * The last few only, since a command prints the address it ends on.
 */
const reportedRoutes = (stdout: string) =>
  stdout
    .split(/\s+/)
    .filter((word) => word.startsWith("http://") || word.startsWith("https://"))
    .slice(-MAX_REPORTED_ROUTES);

const failed = (message: string): PeerLinkWakeResult => ({ type: "failed", message });

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;

  // One wake at a time per machine: a second asker waits, then finds it answering.
  const locks = new Map<EnvironmentId, Semaphore.Semaphore>();
  const lockOf = (environmentId: EnvironmentId) => {
    const held = locks.get(environmentId);
    if (held !== undefined) return held;
    const lock = Semaphore.makeUnsafe(1);
    locks.set(environmentId, lock);
    return lock;
  };

  const answers = (environmentId: EnvironmentId) =>
    links.resolve(environmentId).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason === "unreachable",
        () => Effect.succeed(false),
      ),
    );

  const run = Effect.fn("PeerLinkWake.run")(function* (
    environmentId: EnvironmentId,
    label: string,
    command: string,
  ): Effect.fn.Return<PeerLinkWakeResult, PeerLinkError> {
    yield* Effect.logInfo("Running a linked environment's wake command", { environmentId });
    const [shell, args] =
      platform === "win32"
        ? ["cmd.exe", ["/d", "/s", "/c", command]]
        : ["/bin/sh", ["-c", command]];
    const output = yield* processRunner
      .run({
        command: shell,
        args,
        timeout: COMMAND_TIMEOUT,
        timeoutBehavior: "timedOutResult",
        outputMode: "truncate",
      })
      .pipe(Effect.result);
    if (Result.isFailure(output)) {
      yield* Effect.logWarning("A linked environment's wake command could not run", {
        environmentId,
        cause: output.failure,
      });
      return failed(`The wake command for ${label} could not be run on this machine.`);
    }
    if (output.success.timedOut) {
      return failed(
        `The wake command for ${label} did not finish within ${Duration.toMinutes(COMMAND_TIMEOUT)} minutes.`,
      );
    }
    if (output.success.code !== 0) {
      const line = lastLine(output.success);
      return failed(
        line === undefined
          ? `The wake command for ${label} failed (exit ${output.success.code}).`
          : `The wake command for ${label} failed (exit ${output.success.code}): ${line}`,
      );
    }
    // A resumed machine can come back at a new address, which the command prints. The link
    // keeps one only once it answers there as this peer, so it is offered again until it does.
    const reported = reportedRoutes(output.success.stdout);
    const answered = yield* links
      .addRoutes(environmentId, reported)
      .pipe(
        Effect.andThen(answers(environmentId)),
        Effect.repeat({ schedule: Schedule.spaced(ANSWER_INTERVAL), until: (up) => up }),
        Effect.timeoutOption(ANSWER_TIMEOUT),
      );
    return Option.isSome(answered)
      ? { type: "woken" }
      : failed(
          `${label} did not answer within ${Duration.toMinutes(ANSWER_TIMEOUT)} minutes of its wake command.`,
        );
  });

  const wake: PeerLinkWake["Service"]["wake"] = Effect.fn("PeerLinkWake.wake")(
    function* (environmentId) {
      if (!(yield* links.enabled)) {
        return yield* new PeerLinkError({
          reason: "disabled",
          message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
        });
      }
      // Checked before a lock is kept for it: a client names the environment.
      const link = yield* links.get(environmentId);
      if (Option.isNone(link)) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: "This environment is not linked to the one this thread is on.",
        });
      }
      return yield* lockOf(environmentId).withPermits(1)(
        Effect.gen(function* () {
          if (yield* answers(environmentId)) return { type: "answering" } as const;
          const command = yield* links.wakeCommand(environmentId);
          if (Option.isNone(command)) return { type: "no_wake_command" } as const;
          return yield* run(environmentId, link.value.label, command.value);
        }),
      );
    },
  );

  return PeerLinkWake.of({ wake });
});

export const layer = Layer.effect(PeerLinkWake, make);
