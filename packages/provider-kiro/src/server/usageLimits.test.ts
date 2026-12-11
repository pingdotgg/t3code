import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { KiroSettings } from "../settings.ts";
import { kiroUsageTextToLimits, parseKiroUsageStream, readKiroUsageLimits } from "./usageLimits.ts";

// Recorded from `kiro-cli chat --no-interactive --output-format stream-json /usage`.
const REAL_STREAM = [
  '{"type":"runStarted","data":{"payloadSchema":"acp","acpProtocolVersion":1,"engine":"v2"}}',
  '{"type":"metadata","data":{"sessionId":"9655f5b2-80ae-4ff6-a820-30910919378d","contextUsagePercentage":3.618000030517578,"reasoning":{"support":"unavailable","effortLevels":[]}}}',
  '{"type":"sessionUpdate","data":{"sessionId":"9655f5b2-80ae-4ff6-a820-30910919378d","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Estimated Usage | resets on 2027-01-01 | KIRO STUDENT\\nCredits (271.39 of 1000 covered in plan), 27.1%\\nManage your plan at https://app.kiro.dev/account/usage\\n"}}}}',
  '{"type":"runFinished","data":{"sessionId":"9655f5b2-80ae-4ff6-a820-30910919378d","status":"success","stopReason":"end_turn","finalText":"Estimated Usage | resets on 2027-01-01 | KIRO STUDENT\\nCredits (271.39 of 1000 covered in plan), 27.1%\\nManage your plan at https://app.kiro.dev/account/usage\\n","finalTextTruncated":false}}',
].join("\n");

const REAL_USAGE_TEXT =
  "Estimated Usage | resets on 2027-01-01 | KIRO STUDENT\n" +
  "Credits (271.39 of 1000 covered in plan), 27.1%\n" +
  "Manage your plan at https://app.kiro.dev/account/usage\n";

describe("Kiro usage limits", () => {
  const checkedAt = "2026-09-16T00:00:00.000Z";

  it("reads the credits window, reset date, and session id from the real stream", () => {
    const stream = parseKiroUsageStream(REAL_STREAM);
    expect(stream.sessionId).toBe("9655f5b2-80ae-4ff6-a820-30910919378d");
    expect(stream.finalText).toBe(REAL_USAGE_TEXT);

    const limits = kiroUsageTextToLimits(REAL_USAGE_TEXT, checkedAt);
    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "Credits",
        usedPercent: 27.139,
        resetsAt: "2027-01-01T00:00:00.000Z",
      },
    ]);
    expect(limits.externalUsage).toEqual({
      label: "Manage plan",
      url: "https://app.kiro.dev/account/usage",
    });
  });

  it("strips thousands separators and clamps the percentage", () => {
    const limits = kiroUsageTextToLimits("Credits (1,271.39 of 1,000 covered in plan)", checkedAt);
    expect(limits.windows[0]?.usedPercent).toBe(100);
    expect(limits.windows[0]?.resetsAt).toBeUndefined();
  });

  it("falls back to the advertised percentage when the plan has no credit limit", () => {
    const limits = kiroUsageTextToLimits("Credits (271.39 of 0 covered in plan), 27.1%", checkedAt);
    expect(limits.windows[0]?.usedPercent).toBe(27.1);
  });

  it("fails the probe when the answer has no credit information", () => {
    const limits = kiroUsageTextToLimits(
      "Estimated Usage | resets on 2027-01-01 | KIRO STUDENT\n",
      checkedAt,
    );
    expect(limits.unavailable).toEqual({
      reason: "probeFailed",
      message: "Kiro did not return usable credit information.",
    });
    expect(limits.windows).toEqual([]);
  });

  it("fails the probe when the run does not finish successfully", () => {
    const stream = parseKiroUsageStream(
      '{"type":"runFinished","data":{"sessionId":"abc","status":"error"}}',
    );
    expect(stream.finalText).toBeUndefined();
    expect(stream.sawRunFinished).toBe(true);
    expect(stream.sessionId).toBe("abc");
  });

  it("ignores noise and unparsable lines", () => {
    const stream = parseKiroUsageStream(
      ["not json at all", "", '{"type":"unknown","data":{"unexpected":true}}', REAL_STREAM].join(
        "\n",
      ),
    );
    expect(stream.finalText).toBe(REAL_USAGE_TEXT);
  });
});

describe("readKiroUsageLimits", () => {
  const decodeSettings = Schema.decodeUnknownSync(KiroSettings);

  /** Records each spawn's args and answers the usage read with the real stream. */
  function usageSpawner(calls: Array<ReadonlyArray<string>>) {
    return ChildProcessSpawner.make((command) => {
      const standard = ChildProcess.isStandardCommand(command);
      const args = standard
        ? command.args.map((word) => (typeof word === "string" ? word : Redacted.value(word)))
        : [];
      calls.push(args);
      const isUsageRead = args.includes("/usage");
      const stdout = isUsageRead ? Stream.encodeText(Stream.make(REAL_STREAM)) : Stream.empty;
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(0),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    });
  }

  it.live("deletes the throwaway session after reading usage", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const limits = yield* readKiroUsageLimits(decodeSettings({}), {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, usageSpawner(calls)),
      );
      assert.deepEqual(limits.windows[0]?.usedPercent, 27.139);
      const usageIndex = calls.findIndex((args) => args.includes("/usage"));
      const deleteIndex = calls.findIndex(
        (args) =>
          args[0] === "chat" &&
          args[1] === "--delete-session" &&
          args[2] === "9655f5b2-80ae-4ff6-a820-30910919378d",
      );
      assert.isAbove(usageIndex, -1);
      assert.isAbove(deleteIndex, usageIndex);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
