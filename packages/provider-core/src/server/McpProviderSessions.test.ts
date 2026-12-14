import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as McpProviderSessions from "./McpProviderSessions.ts";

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

  it.effect("an answer forgets only the request it answers", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      // Two calls asking the same thing are answered one at a time, each once.
      const first = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });
      const second = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });
      yield* sessions.forgetApprovalRequest(threadId, first);
      yield* sessions.forgetApprovalRequest(threadId, first);
      assert.deepInclude(yield* sessions.findApprovalRequest(threadId, "Push tools?"), {
        message: "Push tools?",
        pushHooks,
      });
      yield* sessions.forgetApprovalRequest(threadId, second);
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("a request that ends after its session was replaced leaves the new session's", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(makeSession("provider-session-1"));
      const earlier = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });
      yield* sessions.set(makeSession("provider-session-2"));
      yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?", pushHooks });

      yield* sessions.forgetApprovalRequest(threadId, earlier);
      assert.deepInclude(yield* sessions.findApprovalRequest(threadId, "Push tools?"), {
        message: "Push tools?",
        pushHooks,
      });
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

  it.effect("knows which provider instances show T3 Code's own requests", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const codex = ProviderInstanceId.make("codex");
      assert.isFalse(yield* sessions.areApprovalRequestsShown(codex));
      yield* sessions.showsApprovalRequests(codex);
      assert.isTrue(yield* sessions.areApprovalRequestsShown(codex));
      assert.isFalse(yield* sessions.areApprovalRequestsShown(ProviderInstanceId.make("other")));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("drops what was asked when the thread's session ends", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?", pushHooks });
      yield* sessions.clear(threadId);
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

describe("McpProviderSessions active calls", () => {
  const threadId = ThreadId.make("thread-active-calls");
  const otherThreadId = ThreadId.make("thread-active-calls-other");
  const ceiling = Duration.minutes(12);
  const makeSession = (providerSessionId: string) => ({
    environmentId: EnvironmentId.make("env-active-calls"),
    threadId,
    providerSessionId,
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer token",
    browserToolsAvailable: false,
  });
  /** Starts a call that runs until `finish` is completed, and waits until it is running. */
  const startCall = (thread: ThreadId, callCeiling: Duration.Duration = ceiling) =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const fiber = yield* sessions
        .trackActiveCall(
          thread,
          callCeiling,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      return { fiber, finish };
    });

  it.effect("holds a thread open while a call runs and counts quiet time from its end", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      assert.deepEqual(yield* sessions.callActivity(threadId), {
        open: false,
        quietForMs: undefined,
      });

      const call = yield* startCall(threadId);
      yield* TestClock.adjust(Duration.minutes(5));
      assert.deepEqual(yield* sessions.callActivity(threadId), {
        open: true,
        quietForMs: Duration.toMillis(Duration.minutes(5)),
      });
      // Another thread's call is its own.
      assert.deepEqual(yield* sessions.callActivity(otherThreadId), {
        open: false,
        quietForMs: undefined,
      });

      yield* Deferred.succeed(call.finish, undefined);
      yield* Fiber.join(call.fiber);
      yield* TestClock.adjust(Duration.minutes(2));
      assert.deepEqual(yield* sessions.callActivity(threadId), {
        open: false,
        quietForMs: Duration.toMillis(Duration.minutes(2)),
      });
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("stops holding a thread as soon as its call is interrupted, as by an HTTP abort", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const call = yield* startCall(threadId);

      yield* Fiber.interrupt(call.fiber);

      assert.isFalse((yield* sessions.callActivity(threadId)).open);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("stops holding a thread when its call fails", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;

      yield* sessions
        .trackActiveCall(threadId, ceiling, Effect.fail("tool failed"))
        .pipe(Effect.flip);

      assert.isFalse((yield* sessions.callActivity(threadId)).open);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("stops holding a thread once a call outlives its ceiling", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* startCall(threadId);

      yield* TestClock.adjust(ceiling);

      assert.deepEqual(yield* sessions.callActivity(threadId), {
        open: false,
        quietForMs: Duration.toMillis(ceiling),
      });
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("holds a thread open while a question waits on the person, until it is answered", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });
      yield* TestClock.adjust(Duration.minutes(30));
      assert.isTrue((yield* sessions.callActivity(threadId)).open);

      yield* sessions.answerApprovalRequests(threadId, "Push tools?", true);

      assert.deepEqual(yield* sessions.callActivity(threadId), { open: false, quietForMs: 0 });
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("stops holding a thread for a question once it is taken or forgotten", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const taken = yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });
      const forgotten = yield* sessions.recordApprovalRequest(threadId, { message: "Push docs?" });

      yield* sessions.takeApprovalRequest(threadId, taken);
      assert.isTrue((yield* sessions.callActivity(threadId)).open);
      yield* sessions.forgetApprovalRequest(threadId, forgotten);

      assert.isFalse((yield* sessions.callActivity(threadId)).open);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("stops holding a thread for a question nobody answers within its ceiling", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });

      yield* TestClock.adjust(McpProviderSessions.APPROVAL_WAIT_CEILING);

      assert.isFalse((yield* sessions.callActivity(threadId)).open);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "forgets a thread's calls and questions when they are cleared, late ends included",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const call = yield* startCall(threadId);
        const other = yield* startCall(otherThreadId);
        yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });

        yield* sessions.clearActiveCalls(threadId);
        // A call of the replaced runtime that ends later is no news for the thread.
        yield* Deferred.succeed(call.finish, undefined);
        yield* Fiber.join(call.fiber);

        assert.deepEqual(yield* sessions.callActivity(threadId), {
          open: false,
          quietForMs: undefined,
        });
        assert.isTrue((yield* sessions.callActivity(otherThreadId)).open);
        yield* Fiber.interrupt(other.fiber);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("forgets a thread's calls when its session is replaced or ends", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(makeSession("provider-session-1"));
      yield* startCall(threadId);
      yield* sessions.set(makeSession("provider-session-2"));
      assert.isFalse((yield* sessions.callActivity(threadId)).open);

      yield* startCall(threadId);
      yield* sessions.clear(threadId);

      assert.isFalse((yield* sessions.callActivity(threadId)).open);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});
