import { assert, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as Effect from "effect/Effect";
import { readExternalCodexTurns } from "./CodexExternalTurns.ts";

const turn = (id: string) => ({
  id,
  status: "completed",
  startedAt: 10,
  completedAt: 11,
  itemsView: "full",
  items: [
    {
      type: "userMessage",
      id: "0",
      content: [
        { type: "text", text: "continue" },
        { type: "localImage", path: "excluded" },
      ],
    },
    { type: "reasoning", id: "1", summary: ["excluded"], content: [] },
    { type: "agentMessage", id: "2", text: id },
  ],
});

const page = (
  id: number,
  names: string[],
  limit: number,
  cursor: string | null = null,
  nextCursor: string | null = null,
) => [
  {
    type: "expect_outbound" as const,
    frame: {
      id,
      method: "thread/turns/list",
      params: {
        threadId: "bound",
        cursor,
        limit,
        sortDirection: "desc",
        itemsView: limit === 101 ? "notLoaded" : "full",
      },
    },
  },
  {
    type: "emit_inbound" as const,
    frame: {
      id,
      result: {
        data: names.map((name) =>
          limit === 101 ? { ...turn(name), items: [], itemsView: "notLoaded" } : turn(name),
        ),
        nextCursor,
      },
    },
  },
];

it.effect(
  "imports only the anchored native suffix, oldest first, with no tools or attachments",
  () =>
    Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;
      const turns = yield* readExternalCodexTurns(client, "bound", "known");
      assert.deepEqual(
        turns.map((t) => t.id),
        ["one", "two"],
      );
      assert.deepEqual(turns[0], {
        id: "one",
        startedAt: 10000,
        completedAt: 11000,
        messages: [
          { id: "0", role: "user", text: "continue" },
          { id: "2", role: "assistant", text: "one" },
        ],
      });
      assert.deepEqual(yield* readExternalCodexTurns(client, "bound", "two"), []);
      assert.deepEqual(yield* readExternalCodexTurns(client, "bound", "rewound"), []);
      assert.deepEqual(yield* readExternalCodexTurns(client, "bound", "two"), []);
    }).pipe(
      Effect.provide(
        CodexReplay.layerReplay({
          provider: "codex",
          protocol: "codex.app-server",
          version: "test",
          scenario: "external-history",
          entries: [
            ...page(1, ["two", "one", "known"], 101),
            ...page(2, ["two"], 2, null, "older"),
            ...page(3, ["one"], 1, "older"),
            ...page(4, ["two", "one", "known"], 101),
            ...page(5, ["unrelated"], 101),
            ...page(6, ["three", "two"], 101),
            ...page(7, ["changed-during-read"], 1),
          ],
        }),
      ),
    ),
);
