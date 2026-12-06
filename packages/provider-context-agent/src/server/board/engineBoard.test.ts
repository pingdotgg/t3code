import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { sendAgentMessage } from "./engineBoard.ts";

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
