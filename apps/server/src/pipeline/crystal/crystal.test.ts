import { describe, expect, it } from "@effect/vitest";
import { validateChecklist, CHECKLIST_SPECS } from "@t3tools/shared/crystalChecklist";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { addThread, layerKnowledgeTest, saveMessage } from "../knowledge.testkit.ts";
import { extractForThread } from "./extractor.ts";
import { DEFAULT_CONFIG, normalizeConfig, normalizeTerm, stripToUserProse } from "./model.ts";
import { prefillPrompt } from "./prefill.ts";
import * as Crystals from "./service.ts";

const occurrence = (index: number, threadId = `thread-${index % 2}`, day = "2026-12-28") => ({
  threadId,
  anchorId: `m${index}`,
  day,
});

describe("Crystal configuration and prose", () => {
  it("clamps knobs and honors explicit-off while keeping the nucleus harder than a contour", () => {
    expect(normalizeConfig({})).toEqual(DEFAULT_CONFIG);
    expect(
      normalizeConfig({
        contour: { count: 999, turns: -10, spread: 60 },
        nucleus: { count: 2, turns: "broken", spread: 1 },
        dormantDays: 0,
        passiveEnabled: false,
        semanticScanEnabled: null,
      }),
    ).toEqual({
      contour: { count: 200, turns: 2, spread: 50 },
      nucleus: { count: 200, turns: 5, spread: 50 },
      passiveEnabled: false,
      semanticScanEnabled: true,
      dormantDays: 1,
    });
    expect(normalizeConfig({ semanticScanEnabled: false }).semanticScanEnabled).toBe(false);
  });

  it("normalizes Unicode quotes and excludes generic terms, numbers and out-of-range terms", () => {
    expect(normalizeTerm(" “  Alma   Project ” ")).toBe("alma project");
    expect(normalizeTerm("「倒后镜」")).toBe("倒后镜");
    expect(normalizeTerm("'Quartz'")).toBe("quartz");
    for (const term of ["这个", "thing", "42", "４２", "倒", "x".repeat(25)]) {
      expect(normalizeTerm(term)).toBeNull();
    }
  });

  it("strips code, URLs, tokens, pasted blocks and quotes before extraction", () => {
    const ticks = String.fromCharCode(96);
    const input = [
      "Keep Quartz",
      ticks.repeat(3) + "ts",
      "FencedName",
      ticks.repeat(3),
      "> QuotedName",
      "~~~",
      "TildeFence",
      "~~~",
      ticks + "InlineName" + ticks,
      "https://ExampleName.test/URLName",
      "@[HiddenName](alma://crystal/hidden)",
      "<system-reminder>SystemName</system-reminder>",
      "<appshot foo='x'>ShotName</appshot>",
      "    IndentedName",
      "PastedName".repeat(150),
      "Keep 「倒后镜」",
    ].join("\n");
    const prose = stripToUserProse(input);
    expect(prose).toContain("Keep Quartz");
    expect(prose).toContain("Keep 「倒后镜」");
    for (const forbidden of [
      "FencedName",
      "QuotedName",
      "TildeFence",
      "InlineName",
      "ExampleName",
      "HiddenName",
      "SystemName",
      "ShotName",
      "IndentedName",
      "PastedName",
    ]) {
      expect(prose).not.toContain(forbidden);
    }
  });

  it("uses the six fixed checklist shapes and requires every value, source and conflict to clear", () => {
    expect(Object.keys(CHECKLIST_SPECS)).toEqual([
      "entity",
      "concept",
      "claim",
      "process",
      "rule",
      "project",
    ]);
    expect(validateChecklist(null, {})).toEqual({
      ready: false,
      missing: ["type"],
      conflicted: [],
    });
    for (const [type, fields] of Object.entries(CHECKLIST_SPECS)) {
      const id = type as keyof typeof CHECKLIST_SPECS;
      const complete = Object.fromEntries(
        fields.map((field) => [field, { value: "Recorded", sources: ["turn:a"] }]),
      );
      expect(validateChecklist(id, complete).ready).toBe(true);
      const field = fields[0];
      expect(
        validateChecklist(id, { ...complete, [field]: { value: "  ", sources: [] } }).missing,
      ).toContain(field);
      expect(
        validateChecklist(id, {
          ...complete,
          [field]: { value: "Recorded", sources: ["turn:a"], conflict: true },
        }).conflicted,
      ).toEqual([field]);
    }
  });
});

it.effect("dispersion keeps contours anonymous, then nucleation backfills each unique turn", () =>
  Effect.gen(function* () {
    const service = yield* Crystals.CrystalService;
    const sql = yield* SqlClient.SqlClient;
    for (let index = 0; index < 9; index++) {
      yield* service.recordTermOccurrences(["单线词"], occurrence(index, "one-thread"));
    }
    expect(yield* service.overview()).toMatchObject({ contourCount: 0, backpack: [] });
    for (let index = 0; index < 4; index++) {
      yield* service.recordTermOccurrences(["倒后镜", "倒后镜"], occurrence(index));
      yield* service.recordTermOccurrences(["倒后镜"], occurrence(index));
    }
    expect(yield* service.overview()).toMatchObject({ contourCount: 1, backpack: [] });
    expect(yield* sql`SELECT id FROM pipeline_crystals`).toEqual([]);
    for (let index = 4; index < 8; index++)
      yield* service.recordTermOccurrences(["倒后镜"], occurrence(index));
    const overview = yield* service.overview();
    expect(overview.contourCount).toBe(0);
    expect(overview.backpack).toHaveLength(1);
    const [crystal] = overview.backpack;
    expect(crystal).toMatchObject({
      origin: "nucleus",
      stage: "candidate",
      name: "倒后镜",
      slot: null,
    });
    expect(crystal?.id).toMatch(/^cry_/);
    const detail = yield* service.detail(crystal!.id);
    expect(detail.materials.map(({ ref }) => ref)).toEqual(
      Array.from({ length: 8 }, (_, index) => {
        const { threadId, anchorId } = occurrence(index);
        return { kind: "turn", threadId, anchorId };
      }),
    );
  }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect("allows day spread, sleeps after 14 days, and wakes on a distinct term occurrence", () =>
  Effect.gen(function* () {
    const service = yield* Crystals.CrystalService;
    for (let index = 0; index < 8; index++) {
      yield* service.recordTermOccurrences(
        ["结晶"],
        occurrence(index, "same", index < 4 ? "2026-12-27" : "2026-12-28"),
      );
    }
    const [initial] = (yield* service.overview()).backpack;
    expect(initial?.dormant).toBe(false);
    yield* TestClock.adjust("14 days");
    yield* service.sweepIdleNuclei();
    expect((yield* service.detail(initial!.id)).crystal.dormant).toBe(false);
    yield* TestClock.adjust(1);
    yield* service.sweepIdleNuclei();
    expect((yield* service.detail(initial!.id)).crystal.dormant).toBe(true);

    yield* service.act({ action: "cancel", id: initial!.id });
    expect((yield* service.detail(initial!.id)).crystal).toMatchObject({
      dormant: true,
      notified: true,
    });
    expect(yield* service.recordTermOccurrences(["结晶"], occurrence(7, "same"))).toEqual([]);
    expect(yield* service.recordTermOccurrences(["结晶"], occurrence(20, "same"))).toContainEqual({
      type: "crystal_woken",
      id: initial!.id,
    });
    expect((yield* service.detail(initial!.id)).crystal).toMatchObject({
      dormant: false,
      notified: false,
    });
  }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "allocates three slots under concurrent creation and excludes backpack seeds from lexical scans",
  () =>
    Effect.gen(function* () {
      const service = yield* Crystals.CrystalService;
      const [a, b, c] = yield* Effect.all(
        [
          service.createSeed("超轻飞机"),
          service.createSeed("小飞机"),
          service.createSeed("休眠方向"),
        ],
        { concurrency: "unbounded" },
      );
      expect((yield* service.overview()).slots.map(({ slot }) => slot)).toEqual([1, 2, 3]);
      const full = yield* Effect.flip(service.createSeed("Overflow"));
      expect(full).toMatchObject({ code: "slots_full" });
      yield* service.act({ action: "setSlot", id: c.id, slot: null });
      expect((yield* service.detail(c.id)).crystal).toMatchObject({ dormant: true, slot: null });
      const next = yield* service.createSeed("别的方向");
      expect(next.slot).toBe(c.slot);
      const turn = occurrence(1);
      const missed = yield* service.scanSeedsForTurn("讨论超轻版飞机和小飞机，也说休眠方向", turn);
      expect(missed.map(({ id }) => id)).toEqual([next.id]);
      yield* service.scanSeedsForTurn("讨论超轻版飞机和小飞机", turn);
      yield* service.scanSeedsSemantically(missed, "另一个完全无关的正常用户句子", turn);
      expect((yield* service.detail(next.id)).materials).toHaveLength(0);
      expect((yield* service.detail(a.id)).materials).toHaveLength(1);
      expect((yield* service.detail(b.id)).materials).toHaveLength(1);
      expect((yield* service.detail(c.id)).materials).toHaveLength(0);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect("uses an already-loaded embedding model only for eligible lexical misses", () =>
  Effect.gen(function* () {
    const service = yield* Crystals.CrystalService;
    const matching = yield* service.createSeed("Repair queue");
    const backpack = yield* service.createSeed("Archive");
    const turn = occurrence(1);
    const prose = "Handle the pending recovery items.";
    const missed = yield* service.scanSeedsForTurn(prose, turn);
    yield* service.act({ action: "setSlot", id: backpack.id, slot: null });
    const embed = () => Effect.succeed([0.8, 0.2]);
    yield* service
      .scanSeedsSemantically(missed, prose, turn)
      .pipe(Effect.provideService(Crystals.CrystalModels, { embed }));
    expect((yield* service.detail(matching.id)).materials).toMatchObject([
      { source: "auto-semantic", ref: { kind: "turn", anchorId: turn.anchorId } },
    ]);
    expect((yield* service.detail(backpack.id)).materials).toEqual([]);
  }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "keeps bundle pointers and computes overlaps; prefill is sourced and marks disagreements",
  () =>
    Effect.gen(function* () {
      const service = yield* Crystals.CrystalService;
      const sql = yield* SqlClient.SqlClient;
      yield* addThread("t");
      yield* saveMessage({
        threadId: "t",
        id: "a",
        text: "definition: an index\nincludes: pointers",
      });
      yield* saveMessage({ threadId: "t", id: "b", text: "定义：a data store" });
      yield* saveMessage({ threadId: "t", id: "c", text: "other turn" });
      const bundle = yield* service.act({
        action: "createBundle",
        threadId: "t",
        anchorIds: ["a", "b"],
        name: "Evidence",
      });
      const a = yield* service.createSeed("Index", {
        bundleIds: [bundle.id],
        threadId: "t",
        anchorIds: ["a"],
      });
      const b = yield* service.createSeed("Related", { threadId: "t", anchorIds: ["a"] });
      const c = yield* service.createSeed("Unrelated", { threadId: "t", anchorIds: ["c"] });
      yield* service.act({ action: "setType", id: a.id, type: "concept" });
      yield* service.act({ action: "prefill", id: a.id });
      const detail = yield* service.detail(a.id);
      expect(detail.crystal.checklist.definition).toEqual({
        value: "an index\na data store",
        sources: [`pipeline://bundle/${bundle.id}`, "pipeline://message/t/a"],
        conflict: true,
      });
      expect(detail.crystal.checklist.includes).toEqual({
        value: "pointers",
        sources: [`pipeline://bundle/${bundle.id}`, "pipeline://message/t/a"],
      });
      expect(detail.crystal.checklist.excludes).toBeUndefined();
      expect(detail.validation.ready).toBe(false);
      expect(detail.related).toEqual([{ id: b.id, name: b.name, stage: "candidate", shared: 1 }]);
      expect((yield* service.detail(c.id)).related).toEqual([]);
      expect(yield* sql`SELECT anchor_ids FROM pipeline_crystal_bundles`).toEqual([
        { anchor_ids: '["a","b"]' },
      ]);
      const bad = yield* Effect.exit(
        service.act({ action: "createBundle", threadId: "t", anchorIds: ["bad"] }),
      );
      expect(Exit.isFailure(bad)).toBe(true);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "prefills only supported empty fields, including replies and notes, preserving manual edits",
  () =>
    Effect.gen(function* () {
      const service = yield* Crystals.CrystalService;
      yield* addThread("t");
      yield* saveMessage({
        threadId: "t",
        id: "a",
        text: "PAY_KEY (saved in `/tmp/secrets/files/key`; read it inside commands and never print it) @[网关](pipeline://crystal/gateway) 谁维护微信支付网关？",
      });
      yield* saveMessage({
        threadId: "t",
        id: "b",
        role: "assistant",
        text: "支付团队维护小程序和后台共用的网关。",
      });
      const { id } = yield* service.createSeed("网关");
      yield* service.act({ action: "attachLatestTurn", id, threadId: "t" });
      yield* saveMessage({ threadId: "t", id: "c", text: "其他问题" });
      yield* saveMessage({ threadId: "t", id: "d", role: "assistant", text: "无关答复" });
      yield* TestClock.adjust("2 days");
      yield* service.act({ action: "attachMaterial", id, ref: { kind: "note", text: "仍在维护" } });
      yield* service.act({ action: "setType", id, type: "entity" });
      const identity = { value: "微信支付网关", sources: ["user:manual"] };
      yield* service.act({ action: "saveChecklist", id, checklist: { identity } });
      const response = yield* service.act({ action: "prefill", id }).pipe(
        Effect.provideService(Crystals.CrystalModels, {
          prefillChecklist: (input) =>
            Effect.sync(() => {
              const { prompt, outputSchema } = prefillPrompt(input);
              expect(input.fields).not.toContain("identity");
              expect(
                Schema.toJsonSchemaDocument(outputSchema, { onExcessProperty: "error" }).schema,
              ).toMatchObject({
                required: input.fields,
                additionalProperties: false,
              });
              expect(input.materials[0]?.text).toBe(
                "谁维护微信支付网关？\n助手：支付团队维护小程序和后台共用的网关。",
              );
              expect(prompt).toContain("微信支付网关");
              expect(prompt).toContain("支付团队维护");
              expect(prompt).not.toContain("无关答复");
              expect(prompt).not.toContain("pipeline://");
              expect(prompt).toContain("[m2]");
              return {
                fields: {
                  identity: { value: "替换", sources: ["m1"] },
                  participants: { value: "支付团队", sources: ["[m1]", "m1", "m99"] },
                  status: { value: "仍在维护", sources: "m2" },
                  time: { value: "昨天", sources: ["unknown"] },
                  source: { value: "m1", sources: ["m1"] },
                },
              };
            }),
        }),
      );
      const { crystal, materials } = yield* service.detail(id);
      expect(materials[0]?.preview).toBe("谁维护微信支付网关？");
      const turn = "pipeline://message/t/a";
      const note = `note:${materials[1]!.id}`;
      expect(response.filled).toEqual(["time", "participants", "source", "status"]);
      expect(crystal.checklist).toEqual({
        identity,
        participants: { value: "支付团队", sources: [turn] },
        status: { value: "仍在维护", sources: [note] },
        time: {
          value: expect.stringMatching(/^\d{4}-\d{2}-\d{2} 至 \d{4}-\d{2}-\d{2}$/),
          sources: [turn, note],
        },
        source: { value: "来自 1 段对话、1 条笔记", sources: [turn, note] },
      });
      expect(crystal.stage).toBe("candidate");
      expect((yield* service.act({ action: "prefill", id })).filled).toEqual([]);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "infers the type but rejects invented tags and never substitutes the local draft for a failed model",
  () =>
    Effect.gen(function* () {
      const service = yield* Crystals.CrystalService;
      const { id } = yield* service.createSeed("索引", { note: "definition: 检索入口" });
      const run = service.act({ action: "prefill", id });
      const result = yield* run.pipe(
        Effect.provideService(Crystals.CrystalModels, {
          prefillChecklist: () =>
            Effect.succeed({
              type: "concept",
              definition: { value: "错误", sources: ["m999"] },
              includes: { value: "检索入口", sources: "m1" },
            }),
        }),
      );
      expect(result.filled?.toSorted()).toEqual(["includes", "source"]);
      expect((yield* service.detail(id)).crystal.type).toBe("concept");
      const failure = yield* run.pipe(
        Effect.provideService(Crystals.CrystalModels, {
          prefillChecklist: () => Effect.succeed(null),
        }),
        Effect.flip,
      );
      expect(failure).toMatchObject({ code: "model_unavailable" });
      expect((yield* service.detail(id)).crystal.checklist.definition).toBeUndefined();
    }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect("matches seeds in the full turn without leaking secret notes into Crystal", () =>
  Effect.gen(function* () {
    const service = yield* Crystals.CrystalService;
    const ledger = yield* service.createSeed("优惠券账本");
    const secret = yield* service.createSeed("WECHAT_PAY_MCH_KEY");
    yield* addThread("t");
    const note =
      "WECHAT_PAY_MCH_KEY (use `bws://WECHAT_PAY_MCH_KEY` with provider `bws` in bws_http_request)";
    const paragraph =
      "请只读检查当前仓库。" + "核对每张券的发放和核销时间。".repeat(18) + "检查「优惠券账本」。";
    yield* saveMessage({ threadId: "t", id: "a", text: note + " " + paragraph });
    yield* saveMessage({ threadId: "t", id: "b", text: "`优惠券账本`" });
    const generated: string[] = [];
    yield* extractForThread("t").pipe(
      Effect.provideService(Crystals.CrystalModels, {
        generateTerms: (text) =>
          Effect.sync(() => {
            generated.push(text);
            return [];
          }),
      }),
    );
    expect(generated).toEqual([paragraph]);
    expect((yield* service.detail(ledger.id)).materials).toMatchObject([
      { preview: paragraph.slice(0, 200), ref: { anchorId: "a" } },
      { ref: { anchorId: "b" } },
    ]);
    expect((yield* service.detail(secret.id)).materials).toEqual([]);
  }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "settle extraction fences all but the newest three user anchors and never reads assistant text",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* Crystals.CrystalService;
      const seed = yield* service.createSeed("Quartz");
      yield* addThread("t");
      for (let index = 0; index < 6; index++) {
        yield* saveMessage({
          threadId: "t",
          id: `user-${index}`,
          text: index < 3 ? "Quartz OldClue" : "Quartz",
        });
      }
      yield* saveMessage({
        threadId: "t",
        id: "assistant",
        role: "assistant",
        text: "AssistantClue Quartz",
      });
      yield* saveMessage({ threadId: "t", id: "system", role: "system", text: "SystemClue" });
      const generated: string[] = [];
      const models = {
        generateTerms: (text: string) =>
          Effect.sync(() => {
            generated.push(text);
            return [];
          }),
      };
      yield* extractForThread("t").pipe(Effect.provideService(Crystals.CrystalModels, models));
      yield* extractForThread("t").pipe(Effect.provideService(Crystals.CrystalModels, models));
      expect(generated).toEqual(["Quartz", "Quartz", "Quartz"]);
      expect((yield* service.detail(seed.id)).materials.map(({ ref }) => ref)).toEqual([
        { kind: "turn", threadId: "t", anchorId: "user-3" },
        { kind: "turn", threadId: "t", anchorId: "user-4" },
        { kind: "turn", threadId: "t", anchorId: "user-5" },
      ]);
      expect(
        yield* sql`SELECT anchor_id FROM pipeline_crystal_processed_anchors ORDER BY anchor_id`,
      ).toHaveLength(6);
      expect(yield* sql`SELECT term FROM pipeline_crystal_terms`).toEqual([{ term: "quartz" }]);
      yield* service.setConfig({ passiveEnabled: false });
      yield* saveMessage({ threadId: "t", id: "user-new", text: "Quartz NewClue" });
      yield* extractForThread("t").pipe(Effect.provideService(Crystals.CrystalModels, models));
      expect(generated).toHaveLength(3);
      expect((yield* service.detail(seed.id)).materials).toHaveLength(4);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);
