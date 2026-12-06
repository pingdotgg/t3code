import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readCardDetails, sendAgentMessage } from "./engineBoard.ts";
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
