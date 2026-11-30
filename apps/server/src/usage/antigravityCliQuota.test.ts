import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import { parseAntigravityCliQuota, readAntigravityCliQuota } from "./antigravityCliQuota.ts";

describe("Antigravity CLI quota report", () => {
  const response = [
    "Gemini Models\tWeekly Limit Remaining\t76.5%\t2026-12-03T16:47:37Z",
    "Gemini Models\tFive Hour Limit Remaining\t100%\t2026-11-30T16:20:06Z",
    "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-04T23:50:12Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    "Bad row\tWeekly Limit Remaining\t101%\t2026-12-03T16:47:37Z",
    "Unrecognized report line",
  ].join("\r\n");

  it("reads each model group and quota window, omitting unknown reset dates", () => {
    expect(
      parseAntigravityCliQuota(JSON.stringify({ status: "SUCCESS", num_turns: 0, response })),
    ).toMatchObject([
      {
        id: "gemini models:weekly",
        kind: "weekly",
        usedPercent: 23.5,
        resetsAt: "2026-12-03T16:47:37.000Z",
      },
      {
        id: "gemini models:session",
        kind: "session",
        usedPercent: 0,
        resetsAt: "2026-11-30T16:20:06.000Z",
      },
      {
        id: "claude and gpt models:weekly",
        kind: "weekly",
        usedPercent: 100,
        resetsAt: "2026-12-04T23:50:12.000Z",
      },
      { id: "claude and gpt models:session", kind: "session", usedPercent: 0 },
    ]);
    expect(
      parseAntigravityCliQuota(JSON.stringify({ status: "SUCCESS", num_turns: 0, response }))[3],
    ).not.toHaveProperty("resetsAt");
  });

  it("does not treat an agent response or failed read as an account quota", () => {
    expect(
      parseAntigravityCliQuota(JSON.stringify({ status: "SUCCESS", num_turns: 1, response })),
    ).toEqual([]);
    expect(
      parseAntigravityCliQuota(JSON.stringify({ status: "ERROR", num_turns: 0, response })),
    ).toEqual([]);
    expect(parseAntigravityCliQuota("not JSON")).toEqual([]);
  });

  effectIt.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "checks the executable version before making a /usage request",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(
          path.join(cwd, "agy"),
          `#!/bin/sh
if [ "$1" = --version ]; then
  printf '%s\\n' "$FIXTURE_VERSION"
  exit "$FIXTURE_VERSION_EXIT"
fi
printf '%s' "$*" > "$USAGE_CALL"
printf '%s\\n' "$QUOTA_REPORT"
`,
          { mode: 0o755 },
        );
        const call = path.join(cwd, "usage-call");
        const read = (version: string, versionExit = "0") =>
          readAntigravityCliQuota().pipe(
            Effect.provideService(HostProcess.Environment, {
              PATH: cwd,
              FIXTURE_VERSION: version,
              FIXTURE_VERSION_EXIT: versionExit,
              USAGE_CALL: call,
              QUOTA_REPORT: JSON.stringify({ status: "SUCCESS", num_turns: 0, response }),
            }),
          );
        for (const [version, exit] of [
          ["1.1.10", "0"],
          ["unknown", "0"],
          ["1.1.11-beta.1", "0"],
          ["1.5.20", "1"],
        ] as const) {
          expect(yield* read(version, exit)).toEqual({
            error:
              "Cannot verify read-only quota support. Upgrade Antigravity CLI to 1.1.11 or later.",
          });
          expect(yield* fs.exists(call)).toBe(false);
        }
        expect(yield* read("1.1.11")).toEqual({
          windows: parseAntigravityCliQuota(
            JSON.stringify({ status: "SUCCESS", num_turns: 0, response }),
          ),
        });
        expect(yield* fs.readFileString(call)).toBe(
          "-p /usage --output-format json --print-timeout 15s",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
