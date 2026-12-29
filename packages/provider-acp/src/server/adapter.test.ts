import { describe, expect, it } from "@effect/vitest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";

import { acpRequestError, makeFakeAcpRuntime, type FakeAcpRuntimeOptions } from "../testing.ts";
import {
  AcpProviderCapabilities,
  acpMcpContext,
  acpUnnamedTextEndsInsideCode,
  makeAcpAdapter,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("ACP command snapshots", () => {
  const run = Effect.fn("run")(function* (
    onPrompt: NonNullable<FakeAcpRuntimeOptions["onPrompt"]>,
    interrupt = false,
  ) {
    const fake = yield* makeFakeAcpRuntime({ onPrompt });
    const adapter = yield* makeAcpAdapter({
      instanceId: ProviderInstanceId.make("acp-test"),
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ProviderDriverKind.make("acp-test"),
        capabilities: AcpProviderCapabilities,
        makeRuntime: (input) =>
          Effect.addFinalizer(() => fake.controller.close()).pipe(Effect.as(fake.attach(input))),
      },
    });
    const harness = yield* AdapterHarness.open(adapter, {
      model: "default",
      runtimeMode: "full-access",
    });
    const thread = yield* harness.ensureThread();
    const turn = yield* thread.startTurn("run");
    if (interrupt) {
      yield* harness.awaitEventOf("command_output.delta", (frame) => frame.chunk === "tail");
      yield* turn.interrupt();
    }
    const terminal = yield* turn.awaitTerminal();
    return {
      terminal,
      frames: harness.eventsOf("command_output.delta"),
      rows: harness
        .eventsOf("turn_item.updated")
        .map((e) => e.turnItem)
        .filter((item) => item.type === "command_execution"),
    };
  });
  const start = {
    sessionUpdate: "tool_call",
    toolCallId: "build",
    title: "Build",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "make" },
  } as const;
  const update = { sessionUpdate: "tool_call_update", toolCallId: "build" } as const;
  const output = "x".repeat(96 * 1024);

  it.effect(
    "streams every append, checkpoints growth and immediately stores metadata and completion",
    () =>
      Effect.gen(function* () {
        const { rows, frames } = yield* run((_p, _o, ctrl) =>
          Effect.gen(function* () {
            yield* ctrl.emitSessionUpdate({ ...start, status: "pending" });
            for (let i = 1; i <= 192; i++) {
              yield* ctrl.emitSessionUpdate({
                ...update,
                rawOutput: { type: "Text", text: output.slice(0, i * 512) },
              });
            }
            yield* ctrl.emitSessionUpdate({ ...update, status: "in_progress" });
            yield* ctrl.emitSessionUpdate({ ...update, title: "Testing" });
            yield* ctrl.emitSessionUpdate({ ...update, rawInput: { command: "make test" } });
            yield* ctrl.emitSessionUpdate({ ...update, locations: [{ path: "/repo/Makefile" }] });
            yield* ctrl.emitSessionUpdate({
              ...update,
              rawOutput: { type: "Text", text: output + "!", exitCode: 0 },
            });
            yield* ctrl.emitSessionUpdate({
              ...update,
              rawOutput: { type: "Text", text: output + "!!", exitCode: 0 },
            });
            yield* ctrl.emitSessionUpdate({ ...update, status: "completed" });
            return { stopReason: "end_turn" as const };
          }),
        );
        const checkpoints = rows.filter((row) => row.status === "pending" && row.output);
        expect(checkpoints.length).toBeGreaterThan(1);
        expect(checkpoints.at(-1)?.output?.length).toBeGreaterThan((output.length * 7) / 8);
        expect(rows.length).toBeLessThan(45);
        expect(rows.slice(-6)).toMatchObject([
          { status: "running", input: "make", output },
          { status: "running", input: "make", output },
          { status: "running", input: "make test", output },
          { status: "running", input: "make test", output },
          { status: "running", output: output + "!" },
          { status: "completed", output: output + "!!", exitCode: 0 },
        ]);
        let live = "";
        for (const [i, frame] of frames.slice(0, 192).entries()) {
          live = frame.replace ? frame.chunk : live + frame.chunk;
          expect(live).toBe(output.slice(0, (i + 1) * 512));
        }
        expect(live).toBe(output);
        expect(frames.at(-1)?.snapshot?.()).toBe(output + "!!");
      }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("distinguishes cumulative content from a replacement, clear and tool failure", () =>
    Effect.gen(function* () {
      const content = (text: string) => [
        { type: "content" as const, content: { type: "text" as const, text } },
      ];
      const prefix = "log".repeat(1024);
      const { rows, frames } = yield* run((_p, _o, ctrl) =>
        Effect.gen(function* () {
          yield* ctrl.emitSessionUpdate(start);
          yield* ctrl.emitSessionUpdate({ ...update, content: content(prefix) });
          yield* ctrl.emitSessionUpdate({ ...update, content: content(prefix + "!") });
          yield* ctrl.emitSessionUpdate({ ...update, content: content("rewritten") });
          yield* ctrl.emitSessionUpdate({ ...update, content: null });
          yield* ctrl.emitSessionUpdate({
            ...update,
            status: "failed",
            rawOutput: { text: "failed", exitCode: 1 },
          });
          return { stopReason: "end_turn" as const };
        }),
      );
      expect(frames.map(({ chunk, replace }) => [chunk, replace])).toEqual([
        [prefix, true],
        ["!", undefined],
        ["rewritten", true],
        ["", true],
      ]);
      expect(rows.map((row) => row.output)).toEqual([
        undefined,
        prefix,
        "rewritten",
        undefined,
        "failed",
      ]);
      expect(rows.at(-1)).toMatchObject({ status: "failed", exitCode: 1 });
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect.each(["interrupted", "failed"] as const)(
    "flushes held output when the turn is %s",
    (status) =>
      Effect.gen(function* () {
        const { rows, terminal } = yield* run(
          (_p, _o, ctrl) =>
            Effect.gen(function* () {
              yield* ctrl.emitSessionUpdate(start);
              yield* ctrl.emitSessionUpdate({ ...update, rawOutput: output });
              yield* ctrl.emitSessionUpdate({ ...update, rawOutput: output + "tail" });
              if (status === "failed")
                return yield* acpRequestError({ code: -32603, message: "provider failed" });
              return yield* Effect.never;
            }),
          status === "interrupted",
        );
        expect(terminal.status).toBe(status);
        expect(rows).toHaveLength(3);
        expect(rows.at(-1)?.output).toBe(output + "tail");
        if (status === "interrupted") expect(rows.at(-1)?.status).toBe("interrupted");
      }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );
});
