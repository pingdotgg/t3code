import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as McpProviderSessions from "./McpProviderSessions.ts";

it.effect("a healthy server cannot clear a different project’s same-named MCP failure", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const instance = ProviderInstanceId.make("codex");
    const name = "docs";
    const a = ThreadId.make("a");
    const b = ThreadId.make("b");
    for (const threadId of [a, b]) {
      yield* sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: threadId,
        providerInstanceId: instance,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
        mcpProject: { id: ProjectId.make(`project-${threadId}`), servers: new Set([name]) },
        tools: {
          servers: [{ name, transport: { type: "stdio", command: "docs", args: [], env: [] } }],
          disabledSkills: [],
          fingerprint: threadId,
        },
      });
    }
    yield* sessions.reportStartup(a, instance, name, { canDisable: true });
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(
      (yield* sessions.startupFailures).map(({ definedBy, projectId }) => [definedBy, projectId]),
      [["project", ProjectId.make("project-a")]],
    );
    yield* sessions.reportStartup(a, instance, name, null);
    assert.deepEqual(yield* sessions.startupFailures, []);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("a thread's MCP sign-in stays until that thread recovers or is unloaded", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const instance = ProviderInstanceId.make("codex");
    const name = "docs";
    const [a, b] = [ThreadId.make("a"), ThreadId.make("b")];
    const signIn = (threadId: ThreadId) => ({
      canDisable: true,
      signIn: { threadId, providerThreadId: ProviderThreadId.make(`provider-${threadId}`) },
    });
    const open = (threadId: ThreadId) =>
      sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: threadId,
        providerInstanceId: instance,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      });
    const signInThreads = sessions.startupFailures.pipe(
      Effect.map((failures) => failures.map((failure) => failure.signIn?.threadId ?? null)),
    );
    yield* open(a);
    yield* open(b);

    yield* sessions.reportStartup(a, instance, name, signIn(a));
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.reportStartup(b, instance, name, { canDisable: true });
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    assert.deepEqual(yield* signInThreads, [b]);
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* signInThreads, [a]);

    // Finishing one thread's sign-in settles that thread only, shown or not.
    const signedIn = (threadId: ThreadId) =>
      sessions.clearStartupFailures((entry) => entry.signIn?.threadId === threadId);
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    yield* signedIn(b);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    yield* signedIn(a);
    assert.deepEqual(yield* signInThreads, [b]);
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* signInThreads, []);
    yield* sessions.reportStartup(a, instance, name, signIn(a));

    // The row is never left with a thread that has gone.
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    yield* sessions.clear(b);
    yield* sessions.reportStartup(a, instance, name, signIn(a));
    assert.deepEqual(yield* signInThreads, [a]);
    yield* open(b);
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    yield* sessions.clear(a);
    yield* signedIn(b);
    assert.deepEqual(yield* signInThreads, []);
    yield* open(a);
    yield* sessions.reportStartup(a, instance, name, signIn(a));

    // Reopening is not recovery, and an unloaded thread starts over with the next process.
    yield* sessions.clear(a);
    yield* open(a);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.clear(a);
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* signInThreads, []);

    // A shared provider keeps a thread's MCP config cached across idle unload, so
    // endStartupLoad releases only that load's hold without clearing the row on its own.
    yield* open(a);
    const loadA1 = {};
    const loadB1 = {};
    yield* sessions.reportStartup(a, instance, name, signIn(a), undefined, loadA1);
    yield* sessions.reportStartup(b, instance, name, null, undefined, loadB1);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.endStartupLoad(loadA1);
    assert.deepEqual(yield* signInThreads, [a]);
    // Late failures attributed to an already-ended load are rejected (even if rows are empty).
    yield* sessions.reportStartup(a, instance, name, signIn(a), undefined, loadA1);
    yield* sessions.reportStartup(b, instance, name, null, undefined, loadB1);
    assert.deepEqual(yield* signInThreads, []);
    yield* sessions.reportStartup(a, instance, name, signIn(a), undefined, loadA1);
    assert.deepEqual(yield* signInThreads, []);

    // Two live loads on the same app thread stay isolated in both directions: ending an older
    // load neither blocks clearing its own failure nor drops a newer live load's failure.
    const oldLoad = {};
    const newLoad = {};
    yield* sessions.reportStartup(a, instance, name, signIn(a), undefined, oldLoad);
    yield* sessions.endStartupLoad(oldLoad);
    yield* sessions.reportStartup(a, instance, name, null, undefined, newLoad);
    assert.deepEqual(yield* signInThreads, []);

    const oldLoad2 = {};
    const newLoad2 = {};
    yield* sessions.reportStartup(a, instance, name, signIn(a), undefined, newLoad2);
    yield* sessions.endStartupLoad(oldLoad2);
    yield* sessions.reportStartup(b, instance, name, null, undefined, loadB1);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.endStartupLoad(newLoad2);
    yield* sessions.reportStartup(b, instance, name, null, undefined, loadB1);
    assert.deepEqual(yield* signInThreads, []);

    // Re-reporting the same sign-in on a fresh load refreshes its sign-in recency order, and
    // settling another thread drops an ended sibling load instead of handing the row back.
    const c = ThreadId.make("c");
    yield* open(c);
    const loadA2 = {};
    const loadA3 = {};
    const loadC = {};
    const loadB2 = {};
    yield* sessions.reportStartup(a, instance, name, signIn(a), undefined, loadA2);
    yield* sessions.reportStartup(c, instance, name, signIn(c), undefined, loadC);
    yield* sessions.reportStartup(b, instance, name, signIn(b), undefined, loadB2);
    yield* sessions.endStartupLoad(loadA2);
    yield* sessions.reportStartup(a, instance, name, signIn(a), undefined, loadA3);
    yield* sessions.reportStartup(b, instance, name, null, undefined, loadB2);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.endStartupLoad(loadC);
    yield* signedIn(a);
    assert.deepEqual(yield* signInThreads, []);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

describe("McpProviderSessions tool results", () => {
  const threadId = ThreadId.make("thread-tool-results");

  it.effect(
    "requires exact (tool, input, output) match when reported and refuses ambiguous differing outputs",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "A" },
          { isError: true },
        );
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "B" },
          { sentMessage: "B" },
        );

        // A reported error for input B must not drain A's error or B's success.
        assert.strictEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "B" },
            { isError: true },
          ),
          undefined,
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "A" },
            { isError: true },
          ),
          { isError: true },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "B" }),
          { sentMessage: "B" },
        );

        // Identical inputs with identical outputs are interchangeable.
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Same" },
          { sentMessage: "Same" },
        );
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Same" },
          { sentMessage: "Same" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Same" }),
          { sentMessage: "Same" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Same" }),
          { sentMessage: "Same" },
        );

        // Identical inputs with differing outputs stay unclaimed on input-only lookup.
        yield* sessions.recordToolResult(
          threadId,
          "delegate_task",
          { task: "Audit" },
          { taskId: "task-1" },
        );
        yield* sessions.recordToolResult(
          threadId,
          "delegate_task",
          { task: "Audit" },
          { taskId: "task-2" },
        );
        assert.strictEqual(
          yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
          undefined,
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "delegate_task",
            { task: "Audit" },
            { taskId: "task-2" },
          ),
          { taskId: "task-2" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
          { taskId: "task-1" },
        );
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("the count limit never hands one call its sibling's output", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      for (const taskId of ["task-1", "task-2"]) {
        yield* sessions.recordToolResult(threadId, "delegate_task", { task: "Audit" }, { taskId });
      }
      for (let i = 2; i < 65; i++) {
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: `Note ${i}` },
          { sentMessage: `Note ${i}` },
        );
      }
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
        undefined,
      );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("drops stale-session writes and clears unconsumed results on clearToolResults", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set({
        environmentId: EnvironmentId.make("env-tool-results"),
        threadId,
        providerSessionId: "session-2",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      });
      // A handler finishing for replaced session-1 must not populate session-2.
      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Old" },
        { sentMessage: "Old" },
        { providerSessionId: "session-1" },
      );
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Old" }),
        undefined,
      );

      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Current" },
        { sentMessage: "Current" },
        { providerSessionId: "session-2" },
      );
      const turn1Epoch = yield* sessions.toolResultEpoch(threadId);
      yield* sessions.clearToolResults(threadId);
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Current" }),
        undefined,
      );

      // A handler started in turn 1 that finishes after turn cleanup must not populate turn 2,
      // even when the same provider session is reused.
      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Late from turn 1" },
        { sentMessage: "Late from turn 1" },
        { providerSessionId: "session-2", epoch: turn1Epoch },
      );
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Late from turn 1" }),
        undefined,
      );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

describe("McpProviderSessions approval requests", () => {
  const threadId = ThreadId.make("thread-approval-requests");
  const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
  const makeSession = (providerSessionId: string) => ({
    environmentId: EnvironmentId.make("env-approval-requests"),
    threadId,
    providerSessionId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer token",
    browserToolsAvailable: false,
  });

  it.effect("keeps what a thread was asked until it is answered, per thread and message", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const asked = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });

      assert.deepInclude(yield* sessions.findApprovalRequest(threadId, "Push tools?"), {
        message: "Push tools?",
        pushHooks,
      });
      // Showing the request does not end it.
      assert.isDefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools!"));
      assert.isUndefined(
        yield* sessions.findApprovalRequest(ThreadId.make("another-thread"), "Push tools?"),
      );

      yield* sessions.forgetApprovalRequest(threadId, asked);
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("keeps the person's answer with the requests that ask that message, once", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const tools = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
        state: "digest-1 1",
      });
      const docs = yield* sessions.recordApprovalRequest(threadId, { message: "Push docs?" });
      const elsewhere = yield* sessions.recordApprovalRequest(ThreadId.make("another-thread"), {
        message: "Push tools?",
      });

      yield* sessions.answerApprovalRequests(threadId, "Push tools?", true);
      // The first answer stands.
      yield* sessions.answerApprovalRequests(threadId, "Push tools?", false);
      // Asked after the answer: not answered by it.
      const later = yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });

      assert.deepInclude(yield* sessions.takeApprovalRequest(threadId, tools), {
        approved: true,
        state: "digest-1 1",
      });
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, tools));
      assert.notProperty(yield* sessions.takeApprovalRequest(threadId, docs), "approved");
      assert.notProperty(yield* sessions.takeApprovalRequest(threadId, later), "approved");
      assert.notProperty(
        yield* sessions.takeApprovalRequest(ThreadId.make("another-thread"), elsewhere),
        "approved",
      );
      // A request is taken from its own thread only.
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, elsewhere));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("an answer does not outlive the thread's session", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(makeSession("provider-session-1"));
      const asked = yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });
      yield* sessions.answerApprovalRequests(threadId, "Push tools?", true);
      yield* sessions.set(makeSession("provider-session-2"));
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, asked));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});
