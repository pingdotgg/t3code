import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type BoardCard, BoardCardId, TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as BoardBrief from "./BoardBrief.ts";

const id = (name: string) => BoardCardId.make(`card:${name}`);

const card = (name: string, fields: Partial<BoardCard> = {}): BoardCard => ({
  id: id(name),
  title: name,
  details: "",
  column: "todo",
  projectId: null,
  dueDate: null,
  pinned: false,
  sortOrder: null,
  threadIds: [],
  sideTaskId: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  completedAt: null,
  archivedAt: null,
  parentCardId: null,
  executor: "agent",
  acceptance: "",
  blockedBy: [],
  summaryHeadline: null,
  autoAdvance: false,
  taskWorkspace: "worktree",
  docPath: null,
  startDate: null,
  startedAt: null,
  draft: false,
  moduleId: null,
  originCardId: null,
  addedByAgent: false,
  steps: [],
  homeThreadId: null,
  partOfCardId: null,
  pastThreadIds: [],
  ...fields,
});

const candidates = [
  { cardId: id("check"), action: "review" as const, hint: "stopped" },
  { cardId: id("form"), action: "start" as const, hint: "2 days overdue" },
  { cardId: id("email"), action: "do" as const, hint: "" },
];

it("reads the model's lines, keeping only candidates and the board's actions", () => {
  const reply = [
    "1 | card:form | start | 逾期两天，结账页在等它",
    "2 | card:nope | do | not a candidate",
    "3 | card:check | answer | 代理在等你核对",
    "4 | card:form | start | listed twice",
    "note: 收据邮件可以明天再做",
  ].join("\n");
  assert.deepStrictEqual(BoardBrief.parseBriefReply(reply, { candidates }), {
    items: [
      { cardId: id("form"), action: "start", reason: "逾期两天，结账页在等它" },
      { cardId: id("check"), action: "review", reason: "代理在等你核对" },
    ],
    note: "收据邮件可以明天再做",
  });
  const json = '```json\n{"items":[{"cardId":"card:email","reason":"Quick one"}],"note":""}\n```';
  assert.deepStrictEqual(BoardBrief.parseBriefReply(json, { candidates }).items, [
    { cardId: id("email"), action: "do", reason: "Quick one" },
  ]);
});

it("tells the model what each candidate is and what waits on it", () => {
  const prompt = BoardBrief.buildBriefPrompt({ day: "2026-11-27", locale: "zh-CN", candidates }, [
    card("check", { column: "review" }),
    card("form", { dueDate: "2026-11-25", parentCardId: id("pay") }),
    card("pay"),
    card("email", { executor: "human", blockedBy: [id("form")] }),
  ]);
  assert.include(prompt, '"zh-CN"');
  assert.include(prompt, "- id: card:form\n  action: start\n  title: form\n  part of: pay");
  assert.include(prompt, "  others wait on it: email");
  assert.include(prompt, "  done by: the user");
});

let calls = 0;
let failNext = false;
const layer = BoardBrief.layer.pipe(
  Layer.provide(
    Layer.mock(TextGeneration.TextGeneration)({
      generateTranscriptionPostProcessing: () =>
        Effect.suspend(() => {
          calls += 1;
          if (failNext) {
            failNext = false;
            return Effect.fail(
              new TextGenerationError({
                operation: "generateTranscriptionPostProcessing",
                detail: "down",
              }),
            );
          }
          return Effect.succeed({
            transcription: `1 | card:form | start | call ${calls}\nnote: rest can wait`,
          });
        }),
    }),
  ),
  Layer.provide(
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({ textGenerationModelSelection: {} } as never),
    }),
  ),
  Layer.provide(NodeServices.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.layer(layer)("BoardBrief", (it) => {
  it.effect(
    "writes a brief once per set of candidates, again on request, and keeps it on failure",
    () =>
      Effect.gen(function* () {
        const service = yield* BoardBrief.BoardBriefService;
        const cards = [card("check"), card("form"), card("email")];
        const input = { day: "2026-11-27", locale: "en", candidates };

        const first = yield* service.brief(input, cards);
        assert.deepStrictEqual(first.brief?.items, [
          { cardId: id("form"), action: "start", reason: "call 1" },
        ]);
        assert.strictEqual(first.brief?.note, "rest can wait");
        // The same candidates reuse it; so does a change within the next minutes.
        yield* service.brief(input, cards);
        yield* service.brief({ ...input, candidates: candidates.slice(1) }, cards);
        assert.strictEqual(calls, 1);

        const again = yield* service.brief({ ...input, refresh: true }, cards);
        assert.strictEqual(again.brief?.items[0]?.reason, "call 2");

        failNext = true;
        const failed = yield* service.brief({ ...input, refresh: true }, cards);
        assert.isNotNull(failed.error);
        assert.strictEqual(failed.brief?.items[0]?.reason, "call 2");

        // Nothing to plan, nothing to ask.
        const empty = yield* service.brief({ ...input, candidates: [] }, cards);
        assert.deepStrictEqual(empty, { brief: null, error: null });
        assert.strictEqual(calls, 3);
      }),
  );
});
