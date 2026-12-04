// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { WorkBuddySettings } from "../settings.ts";
import { workBuddyUsageFormat, workBuddyUsageReader } from "./usage.ts";

const makeSettings = (homePath: string): WorkBuddySettings => ({
  enabled: true,
  binaryPath: "codebuddy",
  cliEntryPath: "",
  homePath,
  launchArgs: "",
  customModels: [],
});

describe("WorkBuddy usage", () => {
  it("extracts token counts, cost, and model from assistant/result transcript lines", () => {
    const records = [
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-11-26T12:00:00.000Z",
        message: {
          id: "msg-1",
          model: "deepseek-v4.1",
          usage: {
            input_tokens: 1200,
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 100,
            output_tokens: 450,
          },
        },
      }),
      JSON.stringify({
        type: "result",
        uuid: "r1",
        timestamp: "2026-11-26T12:00:05.000Z",
        total_cost_usd: 0.0123,
        model: "deepseek-v4.1",
        usage: {
          input_tokens: 1200,
          cache_read_input_tokens: 300,
          cache_creation_input_tokens: 100,
          output_tokens: 450,
        },
      }),
    ];

    const parsed = records
      .map((line) => JSON.parse(line) as unknown)
      .flatMap((line) => workBuddyUsageFormat.parseProjected(line, undefined));

    expect(parsed.length).toBeGreaterThanOrEqual(1);
    const first = parsed[0]!;
    expect(first.totals.uncachedInputTokens).toBe(1200);
    expect(first.totals.cachedInputTokens).toBe(300);
    expect(first.totals.cacheCreationTokens).toBe(100);
    expect(first.totals.outputTokens).toBe(450);
    expect(first.model).toBe("deepseek-v4.1");
  });

  it.effect("resolves WorkBuddy projects usage directory from settings", () =>
    Effect.gen(function* () {
      const homeRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wb-usage-"));
      try {
        if (workBuddyUsageReader.kind !== "transcripts") {
          throw new Error("Expected transcript usage reader");
        }
        const dirs = yield* workBuddyUsageReader
          .directories(
            {
              instanceId: ProviderInstanceId.make("workbuddy"),
              configured: true,
              config: makeSettings(homeRoot),
              environment: {},
            },
            { awaitRefresh: false },
          )
          .pipe(Effect.provideService(HostProcess.HomeDirectory, NodeOS.tmpdir()));
        expect(dirs).toEqual([{ dir: NodePath.resolve(homeRoot, "projects") }]);
      } finally {
        NodeFS.rmSync(homeRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
