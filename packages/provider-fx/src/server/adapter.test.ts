import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { FxSettings } from "../settings.ts";
import { fxSubagentOutcome, makeFxAdapterV2 } from "./adapter.ts";

const decodeFxSettings = Schema.decodeUnknownSync(FxSettings);

describe("fx subagent replies", () => {
  it.each(["", "1", "12", "123"])("preserves literal Unicode spelling ending in u%s", (digits) => {
    for (const slashes of [1, 2]) {
      const suffix = "\\".repeat(slashes) + "u" + digits;
      const padding = "x".repeat(
        200 - '{"ok":true,"result":"'.length - JSON.stringify(suffix).length + 2,
      );
      const reply = padding + suffix + "4 more text";
      const whole = JSON.stringify({ ok: true, result: reply });
      expect(fxSubagentOutcome(whole)).toEqual({ ok: true, result: reply });
      expect(fxSubagentOutcome(Buffer.from(whole).subarray(0, 200).toString("utf8"))).toEqual({
        ok: true,
        result: padding + suffix + "…",
      });
    }
  });

  it.each([0, 1, 2])(
    "recovers incomplete Unicode escapes after %i literal backslashes",
    (slashes) => {
      for (const digits of ["", "0", "00", "000"]) {
        const prefix = "reply" + "\\".repeat(slashes * 2);
        expect(fxSubagentOutcome('{"ok":true,"result":"' + prefix + "\\u" + digits)).toEqual({
          ok: true,
          result: "reply" + "\\".repeat(slashes) + "…",
        });
      }
    },
  );

  it.each([
    ['{"ok":true,"result":"hello', { ok: true, result: "hello…" }],
    ['{"ok":false,"result":null}', { ok: false, result: null }],
    ['{"ok":true,"result":"hello"', { ok: true, result: "hello" }],
    ['{"unexpected":"body"}', undefined],
    ['{"ok":true,"result":"\\q', { ok: true, result: null }],
  ])("retains existing normalization for %s", (text, expected) => {
    expect(fxSubagentOutcome(text)).toEqual(expected);
  });
});

it.effect("propagates runtime policy GH_TOKEN to the spawned fx subprocess", () =>
  Effect.gen(function* () {
    const spawnedEnvs: Array<Record<string, string | Redacted.Redacted<string> | undefined>> = [];
    const capturingSpawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) {
        spawnedEnvs.push({ ...command.options.env });
      }
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: "captured",
        }),
      );
    });
    const instanceId = ProviderInstanceId.make("fx");
    const adapter = yield* makeFxAdapterV2({
      instanceId,
      settings: decodeFxSettings({}),
      environment: { PATH: "/usr/bin" },
      selfInvocation: yield* resolveSelfInvocation(),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner));

    yield* Effect.scoped(
      adapter.openSession({
        providerSessionId: ProviderSessionId.make("fx-gh-token-session"),
        threadId: ThreadId.make("fx-gh-token-thread"),
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/work",
          environment: { GH_TOKEN: Redacted.make("ghp_fx_work") },
        }),
      }),
    ).pipe(Effect.ignore);

    expect(spawnedEnvs.length).toBeGreaterThanOrEqual(1);
    expect(spawnedEnvs[0]?.GH_TOKEN).toBe("ghp_fx_work");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        McpProviderSessions.layer,
        TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  ),
);
