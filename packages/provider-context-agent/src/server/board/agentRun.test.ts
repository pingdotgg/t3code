import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";

import { followAgentRun } from "./agentRun.ts";

const target = {
  appUrl: "http://engine.test/",
  sessionId: "session-1",
  subagentId: "card-c1-g1",
  runId: "run-1",
};

const frame = (seq: number, event: object) =>
  `id: memory:v1:run-1:${seq}\nevent: message\ndata: ${JSON.stringify(event)}\n\n`;

/** An app whose run log answers each connection with the next body, and records what it asked. */
const makeEngine = (bodies: ReadonlyArray<{ readonly status: number; readonly body: string }>) =>
  Effect.gen(function* () {
    const asked = yield* Ref.make<ReadonlyArray<string>>([]);
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const after = Option.getOrElse(UrlParams.getFirst(request.urlParams, "after"), () => "");
        const index = (yield* Ref.get(asked)).length;
        yield* Ref.update(asked, (seen) => [...seen, `${new URL(request.url).pathname}?${after}`]);
        const answer = bodies[index] ?? { status: 404, body: "" };
        return HttpClientResponse.fromWeb(
          request,
          new Response(answer.body, { status: answer.status }),
        );
      }),
    );
    return { client, asked };
  });

const options = { flushEvery: 0, reconnectDelay: 0 };

describe("followAgentRun", () => {
  it.effect("writes each step under its message id, with its calls and how they ended", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine([
        {
          status: 200,
          body:
            ": keepalive\n\n" +
            frame(1, { type: "CUSTOM", name: "run.accepted", value: {} }) +
            frame(2, { type: "RUN_STARTED", threadId: "t", runId: "run-1" }) +
            frame(3, { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" }) +
            frame(4, { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Reading" }) +
            frame(5, {
              type: "TOOL_CALL_START",
              toolCallId: "t1",
              toolCallName: "read_file",
              parentMessageId: "a1",
            }) +
            frame(6, { type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: "{}" }) +
            frame(7, {
              type: "TOOL_CALL_START",
              toolCallId: "t2",
              toolCallName: "run_command",
              parentMessageId: "a1",
            }) +
            frame(8, {
              type: "TOOL_CALL_RESULT",
              messageId: "r1",
              toolCallId: "t1",
              content: '{"text":"grammar"}',
              role: "tool",
            }) +
            frame(9, {
              type: "TOOL_CALL_RESULT",
              messageId: "r2",
              toolCallId: "t2",
              content: '{"error":"exit_code","cause":"Failed","detail":"exit 1"}',
              role: "tool",
            }) +
            frame(10, { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" }) +
            frame(11, { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "Done." }) +
            frame(12, { type: "RUN_FINISHED", threadId: "t", runId: "run-1" }),
        },
      ]);
      const states = yield* Stream.runCollect(followAgentRun(engine.client, target, options));
      assert.deepEqual(states.at(-1), {
        runId: "run-1",
        messages: [
          {
            id: "a1",
            role: "assistant",
            text: "Reading",
            tools: [
              { id: "t1", name: "read_file", state: "done" },
              { id: "t2", name: "run_command", state: "failed" },
            ],
          },
          { id: "a2", role: "assistant", text: "Done.", tools: [] },
        ],
      });
      // The log ended with the run: it is not asked for again.
      assert.deepEqual(yield* Ref.get(engine.asked), [
        "/api/sessions/session-1/subagents/card-c1-g1/runs/run-1/events?-1",
      ]);
    }),
  );

  it.effect("ends at once when the app refuses the run or has lost its log", () =>
    Effect.gen(function* () {
      const refused = yield* makeEngine([{ status: 404, body: '{"error":"run_not_found"}' }]);
      assert.deepEqual(
        yield* Stream.runCollect(followAgentRun(refused.client, target, options)),
        [],
      );
      const lost = yield* makeEngine([
        {
          status: 200,
          body:
            frame(1, { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" }) +
            frame(2, { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Hi" }) +
            'event: effect/http-api/stream/failure\ndata: {"_tag":"Fail"}\n\n' +
            frame(3, { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: " there" }),
        },
      ]);
      const states = yield* Stream.runCollect(followAgentRun(lost.client, target, options));
      assert.strictEqual(states.at(-1)?.messages[0]?.text, "Hi");
      assert.lengthOf(yield* Ref.get(lost.asked), 1);
    }),
  );
});
