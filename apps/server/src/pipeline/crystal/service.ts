import {
  CrystalChecklist as ChecklistSchema,
  CrystalConfig as ConfigSchema,
  CrystalMaterialRef as MaterialSchema,
  type Crystal,
  type CrystalAction,
  type CrystalChecklist,
  type CrystalConfig,
  type CrystalDetail,
  type CrystalMaterialRef,
  type CrystalOverview,
  PipelineKnowledgeConflict,
  PipelineKnowledgeInvalid,
  PipelineKnowledgeMissing,
} from "@t3tools/contracts/pipelineKnowledge";
import { CHECKLIST_SPECS, FIELD_HINTS, validateChecklist } from "@t3tools/shared/crystalChecklist";
import { crystalMaterialSource, replaceReferenceTokens } from "@t3tools/shared/pipelineReferences";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { getKnowledgeMessage, messageRows, type KnowledgeMessage } from "../messages.ts";
import * as Links from "../references/links.ts";
import {
  DEFAULT_CONFIG,
  matchesSeed,
  normalizeConfig,
  normalizeTerm,
  stripSecretNotes,
} from "./model.ts";
import { completeDraft, mappedDraft, type PrefillInput, type Material } from "./prefill.ts";
import {
  checklistForType,
  crystalColumns,
  decodeCrystal,
  decodeMaterial,
  getCrystal,
  indexCrystalBody,
} from "./rows.ts";

function materialText(text: string) {
  return replaceReferenceTokens(stripSecretNotes(text), () => " ").trim();
}

const encodeConfig = Schema.encodeSync(Schema.fromJsonString(ConfigSchema));
const encodeMaterial = Schema.encodeSync(Schema.fromJsonString(MaterialSchema));
const encodeAnchors = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeChecklist = Schema.encodeSync(Schema.fromJsonString(ChecklistSchema));
const slots = [1, 2, 3] as const;
const decodeConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const Occurrence = Schema.Struct({
  threadId: Schema.String,
  anchorId: Schema.String,
  day: Schema.String,
});
type Occurrence = typeof Occurrence.Type;
const encodeOccurrences = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Occurrence)));
const decodeOccurrences = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Occurrence)));

type Failure =
  | SqlError.SqlError
  | PipelineKnowledgeInvalid
  | PipelineKnowledgeMissing
  | PipelineKnowledgeConflict;
type SeedOptions = {
  readonly threadId?: string;
  readonly bundleIds?: readonly string[];
  readonly anchorIds?: readonly string[];
  readonly note?: string;
};
type CrystalEvent =
  | { readonly type: "crystal_woken" | "crystal_nucleus_formed"; readonly id: string }
  | { readonly type: "crystal_contour_changed"; readonly contourCount: number };

export const CrystalModels = Context.Reference<{
  readonly prefillChecklist?: (input: PrefillInput) => Effect.Effect<unknown>;
  readonly generateTerms?: (prose: string) => Effect.Effect<readonly string[]>;
  readonly embed?: (text: string) => Effect.Effect<readonly number[] | null>;
}>("t3/pipeline/crystal/service/CrystalModels", { defaultValue: () => ({}) });

export class CrystalService extends Context.Service<
  CrystalService,
  {
    readonly overview: () => Effect.Effect<typeof CrystalOverview.Type, SqlError.SqlError>;
    readonly detail: (id: string) => Effect.Effect<typeof CrystalDetail.Type, Failure>;
    readonly config: () => Effect.Effect<CrystalConfig, SqlError.SqlError>;
    readonly setConfig: (
      input: Record<string, unknown>,
    ) => Effect.Effect<CrystalConfig, SqlError.SqlError>;
    readonly createSeed: (name: string, input?: SeedOptions) => Effect.Effect<Crystal, Failure>;
    readonly act: (
      input: typeof CrystalAction.Type,
    ) => Effect.Effect<{ id: string; filled?: readonly string[] }, Failure>;
    readonly recordTermOccurrences: (
      terms: readonly string[],
      occurrence: Occurrence,
    ) => Effect.Effect<readonly CrystalEvent[], SqlError.SqlError>;
    readonly scanSeedsForTurn: (
      prose: string,
      occurrence: Occurrence,
    ) => Effect.Effect<readonly Crystal[], SqlError.SqlError>;
    readonly scanSeedsSemantically: (
      seeds: readonly Crystal[],
      prose: string,
      occurrence: Occurrence,
    ) => Effect.Effect<void, SqlError.SqlError>;
    readonly sweepIdleNuclei: () => Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/pipeline/crystal/service/CrystalService") {}

function gateReached(gate: CrystalConfig["contour"], history: readonly Occurrence[]) {
  return (
    history.length >= gate.count &&
    history.length >= gate.turns &&
    Math.max(
      new Set(history.map((item) => item.threadId)).size,
      new Set(history.map((item) => item.day)).size,
    ) >= gate.spread
  );
}

function draftedChecklist(
  type: NonNullable<Crystal["type"]>,
  materials: readonly Material[],
): CrystalChecklist {
  const entries: Record<string, CrystalChecklist[string]> = {};
  for (const field of CHECKLIST_SPECS[type]) {
    const values = new Map<string, Set<string>>();
    const chinese = FIELD_HINTS[field].split("：", 1)[0];
    for (const material of materials) {
      for (const line of material.text.slice(0, 800).split("\n")) {
        const colon = line.search(/[:：]/);
        if (colon < 0) continue;
        const key = line
          .slice(0, colon)
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "_");
        const value = line.slice(colon + 1).trim();
        if (!value || (key !== field && key !== chinese)) continue;
        const sources = values.get(value) ?? new Set<string>();
        sources.add(material.source);
        values.set(value, sources);
      }
    }
    if (values.size > 0) {
      entries[field] = {
        value: [...values.keys()].join("\n"),
        sources: [...new Set([...values.values()].flatMap((sources) => [...sources]))],
        ...(values.size > 1 ? { conflict: true } : {}),
      };
    }
  }
  return entries;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const links = yield* Links.ReferenceLinks;
  const columns = crystalColumns(sql);
  const liveModels = yield* CrystalModels;

  const config = Effect.fn("Crystal.config")(function* () {
    const [row] = yield* sql<{
      config_json: string;
    }>`SELECT config_json FROM pipeline_crystal_config WHERE id = 1`;
    return row ? normalizeConfig(decodeConfig(row.config_json)) : DEFAULT_CONFIG;
  });
  const setConfig = Effect.fn("Crystal.setConfig")(function* (input: Record<string, unknown>) {
    const normalized = normalizeConfig(input);
    yield* sql`
      INSERT INTO pipeline_crystal_config VALUES (1, ${encodeConfig(normalized)})
      ON CONFLICT (id) DO UPDATE SET config_json = excluded.config_json
    `;
    return normalized;
  });

  const countContours = Effect.fn("Crystal.countContours")(function* () {
    const [row] = yield* sql<{
      count: number;
    }>`SELECT count(*) AS count FROM pipeline_crystal_terms WHERE status = 'contour'`;
    return row?.count ?? 0;
  });
  const activeSeeds = Effect.fn("Crystal.activeSeeds")(function* () {
    return (yield* sql`SELECT ${columns} FROM pipeline_crystals WHERE slot IS NOT NULL ORDER BY slot`).map(
      decodeCrystal,
    );
  });
  const overview = Effect.fn("Crystal.overview")(function* () {
    const all =
      (yield* sql`SELECT ${columns} FROM pipeline_crystals ORDER BY updated_at DESC, id`).map(
        decodeCrystal,
      );
    const contourCount = yield* countContours();
    return {
      contourCount,
      slots: all.filter((item) => item.slot !== null).sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0)),
      backpack: all.filter((item) => item.slot === null && item.stage === "candidate"),
      formal: all.filter((item) => item.stage === "formal"),
    };
  });

  const addMaterial = (
    id: string,
    ref: CrystalMaterialRef,
    source: "user" | "auto" | "auto-semantic",
    at: string,
  ) =>
    Effect.as(
      sql`
      INSERT INTO pipeline_crystal_materials (crystal_id, kind, ref, source, created_at)
      VALUES (${id}, ${ref.kind}, ${encodeMaterial(ref)}, ${source}, ${at})
      ON CONFLICT DO NOTHING RETURNING id
    `,
      undefined,
    );

  const attachTurn = Effect.fn("Crystal.attachTurn")(function* (
    id: string,
    occurrence: Occurrence,
    source: "auto" | "auto-semantic",
    at: string,
  ) {
    const ref = {
      kind: "turn",
      threadId: occurrence.threadId,
      anchorId: occurrence.anchorId,
    } as const;
    const [added] = yield* sql`
      INSERT INTO pipeline_crystal_materials (crystal_id, kind, ref, source, created_at)
      VALUES (${id}, 'turn', ${encodeMaterial(ref)}, ${source}, ${at})
      ON CONFLICT DO NOTHING RETURNING id
    `;
    if (added)
      yield* sql`UPDATE pipeline_crystals SET notified = 0, updated_at = ${at} WHERE id = ${id}`;
  });

  const materialRows = (id: string) => sql<{
    id: number;
    ref: string;
    source: "auto" | "auto-semantic" | "user";
  }>`
    SELECT id, ref, source FROM pipeline_crystal_materials WHERE crystal_id = ${id} ORDER BY id
  `;

  const bundleById = (id: string) => sql<{
    id: string;
    thread_id: string;
    anchor_ids: string;
    name: string | null;
    created_at: string;
  }>`
    SELECT id, thread_id, anchor_ids, name, created_at FROM pipeline_crystal_bundles WHERE id = ${id}
  `;

  const detail = Effect.fn("Crystal.detail")(function* (id: string) {
    const crystal = yield* getCrystal(sql, id);
    const rawMaterials = yield* materialRows(id);
    const decoded = rawMaterials.map((row) => ({ row, ref: decodeMaterial(row.ref) }));
    const turnMessageIds = [
      ...new Set(decoded.flatMap(({ ref }) => (ref.kind === "turn" ? [ref.anchorId] : []))),
    ];
    const bundleIds = [
      ...new Set(decoded.flatMap(({ ref }) => (ref.kind === "bundle" ? [ref.bundleId] : []))),
    ];
    const [messageList, bundleList, related] = yield* Effect.all([
      turnMessageIds.length > 0
        ? sql<KnowledgeMessage>`
            ${messageRows(sql)}
            AND m.message_id IN (SELECT value FROM json_each(${encodeAnchors(turnMessageIds)}))
          `
        : Effect.succeed([]),
      bundleIds.length > 0
        ? sql<{ id: string; name: string | null }>`
            SELECT id, name FROM pipeline_crystal_bundles
            WHERE id IN (SELECT value FROM json_each(${encodeAnchors(bundleIds)}))
          `
        : Effect.succeed([]),
      sql<(typeof CrystalDetail.Type.related)[number]>`
        SELECT c.id, c.name, c.stage, count(*) AS shared
        FROM pipeline_crystal_materials mine
        JOIN pipeline_crystal_materials other USING (kind, ref)
        JOIN pipeline_crystals c ON c.id = other.crystal_id
        WHERE mine.crystal_id = ${id} AND other.crystal_id <> ${id}
        GROUP BY c.id ORDER BY shared DESC, c.id LIMIT 8
      `,
    ]);
    const messageMap = new Map(
      messageList.map((msg) => [`${msg.threadId}\0${msg.id}`, msg] as const),
    );
    const bundleMap = new Map(bundleList.map((bundle) => [bundle.id, bundle.name] as const));
    const materials = decoded.map(({ row, ref }) => {
      const message =
        ref.kind === "turn" ? (messageMap.get(`${ref.threadId}\0${ref.anchorId}`) ?? null) : null;
      const bundleName = ref.kind === "bundle" ? bundleMap.get(ref.bundleId) : null;
      const preview = message
        ? materialText(message.text).replace(/\s+/g, " ").slice(0, 200)
        : bundleName;
      return { ...row, ref, ...(preview ? { preview } : {}) };
    });
    return {
      crystal,
      materials,
      validation: validateChecklist(crystal.type, crystal.checklist),
      related,
    };
  });

  const requireTurn = Effect.fn("Crystal.requireTurn")(function* (
    threadId: string,
    anchorId: string,
  ) {
    if (!(yield* getKnowledgeMessage(sql, threadId, anchorId)))
      return yield* new PipelineKnowledgeMissing({ code: "not_found" });
  });

  const requireMaterial = Effect.fn("Crystal.requireMaterial")(function* (ref: CrystalMaterialRef) {
    if (ref.kind === "turn") yield* requireTurn(ref.threadId, ref.anchorId);
    if (ref.kind === "bundle" && (yield* bundleById(ref.bundleId)).length === 0) {
      return yield* new PipelineKnowledgeMissing({ code: "not_found" });
    }
    return ref;
  });

  const createBundle = Effect.fn("Crystal.createBundle")(function* (
    threadId: string,
    anchorIds: readonly string[],
    name: string | undefined,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    const id = `bun_${yield* random.uuidV4()}`;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const anchorId of new Set(anchorIds)) yield* requireTurn(threadId, anchorId);
        yield* sql`
        INSERT INTO pipeline_crystal_bundles (id, thread_id, name, anchor_ids, created_at)
        VALUES (${id}, ${threadId}, ${name?.trim() || null}, ${encodeAnchors([...new Set(anchorIds)])}, ${at})
      `;
      }),
    );
    return { id };
  });

  const createSeed = Effect.fn("Crystal.createSeed")(function* (
    name: string,
    input: SeedOptions = {},
  ) {
    const cleanName = name.trim();
    if (!cleanName || (input.anchorIds?.length && !input.threadId))
      return yield* new PipelineKnowledgeInvalid({ code: "invalid_input" });
    const at = DateTime.formatIso(yield* DateTime.now);
    const id = `cry_${yield* random.uuidV4()}`;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const used = yield* activeSeeds();
        const slot = slots.find((number) => !used.some((seed) => seed.slot === number));
        if (!slot) return yield* new PipelineKnowledgeConflict({ code: "slots_full" });
        yield* sql`
        INSERT INTO pipeline_crystals (id, name, origin, slot, created_at, updated_at)
        VALUES (${id}, ${cleanName}, 'seed', ${slot}, ${at}, ${at})
      `;
        for (const bundleId of input.bundleIds ?? []) {
          yield* addMaterial(id, yield* requireMaterial({ kind: "bundle", bundleId }), "user", at);
        }
        if (input.threadId) {
          for (const anchorId of input.anchorIds ?? []) {
            yield* addMaterial(
              id,
              yield* requireMaterial({ kind: "turn", threadId: input.threadId, anchorId }),
              "user",
              at,
            );
          }
        }
        if (input.note) yield* addMaterial(id, { kind: "note", text: input.note }, "user", at);
        return yield* getCrystal(sql, id);
      }),
    );
  });

  const recordTermOccurrences = Effect.fn("Crystal.recordTermOccurrences")(function* (
    rawTerms: readonly string[],
    occurrence: Occurrence,
  ) {
    const events: CrystalEvent[] = [];
    const at = DateTime.formatIso(yield* DateTime.now);
    const terms = new Set(rawTerms.map(normalizeTerm).filter((term) => term !== null));
    if (terms.size === 0) return events;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const settings = yield* config();
        if (!settings.passiveEnabled) return;
        for (const term of terms) {
          const [old] = yield* sql<{
            status: "latent" | "contour" | "nucleus";
            occurrences: string;
            crystal_id: string | null;
          }>`
          SELECT status, occurrences, crystal_id FROM pipeline_crystal_terms WHERE term = ${term}
        `;
          const prior = old ? decodeOccurrences(old.occurrences) : [];
          if (prior.some(({ anchorId }) => anchorId === occurrence.anchorId)) continue;
          const history = [...prior, occurrence];
          let status = old?.status ?? "latent";
          let id = old?.crystal_id ?? null;
          if (id !== null) {
            const [crystal] = yield* sql<{
              dormant: number;
              stage: string;
            }>`SELECT dormant, stage FROM pipeline_crystals WHERE id = ${id}`;
            if (crystal?.stage === "candidate") {
              yield* attachTurn(id, occurrence, "auto", at);
              if (crystal.dormant) {
                yield* sql`UPDATE pipeline_crystals SET dormant = 0, notified = 0, updated_at = ${at} WHERE id = ${id}`;
                events.push({ type: "crystal_woken", id });
              }
            }
          } else if (gateReached(settings.nucleus, history)) {
            status = "nucleus";
            id = `cry_${yield* random.uuidV4()}`;
            yield* sql`
            INSERT INTO pipeline_crystals (id, name, origin, created_at, updated_at)
            VALUES (${id}, ${term}, 'nucleus', ${at}, ${at})
          `;
            for (const previous of history) {
              yield* addMaterial(
                id,
                { kind: "turn", threadId: previous.threadId, anchorId: previous.anchorId },
                "auto",
                at,
              );
            }
            events.push({ type: "crystal_nucleus_formed", id });
          } else if (status === "latent" && gateReached(settings.contour, history)) {
            status = "contour";
          }
          yield* sql`
          INSERT INTO pipeline_crystal_terms (term, status, occurrences, crystal_id)
          VALUES (${term}, ${status}, ${encodeOccurrences(history)}, ${id})
          ON CONFLICT (term) DO UPDATE SET status = excluded.status, occurrences = excluded.occurrences, crystal_id = excluded.crystal_id
        `;
          if ((old?.status === "contour") !== (status === "contour")) {
            events.push({ type: "crystal_contour_changed", contourCount: yield* countContours() });
          }
        }
      }),
    );
    return events;
  });

  const scanSeedsForTurn = Effect.fn("Crystal.scanSeedsForTurn")(function* (
    prose: string,
    occurrence: Occurrence,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const missed: Crystal[] = [];
        for (const seed of yield* activeSeeds()) {
          if (matchesSeed(seed.name, prose)) yield* attachTurn(seed.id, occurrence, "auto", at);
          else missed.push(seed);
        }
        return missed;
      }),
    );
  });

  const scanSeedsSemantically = Effect.fn("Crystal.scanSeedsSemantically")(function* (
    seeds: readonly Crystal[],
    prose: string,
    occurrence: Occurrence,
  ) {
    const { embed } = yield* CrystalModels;
    if (!embed || !seeds.length || prose.trim().length < 8) return;
    const query = yield* embed(prose.slice(0, 800));
    if (!query?.length) return;
    for (const seed of seeds) {
      const vector = yield* embed(
        [seed.name, ...Object.values(seed.checklist).map((entry) => entry.value)]
          .join(" | ")
          .slice(0, 400),
      );
      if (!vector || vector.length !== query.length) continue;
      const cosine =
        vector.reduce((dot, value, index) => dot + value * (query[index] ?? 0), 0) /
        (Math.hypot(...vector) * Math.hypot(...query));
      if (cosine < 0.62 || !Number.isFinite(cosine)) continue;
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const isActive = (yield* activeSeeds()).some(
            (active) => active.id === seed.id && active.updatedAt === seed.updatedAt,
          );
          if (isActive) yield* attachTurn(seed.id, occurrence, "auto-semantic", at);
        }),
      );
    }
  });

  const sweepIdleNuclei = Effect.fn("Crystal.sweepIdleNuclei")(function* () {
    const { dormantDays } = yield* config();
    const cutoff = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { days: dormantDays }),
    );
    yield* sql`
      UPDATE pipeline_crystals SET dormant = 1
      WHERE origin = 'nucleus' AND stage = 'candidate' AND dormant = 0 AND updated_at < ${cutoff}
    `;
  });

  const saveChecklist = Effect.fn("Crystal.saveChecklist")(function* (
    crystal: Crystal,
    type: Crystal["type"],
    checklist: CrystalChecklist,
    at: string,
  ) {
    const validation = validateChecklist(type, checklist);
    if (crystal.stage === "formal" && !validation.ready) {
      return yield* new PipelineKnowledgeConflict({ code: "not_ready", validation });
    }
    const entries = checklistForType(type, checklist);
    yield* sql`
      UPDATE pipeline_crystals SET checklist = ${encodeChecklist(entries)}, type = ${type},
        notified = ${validation.ready ? 1 : 0}, updated_at = ${at} WHERE id = ${crystal.id}
    `;
    if (crystal.stage === "formal") {
      yield* indexCrystalBody(links, { ...crystal, type, checklist: entries, updatedAt: at });
    }
  });

  const readMaterials = Effect.fn("Crystal.readMaterials")(function* (id: string) {
    const materials: Material[] = [];
    for (const row of yield* sql<{ id: number; ref: string; created_at: string }>`
      SELECT id, ref, created_at FROM pipeline_crystal_materials WHERE crystal_id = ${id} ORDER BY id LIMIT 30
    `) {
      const ref = decodeMaterial(row.ref);
      const source = crystalMaterialSource(row.id, ref);
      if (ref.kind === "note") {
        if (ref.text.trim())
          materials.push({ source, text: ref.text.trim().slice(0, 900), at: row.created_at });
        continue;
      }
      if (ref.kind === "bundle") {
        const [bundle] = yield* bundleById(ref.bundleId);
        if (!bundle) continue;
        const anchors = yield* sql<KnowledgeMessage>`
          ${messageRows(sql)} AND m.thread_id = ${bundle.thread_id}
          AND m.message_id IN (SELECT value FROM json_each(${bundle.anchor_ids}))
          ORDER BY m.created_at, m.rowid
        `;
        const text = anchors
          .map((anchor) =>
            materialText(anchor.text).slice(0, Math.max(100, Math.floor(1800 / anchors.length))),
          )
          .join("\n")
          .trim();
        if (text)
          materials.push({
            source,
            text: text.slice(0, 1800),
            at: anchors[0]?.createdAt ?? bundle.created_at,
          });
        continue;
      }
      const anchor = yield* getKnowledgeMessage(sql, ref.threadId, ref.anchorId);
      if (!anchor) continue;
      const replies =
        anchor.role !== "user"
          ? []
          : yield* sql<KnowledgeMessage>`
        WITH anchor AS (
          SELECT rowid AS pos, created_at, run_id FROM orchestration_v2_projection_messages
          WHERE thread_id = ${ref.threadId} AND message_id = ${ref.anchorId}
        )
        ${messageRows(sql)} AND m.thread_id = ${ref.threadId} AND m.role = 'assistant'
        AND EXISTS (
          SELECT 1 FROM anchor a WHERE m.run_id = a.run_id OR (
            (m.run_id IS NULL OR a.run_id IS NULL)
            AND (m.created_at, m.rowid) > (a.created_at, a.pos)
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages u
              WHERE u.thread_id = m.thread_id AND u.role = 'user'
                AND (u.created_at, u.rowid) > (a.created_at, a.pos)
                AND (u.created_at, u.rowid) < (m.created_at, m.rowid)
            )
          )
        )
        ORDER BY m.created_at, m.rowid LIMIT 12
      `;
      const answer = replies
        .map((reply) => materialText(reply.text))
        .filter(Boolean)
        .join("\n");
      const text = [
        materialText(anchor.text).slice(0, answer ? 900 : 2400),
        answer && `助手：${answer}`,
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 2800);
      if (text) materials.push({ source, text, at: anchor.createdAt });
    }
    return materials;
  });

  const prefill = Effect.fn("Crystal.prefill")(function* (id: string) {
    const crystal = yield* getCrystal(sql, id);
    const fields = [
      ...new Set(
        crystal.type ? CHECKLIST_SPECS[crystal.type] : Object.values(CHECKLIST_SPECS).flat(),
      ),
    ].filter(
      (field) => !crystal.checklist[field]?.value.trim() && !crystal.checklist[field]?.conflict,
    );
    if (!fields.length) return { id, filled: [] };
    const materials = yield* readMaterials(id);
    if (!materials.length) return yield* new PipelineKnowledgeConflict({ code: "no_materials" });
    const input = { crystal, fields, materials };
    const generate = (yield* CrystalModels).prefillChecklist ?? liveModels.prefillChecklist;
    let type = crystal.type;
    let draft: CrystalChecklist;
    if (generate) {
      const answer = yield* generate(input);
      if (!answer) return yield* new PipelineKnowledgeConflict({ code: "model_unavailable" });
      const mapped = mappedDraft(input, answer);
      if (!mapped) return yield* new PipelineKnowledgeConflict({ code: "invalid_model_answer" });
      type = mapped.type;
      draft = mapped.draft;
    } else {
      if (!type) return yield* new PipelineKnowledgeConflict({ code: "not_ready" });
      draft = draftedChecklist(type, materials);
    }
    const selected = type;
    const proposed = completeDraft(selected, draft, materials);
    // Inference can take seconds. Recheck the evidence and merge only still-empty fields under the write lock.
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* getCrystal(sql, id);
        const valid = new Set(
          (yield* materialRows(id)).map((row) =>
            crystalMaterialSource(row.id, decodeMaterial(row.ref)),
          ),
        );
        if (
          current.type !== crystal.type ||
          current.stage !== crystal.stage ||
          materials.some(({ source }) => !valid.has(source))
        )
          return yield* new PipelineKnowledgeConflict({ code: "not_ready" });
        const checklist = { ...current.checklist };
        const filled: string[] = [];
        for (const field of fields) {
          const entry = proposed[field];
          if (entry && !checklist[field]?.value.trim() && !checklist[field]?.conflict) {
            checklist[field] = entry;
            filled.push(field);
          }
        }
        if (filled.length || !current.type)
          yield* saveChecklist(
            current,
            selected,
            checklist,
            DateTime.formatIso(yield* DateTime.now),
          );
        return { id, filled };
      }),
    );
  });

  const act = Effect.fn("Crystal.act")(function* (input: typeof CrystalAction.Type) {
    if (input.action === "createBundle")
      return yield* createBundle(input.threadId, input.anchorIds, input.name);
    if (input.action === "createSeed") {
      const seed = yield* createSeed(input.name, input);
      return { id: seed.id };
    }
    const { id } = input;
    if (input.action === "prefill") return yield* prefill(id);
    const at = DateTime.formatIso(yield* DateTime.now);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const crystal = yield* getCrystal(sql, id);
        switch (input.action) {
          case "setSlot": {
            if (crystal.stage !== "candidate" || crystal.origin !== "seed")
              return yield* new PipelineKnowledgeInvalid({ code: "invalid_input" });
            const clash =
              input.slot !== null &&
              (yield* activeSeeds()).some((seed) => seed.slot === input.slot && seed.id !== id);
            if (clash) return yield* new PipelineKnowledgeConflict({ code: "slots_full" });
            yield* sql`UPDATE pipeline_crystals SET slot = ${input.slot}, dormant = ${input.slot === null ? 1 : 0}, updated_at = ${at} WHERE id = ${id}`;
            break;
          }
          case "setDormant":
            if (crystal.stage !== "candidate")
              return yield* new PipelineKnowledgeInvalid({ code: "invalid_input" });
            yield* sql`
            UPDATE pipeline_crystals SET dormant = ${input.dormant ? 1 : 0},
              slot = ${input.dormant ? null : crystal.slot}, updated_at = ${at} WHERE id = ${id}
          `;
            break;
          case "setType":
            yield* saveChecklist(
              crystal,
              input.type,
              checklistForType(input.type, crystal.checklist),
              at,
            );
            break;
          case "saveChecklist":
            yield* saveChecklist(crystal, crystal.type, input.checklist, at);
            break;
          case "cancel": {
            if (crystal.stage !== "candidate")
              return yield* new PipelineKnowledgeInvalid({ code: "invalid_input" });
            const keep =
              crystal.origin === "seed" && input.keepObserving === true && crystal.slot !== null;
            yield* sql`
            UPDATE pipeline_crystals SET dormant = ${keep ? 0 : 1}, notified = 1,
              slot = ${keep ? crystal.slot : null}, updated_at = ${at} WHERE id = ${id}
          `;
            break;
          }
          case "attachLatestTurn": {
            const [turn] = yield* sql<KnowledgeMessage>`
              ${messageRows(sql)} AND m.thread_id = ${input.threadId} AND m.role = 'user'
                AND json_extract(m.payload_json, '$.notification') IS NULL
              ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
            `;
            if (!turn) return yield* new PipelineKnowledgeConflict({ code: "no_materials" });
            yield* addMaterial(
              id,
              { kind: "turn", threadId: input.threadId, anchorId: turn.id },
              "user",
              at,
            );
            yield* sql`UPDATE pipeline_crystals SET updated_at = ${at}, notified = 0 WHERE id = ${id}`;
            break;
          }
          case "attachMaterial":
            yield* addMaterial(id, yield* requireMaterial(input.ref), "user", at);
            yield* sql`UPDATE pipeline_crystals SET updated_at = ${at}, notified = 0 WHERE id = ${id}`;
            break;
          case "removeMaterial":
            yield* sql`DELETE FROM pipeline_crystal_materials WHERE id = ${input.materialId} AND crystal_id = ${id}`;
            yield* sql`UPDATE pipeline_crystals SET updated_at = ${at} WHERE id = ${id}`;
            break;
          case "delete":
            yield* sql`DELETE FROM pipeline_crystals WHERE id = ${id}`;
            break;
        }
        return { id };
      }),
    );
  });

  return CrystalService.of({
    overview,
    detail,
    config,
    setConfig,
    createSeed,
    act,
    recordTermOccurrences,
    scanSeedsForTurn,
    scanSeedsSemantically,
    sweepIdleNuclei,
  });
});

export const layer = Layer.effect(CrystalService, make);
