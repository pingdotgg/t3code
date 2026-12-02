import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  antigravityUsageWindows,
  readAntigravityUsageLimits,
  SIGNED_OUT,
} from "./antigravityUsageLimits.ts";

const bucket = (id: string, window: string, remaining_fraction: number, reset_time: string) => ({
  id,
  window,
  remaining_fraction,
  reset_time,
});
const output = (num_turns: number) =>
  JSON.stringify({
    num_turns,
    command: {
      name: "usage",
      data: {
        groups: [
          { buckets: [bucket("gemini-weekly", "weekly", 0.75, "2026-12-09T15:35:50Z")] },
          { buckets: [bucket("3p-5h", "5h", 1, "1970-01-01T00:00:00Z")] },
        ],
      },
    },
  });

describe("antigravityUsageWindows", () => {
  it("maps the CLI's /usage buckets and drops the unused pool's epoch reset", () => {
    expect(antigravityUsageWindows(output(0))).toEqual([
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        kind: "weekly",
        usedPercent: 25,
        windowDurationMins: 10080,
        resetsAt: "2026-12-09T15:35:50.000Z",
      },
      {
        id: "3p-5h",
        label: "Claude & GPT · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      },
    ]);
  });

  it("rejects output from a read that ran a model turn", () => {
    expect(antigravityUsageWindows(output(1))).toBeUndefined();
  });

  it.effect("reports a sign-out when the CLI exits right after the prompt", () =>
    readAntigravityUsageLimits(ChildProcess.make("agy", [])).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.encodeText(Stream.make("Authentication required. Please visit\n")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      ),
      Effect.map((result) => expect(result).toBe(SIGNED_OUT)),
    ),
  );
});
