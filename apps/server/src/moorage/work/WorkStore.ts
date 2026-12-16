import {
  EnvironmentId,
  type MoorageWorkActor,
  type MoorageWorkAddNoteInput,
  MoorageWorkChangedError,
  type MoorageWorkChange,
  type MoorageWorkCreateInput,
  type MoorageWorkDecideInput,
  MoorageWorkFact,
  type MoorageWorkItem,
  MoorageWorkItem as WorkItemSchema,
  type MoorageWorkList,
  type MoorageWorkMarkDoneInput,
  type MoorageWorkMilestone,
  MoorageWorkMilestone as MilestoneSchema,
  type MoorageWorkGoal,
  MoorageWorkGoal as GoalSchema,
  type MoorageWorkNote,
  MoorageWorkNotFoundError,
  type MoorageWorkPutInput,
  type MoorageWorkRead,
  type MoorageWorkRecordLandingInput,
  type MoorageWorkRecordMergedInput,
  MoorageWorkRejectedError,
  type MoorageWorkRemoveInput,
  type MoorageWorkSaveMilestoneInput,
  type MoorageWorkSetMilestoneInput,
  type MoorageWorkState,
  type MoorageWorkSummary,
  MoorageWorkTaxonomyKind,
  type MoorageWorkThreadTie,
  type MoorageWorkTieInput,
  MoorageWorkUnavailableError,
  type MoorageWorkUntieInput,
  type MoorageWorkUpdateInput,
  type MoorageWorkWord,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ProductStore from "../products/ProductStore.ts";
import * as WorkDatabase from "./WorkDatabase.ts";

type Actor = MoorageWorkActor;
type ChangeError =
  | MoorageWorkNotFoundError
  | MoorageWorkChangedError
  | MoorageWorkRejectedError
  | MoorageWorkUnavailableError;
type Change<A> = Effect.Effect<A, ChangeError>;

/**
 * Work Items, Milestones and Goals, with everything Moorage keeps about them. The rules (which
 * kind sits under which, which state moves where, who decides) come from the taxonomy rows.
 */
export class WorkStore extends Context.Service<
  WorkStore,
  {
    readonly list: Effect.Effect<MoorageWorkList, MoorageWorkUnavailableError>;
    /** The state on subscribing, then one event after each change. */
    readonly changes: Stream.Stream<MoorageWorkChange, MoorageWorkUnavailableError>;
    readonly get: (
      number: number,
    ) => Effect.Effect<MoorageWorkRead, MoorageWorkNotFoundError | MoorageWorkUnavailableError>;
    readonly create: (input: MoorageWorkCreateInput, by: Actor) => Change<MoorageWorkItem>;
    readonly update: (input: MoorageWorkUpdateInput, by: Actor) => Change<MoorageWorkItem>;
    /** Only a person accepts or rejects, and an accept keeps their words. */
    readonly decide: (input: MoorageWorkDecideInput, by: Actor) => Change<MoorageWorkItem>;
    /** Only a person marks an item Done. */
    readonly markDone: (input: MoorageWorkMarkDoneInput, by: Actor) => Change<MoorageWorkItem>;
    readonly recordLanding: (
      input: MoorageWorkRecordLandingInput,
      by: Actor,
    ) => Change<MoorageWorkItem>;
    readonly recordMerged: (
      input: MoorageWorkRecordMergedInput,
      by: Actor,
    ) => Change<{ readonly moved: ReadonlyArray<number> }>;
    readonly addNote: (input: MoorageWorkAddNoteInput, by: Actor) => Change<MoorageWorkNote>;
    readonly setMilestone: (
      input: MoorageWorkSetMilestoneInput,
    ) => Change<MoorageWorkMilestone | null>;
    readonly saveMilestone: (input: MoorageWorkSaveMilestoneInput) => Change<MoorageWorkMilestone>;
    /** Links a pull request to an item; one already linked stays as it was. */
    readonly linkPullRequest: (
      input: { readonly number: number; readonly url: string; readonly title?: string | undefined },
      by: Actor,
    ) => Change<MoorageWorkItem>;
    /** Keeps whole records as they were kept elsewhere, numbers and history included. Only a person. */
    readonly put: (input: MoorageWorkPutInput, by: Actor) => Change<void>;
    /** Only a person removes records. */
    readonly remove: (input: MoorageWorkRemoveInput, by: Actor) => Change<void>;
    /** Ties an item to a thread on any server; an item already tied to it stays as it was. */
    readonly tie: (input: MoorageWorkTieInput, by: Actor) => Change<MoorageWorkThreadTie>;
    readonly untie: (input: MoorageWorkUntieInput) => Change<void>;
  }
>()("t3/moorage/work/WorkStore") {}

const codec = <
  S extends Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never },
>(
  schema: S,
) => {
  const json = Schema.fromJsonString(schema);
  return { write: Schema.encodeSync(json), read: Schema.decodeSync(json) };
};

const Item = WorkItemSchema.fields;
const ActorJson = codec(Item.createdBy);
const OwnerJson = codec(Item.owner);
const ActorsJson = codec(Item.collaborators);
const StringsJson = codec(Item.tags);
const NumbersJson = codec(Item.covers);
const RequirementsJson = codec(Item.requirements);
const AcceptanceJson = codec(Item.acceptance);
const TouchesJson = codec(Item.touches);
const HoldJson = codec(Item.hold);
const TriggerJson = codec(Item.trigger);
const FlagsJson = codec(Item.reviewFlags);
const DoneJson = codec(Item.done);
const FactJson = codec(Schema.NullOr(MoorageWorkFact));
const SeriesJson = codec(MilestoneSchema.fields.series);
const MeasureJson = codec(GoalSchema.fields.measure);
const GoalEventsJson = codec(GoalSchema.fields.events);
const KindStatesMoves = codec(Schema.Array(Schema.String));
const decodeKind = Schema.decodeUnknownSync(MoorageWorkTaxonomyKind);

interface ItemRow {
  readonly id: string;
  readonly number: number;
  readonly kind: MoorageWorkItem["kind"];
  readonly title: string;
  readonly state: MoorageWorkState;
  readonly product: string;
  readonly project: string;
  readonly parent: number | null;
  readonly rank: number | null;
  readonly area: string | null;
  readonly tags_json: string;
  readonly priority: MoorageWorkItem["priority"];
  readonly size: MoorageWorkItem["size"];
  readonly risk: MoorageWorkItem["risk"];
  readonly impact: string;
  readonly origin: string;
  readonly owner_json: string | null;
  readonly collaborators_json: string;
  readonly problem_statement: string;
  readonly expected_outcome: string;
  readonly scope_included: string;
  readonly scope_excluded: string;
  readonly approach: string;
  readonly requirements_json: string;
  readonly acceptance_json: string;
  readonly next_requirement_id: number;
  readonly next_acceptance_id: number;
  readonly covers_json: string;
  readonly touches_json: string;
  readonly revision: number;
  readonly touched: number;
  readonly archived: number;
  readonly created_by_json: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly goal: number | null;
  readonly hold_json: string | null;
  readonly trigger_json: string | null;
  readonly review_flags_json: string;
  readonly done_json: string | null;
}

interface MilestoneRow {
  readonly id: string;
  readonly number: number;
  readonly project: string;
  readonly kind: MoorageWorkMilestone["kind"];
  readonly title: string;
  readonly outcome: string;
  readonly status: MoorageWorkMilestone["status"];
  readonly target_start: string | null;
  readonly target_end: string | null;
  readonly series_json: string | null;
  readonly version: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface GoalRow {
  readonly id: string;
  readonly number: number;
  readonly product: string;
  readonly name: string;
  readonly why: string;
  readonly retired: number;
  readonly measure_json: string;
  readonly events_json: string;
  readonly version: number;
}

type Taxonomy = ReadonlyArray<typeof MoorageWorkTaxonomyKind.Type>;

const rejected = (reason: MoorageWorkRejectedError["reason"], named?: string | number) =>
  new MoorageWorkRejectedError({
    reason,
    ...(named === undefined ? {} : { named: String(named) }),
  });

const summaryOf = (row: ItemRow): MoorageWorkSummary => ({
  number: row.number,
  kind: row.kind,
  title: row.title,
  state: row.state,
  product: row.product,
  project: row.project,
  parent: row.parent,
  covers: NumbersJson.read(row.covers_json),
  rank: row.rank,
  area: row.area,
  priority: row.priority,
  size: row.size,
  goal: row.goal,
  archived: row.archived === 1,
  held: row.hold_json !== null,
  later: row.trigger_json !== null,
  revision: row.revision,
  touched: row.touched,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

interface TieRow {
  readonly number: number;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly how: MoorageWorkThreadTie["how"];
  readonly at: number;
}

const tieOf = (row: TieRow): MoorageWorkThreadTie => ({
  number: row.number,
  environmentId: EnvironmentId.make(row.environment_id),
  threadId: ThreadId.make(row.thread_id),
  how: row.how,
  at: row.at,
});

/** The newest landing of each line that still stands. */
const standingLandings = (item: MoorageWorkItem) => {
  const newest = new Map<number, MoorageWorkItem["landings"][number]>();
  for (const landing of item.landings) newest.set(landing.line, landing);
  return item.acceptance.flatMap((line) => {
    const landing = newest.get(line.id);
    return landing?.standing === "current" ? [landing] : [];
  });
};

const make = Effect.gen(function* () {
  const { sql } = yield* WorkDatabase.WorkDatabase;
  // Work names its Projects and Areas as the Products part has them, so it runs only beside it.
  const products = yield* Effect.serviceOption(ProductStore.ProductStore).pipe(
    Effect.flatMap(Effect.fromOption),
    Effect.mapError((cause) => new MoorageWorkUnavailableError({ operation: "open", cause })),
  );
  const random = yield* SecureRandom.SecureRandom;
  // Sliding: an app that reads slowly needs only the newest state.
  const changed = yield* Effect.acquireRelease(
    PubSub.sliding<MoorageWorkChange>(1),
    PubSub.shutdown,
  );

  const unavailable = (operation: "read" | "write") => (cause: SqlError.SqlError) =>
    new MoorageWorkUnavailableError({ operation, cause });

  const listRevision = sql<{ readonly list_revision: number }>`
    SELECT list_revision FROM work_state
  `.pipe(Effect.map(([row]) => row!.list_revision));

  /** Commits, then tells the apps that something changed. */
  const committing = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const value = yield* body;
          const [row] = yield* sql<{ readonly list_revision: number }>`
            UPDATE work_state SET list_revision = list_revision + 1 RETURNING list_revision
          `;
          return { value, revision: row!.list_revision };
        }),
      )
      .pipe(
        Effect.tap(({ revision }) => PubSub.publish(changed, { revision })),
        Effect.map(({ value }) => value),
        Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("write")(cause))),
        Effect.uninterruptible,
      );

  const taxonomy = Effect.gen(function* () {
    const kinds = yield* sql<{
      readonly key: string;
      readonly label: string;
      readonly plural_label: string;
      readonly parents_json: string;
      readonly top_level: number;
    }>`SELECT * FROM work_kinds ORDER BY position`;
    const states = yield* sql<{
      readonly kind: string;
      readonly key: string;
      readonly label: string;
      readonly starting: number;
      readonly final: number;
      readonly entry: string;
      readonly decision: string;
      readonly moves_json: string;
    }>`SELECT * FROM work_kind_states ORDER BY kind, position`;
    return kinds.map((kind) =>
      decodeKind({
        key: kind.key,
        label: kind.label,
        pluralLabel: kind.plural_label,
        parents: KindStatesMoves.read(kind.parents_json),
        topLevel: kind.top_level === 1,
        states: states
          .filter((state) => state.kind === kind.key)
          .map((state) => ({
            key: state.key,
            label: state.label,
            starting: state.starting === 1,
            final: state.final === 1,
            entry: state.entry,
            decision: state.decision,
            moves: KindStatesMoves.read(state.moves_json),
          })),
      }),
    ) satisfies Taxonomy;
  });

  const stateOf = (kinds: Taxonomy, kind: string, state: string) =>
    kinds.find((entry) => entry.key === kind)?.states.find((entry) => entry.key === state);

  const itemRow = (number: number) =>
    sql<ItemRow>`SELECT * FROM work_items WHERE number = ${number}`.pipe(
      Effect.map(([row]) => row),
    );

  const existingItem = Effect.fnUntraced(function* (number: number) {
    const row = yield* itemRow(number);
    if (row === undefined) return yield* new MoorageWorkNotFoundError({ number });
    return row;
  });

  const readItem = Effect.fnUntraced(function* (row: ItemRow) {
    const id = row.id;
    const aliases = yield* sql<{ readonly alias: string }>`
      SELECT alias FROM work_aliases WHERE item_id = ${id} ORDER BY rowid
    `;
    const decisions = yield* sql<{
      readonly sequence: number;
      readonly status: "accepted" | "rejected";
      readonly way: "owner_words" | "correction_rule";
      readonly words: string | null;
      readonly corrects_number: number | null;
      readonly corrects_line: number | null;
      readonly by_json: string;
      readonly at: number;
    }>`SELECT * FROM work_decisions WHERE item_id = ${id} ORDER BY sequence`;
    const landings = yield* sql<{
      readonly sequence: number;
      readonly line: number;
      readonly commit_sha: string;
      readonly revision: number;
      readonly task: number | null;
      readonly standing: "current" | "for_review";
      readonly by_json: string;
      readonly at: number;
    }>`SELECT * FROM work_landings WHERE item_id = ${id} ORDER BY sequence`;
    const notes = yield* sql<{
      readonly sequence: number;
      readonly text: string;
      readonly by_json: string;
      readonly at: number;
    }>`SELECT * FROM work_notes WHERE item_id = ${id} ORDER BY sequence`;
    const timeline = yield* sql<{
      readonly sequence: number;
      readonly from_state: MoorageWorkState | null;
      readonly to_state: MoorageWorkState;
      readonly revision: number;
      readonly by_json: string;
      readonly at: number;
      readonly why: string | null;
      readonly decision: number | null;
      readonly fact_json: string | null;
    }>`SELECT * FROM work_timeline WHERE item_id = ${id} ORDER BY sequence`;
    const gates = yield* sql<{
      readonly gate: "hold" | "trigger";
      readonly action: "set" | "change" | "clear" | "remove";
      readonly text: string | null;
      readonly question: number | null;
      readonly by_json: string;
      readonly at: number;
    }>`SELECT * FROM work_gate_history WHERE item_id = ${id} ORDER BY sequence`;
    const links = yield* sql<{
      readonly type: MoorageWorkItem["links"][number]["type"];
      readonly other: number;
      readonly reason: string | null;
      readonly by_json: string;
      readonly at: number;
    }>`SELECT * FROM work_links WHERE item_id = ${id} ORDER BY sequence`;
    const development = yield* sql<{
      readonly kind: MoorageWorkItem["development"][number]["kind"];
      readonly url: string;
      readonly state: MoorageWorkItem["development"][number]["state"];
      readonly title: string | null;
      readonly by_json: string;
      readonly at: number;
    }>`SELECT * FROM work_development WHERE item_id = ${id} ORDER BY sequence`;
    return {
      id,
      number: row.number,
      aliases: aliases.map(({ alias }) => alias),
      kind: row.kind,
      title: row.title,
      state: row.state,
      product: row.product,
      project: row.project,
      parent: row.parent,
      rank: row.rank,
      area: row.area,
      tags: StringsJson.read(row.tags_json),
      priority: row.priority,
      size: row.size,
      risk: row.risk,
      impact: row.impact,
      origin: row.origin,
      owner: row.owner_json === null ? null : OwnerJson.read(row.owner_json),
      collaborators: ActorsJson.read(row.collaborators_json),
      problem: { statement: row.problem_statement, expectedOutcome: row.expected_outcome },
      scope: { included: row.scope_included, excluded: row.scope_excluded },
      approach: row.approach,
      requirements: RequirementsJson.read(row.requirements_json),
      acceptance: AcceptanceJson.read(row.acceptance_json),
      nextRequirementId: row.next_requirement_id,
      nextAcceptanceId: row.next_acceptance_id,
      covers: NumbersJson.read(row.covers_json),
      touches: TouchesJson.read(row.touches_json),
      revision: row.revision,
      archived: row.archived === 1,
      createdBy: ActorJson.read(row.created_by_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      goal: row.goal,
      hold: row.hold_json === null ? null : HoldJson.read(row.hold_json),
      trigger: row.trigger_json === null ? null : TriggerJson.read(row.trigger_json),
      gateHistory: gates.map((gate) => ({
        gate: gate.gate,
        action: gate.action,
        text: gate.text,
        question: gate.question,
        by: ActorJson.read(gate.by_json),
        at: gate.at,
      })),
      decisions: decisions.map((decision) => ({
        sequence: decision.sequence,
        status: decision.status,
        way: decision.way,
        words: decision.words,
        correctsNumber: decision.corrects_number,
        correctsLine: decision.corrects_line,
        by: ActorJson.read(decision.by_json),
        at: decision.at,
      })),
      landings: landings.map((landing) => ({
        sequence: landing.sequence,
        line: landing.line,
        commit: landing.commit_sha,
        revision: landing.revision,
        task: landing.task,
        standing: landing.standing,
        by: ActorJson.read(landing.by_json),
        at: landing.at,
      })),
      notes: notes.map((note) => ({
        sequence: note.sequence,
        text: note.text,
        by: ActorJson.read(note.by_json),
        at: note.at,
      })),
      timeline: timeline.map((entry) => ({
        sequence: entry.sequence,
        from: entry.from_state,
        to: entry.to_state,
        revision: entry.revision,
        by: ActorJson.read(entry.by_json),
        at: entry.at,
        why: entry.why,
        decision: entry.decision,
        fact: entry.fact_json === null ? null : FactJson.read(entry.fact_json),
      })),
      links: links.map((link) => ({
        type: link.type,
        number: link.other,
        reason: link.reason,
        by: ActorJson.read(link.by_json),
        at: link.at,
      })),
      development: development.map((link) => ({
        kind: link.kind,
        url: link.url,
        state: link.state,
        title: link.title,
        by: ActorJson.read(link.by_json),
        at: link.at,
      })),
      reviewFlags: FlagsJson.read(row.review_flags_json),
      done: row.done_json === null ? null : DoneJson.read(row.done_json),
    } satisfies MoorageWorkItem;
  });

  const readNumber = Effect.fnUntraced(function* (number: number) {
    return yield* readItem(yield* existingItem(number));
  });

  const milestoneOf = Effect.fnUntraced(function* (row: MilestoneRow) {
    const members = yield* sql<{ readonly item_number: number }>`
      SELECT item_number FROM work_milestone_members WHERE milestone_id = ${row.id}
      ORDER BY position
    `;
    return {
      id: row.id,
      number: row.number,
      project: row.project,
      kind: row.kind,
      title: row.title,
      outcome: row.outcome,
      status: row.status,
      targetStart: row.target_start,
      targetEnd: row.target_end,
      series: row.series_json === null ? null : SeriesJson.read(row.series_json),
      members: members.map(({ item_number }) => item_number),
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    } satisfies MoorageWorkMilestone;
  });

  const goalOf = (row: GoalRow): MoorageWorkGoal => ({
    id: row.id,
    number: row.number,
    product: row.product,
    name: row.name,
    why: row.why,
    retired: row.retired === 1,
    measure: MeasureJson.read(row.measure_json),
    events: GoalEventsJson.read(row.events_json),
    version: row.version,
  });

  const nextNumber = sql<{ readonly highest: number | null }>`
    SELECT MAX(number) AS highest FROM work_numbers
  `.pipe(Effect.map(([row]) => Math.max(row?.highest ?? 0, 9999) + 1));

  const nextSequence = (table: string, itemId: string) =>
    sql<{ readonly highest: number | null }>`
      SELECT MAX(sequence) AS highest FROM ${sql(table)} WHERE item_id = ${itemId}
    `.pipe(Effect.map(([row]) => (row?.highest ?? 0) + 1));

  const touch = (id: string, now: number) =>
    sql`UPDATE work_items SET touched = touched + 1, updated_at = ${now} WHERE id = ${id}`;

  /** The Project and its Product as the Products part has them now. */
  const projectNamed = Effect.fnUntraced(function* (slug: string) {
    const { products: all } = yield* products.list.pipe(
      Effect.mapError((cause) => new MoorageWorkUnavailableError({ operation: "read", cause })),
    );
    for (const product of all) {
      if (product.projects.some((project) => project.slug === slug)) return product;
    }
    return yield* rejected("project-missing", slug);
  });

  const checkWords = Effect.fnUntraced(function* (
    product: { readonly slug: string; readonly areas: ReadonlyArray<string> },
    area: string | null | undefined,
    tags: ReadonlyArray<string> | undefined,
  ) {
    if (area !== undefined && area !== null && !product.areas.includes(area))
      return yield* rejected("area-not-in-list", area);
    if (tags === undefined || tags.length === 0) return;
    const known = yield* sql<{ readonly name: string }>`
      SELECT name FROM work_words WHERE product = ${product.slug} AND list = 'tag'
    `;
    const missing = tags.find((tag) => !known.some(({ name }) => name === tag));
    if (missing !== undefined) return yield* rejected("tag-not-in-vocabulary", missing);
  });

  /** The lists as the change leaves them, with ids for new entries; a removed id stays used. */
  const nextLines = Effect.fnUntraced(function* (
    current: Pick<
      MoorageWorkItem,
      "requirements" | "acceptance" | "nextRequirementId" | "nextAcceptanceId"
    >,
    input: Pick<MoorageWorkCreateInput, "requirements" | "acceptance">,
  ) {
    let nextRequirementId = current.nextRequirementId;
    let nextAcceptanceId = current.nextAcceptanceId;
    const requirements =
      input.requirements === undefined
        ? current.requirements
        : yield* Effect.forEach(input.requirements, (entry) => {
            if (entry.id === undefined)
              return Effect.succeed({ ...entry, id: nextRequirementId++ });
            return current.requirements.some(({ id }) => id === entry.id)
              ? Effect.succeed({ id: entry.id, text: entry.text, deferred: entry.deferred })
              : Effect.fail(rejected("line-missing", `requirement ${entry.id}`));
          });
    const acceptance =
      input.acceptance === undefined
        ? current.acceptance
        : yield* Effect.forEach(input.acceptance, (entry) => {
            if (entry.id === undefined) return Effect.succeed({ ...entry, id: nextAcceptanceId++ });
            return current.acceptance.some(({ id }) => id === entry.id)
              ? Effect.succeed({ id: entry.id, text: entry.text, covers: entry.covers })
              : Effect.fail(rejected("line-missing", entry.id));
          });
    for (const line of acceptance) {
      const missing = line.covers.find((id) => !requirements.some((entry) => entry.id === id));
      if (missing !== undefined) return yield* rejected("acceptance-cover-missing", missing);
    }
    return { requirements, acceptance, nextRequirementId, nextAcceptanceId };
  });

  /** The kinds decide what may sit under what, and nothing goes under a finished item. */
  const checkParent = Effect.fnUntraced(function* (
    kinds: Taxonomy,
    kindKey: string,
    parent: ItemRow | undefined,
  ) {
    const kind = kinds.find((entry) => entry.key === kindKey)!;
    if (parent === undefined ? !kind.topLevel : !kind.parents.includes(parent.kind))
      return yield* rejected("kind-parent", parent?.number);
    if (parent !== undefined && stateOf(kinds, parent.kind, parent.state)?.final)
      return yield* rejected("parent-final");
  });

  const checkCovers = Effect.fnUntraced(function* (
    parent: ItemRow | undefined,
    covers: ReadonlyArray<number> | undefined,
  ) {
    if (covers === undefined || covers.length === 0) return;
    const held = parent === undefined ? [] : RequirementsJson.read(parent.requirements_json);
    const missing = covers.find((id) => !held.some((entry) => entry.id === id));
    if (missing !== undefined) return yield* rejected("parent-requirement-missing", missing);
  });

  const insertTimeline = Effect.fnUntraced(function* (
    itemId: string,
    entry: Omit<MoorageWorkItem["timeline"][number], "sequence">,
  ) {
    yield* sql`
      INSERT INTO work_timeline ${sql.insert({
        item_id: itemId,
        sequence: yield* nextSequence("work_timeline", itemId),
        from_state: entry.from,
        to_state: entry.to,
        revision: entry.revision,
        by_json: ActorJson.write(entry.by),
        at: entry.at,
        why: entry.why,
        decision: entry.decision,
        fact_json: entry.fact === null ? null : FactJson.write(entry.fact),
      })}
    `;
  });

  /** Moves an item to a new state, as a new revision, and writes it into its timeline. */
  const move = Effect.fnUntraced(function* (
    row: ItemRow,
    to: MoorageWorkState,
    by: Actor,
    now: number,
    more: {
      readonly why?: string | null;
      readonly decision?: number | null;
      readonly fact?: MoorageWorkItem["timeline"][number]["fact"];
    } = {},
  ) {
    const revision = row.revision + 1;
    yield* sql`
      UPDATE work_items SET state = ${to}, revision = ${revision}, touched = touched + 1,
        updated_at = ${now}
      WHERE id = ${row.id}
    `;
    yield* insertTimeline(row.id, {
      from: row.state,
      to,
      revision,
      by,
      at: now,
      why: more.why ?? null,
      decision: more.decision ?? null,
      fact: more.fact ?? null,
    });
  });

  const isMerged = (commit: string) =>
    sql<{ readonly pull_request: string }>`
      SELECT pull_request FROM work_merged_commits WHERE commit_sha = ${commit}
    `.pipe(Effect.map(([row]) => row?.pull_request));

  /**
   * Moves a Story, Bug or Task to Merged once each of its lines has a landing that stands and whose
   * commit is merged, and each of its Tasks is merged or dropped; then looks at its parent.
   */
  const settle: (
    number: number,
    by: Actor,
    now: number,
  ) => Effect.Effect<ReadonlyArray<number>, SqlError.SqlError | MoorageWorkNotFoundError> =
    Effect.fnUntraced(function* (number: number, by: Actor, now: number) {
      const row = yield* existingItem(number);
      const waiting =
        row.kind === "task"
          ? row.state === "to_do"
          : (row.kind === "story" || row.kind === "bug") &&
            (row.state === "accepted" || row.state === "in_progress");
      if (!waiting) return [];
      const item = yield* readItem(row);
      const standing = standingLandings(item);
      if (item.acceptance.length === 0 || standing.length < item.acceptance.length) return [];
      const tasks = yield* sql<{ readonly state: MoorageWorkState }>`
      SELECT state FROM work_items WHERE parent = ${number} AND kind = 'task'
    `;
      if (tasks.some(({ state }) => state !== "landed" && state !== "dropped")) return [];
      const pullRequests = yield* Effect.forEach(standing, (landing) => isMerged(landing.commit));
      if (pullRequests.some((pullRequest) => pullRequest === undefined)) return [];
      yield* move(row, "landed", by, now, {
        fact: { kind: "pull_request", reference: pullRequests.at(-1)! },
      });
      const parentMoved =
        row.kind === "task" && row.parent !== null ? yield* settle(row.parent, by, now) : [];
      return [number, ...parentMoved];
    });

  const changeChecked = Effect.fnUntraced(function* (
    kinds: Taxonomy,
    row: ItemRow,
    expectedRevision: number | undefined,
  ) {
    if (expectedRevision !== undefined && row.revision !== expectedRevision)
      return yield* new MoorageWorkChangedError({ number: row.number });
    if (row.archived === 1 || stateOf(kinds, row.kind, row.state)?.final)
      return yield* rejected("final");
  });

  const moveAllowed = Effect.fnUntraced(function* (
    kinds: Taxonomy,
    row: ItemRow,
    to: MoorageWorkState,
  ) {
    if (!stateOf(kinds, row.kind, row.state)?.moves.includes(to))
      return yield* rejected("move-not-allowed", to);
  });

  const personOnly = (by: Actor) =>
    by.type === "person" ? Effect.void : Effect.fail(rejected("move-not-allowed", "a person"));

  const list: WorkStore["Service"]["list"] = sql
    .withTransaction(
      Effect.gen(function* () {
        const revision = yield* listRevision;
        const items = yield* sql<ItemRow>`SELECT * FROM work_items ORDER BY number`;
        const milestones = yield* Effect.forEach(
          yield* sql<MilestoneRow>`SELECT * FROM work_milestones ORDER BY number`,
          milestoneOf,
        );
        const goals = yield* sql<GoalRow>`SELECT * FROM work_goals ORDER BY number`;
        const words = yield* sql<MoorageWorkWord>`
          SELECT product, list, name, meaning FROM work_words ORDER BY product, list, rowid
        `;
        const threads = yield* sql<TieRow>`
          SELECT i.number, t.environment_id, t.thread_id, t.how, t.at
          FROM work_threads t JOIN work_items i ON i.id = t.item_id
          ORDER BY t.at, t.rowid
        `;
        return {
          items: items.map(summaryOf),
          milestones,
          goals: goals.map(goalOf),
          kinds: yield* taxonomy,
          words,
          threads: threads.map(tieOf),
          revision,
        } satisfies MoorageWorkList;
      }),
    )
    .pipe(Effect.mapError(unavailable("read")), Effect.withSpan("WorkStore.list"));

  const changes: WorkStore["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the read, so a change in between is not missed.
      const subscription = yield* PubSub.subscribe(changed);
      const revision = yield* listRevision;
      return Stream.concat(Stream.make({ revision }), Stream.fromSubscription(subscription));
    }).pipe(Effect.mapError(unavailable("read"))),
  );

  const get = Effect.fn("WorkStore.get")((number: number) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const item = yield* readNumber(number);
          const tasks = yield* Effect.forEach(
            yield* sql<ItemRow>`
              SELECT * FROM work_items WHERE parent = ${number} AND kind = 'task' ORDER BY number
            `,
            readItem,
          );
          return { item, tasks } satisfies MoorageWorkRead;
        }),
      )
      .pipe(
        Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("read")(cause))),
      ),
  );

  const create = Effect.fn("WorkStore.create")((input: MoorageWorkCreateInput, by: Actor) =>
    committing(
      Effect.gen(function* () {
        const title = input.title ?? "";
        if (title === "") return yield* rejected("title-empty");
        const product = yield* projectNamed(input.project);
        const kinds = yield* taxonomy;
        const kind = kinds.find((entry) => entry.key === input.kind)!;
        const parent = input.parent === undefined ? undefined : yield* existingItem(input.parent);
        yield* checkParent(kinds, input.kind, parent);
        yield* checkWords(product, input.area, input.tags);
        yield* checkCovers(parent, input.covers);
        const lines = yield* nextLines(
          { requirements: [], acceptance: [], nextRequirementId: 1, nextAcceptanceId: 1 },
          input,
        );
        const starting = kind.states.find((state) => state.starting)!.key;
        const number = yield* nextNumber;
        const id = yield* random.uuidV4();
        const now = yield* Clock.currentTimeMillis;
        yield* sql`INSERT INTO work_numbers ${sql.insert({ number, kind: "item" })}`;
        yield* sql`
          INSERT INTO work_items ${sql.insert({
            id,
            number,
            kind: input.kind,
            title,
            state: starting,
            product: product.slug,
            project: input.project,
            parent: parent?.number ?? null,
            rank: null,
            area: input.area ?? null,
            tags_json: StringsJson.write(input.tags ?? []),
            priority: input.priority ?? "p2",
            size: input.size ?? null,
            risk: input.risk ?? "unspecified",
            impact: input.impact ?? "",
            origin: input.origin ?? "",
            owner_json: null,
            collaborators_json: ActorsJson.write([]),
            problem_statement: input.problem?.statement ?? "",
            expected_outcome: input.problem?.expectedOutcome ?? "",
            scope_included: input.scope?.included ?? "",
            scope_excluded: input.scope?.excluded ?? "",
            approach: input.approach ?? "",
            requirements_json: RequirementsJson.write(lines.requirements),
            acceptance_json: AcceptanceJson.write(lines.acceptance),
            next_requirement_id: lines.nextRequirementId,
            next_acceptance_id: lines.nextAcceptanceId,
            covers_json: NumbersJson.write(input.covers ?? []),
            touches_json: TouchesJson.write(input.touches ?? []),
            revision: 1,
            touched: 1,
            archived: 0,
            created_by_json: ActorJson.write(by),
            created_at: now,
            updated_at: now,
            goal: null,
            hold_json: null,
            trigger_json: null,
            review_flags_json: FlagsJson.write([]),
            done_json: null,
          })}
        `;
        yield* insertTimeline(id, {
          from: null,
          to: starting,
          revision: 1,
          by,
          at: now,
          why: null,
          decision: null,
          fact: null,
        });
        return yield* readNumber(number);
      }),
    ),
  );

  const update = Effect.fn("WorkStore.update")((input: MoorageWorkUpdateInput, by: Actor) =>
    committing(
      Effect.gen(function* () {
        const kinds = yield* taxonomy;
        const row = yield* existingItem(input.number);
        yield* changeChecked(kinds, row, input.expectedRevision);
        const item = yield* readItem(row);
        if (input.title !== undefined && input.title === "") return yield* rejected("title-empty");
        const product = yield* projectNamed(row.project).pipe(
          Effect.catchTags({
            MoorageWorkRejectedError: () =>
              Effect.succeed({ slug: row.product, areas: [] as ReadonlyArray<string> }),
          }),
        );
        if (input.area !== undefined && input.area !== row.area)
          yield* checkWords(product, input.area, undefined);
        yield* checkWords(product, undefined, input.tags);
        const moved = input.parent !== undefined && input.parent !== row.parent;
        const parentNumber = moved ? (input.parent ?? null) : row.parent;
        const parent =
          parentNumber === null
            ? undefined
            : moved
              ? yield* existingItem(parentNumber)
              : yield* itemRow(parentNumber);
        if (moved) yield* checkParent(kinds, row.kind, parent);
        // What it covers are its parent's requirements, so a move drops them unless it names new ones.
        const covers = input.covers ?? (moved ? [] : item.covers);
        if (moved || covers.join() !== item.covers.join()) yield* checkCovers(parent, covers);
        const lines = yield* nextLines(item, input);
        const now = yield* Clock.currentTimeMillis;

        // A child that covers a reworded or removed requirement is flagged for review.
        const changedRequirements = item.requirements.flatMap(
          (before): ReadonlyArray<{ id: number; change: "removed" | "reworded" }> => {
            const after = lines.requirements.find(({ id }) => id === before.id);
            if (after === undefined) return [{ id: before.id, change: "removed" }];
            return after.text === before.text ? [] : [{ id: before.id, change: "reworded" }];
          },
        );
        if (changedRequirements.length > 0) {
          const children =
            yield* sql<ItemRow>`SELECT * FROM work_items WHERE parent = ${row.number}`;
          for (const child of children) {
            const covers = NumbersJson.read(child.covers_json);
            const flags = changedRequirements
              .filter(({ id }) => covers.includes(id))
              .map(({ id, change }) => ({ requirement: id, change, at: now }));
            if (flags.length === 0) continue;
            yield* sql`
              UPDATE work_items SET review_flags_json = ${FlagsJson.write([
                ...FlagsJson.read(child.review_flags_json),
                ...flags,
              ])}, touched = touched + 1
              WHERE id = ${child.id}
            `;
          }
        }

        // A landing met its line as it read then.
        const reworded = item.acceptance.filter((before) => {
          const after = lines.acceptance.find(({ id }) => id === before.id);
          return after !== undefined && after.text !== before.text;
        });
        for (const line of reworded)
          yield* sql`
            UPDATE work_landings SET standing = 'for_review'
            WHERE item_id = ${row.id} AND line = ${line.id}
          `;

        yield* sql`
          UPDATE work_items SET
            title = ${input.title ?? row.title},
            area = ${input.area === undefined ? row.area : input.area},
            tags_json = ${input.tags === undefined ? row.tags_json : StringsJson.write(input.tags)},
            priority = ${input.priority ?? row.priority},
            size = ${input.size === undefined ? row.size : input.size},
            risk = ${input.risk ?? row.risk},
            impact = ${input.impact ?? row.impact},
            origin = ${input.origin ?? row.origin},
            problem_statement = ${input.problem?.statement ?? row.problem_statement},
            expected_outcome = ${input.problem?.expectedOutcome ?? row.expected_outcome},
            scope_included = ${input.scope?.included ?? row.scope_included},
            scope_excluded = ${input.scope?.excluded ?? row.scope_excluded},
            approach = ${input.approach ?? row.approach},
            requirements_json = ${RequirementsJson.write(lines.requirements)},
            acceptance_json = ${AcceptanceJson.write(lines.acceptance)},
            next_requirement_id = ${lines.nextRequirementId},
            next_acceptance_id = ${lines.nextAcceptanceId},
            parent = ${parentNumber},
            covers_json = ${NumbersJson.write(covers)},
            review_flags_json = ${moved ? FlagsJson.write([]) : row.review_flags_json},
            touches_json = ${input.touches === undefined ? row.touches_json : TouchesJson.write(input.touches)},
            revision = revision + 1,
            touched = touched + 1,
            updated_at = ${now}
          WHERE id = ${row.id}
        `;
        // A change that leaves a merged line without its landing takes the item back.
        const after = yield* existingItem(row.number);
        if (
          after.state === "landed" &&
          standingLandings(yield* readItem(after)).length < lines.acceptance.length
        )
          yield* move(after, row.kind === "task" ? "to_do" : "in_progress", by, now, {
            why: "An acceptance line changed after its landing.",
          });
        return yield* readNumber(row.number);
      }),
    ),
  );

  const decide = Effect.fn("WorkStore.decide")((input: MoorageWorkDecideInput, by: Actor) =>
    committing(
      Effect.gen(function* () {
        yield* personOnly(by);
        const kinds = yield* taxonomy;
        const row = yield* existingItem(input.number);
        yield* changeChecked(kinds, row, input.expectedRevision);
        const to = input.decision === "accept" ? "accepted" : "rejected";
        yield* moveAllowed(kinds, row, to);
        const words = input.words ?? null;
        const way = input.way ?? "owner_words";
        // Work on it is the person's yes by itself.
        if (way === "work_on_it" && to !== "accepted")
          return yield* rejected("move-not-allowed", to);
        if (to === "accepted" && words === null && way === "owner_words")
          return yield* rejected("words-required");
        const now = yield* Clock.currentTimeMillis;
        const sequence = yield* nextSequence("work_decisions", row.id);
        yield* sql`
          INSERT INTO work_decisions ${sql.insert({
            item_id: row.id,
            sequence,
            status: to,
            way,
            words,
            corrects_number: null,
            corrects_line: null,
            by_json: ActorJson.write(by),
            at: now,
          })}
        `;
        if (to === "accepted" && row.owner_json === null)
          yield* sql`UPDATE work_items SET owner_json = ${ActorJson.write(by)} WHERE id = ${row.id}`;
        yield* move(row, to, by, now, { decision: sequence });
        return yield* readNumber(row.number);
      }),
    ),
  );

  const markDone = Effect.fn("WorkStore.markDone")((input: MoorageWorkMarkDoneInput, by: Actor) =>
    committing(
      Effect.gen(function* () {
        yield* personOnly(by);
        const kinds = yield* taxonomy;
        const row = yield* existingItem(input.number);
        yield* changeChecked(kinds, row, input.expectedRevision);
        yield* moveAllowed(kinds, row, "done");
        const now = yield* Clock.currentTimeMillis;
        const landings = standingLandings(yield* readItem(row)).map(({ line, sequence }) => ({
          line,
          sequence,
        }));
        yield* sql`
          UPDATE work_items SET done_json = ${DoneJson.write({ by, at: now, landings })}
          WHERE id = ${row.id}
        `;
        yield* move(row, "done", by, now);
        return yield* readNumber(row.number);
      }),
    ),
  );

  const addDevelopmentLink = Effect.fnUntraced(function* (
    itemId: string,
    link: Omit<MoorageWorkItem["development"][number], "by" | "at">,
    by: Actor,
    now: number,
  ) {
    const [known] = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM work_development WHERE item_id = ${itemId} AND url = ${link.url}
    `;
    if (known !== undefined) return false;
    yield* sql`
      INSERT INTO work_development ${sql.insert({
        item_id: itemId,
        sequence: yield* nextSequence("work_development", itemId),
        kind: link.kind,
        url: link.url,
        state: link.state,
        title: link.title,
        by_json: ActorJson.write(by),
        at: now,
      })}
    `;
    return true;
  });

  const recordLanding = Effect.fn("WorkStore.recordLanding")(
    (input: MoorageWorkRecordLandingInput, by: Actor) =>
      committing(
        Effect.gen(function* () {
          const kinds = yield* taxonomy;
          const row = yield* existingItem(input.number);
          yield* changeChecked(kinds, row, undefined);
          const takes =
            row.kind === "task"
              ? row.state === "to_do"
              : (row.kind === "story" || row.kind === "bug") &&
                (row.state === "accepted" || row.state === "in_progress");
          if (!takes) return yield* rejected("takes-no-landing");
          if (row.parent !== null) {
            const parent = yield* itemRow(row.parent);
            if (parent !== undefined && stateOf(kinds, parent.kind, parent.state)?.final)
              return yield* rejected("parent-final");
          }
          const item = yield* readItem(row);
          if (!item.acceptance.some(({ id }) => id === input.line))
            return yield* rejected("line-missing", input.line);
          if (input.task !== undefined) {
            const task = yield* itemRow(input.task);
            if (task?.parent !== row.number || task.kind !== "task")
              return yield* rejected("task-not-child", input.task);
          }
          const revision = Math.min(input.revision ?? row.revision, row.revision);
          const now = yield* Clock.currentTimeMillis;
          const newest = item.landings.findLast(({ line }) => line === input.line);
          const same =
            newest?.commit === input.commit &&
            newest.revision === revision &&
            newest.standing === "current";
          if (!same) {
            yield* sql`
              INSERT INTO work_landings ${sql.insert({
                item_id: row.id,
                sequence: yield* nextSequence("work_landings", row.id),
                line: input.line,
                commit_sha: input.commit,
                revision,
                task: input.task ?? null,
                standing: "current",
                by_json: ActorJson.write(by),
                at: now,
              })}
            `;
            yield* touch(row.id, now);
          }
          if (input.pullRequest !== undefined)
            yield* addDevelopmentLink(
              row.id,
              { kind: "pull_request", url: input.pullRequest, state: "open", title: null },
              by,
              now,
            );
          yield* settle(row.number, by, now);
          return yield* readNumber(row.number);
        }),
      ),
  );

  const linkPullRequest = Effect.fn("WorkStore.linkPullRequest")(
    (
      input: { readonly number: number; readonly url: string; readonly title?: string | undefined },
      by: Actor,
    ) =>
      committing(
        Effect.gen(function* () {
          const row = yield* existingItem(input.number);
          const now = yield* Clock.currentTimeMillis;
          const added = yield* addDevelopmentLink(
            row.id,
            { kind: "pull_request", url: input.url, state: "open", title: input.title ?? null },
            by,
            now,
          );
          if (added) yield* touch(row.id, now);
          return yield* readNumber(row.number);
        }),
      ),
  );

  const recordMerged = Effect.fn("WorkStore.recordMerged")(
    (input: MoorageWorkRecordMergedInput, by: Actor) =>
      committing(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          for (const commit of new Set(input.commits))
            yield* sql`
              INSERT INTO work_merged_commits ${sql.insert({
                commit_sha: commit,
                pull_request: input.pullRequest,
                by_json: ActorJson.write(by),
                at: now,
              })}
              ON CONFLICT (commit_sha) DO NOTHING
            `;
          yield* sql`
            UPDATE work_development SET state = 'merged'
            WHERE url = ${input.pullRequest} AND kind = 'pull_request'
          `;
          const touched = yield* sql<{ readonly number: number }>`
            SELECT DISTINCT i.number FROM work_items i
            JOIN work_landings l ON l.item_id = i.id
            WHERE l.commit_sha IN ${sql.in([...new Set(input.commits)])}
            ORDER BY i.number
          `;
          const moved: Array<number> = [];
          for (const { number } of touched) moved.push(...(yield* settle(number, by, now)));
          return { moved: [...new Set(moved)] };
        }),
      ),
  );

  const addNote = Effect.fn("WorkStore.addNote")((input: MoorageWorkAddNoteInput, by: Actor) =>
    committing(
      Effect.gen(function* () {
        const row = yield* existingItem(input.number);
        const now = yield* Clock.currentTimeMillis;
        const note = {
          sequence: yield* nextSequence("work_notes", row.id),
          text: input.text,
          by,
          at: now,
        };
        yield* sql`
          INSERT INTO work_notes ${sql.insert({
            item_id: row.id,
            sequence: note.sequence,
            text: note.text,
            by_json: ActorJson.write(by),
            at: now,
          })}
        `;
        yield* touch(row.id, now);
        return note satisfies MoorageWorkNote;
      }),
    ),
  );

  const milestoneRow = (number: number) =>
    sql<MilestoneRow>`SELECT * FROM work_milestones WHERE number = ${number}`.pipe(
      Effect.map(([row]) => row),
    );

  const setMilestone = Effect.fn("WorkStore.setMilestone")((input: MoorageWorkSetMilestoneInput) =>
    committing(
      Effect.gen(function* () {
        const row = yield* existingItem(input.number);
        const now = yield* Clock.currentTimeMillis;
        const target = input.milestone === null ? undefined : yield* milestoneRow(input.milestone);
        if (input.milestone !== null && target === undefined)
          return yield* new MoorageWorkNotFoundError({ number: input.milestone });
        if (target !== undefined) {
          if (target.status === "closed") return yield* rejected("milestone-closed");
          if (target.project !== row.project) return yield* rejected("milestone-other-project");
        }
        const [before] = yield* sql<{ readonly milestone_id: string }>`
          SELECT milestone_id FROM work_milestone_members WHERE item_number = ${row.number}
        `;
        if (before?.milestone_id === target?.id)
          return target === undefined ? null : yield* milestoneOf(target);
        yield* sql`DELETE FROM work_milestone_members WHERE item_number = ${row.number}`;
        const changedIds = [before?.milestone_id, target?.id].filter(
          (id): id is string => id !== undefined,
        );
        if (target !== undefined) {
          const [last] = yield* sql<{ readonly highest: number | null }>`
            SELECT MAX(position) AS highest FROM work_milestone_members
            WHERE milestone_id = ${target.id}
          `;
          yield* sql`
            INSERT INTO work_milestone_members ${sql.insert({
              item_number: row.number,
              milestone_id: target.id,
              position: (last?.highest ?? 0) + 1,
            })}
          `;
        }
        yield* sql`
          UPDATE work_milestones SET version = version + 1, updated_at = ${now}
          WHERE id IN ${sql.in(changedIds)}
        `;
        yield* touch(row.id, now);
        return target === undefined
          ? null
          : yield* milestoneOf((yield* milestoneRow(target.number))!);
      }),
    ),
  );

  const saveMilestone = Effect.fn("WorkStore.saveMilestone")(
    (input: MoorageWorkSaveMilestoneInput) =>
      committing(
        Effect.gen(function* () {
          if (input.title === "") return yield* rejected("title-empty");
          yield* projectNamed(input.project);
          const now = yield* Clock.currentTimeMillis;
          if (input.number === undefined) {
            const number = yield* nextNumber;
            const id = yield* random.uuidV4();
            yield* sql`INSERT INTO work_numbers ${sql.insert({ number, kind: "milestone" })}`;
            yield* sql`
              INSERT INTO work_milestones ${sql.insert({
                id,
                number,
                project: input.project,
                kind: input.kind ?? "iteration",
                title: input.title,
                outcome: input.outcome ?? "",
                status: input.status ?? "planned",
                target_start: null,
                target_end: null,
                series_json: null,
                version: 1,
                created_at: now,
                updated_at: now,
              })}
            `;
            return yield* milestoneOf((yield* milestoneRow(number))!);
          }
          const row = yield* milestoneRow(input.number);
          if (row === undefined)
            return yield* new MoorageWorkNotFoundError({ number: input.number });
          if (input.expectedVersion !== undefined && row.version !== input.expectedVersion)
            return yield* new MoorageWorkChangedError({ number: input.number });
          yield* sql`
            UPDATE work_milestones SET
              kind = ${input.kind ?? row.kind},
              title = ${input.title},
              outcome = ${input.outcome ?? row.outcome},
              status = ${input.status ?? row.status},
              version = version + 1,
              updated_at = ${now}
            WHERE id = ${row.id}
          `;
          return yield* milestoneOf((yield* milestoneRow(input.number))!);
        }),
      ),
  );

  /** Frees the number `id` had, and refuses one another record holds. */
  const claimNumber = Effect.fnUntraced(function* (
    number: number,
    kind: "item" | "milestone" | "goal",
  ) {
    const [held] = yield* sql<{ readonly kind: string }>`
      SELECT kind FROM work_numbers WHERE number = ${number}
    `;
    if (held !== undefined) return yield* rejected("number-taken", number);
    yield* sql`INSERT INTO work_numbers ${sql.insert({ number, kind })}`;
  });

  const removeItemRow = Effect.fnUntraced(function* (id: string) {
    const [row] = yield* sql<{ readonly number: number }>`
      SELECT number FROM work_items WHERE id = ${id}
    `;
    if (row === undefined) return;
    yield* sql`DELETE FROM work_items WHERE id = ${id}`;
    yield* sql`DELETE FROM work_numbers WHERE number = ${row.number}`;
  });

  const putItem = Effect.fnUntraced(function* (item: MoorageWorkItem) {
    yield* removeItemRow(item.id);
    yield* claimNumber(item.number, "item");
    yield* sql`
      INSERT INTO work_items ${sql.insert({
        id: item.id,
        number: item.number,
        kind: item.kind,
        title: item.title,
        state: item.state,
        product: item.product,
        project: item.project,
        parent: item.parent,
        rank: item.rank,
        area: item.area,
        tags_json: StringsJson.write(item.tags),
        priority: item.priority,
        size: item.size,
        risk: item.risk,
        impact: item.impact,
        origin: item.origin,
        owner_json: item.owner === null ? null : ActorJson.write(item.owner),
        collaborators_json: ActorsJson.write(item.collaborators),
        problem_statement: item.problem.statement,
        expected_outcome: item.problem.expectedOutcome,
        scope_included: item.scope.included,
        scope_excluded: item.scope.excluded,
        approach: item.approach,
        requirements_json: RequirementsJson.write(item.requirements),
        acceptance_json: AcceptanceJson.write(item.acceptance),
        next_requirement_id: item.nextRequirementId,
        next_acceptance_id: item.nextAcceptanceId,
        covers_json: NumbersJson.write(item.covers),
        touches_json: TouchesJson.write(item.touches),
        revision: item.revision,
        touched: item.revision,
        archived: item.archived ? 1 : 0,
        created_by_json: ActorJson.write(item.createdBy),
        created_at: item.createdAt,
        updated_at: item.updatedAt,
        goal: item.goal,
        hold_json: item.hold === null ? null : HoldJson.write(item.hold),
        trigger_json: item.trigger === null ? null : TriggerJson.write(item.trigger),
        review_flags_json: FlagsJson.write(item.reviewFlags),
        done_json: item.done === null ? null : DoneJson.write(item.done),
      })}
    `;
    const id = item.id;
    for (const alias of item.aliases) {
      const [other] = yield* sql<{ readonly item_id: string }>`
        SELECT item_id FROM work_aliases WHERE alias = ${alias}
      `;
      if (other !== undefined) return yield* rejected("number-taken", alias);
      yield* sql`INSERT INTO work_aliases ${sql.insert({ alias, item_id: id })}`;
    }
    for (const decision of item.decisions)
      yield* sql`
        INSERT INTO work_decisions ${sql.insert({
          item_id: id,
          sequence: decision.sequence,
          status: decision.status,
          way: decision.way,
          words: decision.words,
          corrects_number: decision.correctsNumber,
          corrects_line: decision.correctsLine,
          by_json: ActorJson.write(decision.by),
          at: decision.at,
        })}
      `;
    for (const landing of item.landings)
      yield* sql`
        INSERT INTO work_landings ${sql.insert({
          item_id: id,
          sequence: landing.sequence,
          line: landing.line,
          commit_sha: landing.commit,
          revision: landing.revision,
          task: landing.task,
          standing: landing.standing,
          by_json: ActorJson.write(landing.by),
          at: landing.at,
        })}
      `;
    for (const note of item.notes)
      yield* sql`
        INSERT INTO work_notes ${sql.insert({
          item_id: id,
          sequence: note.sequence,
          text: note.text,
          by_json: ActorJson.write(note.by),
          at: note.at,
        })}
      `;
    for (const entry of item.timeline)
      yield* sql`
        INSERT INTO work_timeline ${sql.insert({
          item_id: id,
          sequence: entry.sequence,
          from_state: entry.from,
          to_state: entry.to,
          revision: entry.revision,
          by_json: ActorJson.write(entry.by),
          at: entry.at,
          why: entry.why,
          decision: entry.decision,
          fact_json: entry.fact === null ? null : FactJson.write(entry.fact),
        })}
      `;
    for (const [index, gate] of item.gateHistory.entries())
      yield* sql`
        INSERT INTO work_gate_history ${sql.insert({
          item_id: id,
          sequence: index + 1,
          gate: gate.gate,
          action: gate.action,
          text: gate.text,
          question: gate.question,
          by_json: ActorJson.write(gate.by),
          at: gate.at,
        })}
      `;
    for (const [index, link] of item.links.entries())
      yield* sql`
        INSERT INTO work_links ${sql.insert({
          item_id: id,
          sequence: index + 1,
          type: link.type,
          other: link.number,
          reason: link.reason,
          by_json: ActorJson.write(link.by),
          at: link.at,
        })}
      `;
    for (const [index, link] of item.development.entries())
      yield* sql`
        INSERT INTO work_development ${sql.insert({
          item_id: id,
          sequence: index + 1,
          kind: link.kind,
          url: link.url,
          state: link.state,
          title: link.title,
          by_json: ActorJson.write(link.by),
          at: link.at,
        })}
      `;
  });

  const putMilestone = Effect.fnUntraced(function* (milestone: MoorageWorkMilestone) {
    const [before] = yield* sql<{ readonly number: number }>`
      SELECT number FROM work_milestones WHERE id = ${milestone.id}
    `;
    if (before !== undefined) {
      yield* sql`DELETE FROM work_milestones WHERE id = ${milestone.id}`;
      yield* sql`DELETE FROM work_numbers WHERE number = ${before.number}`;
    }
    yield* claimNumber(milestone.number, "milestone");
    yield* sql`
      INSERT INTO work_milestones ${sql.insert({
        id: milestone.id,
        number: milestone.number,
        project: milestone.project,
        kind: milestone.kind,
        title: milestone.title,
        outcome: milestone.outcome,
        status: milestone.status,
        target_start: milestone.targetStart,
        target_end: milestone.targetEnd,
        series_json: milestone.series === null ? null : SeriesJson.write(milestone.series),
        version: milestone.version,
        created_at: milestone.createdAt,
        updated_at: milestone.updatedAt,
      })}
    `;
    for (const [position, number] of milestone.members.entries()) {
      yield* sql`DELETE FROM work_milestone_members WHERE item_number = ${number}`;
      yield* sql`
        INSERT INTO work_milestone_members ${sql.insert({
          item_number: number,
          milestone_id: milestone.id,
          position: position + 1,
        })}
      `;
    }
  });

  const putGoal = Effect.fnUntraced(function* (goal: MoorageWorkGoal) {
    const [before] = yield* sql<{ readonly number: number }>`
      SELECT number FROM work_goals WHERE id = ${goal.id}
    `;
    if (before !== undefined) {
      yield* sql`DELETE FROM work_goals WHERE id = ${goal.id}`;
      yield* sql`DELETE FROM work_numbers WHERE number = ${before.number}`;
    }
    yield* claimNumber(goal.number, "goal");
    yield* sql`
      INSERT INTO work_goals ${sql.insert({
        id: goal.id,
        number: goal.number,
        product: goal.product,
        name: goal.name,
        why: goal.why,
        retired: goal.retired ? 1 : 0,
        measure_json: MeasureJson.write(goal.measure),
        events_json: GoalEventsJson.write(goal.events),
        version: goal.version,
      })}
    `;
  });

  const put = Effect.fn("WorkStore.put")((input: MoorageWorkPutInput, by: Actor) =>
    committing(
      Effect.gen(function* () {
        yield* personOnly(by);
        for (const word of input.words ?? [])
          yield* sql`
            INSERT INTO work_words ${sql.insert(word)}
            ON CONFLICT (product, list, name) DO UPDATE SET meaning = excluded.meaning
          `;
        for (const item of input.items ?? []) yield* putItem(item);
        for (const milestone of input.milestones ?? []) yield* putMilestone(milestone);
        for (const goal of input.goals ?? []) yield* putGoal(goal);
      }),
    ),
  );

  const remove = Effect.fn("WorkStore.remove")((input: MoorageWorkRemoveInput, by: Actor) =>
    committing(
      Effect.gen(function* () {
        yield* personOnly(by);
        if (input.numbers.length === 0) return;
        const numbers = sql.in([...input.numbers]);
        yield* sql`
          DELETE FROM work_threads
          WHERE item_id IN (SELECT id FROM work_items WHERE number IN ${numbers})
        `;
        yield* sql`DELETE FROM work_milestone_members WHERE item_number IN ${numbers}`;
        yield* sql`DELETE FROM work_items WHERE number IN ${numbers}`;
        yield* sql`DELETE FROM work_milestones WHERE number IN ${numbers}`;
        yield* sql`DELETE FROM work_goals WHERE number IN ${numbers}`;
        yield* sql`DELETE FROM work_numbers WHERE number IN ${numbers}`;
      }),
    ),
  );

  const tieRow = (itemId: string, environmentId: string, threadId: string) =>
    sql<{ readonly how: MoorageWorkThreadTie["how"]; readonly at: number }>`
      SELECT how, at FROM work_threads
      WHERE item_id = ${itemId} AND environment_id = ${environmentId} AND thread_id = ${threadId}
    `.pipe(Effect.map(([row]) => row));

  const tie = Effect.fn("WorkStore.tie")((input: MoorageWorkTieInput, by: Actor) =>
    committing(
      Effect.gen(function* () {
        const row = yield* existingItem(input.number);
        const { environmentId, threadId } = input;
        const known = yield* tieRow(row.id, environmentId, threadId);
        if (known !== undefined) return { number: row.number, environmentId, threadId, ...known };
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO work_threads ${sql.insert({
            item_id: row.id,
            environment_id: input.environmentId,
            thread_id: input.threadId,
            how: input.how,
            by_json: ActorJson.write(by),
            at: now,
          })}
        `;
        yield* touch(row.id, now);
        return { number: row.number, environmentId, threadId, how: input.how, at: now };
      }),
    ),
  );

  const untie = Effect.fn("WorkStore.untie")((input: MoorageWorkUntieInput) =>
    committing(
      Effect.gen(function* () {
        const row = yield* existingItem(input.number);
        if ((yield* tieRow(row.id, input.environmentId, input.threadId)) === undefined) return;
        yield* sql`
          DELETE FROM work_threads
          WHERE item_id = ${row.id} AND environment_id = ${input.environmentId}
            AND thread_id = ${input.threadId}
        `;
        yield* touch(row.id, yield* Clock.currentTimeMillis);
      }),
    ),
  );

  return WorkStore.of({
    list,
    changes,
    get,
    create,
    update,
    decide,
    markDone,
    recordLanding,
    recordMerged,
    addNote,
    linkPullRequest,
    setMilestone,
    saveMilestone,
    put,
    remove,
    tie,
    untie,
  });
});

export const layer = Layer.effect(WorkStore, make);
