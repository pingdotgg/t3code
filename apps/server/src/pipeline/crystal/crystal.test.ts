import { describe, expect, it } from "@effect/vitest";
import { validateChecklist, CHECKLIST_SPECS } from "@t3tools/shared/crystalChecklist";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { addThread, layerKnowledgeTest, saveMessage } from "../knowledge.testkit.ts";
import { extractForThread } from "./extractor.ts";
import { DEFAULT_CONFIG, normalizeConfig, normalizeTerm, stripToUserProse } from "./model.ts";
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
      "PastedName".repeat(50),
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
        sources: ["turn:a", "turn:b"],
        conflict: true,
      });
      expect(detail.crystal.checklist.includes).toEqual({ value: "pointers", sources: ["turn:a"] });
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
