import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { readCodexNativeHistory } from "./CodexNativeHistory.ts";
import recordedNativeHistory from "./testFixtures/codexNativeHistory.json" with { type: "json" };

const historyReplayLayer = (transcript: CodexReplay.CodexAppServerReplayTranscript) =>
  Layer.merge(NodeCrypto.layerDigest, CodexReplay.layerReplay(transcript));
const decodeReplay = Schema.decodeUnknownSync(CodexReplay.CodexAppServerReplayTranscript);

it.effect("replays initial and incremental reads recorded from a real Codex app-server", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const { threadId } = recordedNativeHistory.metadata;
    const initial = yield* readCodexNativeHistory(client, threadId, undefined);
    assert.deepStrictEqual(
      initial?.completedTurns.map((turn) => turn.messages.map((item) => item.text)),
      [["Synthetic first prompt", "Synthetic first reply"]],
    );
    const next = yield* readCodexNativeHistory(client, threadId, initial?.head, initial?.prefix);
    assert.strictEqual(next?.reusedPrefix, true);
    assert.lengthOf(next?.turnIds ?? [], 2);
    assert.deepStrictEqual(
      next?.completedTurns.map((turn) => turn.messages.map((item) => item.text)),
      [["Synthetic second prompt", "Synthetic second reply"]],
    );
  }).pipe(Effect.provide(historyReplayLayer(decodeReplay(recordedNativeHistory)))),
);

const threadId = "external-thread";
const thread = {
  id: threadId,
  preview: "",
  ephemeral: false,
  modelProvider: "openai",
  createdAt: 1_800_000_000,
  updatedAt: 1_800_000_003,
  status: { type: "notLoaded" },
  cwd: "/tmp",
  cliVersion: "0.172.0",
  source: "cli",
  turns: [],
};

const readThread = (
  id: number,
  overrides: Partial<typeof thread> & {
    readonly historyMode?: "legacy" | "paginated";
  } = {},
) => [
  {
    type: "expect_outbound" as const,
    frame: { id, method: "thread/read", params: { threadId, includeTurns: false } },
  },
  { type: "emit_inbound" as const, frame: { id, result: { thread: { ...thread, ...overrides } } } },
];

type MockTurn = {
  readonly id: string;
  readonly status: "completed" | "inProgress";
};

function page(
  id: number,
  itemsView: "notLoaded" | "full",
  turns: ReadonlyArray<MockTurn>,
  cursor: string | null,
  nextCursor: string | null,
) {
  return [
    {
      type: "expect_outbound" as const,
      frame: {
        id,
        method: "thread/turns/list",
        params: {
          threadId,
          limit: itemsView === "notLoaded" && cursor !== null ? 100 : 25,
          sortDirection: "desc",
          itemsView,
          ...(itemsView === "full" || cursor !== null ? { cursor } : {}),
        },
      },
    },
    {
      type: "emit_inbound" as const,
      frame: {
        id,
        result: {
          data: turns.map(({ id: turnId, status }) => ({
            id: turnId,
            status,
            itemsView,
            items:
              itemsView === "notLoaded"
                ? []
                : [
                    {
                      id: "1",
                      type: "userMessage",
                      content: [{ type: "text", text: turnId, textElements: [] }],
                    },
                    { id: "2", type: "reasoning", content: ["private"], summary: ["reasoning"] },
                    { id: "3", type: "agentMessage", text: turnId + " reply" },
                  ],
          })),
          nextCursor,
        },
      },
    },
  ];
}

it.effect(
  "reads completed text in native order across pages and rechecks an unchanged head cheaply",
  () => {
    const latest = [
      { id: "unfinished", status: "inProgress" },
      { id: "newer", status: "completed" },
    ] as const;
    const older = [{ id: "oldest", status: "completed" }] as const;
    return Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;
      const result = yield* readCodexNativeHistory(client, threadId, undefined);
      assert.isNotNull(result);
      assert.deepStrictEqual(result?.turnIds, ["oldest", "newer", "unfinished"]);
      assert.deepStrictEqual(
        result?.completedTurns.map((turn) => turn.messages.map((message) => message.text)),
        [
          ["oldest", "oldest reply"],
          ["newer", "newer reply"],
        ],
      );
      assert.isNull(yield* readCodexNativeHistory(client, threadId, result?.head));
    }).pipe(
      Effect.provide(
        historyReplayLayer({
          provider: "codex",
          protocol: "codex.app-server",
          version: "test",
          scenario: "read-native-history",
          entries: [
            ...readThread(1),
            ...page(2, "notLoaded", latest, null, "older"),
            ...page(3, "full", latest, null, "older"),
            ...page(4, "full", older, "older", null),
            ...page(5, "notLoaded", latest, null, "older"),
            ...readThread(6),
            ...page(7, "notLoaded", latest, null, "older"),
          ],
        }),
      ),
    );
  },
);

const replayPagedHistory = () => {
  const entries: Array<CodexReplay.CodexAppServerReplayEntry> = [];
  let id = 0;
  const start = (turns: ReadonlyArray<MockTurn>, updatedAt: number) => {
    const afterHead = turns.length > 25 ? "25" : null;
    entries.push(
      ...readThread(++id, { historyMode: "paginated", updatedAt }),
      ...page(++id, "notLoaded", turns.slice(0, 25), null, afterHead),
    );
  };
  const readPages = (turns: ReadonlyArray<MockTurn>, itemsView: "notLoaded" | "full") => {
    const size = itemsView === "full" ? 25 : 100;
    for (let start = itemsView === "full" ? 0 : 25; start < turns.length; start += size) {
      entries.push(
        ...page(
          ++id,
          itemsView,
          turns.slice(start, start + size),
          start === 0 ? null : String(start),
          start + size < turns.length ? String(start + size) : null,
        ),
      );
    }
  };
  const verify = (turns: ReadonlyArray<MockTurn>) =>
    entries.push(
      ...page(++id, "notLoaded", turns.slice(0, 25), null, turns.length > 25 ? "25" : null),
    );
  function itemPage(
    turnId: string,
    cursor: string | null,
    items: ReadonlyArray<unknown>,
    nextCursor: string | null,
  ) {
    entries.push(
      {
        type: "expect_outbound",
        frame: {
          id: ++id,
          method: "thread/items/list",
          params: { threadId, turnId, cursor, sortDirection: "asc", limit: 100 },
        },
      },
      {
        type: "emit_inbound",
        frame: {
          id,
          result: { data: items.map((item) => ({ turnId, item })), nextCursor },
        },
      },
    );
  }
  return { entries, start, readPages, verify, itemPage };
};

it.effect("hydrates only the newly completed turn in a long paginated history", () => {
  const old = Array.from({ length: 230 }, (_, index): MockTurn => ({
    id: "old-" + index,
    status: "completed",
  }));
  const pending: ReadonlyArray<MockTurn> = [{ id: "new", status: "inProgress" }, ...old];
  const completed: ReadonlyArray<MockTurn> = [{ id: "new", status: "completed" }, ...old];
  const fixture = replayPagedHistory();
  fixture.start(old, 1_800_000_001);
  fixture.readPages(old, "full");
  fixture.verify(old);
  fixture.start(pending, 1_800_000_002);
  fixture.readPages(pending, "notLoaded");
  fixture.verify(pending);
  fixture.start(completed, 1_800_000_003);
  fixture.readPages(completed, "notLoaded");
  fixture.itemPage(
    "new",
    null,
    [
      { id: "question", type: "userMessage", content: [{ type: "text", text: "A new question" }] },
      { id: "private", type: "reasoning", summary: ["Not visible"] },
    ],
    "remaining-items",
  );
  fixture.itemPage(
    "new",
    "remaining-items",
    [{ id: "answer", type: "agentMessage", text: "A new answer" }],
    null,
  );
  fixture.verify(completed);

  return Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const initial = yield* readCodexNativeHistory(client, threadId, undefined);
    assert.strictEqual(initial?.completedTurns.length, 230);
    const unfinished = yield* readCodexNativeHistory(
      client,
      threadId,
      initial?.head,
      initial?.prefix,
    );
    assert.strictEqual(unfinished?.reusedPrefix, true);
    assert.strictEqual(unfinished?.completedTurns.length, 0);
    assert.strictEqual(unfinished?.prefix?.length, 230);
    const progressed = yield* readCodexNativeHistory(
      client,
      threadId,
      unfinished?.head,
      unfinished?.prefix,
    );
    assert.strictEqual(progressed?.reusedPrefix, true);
    assert.strictEqual(progressed?.turnIds.length, 231);
    assert.deepStrictEqual(
      progressed?.completedTurns.map((turn) => [
        turn.id,
        ...turn.messages.map((item) => item.text),
      ]),
      [["new", "A new question", "A new answer"]],
    );
  }).pipe(
    Effect.provide(
      historyReplayLayer({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "read-new-turn-only",
        entries: fixture.entries,
      }),
    ),
  );
});

it.effect("re-reads the complete snapshot when covered native turns change", () => {
  const previous: ReadonlyArray<MockTurn> = [
    { id: "rewound", status: "completed" },
    { id: "kept", status: "completed" },
  ];
  const current: ReadonlyArray<MockTurn> = [
    { id: "replacement", status: "completed" },
    { id: "kept", status: "completed" },
  ];
  const fixture = replayPagedHistory();
  fixture.start(previous, 1_800_000_001);
  fixture.readPages(previous, "full");
  fixture.start(current, 1_800_000_002);
  fixture.readPages(current, "notLoaded");
  fixture.readPages(current, "full");

  return Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const initial = yield* readCodexNativeHistory(client, threadId, undefined);
    const result = yield* readCodexNativeHistory(client, threadId, initial?.head, initial?.prefix);
    assert.isUndefined(result?.reusedPrefix);
    assert.deepStrictEqual(result?.turnIds, ["kept", "replacement"]);
    assert.deepStrictEqual(
      result?.completedTurns.map((turn) => turn.id),
      ["kept", "replacement"],
    );
  }).pipe(
    Effect.provide(
      historyReplayLayer({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "rewound-native-history",
        entries: fixture.entries,
      }),
    ),
  );
});

it.effect("falls back to a legacy thread read when the provider lacks history pagination", () =>
  Effect.gen(function* () {
    const client = yield* CodexClient.CodexAppServerClient;
    const result = yield* readCodexNativeHistory(client, threadId, undefined);
    assert.deepStrictEqual(result?.turnIds, ["legacy-turn"]);
    assert.deepStrictEqual(result?.completedTurns[0]?.messages, [
      { id: "assistant-item", role: "assistant", text: "Legacy answer" },
    ]);
    assert.isUndefined(result?.completeInventory);
    assert.isUndefined(result?.prefix);
  }).pipe(
    Effect.provide(
      historyReplayLayer({
        provider: "codex",
        protocol: "codex.app-server",
        version: "test",
        scenario: "legacy-history",
        entries: [
          ...readThread(1, { historyMode: "legacy" }),
          {
            type: "expect_outbound",
            frame: {
              id: 2,
              method: "thread/turns/list",
              params: {
                threadId,
                limit: 25,
                itemsView: "notLoaded",
                sortDirection: "desc",
              },
            },
          },
          {
            type: "emit_inbound",
            frame: { id: 2, error: { code: -32601, message: "Method not found" } },
          },
          {
            type: "expect_outbound",
            frame: {
              id: 3,
              method: "thread/read",
              params: {
                threadId,
                includeTurns: true,
              },
            },
          },
          {
            type: "emit_inbound",
            frame: {
              id: 3,
              result: {
                thread: {
                  ...thread,
                  historyMode: "legacy",
                  turns: [
                    {
                      id: "legacy-turn",
                      status: "completed",
                      items: [
                        { id: "assistant-item", type: "agentMessage", text: "Legacy answer" },
                      ],
                    },
                  ],
                },
              },
            },
          },
        ],
      }),
    ),
  ),
);
