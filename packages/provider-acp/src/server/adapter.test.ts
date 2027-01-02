import { describe, expect, it } from "@effect/vitest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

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
  const open = Effect.fn("open")(function* (
    fake: Effect.Success<ReturnType<typeof makeFakeAcpRuntime>>,
  ) {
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
    return { harness, thread: yield* harness.ensureThread() };
  });
  const run = Effect.fn("run")(function* (
    onPrompt: NonNullable<FakeAcpRuntimeOptions["onPrompt"]>,
    interrupt = false,
  ) {
    const { harness, thread } = yield* open(yield* makeFakeAcpRuntime({ onPrompt }));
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
      tools: harness
        .eventsOf("turn_item.updated")
        .map((e) => e.turnItem)
        .filter((item) => item.type === "dynamic_tool"),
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
  const content = (text: string) => [
    { type: "content" as const, content: { type: "text" as const, text } },
  ];
  const replay = (frames: ReadonlyArray<{ chunk: string; replace?: boolean | undefined }>) =>
    frames.reduce((text, frame) => (frame.replace ? frame.chunk : text + frame.chunk), "");

  it.effect(
    "streams every append, checkpoints growth and stores skipped input with the next output",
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
            yield* ctrl.emitSessionUpdate({
              ...update,
              rawInput: { command: "make", description: "Run" },
            });
            yield* ctrl.emitSessionUpdate({
              ...update,
              rawInput: { command: "make", description: "Run tests" },
            });
            for (const tail of ["!", "!!"]) {
              yield* ctrl.emitSessionUpdate({
                ...update,
                rawOutput: { type: "Text", text: output + tail },
              });
            }
            yield* ctrl.emitSessionUpdate({ ...update, status: "completed" });
            return { stopReason: "end_turn" as const };
          }),
        );
        const checkpoints = rows.filter((row) => row.status === "pending" && row.output);
        expect(checkpoints.length).toBeGreaterThan(1);
        expect(checkpoints.at(-1)?.output?.length).toBeGreaterThan((output.length * 7) / 8);
        expect(rows.length).toBeLessThan(45);
        expect(rows.slice(-4)).toMatchObject([
          { status: "running", output },
          { status: "running", title: "Testing", output },
          { status: "running", description: "Run tests", output: output + "!" },
          { status: "completed", description: "Run tests", output: output + "!!" },
        ]);
        let live = "";
        for (const [i, frame] of frames.slice(0, 192).entries()) {
          live = frame.replace ? frame.chunk : live + frame.chunk;
          expect(live).toBe(output.slice(0, (i + 1) * 512));
        }
        expect(replay(frames)).toBe(output + "!!");
        expect(frames.at(-1)?.snapshot?.()).toBe(output + "!!");
      }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  // The parser cuts all but `message` to a tail that moves with every update.
  const log = Array.from({ length: 1200 }, (_, i) => `line ${i} done`).join("\n");
  it.effect.each([
    ["message", (text: string) => ({ rawOutput: { message: text } })],
    ["stdout beside stderr", (text: string) => ({ rawOutput: { stdout: text, stderr: "warn" } })],
    ["content", (text: string) => ({ content: content(text) })],
    ["blocks", (text: string) => ({ content: text.split("\n").flatMap(content) })],
    [
      "mirrored output",
      (text: string) => ({ rawOutput: { output: text }, content: content(text) }),
    ],
  ] as const)("stores cumulative %s in proportion to its length", ([, report]) =>
    Effect.gen(function* () {
      const { rows, tools, frames } = yield* run((_p, _o, ctrl) =>
        Effect.gen(function* () {
          for (const [toolCallId, kind] of [
            ["build", "execute"],
            ["task", "other"],
          ] as const) {
            yield* ctrl.emitSessionUpdate({ ...start, toolCallId, kind, rawInput: {} });
            for (let end = 16; end < log.length; end += 16) {
              yield* ctrl.emitSessionUpdate({
                ...update,
                toolCallId,
                ...report(log.slice(0, end)),
              });
            }
            yield* ctrl.emitSessionUpdate({ ...update, toolCallId, ...report(log) });
            yield* ctrl.emitSessionUpdate({ ...update, toolCallId, status: "completed" });
          }
          return { stopReason: "end_turn" as const };
        }),
      );
      for (const stored of [rows, tools]) {
        const outputs = stored.map((row) => JSON.stringify(row.output ?? ""));
        expect(outputs.join("").length).toBeLessThan(40 * outputs.at(-1)!.length);
        expect(outputs.at(-1)).toContain("line 1199 done");
      }
      expect(replay(frames)).toContain(log.slice(-7_000));
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("stores a repeated-line truncated tail instead of holding an ambiguous overlap", () =>
    Effect.gen(function* () {
      const ticks = "tick\n".repeat(1800);
      const full = ticks + "tick\nt";
      const expected = full.slice(-8_000);
      const { rows, frames } = yield* run((_p, _o, ctrl) =>
        Effect.gen(function* () {
          yield* ctrl.emitSessionUpdate(start);
          yield* ctrl.emitSessionUpdate({ ...update, content: content(ticks) });
          yield* ctrl.emitSessionUpdate({ ...update, content: content(full) });
          yield* ctrl.emitSessionUpdate({ ...update, status: "completed" });
          return { stopReason: "end_turn" as const };
        }),
      );
      expect(frames.at(-1)?.replace).toBe(true);
      expect(frames.at(-1)?.chunk).toContain(expected);
      expect(rows.filter((row) => row.status === "running").at(-1)?.output).toContain(expected);
      expect(rows.at(-1)?.output).toContain(expected);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("stores a text block's metadata change without waiting for output growth", () =>
    Effect.gen(function* () {
      const block = (priority: number) => [
        { type: "text", text: "log", annotations: { priority } },
      ];
      const { tools } = yield* run((_p, _o, ctrl) =>
        Effect.gen(function* () {
          yield* ctrl.emitSessionUpdate({
            ...start,
            toolCallId: "notes",
            kind: "other",
            rawInput: {},
          });
          yield* ctrl.emitSessionUpdate({ ...update, toolCallId: "notes", rawOutput: block(0) });
          yield* ctrl.emitSessionUpdate({ ...update, toolCallId: "notes", rawOutput: block(1) });
          yield* ctrl.emitSessionUpdate({ ...update, toolCallId: "notes", status: "completed" });
          return { stopReason: "end_turn" as const };
        }),
      );
      expect(
        tools.filter(
          (tool) =>
            tool.status === "running" &&
            JSON.stringify(tool.output ?? null).includes('"priority":1'),
        ),
      ).toHaveLength(1);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("stores a new tool identity at once and a quiet tool's last lines", () =>
    Effect.gen(function* () {
      const text = output.slice(0, 4096);
      const fake = yield* makeFakeAcpRuntime({
        onPrompt: (_p, _o, ctrl) =>
          Effect.gen(function* () {
            yield* ctrl.emitSessionUpdate(start);
            yield* ctrl.emitSessionUpdate({ ...update, rawOutput: text });
            yield* ctrl.emitSessionUpdate({
              ...update,
              rawOutput: text + "x",
              _meta: { serverId: "docs", toolName: "lookup" },
            });
            yield* ctrl.emitSessionUpdate({ ...start, toolCallId: "login", kind: "other" });
            for (const tail of ["", "enter ABCD-1234"]) {
              yield* ctrl.emitSessionUpdate({
                ...update,
                toolCallId: "login",
                content: content(text + tail),
              });
            }
            yield* ctrl.emitSessionUpdate({ ...start, toolCallId: "last" });
            return yield* Effect.never;
          }),
      });
      const { harness, thread } = yield* open(fake);
      const turn = yield* thread.startTurn("run");
      const row = (id: string) => (event: { turnItem: { nativeItemRef: unknown } }) =>
        JSON.stringify(event.turnItem.nativeItemRef).includes(id);
      yield* harness.awaitEventOf("turn_item.updated", row("last"));
      const stored = (id: string) => harness.eventsOf("turn_item.updated").filter(row(id));
      expect(stored("build").at(-1)?.turnItem).toMatchObject({ toolName: "docs.lookup" });
      expect(stored("login")).toHaveLength(2);
      yield* TestClock.adjust("1 second");
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) => row("login")(event) && JSON.stringify(event.turnItem).includes("ABCD-1234"),
      );
      expect(stored("login")).toHaveLength(3);
      expect(stored("login").at(-1)?.turnItem.status).toBe("running");
      yield* turn.interrupt();
      yield* turn.awaitTerminal();
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
  );

  it.effect("distinguishes cumulative content from a replacement, clear and tool failure", () =>
    Effect.gen(function* () {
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
