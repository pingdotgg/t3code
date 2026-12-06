import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  answerDecision,
  answerToolApproval,
  changeKanban,
  readCardDetails,
  readDecisions,
  readToolApprovals,
  sendAgentMessage,
} from "./engineBoard.ts";
import recordedBoard from "./fixtures/board.json" with { type: "json" };

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

/** The app answering every message with `status` and `body`; `asked` keeps each request. */
const app = (status: number, body: object) => {
  const asked: Sent[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const sent = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      asked.push({
        method: request.method,
        url: request.url,
        body: JSON.parse(new TextDecoder().decode(sent)),
      });
      return HttpClientResponse.fromWeb(request, Response.json(body, { status }));
    }),
  );
  return { asked, client };
};

const send = (client: HttpClient.HttpClient) =>
  sendAgentMessage(client, "http://engine.test/", "session 1", {
    subagentId: "agent/1",
    text: "Keep the old parser",
  });

describe("context-agent agent messages", () => {
  it.effect("posts the message to the agent and reads which way it went", () =>
    Effect.gen(function* () {
      const queued = app(201, { _tag: "Queued", message: { id: "m1" } });
      assert.strictEqual(yield* send(queued.client), "queued");
      assert.deepEqual(queued.asked, [
        {
          method: "POST",
          url: "http://engine.test/api/sessions/session%201/subagents/agent%2F1/messages",
          body: { text: "Keep the old parser" },
        },
      ]);
      const reopened = app(202, { _tag: "CardReopened", cardId: "c1", cardStatus: "ready" });
      assert.strictEqual(yield* send(reopened.client), "card_reopened");
      const planner = app(202, { _tag: "SentToPlanner", cardId: "c1", message: { id: "m2" } });
      assert.strictEqual(yield* send(planner.client), "sent_to_planner");
    }),
  );

  it.effect("names the app's refusals a person can act on", () =>
    Effect.gen(function* () {
      const reasonOf = (status: number, error: string) =>
        Effect.map(Effect.flip(send(app(status, { error }).client)), (failure) => failure.reason);
      assert.strictEqual(yield* reasonOf(409, "agent_finished"), "agent_finished");
      assert.strictEqual(yield* reasonOf(404, "subagent_not_found"), "agent_not_found");
      assert.strictEqual(yield* reasonOf(400, "empty_message"), "empty_message");
      assert.strictEqual(yield* reasonOf(500, "kanban_storage_failed"), "refused");
      const down = HttpClient.make(() => Effect.die("connection refused"));
      assert.strictEqual((yield* Effect.flip(send(down))).reason, "unreachable");
    }),
  );
});

/** The app answering each read by its path under the conversation. */
const reads = (answers: Readonly<Record<string, readonly [number, unknown]>>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const path = new URL(request.url).pathname.replace("/api/sessions/session-1/", "");
      const [status, body] = answers[path] ?? [404, { error: "not_found" }];
      return HttpClientResponse.fromWeb(request, Response.json(body, { status }));
    }),
  );

const s6Folder = {
  folder: "/Users/me/.context-generactive-agent-worktrees/ae92f007-a594-4573-a41e-df4e9342685b/s6",
  branch: "ctx/card/ae92f007-a594-4573-a41e-df4e9342685b/s6",
};

const details = (client: HttpClient.HttpClient, cardId: string) =>
  readCardDetails(client, "http://engine.test", "session-1", cardId);

describe("context-agent card details", () => {
  it.effect("reads a card's task from the board and its folder apart from it", () =>
    Effect.gen(function* () {
      const card = yield* details(
        reads({
          board: [200, recordedBoard],
          "kanban/cards/s6/folder": [200, s6Folder],
        }),
        "s6",
      );
      assert.strictEqual(card?.cardId, "s6");
      assert.match(card?.description ?? "", /^2개 파일을 @ui-sdk\/react 배포 컴포넌트로 교체한다/);
      assert.lengthOf(card?.acceptanceCriteria ?? [], 5);
      assert.deepEqual(card?.folder, { path: s6Folder.folder, branch: s6Folder.branch });

      // A finished card has no folder left.
      const done = yield* details(
        reads({ board: [200, recordedBoard], "kanban/cards/s0/folder": [200, null] }),
        "s0",
      );
      assert.isNull(done?.folder);
    }),
  );

  it.effect("answers null for a card or conversation the app does not have", () =>
    Effect.gen(function* () {
      const app = reads({ board: [200, recordedBoard], "kanban/cards/gone/folder": [200, null] });
      assert.isNull(yield* details(app, "gone"));
      const forgotten = reads({
        board: [404, { error: "session_not_found" }],
        "kanban/cards/s6/folder": [404, { error: "session_not_found" }],
      });
      assert.isNull(yield* details(forgotten, "s6"));
    }),
  );

  it.effect("fails when the app does not answer", () =>
    Effect.gen(function* () {
      const failing = reads({
        board: [200, recordedBoard],
        "kanban/cards/s6/folder": [500, { error: "kanban_storage_failed" }],
      });
      const failure = yield* Effect.flip(details(failing, "s6"));
      assert.strictEqual(failure._tag, "ContextAgentReadError");
    }),
  );
});

const SESSION_URL = "http://engine.test/api/sessions/session%201";

describe("context-agent decisions and approvals", () => {
  it.effect("answers a decision with the request's Goal, card and facts", () =>
    Effect.gen(function* () {
      const answered = app(200, { requestId: "r/1", state: { _tag: "Answered" } });
      yield* answerDecision(answered.client, "http://engine.test/", "session 1", {
        _tag: "AnswerDecision",
        requestId: "r/1",
        goalInstanceId: "goal-1",
        cardId: "s6",
        factsSeq: 2,
        kind: "RetryExhausted",
        choice: "requeue",
      });
      assert.deepEqual(answered.asked, [
        {
          method: "POST",
          url: `${SESSION_URL}/decisions/r%2F1`,
          body: {
            goalInstanceId: "goal-1",
            cardId: "s6",
            factsSeq: 2,
            answer: { _tag: "RetryExhausted", choice: "requeue" },
          },
        },
      ]);
    }),
  );

  it.effect("tells newer facts, another answer and a closed request apart", () =>
    Effect.gen(function* () {
      const reasonOf = (status: number, error: string) =>
        Effect.map(
          Effect.flip(
            answerDecision(app(status, { error }).client, "http://engine.test", "session 1", {
              _tag: "AnswerDecision",
              requestId: "r1",
              goalInstanceId: "goal-1",
              cardId: "s6",
              factsSeq: 1,
              kind: "RetryExhausted",
              choice: "stop",
            }),
          ),
          (failure) => failure.reason,
        );
      assert.strictEqual(yield* reasonOf(409, "facts_changed"), "facts_changed");
      assert.strictEqual(yield* reasonOf(409, "answer_conflict"), "answer_conflict");
      assert.strictEqual(yield* reasonOf(409, "request_closed"), "not_waiting");
      assert.strictEqual(yield* reasonOf(404, "request_missing"), "not_waiting");
      assert.strictEqual(yield* reasonOf(409, "goal_superseded"), "not_waiting");
      assert.strictEqual(yield* reasonOf(400, "answer_invalid"), "refused");
    }),
  );

  it.effect("approves and cancels a card and restarts the loop through the kanban", () =>
    Effect.gen(function* () {
      const approved = app(200, { _tag: "Applied", state: {} });
      assert.strictEqual(
        yield* changeKanban(approved.client, "http://engine.test", "session 1", {
          _tag: "Approve",
          cardId: "c9",
        }),
        "applied",
      );
      // A running card's cancel waits for the Goal's planner.
      const requested = app(202, { _tag: "Requested", request: { id: 3 } });
      assert.strictEqual(
        yield* changeKanban(requested.client, "http://engine.test", "session 1", {
          _tag: "Cancel",
          cardId: "c9",
        }),
        "requested",
      );
      const restarted = app(200, { restarted: true });
      assert.strictEqual(
        yield* changeKanban(restarted.client, "http://engine.test", "session 1", {
          _tag: "RestartLoop",
        }),
        "applied",
      );
      assert.deepEqual(
        [...approved.asked, ...requested.asked, ...restarted.asked],
        [
          { method: "POST", url: `${SESSION_URL}/kanban`, body: { _tag: "Approve", cardId: "c9" } },
          { method: "POST", url: `${SESSION_URL}/kanban`, body: { _tag: "Cancel", cardId: "c9" } },
          { method: "POST", url: `${SESSION_URL}/kanban`, body: { _tag: "RestartLoop" } },
        ],
      );
      const gone = app(409, { error: "card_not_pending" });
      const refused = yield* Effect.flip(
        changeKanban(gone.client, "http://engine.test", "session 1", {
          _tag: "Approve",
          cardId: "c9",
        }),
      );
      assert.strictEqual(refused.reason, "not_waiting");
    }),
  );

  it.effect("answers an agent's tool call", () =>
    Effect.gen(function* () {
      const answered = app(200, []);
      yield* answerToolApproval(answered.client, "http://engine.test", "session 1", {
        approvalId: "call 1",
        approved: false,
      });
      assert.deepEqual(answered.asked, [
        {
          method: "POST",
          url: `${SESSION_URL}/approvals/call%201`,
          body: { approved: false },
        },
      ]);
      const late = app(404, { error: "approval_not_pending" });
      const refused = yield* Effect.flip(
        answerToolApproval(late.client, "http://engine.test", "session 1", {
          approvalId: "call 1",
          approved: true,
        }),
      );
      assert.strictEqual(refused.reason, "not_waiting");
    }),
  );

  it.effect("reads open decisions with their choices, and leaves out answered ones", () =>
    Effect.gen(function* () {
      // As the engine answered for a card that failed every attempt.
      const retry = {
        requestId: "d6c68a421581568e79d049bcf2ef5c51",
        sessionId: "session-1",
        goalInstanceId: "ae92f007-a594-4573-a41e-df4e9342685b",
        cardId: "s6",
        kind: { _tag: "RetryExhausted", attempts: 8 },
        factsSeq: 1,
        factsChanged: false,
        createdAt: 1796539184553,
        state: { _tag: "Pending" },
      };
      const read = yield* readDecisions(
        reads({
          decisions: [
            200,
            [
              {
                ...retry,
                requestId: "merge",
                cardId: "goal",
                kind: { _tag: "ProtectedBranchMerge", targetBranch: "main", prAvailable: false },
                createdAt: retry.createdAt + 1,
              },
              retry,
              { ...retry, requestId: "done", state: { _tag: "Answered" } },
              { ...retry, requestId: "newer", kind: { _tag: "SomethingNew" } },
            ],
          ],
        }),
        "http://engine.test",
        "session-1",
      );
      assert.deepEqual(read, {
        _tag: "read",
        value: [
          {
            requestId: "d6c68a421581568e79d049bcf2ef5c51",
            goalInstanceId: "ae92f007-a594-4573-a41e-df4e9342685b",
            cardId: "s6",
            factsSeq: 1,
            factsChanged: false,
            question: { _tag: "RetryExhausted", attempts: 8 },
            choices: ["requeue", "stop"],
            askedAt: "2026-12-06T06:39:44.553Z",
          },
          {
            requestId: "merge",
            goalInstanceId: "ae92f007-a594-4573-a41e-df4e9342685b",
            cardId: "goal",
            factsSeq: 1,
            factsChanged: false,
            question: {
              _tag: "ProtectedBranchMerge",
              targetBranch: "main",
              pullRequestAvailable: false,
            },
            choices: ["manual_merge"],
            askedAt: "2026-12-06T06:39:44.554Z",
          },
        ],
      });
    }),
  );

  it.effect("reads agents' tool calls with what each would do, and leaves out outside agents", () =>
    Effect.gen(function* () {
      const asked = {
        id: "a1",
        requester: { _tag: "subagent", subagentId: "card-s6-g2", name: "card-s6-g2" },
        toolName: "run_command",
        argumentsJson: JSON.stringify({ command: "pnpm   install\n--offline", timeout: 60 }),
        reason: "Installs packages from the network.",
        askedBy: "review",
        createdAt: Date.UTC(2026, 11, 7, 1),
      };
      const read = yield* readToolApprovals(
        reads({
          approvals: [
            200,
            [
              {
                ...asked,
                id: "a2",
                toolName: "write_file",
                argumentsJson: JSON.stringify({ content: "x" }),
                askedBy: "every_call",
                createdAt: asked.createdAt + 1,
              },
              asked,
              { ...asked, id: "a3", requester: { _tag: "external_agent", agent: "codex" } },
            ],
          ],
        }),
        "http://engine.test",
        "session-1",
      );
      assert.deepEqual(read, {
        _tag: "read",
        value: [
          {
            id: "a1",
            subagentId: "card-s6-g2",
            toolName: "run_command",
            detail: "pnpm install --offline",
            reason: "Installs packages from the network.",
            askedBy: "review",
            askedAt: "2026-12-07T01:00:00.000Z",
          },
          {
            id: "a2",
            subagentId: "card-s6-g2",
            toolName: "write_file",
            detail: '{"content":"x"}',
            reason: "Installs packages from the network.",
            askedBy: "every_call",
            askedAt: "2026-12-07T01:00:00.001Z",
          },
        ],
      });
    }),
  );
});
