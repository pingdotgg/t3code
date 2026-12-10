import { assert, describe, it } from "@effect/vitest";
import type {
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

import {
  jcodeOffers,
  jcodePromptFailure,
  jcodeSteering,
  jcodeUsageLimits,
  makeJcodeAcpFlavor,
} from "./jcodeAcp.ts";

// Payloads from docs/acp-jcode-extension.md, recorded from a live jcode run.
const usage = {
  sessionId: "session_x",
  checkedAt: "2026-12-01T10:00:00Z",
  accounts: [
    {
      provider: "anthropic",
      label: "work",
      email: "me@example.com",
      exhausted: false,
      error: null,
      windows: [
        {
          id: "primary",
          kind: "session",
          windowDurationMins: 300,
          label: "5h",
          usedPercent: 35.0,
          resetsAt: "2026-12-01T13:00:00Z",
        },
        {
          id: "secondary",
          kind: "weekly",
          windowDurationMins: 10080,
          label: "7d",
          usedPercent: 12.5,
        },
        {
          id: "Opus / week",
          kind: "other",
          label: "Opus / week",
          usedPercent: 61.0,
          resetsAt: "2026-12-04T00:00:00Z",
        },
      ],
    },
  ],
};

const initializeResult = (extensions?: ReadonlyArray<string>, name = "jcode") =>
  ({
    protocolVersion: 1,
    agentInfo: { name, title: "Jcode", version: "0.x.y" },
    agentCapabilities: {
      loadSession: true,
      ...(extensions === undefined
        ? {}
        : { _meta: { jcode: { profile: "standard", extensionVersion: 1, extensions } } }),
    },
  }) as AcpSchema.InitializeResponse;

const requestError = (code: number, data?: unknown) =>
  new AcpErrors.AcpRequestError({
    code,
    errorMessage: "Claude usage limit reached. Resets at 3pm.",
    method: "session/prompt",
    ...(data === undefined ? {} : { data }),
  });

/** Registers the flavor's handlers against a fake runtime and records what they drive. */
const registerJcode = () =>
  Effect.gen(function* () {
    const handlers = new Map<
      string,
      (payload: unknown) => Effect.Effect<void, AcpErrors.AcpError>
    >();
    const calls = {
      injected: [] as Array<string>,
      subagents: [] as Array<{ sessionId: string; update: AcpAdapterV2SubagentUpdate }>,
      tasks: [] as Array<unknown>,
      usage: [] as Array<ProviderUsageLimitsReport>,
    };
    const loads = yield* Queue.unbounded<{ method: string; payload: unknown }>();
    const flavor = makeJcodeAcpFlavor({
      onUsageLimits: (report) => Effect.sync(() => void calls.usage.push(report)),
    });
    const runtime = {
      handleExtNotification: <A, I>(
        method: string,
        schema: Schema.Codec<A, I>,
        handler: (payload: A) => Effect.Effect<void, AcpErrors.AcpError>,
      ) =>
        Effect.sync(() => {
          const decode = Schema.decodeUnknownEffect(schema as Schema.Codec<A, unknown>);
          handlers.set(method, (payload) =>
            decode(payload).pipe(Effect.orDie, Effect.flatMap(handler)),
          );
        }),
      request: (method: string, payload: unknown) =>
        Queue.offer(loads, { method, payload }).pipe(
          Effect.as({ _meta: { jcode: { readOnly: true } } }),
        ),
    };
    const context = {
      runtime,
      cwd: "/work/project",
      reportSteerInjected: (steerId: string) =>
        Effect.sync(() => void calls.injected.push(steerId)),
      emitSubagent: (notice: { sessionId: string; update: AcpAdapterV2SubagentUpdate }) =>
        Effect.sync(() => void calls.subagents.push(notice)),
      applyBackgroundTaskMutation: (mutation: unknown) =>
        Effect.sync(() => void calls.tasks.push(mutation)),
    } as unknown as AcpAdapterV2ExtensionContext;
    yield* flavor.registerExtensions(context);
    const notify = (method: string, payload: unknown) => {
      const handler = handlers.get(method);
      assert.isDefined(handler, method);
      return handler!(payload);
    };
    return { flavor, calls, notify, loads };
  });

describe("jcode ACP extension", () => {
  it("opts in to every extension and enables each one only when jcode lists it", () => {
    const flavor = makeJcodeAcpFlavor({});
    assert.deepStrictEqual(flavor.clientCapabilitiesMeta, {
      jcode: { extensions: ["steer", "subagents", "background_tasks", "usage"] },
    });
    assert.isTrue(jcodeOffers(initializeResult(["steer", "usage"]), "steer"));
    assert.isFalse(jcodeOffers(initializeResult(["usage"]), "steer"));
    assert.isFalse(jcodeOffers(initializeResult(), "steer"));
    assert.isFalse(jcodeOffers(initializeResult(["steer"], "other-agent"), "steer"));
    assert.isTrue(jcodeSteering.supported?.(initializeResult(["steer"])));
    assert.isFalse(jcodeSteering.supported?.(initializeResult()));
    // Background work then streams between prompts, so a finished task's reply ends on its own.
    assert.isTrue(flavor.deferFinalizeForBackgroundWork(initializeResult(["background_tasks"])));
    assert.isTrue(flavor.enablePostSettleContinuation(initializeResult(["background_tasks"])));
    assert.isFalse(flavor.deferFinalizeForBackgroundWork(initializeResult(["steer"])));
    assert.isFalse(flavor.enablePostSettleContinuation(initializeResult()));
  });

  it("offers t3_background_wait with a hold limit and reads per-turn usage", () => {
    const flavor = makeJcodeAcpFlavor({});
    const { capabilities } = flavor;
    // ProviderSessionManager offers t3_background_wait on this flag; the adapter marks tasks
    // jcode reports through _jcode/background_task.
    assert.isTrue(capabilities.tools.supportsBackgroundWait);
    assert.deepEqual(flavor.awaitsReportedBackgroundTasks, { holdLimit: "2 hours" });
    assert.isTrue(flavor.wakeOnDetachedRequest);
    // T3 forks from a turn and jcode's session/fork copies the whole session.
    assert.isFalse(capabilities.threads.canForkFromTurn);
    // Left off: see the jcode flavor for why each one does not match jcode yet.
    assert.isFalse(capabilities.turns.supportsNativeResume);
    assert.isFalse(capabilities.checkpointing.providerCanRollbackConversation);
    assert.isTrue(flavor.reportsPerTurnPromptUsage);
    const excludesCache = flavor.promptUsageInputExcludesCache;
    assert.isTrue(excludesCache(initializeResult(["usage", "uncached_prompt_usage"])));
    assert.isFalse(excludesCache(initializeResult(["usage"])));
  });

  it.effect("steers through _jcode/steer and treats no_active_turn as declined", () =>
    Effect.gen(function* () {
      const requests: Array<{ method: string; payload: unknown }> = [];
      const runtime = {
        request: (method: string, payload: unknown) =>
          Effect.sync(() => {
            requests.push({ method, payload });
            return { queued: true, clientId: "steer-abc" };
          }),
      } as unknown as Parameters<typeof jcodeSteering.send>[0];
      const image = { type: "image", data: "aGk=", mimeType: "image/png" } as const;
      const steerId = yield* jcodeSteering.send(
        runtime,
        "session_x",
        "use the smaller fixture instead",
        [image],
      );
      assert.equal(steerId, "steer-abc");
      assert.deepStrictEqual(requests, [
        {
          method: "_jcode/steer",
          payload: {
            sessionId: "session_x",
            prompt: [{ type: "text", text: "use the smaller fixture instead" }, image],
          },
        },
      ]);
      assert.isTrue(
        jcodeSteering.declined?.(requestError(-32000, { jcode: { kind: "no_active_turn" } })),
      );
      assert.isFalse(jcodeSteering.declined?.(requestError(-32602)));
    }),
  );

  it.effect("reports a steer injected or run as a follow-up, and leaves a cancelled one", () =>
    Effect.gen(function* () {
      const { calls, notify } = yield* registerJcode();
      const update = (clientId: string, status: string) =>
        notify("_jcode/steer_update", {
          sessionId: "session_x",
          clientId,
          status,
          point: "C",
          content: "use the smaller fixture instead",
        });
      yield* update("steer-abc", "injected");
      yield* update("steer-def", "followup_turn");
      yield* update("steer-ghi", "cancelled");
      assert.deepStrictEqual(calls.injected, ["steer-abc", "steer-def"]);
    }),
  );

  it.effect("emits swarm workers as child threads", () =>
    Effect.gen(function* () {
      const { calls, notify } = yield* registerJcode();
      yield* notify("_jcode/subagent", {
        sessionId: "session_parent",
        subagentId: "session_fox_123",
        source: "swarm",
        childSessionId: "session_fox_123",
        title: "Fix parser tests",
        name: "fox",
        status: "running",
        rawStatus: "running",
        progress: "running cargo test",
        role: "agent",
        model: "claude-opus-4-1",
        provider: "claude-code",
        todoProgress: { completed: 2, total: 5 },
      });
      assert.deepStrictEqual(calls.subagents, [
        {
          sessionId: "session_parent",
          update: {
            nativeTaskId: "session_fox_123",
            prompt: "Fix parser tests",
            title: "Fix parser tests",
            model: "claude-opus-4-1",
            status: "running",
            childSessionId: "session_fox_123",
            result: null,
            progress: "running cargo test (2/5 todos)",
          },
        },
      ]);
    }),
  );

  it.effect("loads a swarm worker's transcript once, when it first waits or ends", () =>
    Effect.gen(function* () {
      const { calls, notify, loads } = yield* registerJcode();
      const worker = (status: string, extra: Record<string, unknown> = {}) =>
        notify("_jcode/subagent", {
          sessionId: "session_parent",
          subagentId: "session_fox_123",
          source: "swarm",
          childSessionId: "session_fox_123",
          title: "Fix parser tests",
          status,
          ...extra,
        });
      yield* worker("running", { progress: "running cargo test" });
      yield* worker("idle", { progress: "waiting for instructions" });
      assert.deepStrictEqual(yield* Queue.take(loads), {
        method: "session/load",
        payload: { sessionId: "session_fox_123", cwd: "/work/project", mcpServers: [] },
      });
      yield* worker("completed", { result: "All parser tests pass." });
      for (let index = 0; index < 10; index++) yield* Effect.yieldNow;
      assert.equal(yield* Queue.size(loads), 0, "a later end does not replay it again");
      assert.deepStrictEqual(
        calls.subagents.map(({ update }) => [update.status, update.progress, update.result]),
        [
          ["running", "running cargo test", null],
          ["idle", "waiting for instructions", null],
          ["completed", undefined, "All parser tests pass."],
        ],
      );
    }),
  );

  it.effect("turns a subagent tool call into the subagent jcode reports for it", () =>
    Effect.gen(function* () {
      const { flavor, calls, notify } = yield* registerJcode();
      const tool = (status: "pending" | "inProgress" | "completed", title = "Task") => ({
        toolCallId: "toolu_1",
        title,
        kind: "other",
        status,
        data: {},
      });
      // The row waits while the call's input streams in.
      const held = flavor.extractSubagentUpdate(tool("pending"));
      assert.deepInclude(held, { nativeTaskId: "toolu_1", prompt: "", title: null });
      assert.isUndefined(flavor.extractSubagentUpdate(tool("pending", "Reading file")));
      // jcode's T3 integration titles these calls "Running subagent".
      assert.isDefined(flavor.extractSubagentUpdate(tool("pending", "Running subagent")));
      // An older jcode never reports the call, so it keeps its normal tool row.
      assert.isUndefined(flavor.extractSubagentUpdate(tool("inProgress")));

      yield* notify("_jcode/subagent", {
        sessionId: "session_x",
        subagentId: "toolu_1",
        source: "tool",
        toolName: "Task",
        parentToolCallId: "toolu_1",
        title: "Find flaky tests",
        status: "running",
        prompt: "Search the repo for flaky tests",
        agentType: "general-purpose",
      });
      assert.deepStrictEqual(flavor.extractSubagentUpdate(tool("inProgress")), {
        nativeTaskId: "toolu_1",
        prompt: "Search the repo for flaky tests",
        title: "Find flaky tests",
        model: null,
        status: "running",
        childSessionId: null,
        result: null,
      });
      yield* notify("_jcode/subagent", {
        sessionId: "session_x",
        subagentId: "toolu_1",
        source: "tool",
        toolName: "Task",
        parentToolCallId: "toolu_1",
        status: "completed",
        result: "Two tests are flaky.",
      });
      assert.deepInclude(flavor.extractSubagentUpdate(tool("completed")), {
        prompt: "Search the repo for flaky tests",
        title: "Find flaky tests",
        status: "completed",
        result: "Two tests are flaky.",
      });
      // Each report also reaches the subagent directly, for a background one that ends between turns.
      assert.deepStrictEqual(
        calls.subagents.map(({ update }) => update.status),
        ["running", "completed"],
      );
    }),
  );

  it.effect("applies background task updates to the roster", () =>
    Effect.gen(function* () {
      const { calls, notify } = yield* registerJcode();
      yield* notify("_jcode/background_task", {
        sessionId: "session_x",
        taskId: "bg_7",
        status: "running",
        kind: "command",
        label: "cargo test",
      });
      yield* notify("_jcode/background_task", {
        sessionId: "session_x",
        taskId: "bg_7",
        status: "completed",
        kind: "command",
        label: "cargo test",
        toolName: "bash",
        durationSecs: 41.2,
        exitCode: 0,
        failureSummary: null,
        outputPreview: "test result: ok. 212 passed",
      });
      yield* notify("_jcode/background_task", {
        sessionId: "session_x",
        taskId: "bg_8",
        status: "failed",
        kind: "subagent",
        label: "subagent: review",
        failureSummary: "error: crashed",
      });
      assert.deepStrictEqual(calls.tasks, [
        {
          sessionId: "session_x",
          taskId: "bg_7",
          status: "running",
          report: { kind: "command", label: "cargo test" },
        },
        {
          sessionId: "session_x",
          taskId: "bg_7",
          status: "completed",
          output: "test result: ok. 212 passed",
          report: { kind: "command", label: "cargo test", exitCode: 0 },
        },
        {
          sessionId: "session_x",
          taskId: "bg_8",
          status: "failed",
          output: "error: crashed",
          report: { kind: "subagent", label: "subagent: review" },
        },
      ]);
    }),
  );

  it.effect("sends pushed account usage to the usage panel", () =>
    Effect.gen(function* () {
      const { calls, notify } = yield* registerJcode();
      yield* notify("_jcode/account_usage", usage);
      yield* notify("_jcode/account_usage", { ...usage, accounts: [] });
      assert.deepStrictEqual(
        calls.usage.map((report) => report.accounts?.map((account) => account.id)),
        [["work"]],
      );
      assert.deepStrictEqual(
        calls.usage.map(({ accounts: _accounts, ...report }) => report),
        [
          {
            checkedAt: "2026-12-01T10:00:00.000Z",
            complete: true,
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "5h",
                usedPercent: 35,
                resetsAt: "2026-12-01T13:00:00.000Z",
                windowDurationMins: 300,
              },
              {
                id: "secondary",
                kind: "weekly",
                label: "7d",
                usedPercent: 12.5,
                windowDurationMins: 10080,
              },
              {
                id: "Opus / week",
                kind: "other",
                label: "Opus / week",
                usedPercent: 61,
                resetsAt: "2026-12-04T00:00:00.000Z",
              },
            ],
          },
        ],
      );
    }),
  );

  it("names each account's windows and marks an empty reading unavailable", () => {
    const personal = {
      ...usage.accounts[0]!,
      label: "personal",
      provider: "openai",
      windows: [usage.accounts[0]!.windows[0]!],
    };
    const several = jcodeUsageLimits({ ...usage, accounts: [usage.accounts[0]!, personal] });
    assert.deepStrictEqual(
      several.windows.map((window) => [window.id, window.label]),
      [
        ["anthropic:work:primary", "work 5h"],
        ["openai:personal:primary", "personal 5h"],
        ["anthropic:work:secondary", "work 7d"],
        ["anthropic:work:Opus / week", "work Opus / week"],
      ],
    );
    assert.deepStrictEqual(jcodeUsageLimits({ ...usage, accounts: [] }).unavailable, {
      reason: "unsupported",
      message: "jcode has no signed-in account with usage limits.",
    });
    const throttled = { ...personal, windows: [], error: "Couldn't fetch usage (429)" };
    assert.deepStrictEqual(jcodeUsageLimits({ ...usage, accounts: [throttled] }).unavailable, {
      reason: "probeFailed",
      message: "Couldn't fetch usage (429)",
    });
  });

  it("lists each login as an account of the driver whose pool it joins", () => {
    const codex = {
      ...usage.accounts[0]!,
      label: "codex hiq",
      provider: "openai",
      email: null,
      windows: [{ id: "secondary", kind: "weekly", label: "7-day", usedPercent: 100 }],
    };
    // Claude Code's own login, run on the saved "work" login, is not listed twice.
    const cli = { ...usage.accounts[0]!, label: "Claude Code (work)", instanceId: "work" };
    const other = { ...usage.accounts[0]!, label: "gemini", provider: "google" };
    const { accounts } = jcodeUsageLimits({
      ...usage,
      accounts: [usage.accounts[0]!, codex, cli, other],
    });
    assert.deepStrictEqual(
      accounts?.map((account) => ({
        id: account.id,
        driver: account.driver,
        email: account.email,
        windows: account.usageLimits.windows.map((window) => [
          window.id,
          window.kind,
          window.label,
        ]),
      })),
      [
        {
          id: "work",
          driver: "claudeAgent",
          email: "me@example.com",
          windows: [
            ["five_hour", "session", "Session"],
            ["seven_day", "weekly", "Weekly"],
            ["seven_day_opus", "weekly", "Weekly · Opus"],
          ],
        },
        {
          id: "codex hiq",
          driver: "codex",
          email: undefined,
          windows: [["secondary", "weekly", "Weekly"]],
        },
      ],
    );
    assert.strictEqual(jcodeUsageLimits({ ...usage, accounts: [other] }).accounts, undefined);
  });

  it("maps a usage-limit prompt error to a usage-limit failure with its reset", () => {
    const data = (serverResumes: boolean) => ({
      jcode: {
        kind: "usage_limit",
        retryAfterSecs: 5400,
        resetsAt: "2026-12-01T15:00:00Z",
        serverResumes,
      },
    });
    assert.deepStrictEqual(jcodePromptFailure(requestError(-32000, data(false))), {
      class: "usage_limit",
      message: "Claude usage limit reached. Resets at 3pm.",
      code: "usage_limit",
      retryable: true,
      resetAt: "2026-12-01T15:00:00.000Z",
    });
    assert.deepInclude(jcodePromptFailure(requestError(-32000, data(true))), {
      message:
        "Claude usage limit reached. Resets at 3pm. jcode resumes this turn automatically after the reset.",
      retryable: false,
    });
    assert.isUndefined(jcodePromptFailure(requestError(-32000)));
    assert.isUndefined(
      jcodePromptFailure(requestError(-32000, { jcode: { kind: "no_active_turn" } })),
    );
  });
});
