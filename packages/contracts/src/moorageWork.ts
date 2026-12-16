import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { MoorageProductSlug } from "./moorageProducts.ts";

export const MOORAGE_WORK_WS_METHODS = {
  moorageWorkList: "moorage.work.list",
  moorageWorkSubscribe: "moorage.work.subscribe",
  moorageWorkGet: "moorage.work.get",
  moorageWorkCreate: "moorage.work.create",
  moorageWorkUpdate: "moorage.work.update",
  moorageWorkDecide: "moorage.work.decide",
  moorageWorkMarkDone: "moorage.work.markDone",
  moorageWorkRecordLanding: "moorage.work.recordLanding",
  moorageWorkRecordMerged: "moorage.work.recordMerged",
  moorageWorkAddNote: "moorage.work.addNote",
  moorageWorkSetMilestone: "moorage.work.setMilestone",
  moorageWorkSaveMilestone: "moorage.work.saveMilestone",
  moorageWorkPut: "moorage.work.put",
  moorageWorkRemove: "moorage.work.remove",
  moorageWorkTie: "moorage.work.tie",
  moorageWorkUntie: "moorage.work.untie",
} as const;

/**
 * One sequence for Work Items, Milestones and Goals together, as an Organization's in Moorage: a
 * new one takes the number after the highest, and at least 10000; a copied one keeps its own.
 */
export const MoorageWorkNumber = PositiveInt;
/** Unix time in milliseconds. */
const Time = NonNegativeInt;
const Text = Schema.String.check(Schema.isMaxLength(65_536));
const Line = TrimmedNonEmptyString.check(Schema.isMaxLength(8192));
const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const Title = TrimmedString.check(Schema.isMaxLength(256));
const Words = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
const Url = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));
const Commit = Schema.String.check(Schema.isPattern(/^([0-9a-f]{40}|[0-9a-f]{64})$/));

export const MoorageWorkKind = Schema.Literals(["epic", "feature", "story", "bug", "task"]);
export type MoorageWorkKind = typeof MoorageWorkKind.Type;

export const MoorageWorkState = Schema.Literals([
  "proposed",
  "accepted",
  "in_progress",
  "landed",
  "on_dev",
  "released",
  "done",
  "rejected",
  "to_do",
  "dropped",
]);
export type MoorageWorkState = typeof MoorageWorkState.Type;

export const MoorageWorkPriority = Schema.Literals(["p0", "p1", "p2", "p3"]);
export const MoorageWorkSize = Schema.Literals(["s", "m", "l", "xl"]);
export const MoorageWorkRisk = Schema.Literals(["unspecified", "low", "medium", "high"]);

/**
 * Who did something. `name` null is this server's own person; a copied record keeps the name, and
 * the id and client it had where it was recorded. An agent here also keeps the thread it ran in.
 */
export const MoorageWorkActor = Schema.Struct({
  type: Schema.Literals(["person", "agent"]),
  name: Schema.NullOr(Name),
  id: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  client: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  thread: Schema.optionalKey(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
});
export type MoorageWorkActor = typeof MoorageWorkActor.Type;

export const MoorageWorkRequirement = Schema.Struct({
  id: PositiveInt,
  text: Line,
  deferred: Schema.Boolean,
});
export type MoorageWorkRequirement = typeof MoorageWorkRequirement.Type;

export const MoorageWorkAcceptanceLine = Schema.Struct({
  id: PositiveInt,
  text: Line,
  /** The item's own requirements it checks. */
  covers: Schema.Array(PositiveInt),
});
export type MoorageWorkAcceptanceLine = typeof MoorageWorkAcceptanceLine.Type;

export const MoorageWorkTouch = Schema.Struct({
  kind: Schema.Literals(["area", "layer", "contract", "decision", "path"]),
  value: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});

export const MoorageWorkDecision = Schema.Struct({
  sequence: PositiveInt,
  status: Schema.Literals(["accepted", "rejected"]),
  /**
   * The owner's words, the owner's correction rule for a fix of an accepted item, or the owner's
   * Work on it, which accepts a Proposed Story or Bug as it opens a thread for it.
   */
  way: Schema.Literals(["owner_words", "correction_rule", "work_on_it"]),
  words: Schema.NullOr(Text),
  correctsNumber: Schema.NullOr(MoorageWorkNumber),
  correctsLine: Schema.NullOr(PositiveInt),
  by: MoorageWorkActor,
  at: Time,
});
export type MoorageWorkDecision = typeof MoorageWorkDecision.Type;

/** The proof behind one acceptance line. The newest of a line is its landing. */
export const MoorageWorkLanding = Schema.Struct({
  sequence: PositiveInt,
  line: PositiveInt,
  commit: Commit,
  /** The item's revision it met. */
  revision: PositiveInt,
  /** The Task it came from, by number. */
  task: Schema.NullOr(MoorageWorkNumber),
  /** `for_review` once its line was reworded after it. */
  standing: Schema.Literals(["current", "for_review"]),
  by: MoorageWorkActor,
  at: Time,
});
export type MoorageWorkLanding = typeof MoorageWorkLanding.Type;

export const MoorageWorkNote = Schema.Struct({
  sequence: PositiveInt,
  text: Text,
  by: MoorageWorkActor,
  at: Time,
});
export type MoorageWorkNote = typeof MoorageWorkNote.Type;

/** What moved an item that no person moved: a merged pull request, a dev or a release. */
export const MoorageWorkFact = Schema.Struct({
  kind: Schema.Literals(["pull_request", "commit", "dev", "release"]),
  reference: Url,
});

export const MoorageWorkStateChange = Schema.Struct({
  sequence: PositiveInt,
  /** Null where the item was made. */
  from: Schema.NullOr(MoorageWorkState),
  to: MoorageWorkState,
  revision: PositiveInt,
  by: MoorageWorkActor,
  at: Time,
  why: Schema.NullOr(Text),
  /** The decision it carried out, by its sequence. */
  decision: Schema.NullOr(PositiveInt),
  fact: Schema.NullOr(MoorageWorkFact),
});
export type MoorageWorkStateChange = typeof MoorageWorkStateChange.Type;

/** What the other item is to this one, by Azure DevOps's link types. */
export const MoorageWorkLinkType = Schema.Literals([
  "related",
  "predecessor",
  "successor",
  "duplicate",
  "duplicate_of",
  "tested_by",
  "tests",
  "affects",
  "affected_by",
]);

export const MoorageWorkItemLink = Schema.Struct({
  type: MoorageWorkLinkType,
  number: MoorageWorkNumber,
  reason: Schema.NullOr(Text),
  by: MoorageWorkActor,
  at: Time,
});

export const MoorageWorkDevelopmentLink = Schema.Struct({
  kind: Schema.Literals(["pull_request", "commit", "branch", "comment"]),
  url: Url,
  /** A pull request's, as last recorded. */
  state: Schema.NullOr(Schema.Literals(["open", "merged", "closed"])),
  title: Schema.NullOr(Text),
  by: MoorageWorkActor,
  at: Time,
});
export type MoorageWorkDevelopmentLink = typeof MoorageWorkDevelopmentLink.Type;

export const MoorageWorkHold = Schema.Struct({
  kind: Schema.Literals(["owner", "question"]),
  words: Schema.NullOr(Text),
  question: Schema.NullOr(MoorageWorkNumber),
  reason: Text,
  exemptions: Schema.Array(Schema.Struct({ number: MoorageWorkNumber, words: Text })),
  by: MoorageWorkActor,
  at: Time,
});

export const MoorageWorkTrigger = Schema.Struct({
  condition: Text,
  by: MoorageWorkActor,
  at: Time,
});

export const MoorageWorkGateEvent = Schema.Struct({
  gate: Schema.Literals(["hold", "trigger"]),
  action: Schema.Literals(["set", "change", "clear", "remove"]),
  /** What it was set to, or what met it. */
  text: Schema.NullOr(Text),
  question: Schema.NullOr(MoorageWorkNumber),
  by: MoorageWorkActor,
  at: Time,
});

export const MoorageWorkDone = Schema.Struct({
  by: MoorageWorkActor,
  at: Time,
  /** The landing of each line the person was shown. */
  landings: Schema.Array(Schema.Struct({ line: PositiveInt, sequence: PositiveInt })),
});

/** A requirement of the parent this item covers was reworded or removed since. */
export const MoorageWorkReviewFlag = Schema.Struct({
  requirement: PositiveInt,
  change: Schema.Literals(["reworded", "removed"]),
  at: Time,
});

/** Everything kept about one Work Item, as `get` answers it and `put` takes it. */
export const MoorageWorkItem = Schema.Struct({
  /** Stays the same for good; a copied item keeps Moorage's. */
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  number: MoorageWorkNumber,
  /** Old tracker numbers or ids it kept. */
  aliases: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  kind: MoorageWorkKind,
  title: Title,
  state: MoorageWorkState,
  product: MoorageProductSlug,
  project: MoorageProductSlug,
  parent: Schema.NullOr(MoorageWorkNumber),
  rank: Schema.NullOr(Schema.Finite),
  area: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
  priority: MoorageWorkPriority,
  size: Schema.NullOr(MoorageWorkSize),
  risk: MoorageWorkRisk,
  impact: Text,
  /** Where it was found or who asked, in their words. */
  origin: Text,
  owner: Schema.NullOr(MoorageWorkActor),
  collaborators: Schema.Array(MoorageWorkActor),
  problem: Schema.Struct({ statement: Text, expectedOutcome: Text }),
  scope: Schema.Struct({ included: Text, excluded: Text }),
  approach: Text,
  requirements: Schema.Array(MoorageWorkRequirement),
  acceptance: Schema.Array(MoorageWorkAcceptanceLine),
  /** A removed id is never given again. */
  nextRequirementId: PositiveInt,
  nextAcceptanceId: PositiveInt,
  /** The parent's requirements it covers. */
  covers: Schema.Array(PositiveInt),
  touches: Schema.Array(MoorageWorkTouch),
  /** Send it back with a change, so a change made meanwhile is not overwritten. */
  revision: PositiveInt,
  archived: Schema.Boolean,
  createdBy: MoorageWorkActor,
  createdAt: Time,
  updatedAt: Time,
  /** A Goal of its Product it serves, by number. */
  goal: Schema.NullOr(MoorageWorkNumber),
  hold: Schema.NullOr(MoorageWorkHold),
  trigger: Schema.NullOr(MoorageWorkTrigger),
  gateHistory: Schema.Array(MoorageWorkGateEvent),
  decisions: Schema.Array(MoorageWorkDecision),
  /** Every landing, oldest first. */
  landings: Schema.Array(MoorageWorkLanding),
  notes: Schema.Array(MoorageWorkNote),
  timeline: Schema.Array(MoorageWorkStateChange),
  links: Schema.Array(MoorageWorkItemLink),
  development: Schema.Array(MoorageWorkDevelopmentLink),
  reviewFlags: Schema.Array(MoorageWorkReviewFlag),
  done: Schema.NullOr(MoorageWorkDone),
});
export type MoorageWorkItem = typeof MoorageWorkItem.Type;

/** What a list shows of an item. `get` reads the rest. */
export const MoorageWorkSummary = Schema.Struct({
  number: MoorageWorkNumber,
  kind: MoorageWorkKind,
  title: Schema.String,
  state: MoorageWorkState,
  product: MoorageProductSlug,
  project: MoorageProductSlug,
  parent: Schema.NullOr(MoorageWorkNumber),
  covers: Schema.Array(PositiveInt),
  rank: Schema.NullOr(Schema.Finite),
  area: Schema.NullOr(Schema.String),
  priority: MoorageWorkPriority,
  size: Schema.NullOr(MoorageWorkSize),
  goal: Schema.NullOr(MoorageWorkNumber),
  archived: Schema.Boolean,
  held: Schema.Boolean,
  later: Schema.Boolean,
  revision: PositiveInt,
  /** Counts every change to it, notes and landings too: a read of the whole item older than it is old. */
  touched: PositiveInt,
  createdAt: Time,
  updatedAt: Time,
});
export type MoorageWorkSummary = typeof MoorageWorkSummary.Type;

export const MoorageWorkMilestone = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  number: MoorageWorkNumber,
  project: MoorageProductSlug,
  kind: Schema.Literals(["iteration", "release_contribution", "checkpoint"]),
  title: Title,
  outcome: Text,
  status: Schema.Literals(["planned", "active", "closed"]),
  targetStart: Schema.NullOr(Schema.String),
  targetEnd: Schema.NullOr(Schema.String),
  series: Schema.NullOr(
    Schema.Struct({ name: Name, position: PositiveInt, startsAfterPrevious: Schema.Boolean }),
  ),
  /** In their order. An item is in one Milestone at most. */
  members: Schema.Array(MoorageWorkNumber),
  version: PositiveInt,
  createdAt: Time,
  updatedAt: Time,
});
export type MoorageWorkMilestone = typeof MoorageWorkMilestone.Type;

const GoalActorWords = {
  by: MoorageWorkActor,
  at: Time,
  words: Schema.NullOr(Text),
};

/** How a Goal is measured: by a number, by a person's checks, or not yet. */
export const MoorageWorkGoalMeasure = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("number"),
    target: Schema.Finite,
    good: Schema.Literals(["under", "over"]),
    unit: Schema.String,
    source: Text,
    /** Oldest first. */
    readings: Schema.Array(Schema.Struct({ at: Time, value: Schema.Finite })),
  }),
  Schema.Struct({
    kind: Schema.Literal("by-hand"),
    /** Newest first. */
    checks: Schema.Array(Schema.Struct({ ...GoalActorWords, good: Schema.Boolean })),
  }),
  Schema.Struct({ kind: Schema.Literal("missing"), needs: Text }),
]);

export const MoorageWorkGoal = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  number: MoorageWorkNumber,
  product: MoorageProductSlug,
  name: Title,
  why: Text,
  retired: Schema.Boolean,
  measure: MoorageWorkGoalMeasure,
  events: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["set", "target", "note", "retired", "brought-back"]),
      ...GoalActorWords,
      thread: Schema.NullOr(Text),
      target: Schema.NullOr(Schema.Struct({ was: Schema.String, now: Schema.String })),
    }),
  ),
  version: PositiveInt,
});
export type MoorageWorkGoal = typeof MoorageWorkGoal.Type;

/** A kind's state as the taxonomy gives it: how it is entered, and where it may move. */
export const MoorageWorkTaxonomyState = Schema.Struct({
  key: MoorageWorkState,
  label: Schema.String,
  starting: Schema.Boolean,
  final: Schema.Boolean,
  entry: Schema.Literals([
    "transition",
    "person",
    "reject",
    "run",
    "landing",
    "dev",
    "release",
    "drop",
  ]),
  decision: Schema.Literals(["none", "owner", "owner_or_correction"]),
  moves: Schema.Array(MoorageWorkState),
});

export const MoorageWorkTaxonomyKind = Schema.Struct({
  key: MoorageWorkKind,
  label: Schema.String,
  pluralLabel: Schema.String,
  /** The kinds it may sit under. */
  parents: Schema.Array(MoorageWorkKind),
  topLevel: Schema.Boolean,
  states: Schema.Array(MoorageWorkTaxonomyState),
});

/** A Product's tags, and what its Areas mean. The Areas themselves are the Product's. */
export const MoorageWorkWord = Schema.Struct({
  product: MoorageProductSlug,
  list: Schema.Literals(["area", "tag"]),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(40)),
  meaning: Text,
});
export type MoorageWorkWord = typeof MoorageWorkWord.Type;

/** How a thread holds an item: it was filed there, is worked on there, or was handed to another thread. */
export const MoorageWorkThreadHow = Schema.Literals(["filed", "worked_on", "handed"]);
export type MoorageWorkThreadHow = typeof MoorageWorkThreadHow.Type;

/** An item tied to a thread, on whichever server the thread is. */
export const MoorageWorkThreadTie = Schema.Struct({
  number: MoorageWorkNumber,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  how: MoorageWorkThreadHow,
  at: Time,
});
export type MoorageWorkThreadTie = typeof MoorageWorkThreadTie.Type;

export const MoorageWorkListInput = Schema.Struct({});

export const MoorageWorkList = Schema.Struct({
  items: Schema.Array(MoorageWorkSummary),
  milestones: Schema.Array(MoorageWorkMilestone),
  goals: Schema.Array(MoorageWorkGoal),
  kinds: Schema.Array(MoorageWorkTaxonomyKind),
  words: Schema.Array(MoorageWorkWord),
  /** Oldest first. Left out by a server from before items were tied to threads. */
  threads: Schema.optionalKey(Schema.Array(MoorageWorkThreadTie)),
  revision: NonNegativeInt,
});
export type MoorageWorkList = typeof MoorageWorkList.Type;

export const MoorageWorkSubscribeInput = Schema.Struct({});
/** Sent once on subscribing and after each change; the app then reads the list again. */
export const MoorageWorkChange = Schema.Struct({ revision: NonNegativeInt });
export type MoorageWorkChange = typeof MoorageWorkChange.Type;

export const MoorageWorkGetInput = Schema.Struct({ number: MoorageWorkNumber });
export const MoorageWorkRead = Schema.Struct({
  item: MoorageWorkItem,
  /** Its Tasks, whole. */
  tasks: Schema.Array(MoorageWorkItem),
});
export type MoorageWorkRead = typeof MoorageWorkRead.Type;

const ContentParts = {
  title: Schema.optionalKey(Title),
  area: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  priority: Schema.optionalKey(MoorageWorkPriority),
  size: Schema.optionalKey(Schema.NullOr(MoorageWorkSize)),
  risk: Schema.optionalKey(MoorageWorkRisk),
  impact: Schema.optionalKey(Text),
  origin: Schema.optionalKey(Text),
  problem: Schema.optionalKey(Schema.Struct({ statement: Text, expectedOutcome: Text })),
  scope: Schema.optionalKey(Schema.Struct({ included: Text, excluded: Text })),
  approach: Schema.optionalKey(Text),
  /** The whole list: an entry without an id is new, and one left out is removed. */
  requirements: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ id: Schema.optionalKey(PositiveInt), text: Line, deferred: Schema.Boolean }),
    ),
  ),
  /** The whole list; `covers` names requirement ids as this change leaves them. */
  acceptance: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(PositiveInt),
        text: Line,
        covers: Schema.Array(PositiveInt),
      }),
    ),
  ),
  covers: Schema.optionalKey(Schema.Array(PositiveInt)),
  touches: Schema.optionalKey(Schema.Array(MoorageWorkTouch)),
};

export const MoorageWorkCreateInput = Schema.Struct({
  project: MoorageProductSlug,
  kind: MoorageWorkKind,
  parent: Schema.optionalKey(MoorageWorkNumber),
  ...ContentParts,
});
export type MoorageWorkCreateInput = typeof MoorageWorkCreateInput.Type;

export const MoorageWorkUpdateInput = Schema.Struct({
  number: MoorageWorkNumber,
  /** The `revision` the change was made from. */
  expectedRevision: PositiveInt,
  /** Null takes it out from under its parent. */
  parent: Schema.optionalKey(Schema.NullOr(MoorageWorkNumber)),
  ...ContentParts,
});
export type MoorageWorkUpdateInput = typeof MoorageWorkUpdateInput.Type;

export const MoorageWorkDecideInput = Schema.Struct({
  number: MoorageWorkNumber,
  expectedRevision: PositiveInt,
  decision: Schema.Literals(["accept", "reject"]),
  /** The person's words. An accept needs them, except one made by Work on it. */
  words: Schema.optionalKey(Words),
  way: Schema.optionalKey(Schema.Literal("work_on_it")),
});
export type MoorageWorkDecideInput = typeof MoorageWorkDecideInput.Type;

export const MoorageWorkMarkDoneInput = Schema.Struct({
  number: MoorageWorkNumber,
  expectedRevision: PositiveInt,
});
export type MoorageWorkMarkDoneInput = typeof MoorageWorkMarkDoneInput.Type;

export const MoorageWorkRecordLandingInput = Schema.Struct({
  number: MoorageWorkNumber,
  line: PositiveInt,
  commit: Commit,
  /** The item's revision the landing met; by default the one it has now. */
  revision: Schema.optionalKey(PositiveInt),
  task: Schema.optionalKey(MoorageWorkNumber),
  /** The pull request that carries the commit, linked to the item when it is not yet. */
  pullRequest: Schema.optionalKey(Url),
});
export type MoorageWorkRecordLandingInput = typeof MoorageWorkRecordLandingInput.Type;

/**
 * A pull request merged with these commits. Until the server watches GitHub, a person or an agent
 * says so; every Story, Bug or Task whose landings are all merged then moves to Merged.
 */
export const MoorageWorkRecordMergedInput = Schema.Struct({
  pullRequest: Url,
  commits: Schema.Array(Commit).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});
export type MoorageWorkRecordMergedInput = typeof MoorageWorkRecordMergedInput.Type;

export const MoorageWorkRecordMerged = Schema.Struct({
  /** The items it moved to Merged. */
  moved: Schema.Array(MoorageWorkNumber),
});

export const MoorageWorkAddNoteInput = Schema.Struct({
  number: MoorageWorkNumber,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type MoorageWorkAddNoteInput = typeof MoorageWorkAddNoteInput.Type;

export const MoorageWorkSetMilestoneInput = Schema.Struct({
  number: MoorageWorkNumber,
  /** Null takes it out of its Milestone. */
  milestone: Schema.NullOr(MoorageWorkNumber),
});
export type MoorageWorkSetMilestoneInput = typeof MoorageWorkSetMilestoneInput.Type;

export const MoorageWorkSaveMilestoneInput = Schema.Struct({
  /** Left out for a new one. */
  number: Schema.optionalKey(MoorageWorkNumber),
  /** The `version` it was changed from; left out for a new one. */
  expectedVersion: Schema.optionalKey(PositiveInt),
  project: MoorageProductSlug,
  kind: Schema.optionalKey(Schema.Literals(["iteration", "release_contribution", "checkpoint"])),
  title: Title,
  outcome: Schema.optionalKey(Text),
  status: Schema.optionalKey(Schema.Literals(["planned", "active", "closed"])),
});
export type MoorageWorkSaveMilestoneInput = typeof MoorageWorkSaveMilestoneInput.Type;

/**
 * Whole records as they were kept elsewhere, with their history and numbers: a copy from Moorage,
 * or a dev version's examples. A record with the same id is replaced whole.
 */
export const MoorageWorkPutInput = Schema.Struct({
  items: Schema.optionalKey(Schema.Array(MoorageWorkItem).check(Schema.isMaxLength(500))),
  milestones: Schema.optionalKey(Schema.Array(MoorageWorkMilestone)),
  goals: Schema.optionalKey(Schema.Array(MoorageWorkGoal)),
  words: Schema.optionalKey(Schema.Array(MoorageWorkWord)),
});
export type MoorageWorkPutInput = typeof MoorageWorkPutInput.Type;

/** Removes items, Milestones and Goals for good, by number: only for test records. */
export const MoorageWorkRemoveInput = Schema.Struct({
  numbers: Schema.Array(MoorageWorkNumber).check(Schema.isMaxLength(5000)),
});
export type MoorageWorkRemoveInput = typeof MoorageWorkRemoveInput.Type;

/** Ties an item to a thread; an item already tied to it stays as it was. */
export const MoorageWorkTieInput = Schema.Struct({
  number: MoorageWorkNumber,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  how: MoorageWorkThreadHow,
});
export type MoorageWorkTieInput = typeof MoorageWorkTieInput.Type;

export const MoorageWorkUntieInput = Schema.Struct({
  number: MoorageWorkNumber,
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type MoorageWorkUntieInput = typeof MoorageWorkUntieInput.Type;

export class MoorageWorkNotFoundError extends Schema.TaggedError<MoorageWorkNotFoundError>()(
  "MoorageWorkNotFoundError",
  { number: MoorageWorkNumber },
) {
  override get message(): string {
    return `Nothing has the number ${this.number}.`;
  }
}

export class MoorageWorkChangedError extends Schema.TaggedError<MoorageWorkChangedError>()(
  "MoorageWorkChangedError",
  { number: MoorageWorkNumber },
) {
  override get message(): string {
    return `${this.number} was changed somewhere else meanwhile, so yours is not saved.`;
  }
}

export class MoorageWorkRejectedError extends Schema.TaggedError<MoorageWorkRejectedError>()(
  "MoorageWorkRejectedError",
  {
    reason: Schema.Literals([
      "title-empty",
      "project-missing",
      "kind-parent",
      "parent-final",
      "final",
      "area-not-in-list",
      "tag-not-in-vocabulary",
      "move-not-allowed",
      "words-required",
      "line-missing",
      "acceptance-cover-missing",
      "parent-requirement-missing",
      "takes-no-landing",
      "task-not-child",
      "number-taken",
      "milestone-closed",
      "milestone-other-project",
    ]),
    /** The Area, tag, state, line or number the refusal names. */
    named: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    const named = this.named ?? "";
    switch (this.reason) {
      case "title-empty":
        return "Give it a title.";
      case "project-missing":
        return "This project is not on the list any more.";
      case "kind-parent":
        return `It can't go under ${named || "that item"}.`;
      case "parent-final":
        return "Its parent is finished.";
      case "final":
        return "It is finished, so it can't change any more.";
      case "area-not-in-list":
        return `The product has no area called ${named}.`;
      case "tag-not-in-vocabulary":
        return `The product has no tag called ${named}.`;
      case "move-not-allowed":
        return `It can't move to ${named} from where it is.`;
      case "words-required":
        return "Write in your words why you accept it.";
      case "line-missing":
        return `It has no acceptance line ${named}.`;
      case "acceptance-cover-missing":
        return `An acceptance line checks requirement ${named}, which it does not have.`;
      case "parent-requirement-missing":
        return `Its parent has no requirement ${named}.`;
      case "takes-no-landing":
        return "Only a Story, Bug or Task that is Ready or being built takes a landing.";
      case "task-not-child":
        return `${named} is not a Task under it.`;
      case "number-taken":
        return `The number ${named} is taken.`;
      case "milestone-closed":
        return "That Milestone is closed.";
      case "milestone-other-project":
        return "That Milestone belongs to another project.";
    }
  }
}

/** The server runs, but does not keep Work, or its storage did not open or answer. */
export class MoorageWorkUnavailableError extends Schema.TaggedError<MoorageWorkUnavailableError>()(
  "MoorageWorkUnavailableError",
  {
    operation: Schema.Literals(["elsewhere", "open", "read", "write"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "elsewhere":
        return "This server does not keep Work.";
      case "open":
        return "This server could not open its Work storage.";
      case "read":
        return "The Work storage could not be read.";
      case "write":
        return "The Work storage did not keep the change.";
    }
  }
}

const readError = Schema.Union([MoorageWorkUnavailableError, EnvironmentAuthorizationError]);
const getError = Schema.Union([
  MoorageWorkNotFoundError,
  MoorageWorkUnavailableError,
  EnvironmentAuthorizationError,
]);
const changeError = Schema.Union([
  MoorageWorkNotFoundError,
  MoorageWorkChangedError,
  MoorageWorkRejectedError,
  MoorageWorkUnavailableError,
  EnvironmentAuthorizationError,
]);

const change = <const Tag extends string, P extends Schema.Top, S extends Schema.Top>(
  tag: Tag,
  payload: P,
  success: S,
) => Rpc.make(tag, { payload, success, error: changeError });

export const MoorageWorkRpcs = [
  Rpc.make(MOORAGE_WORK_WS_METHODS.moorageWorkList, {
    payload: MoorageWorkListInput,
    success: MoorageWorkList,
    error: readError,
  }),
  Rpc.make(MOORAGE_WORK_WS_METHODS.moorageWorkSubscribe, {
    payload: MoorageWorkSubscribeInput,
    success: MoorageWorkChange,
    error: readError,
    stream: true,
  }),
  Rpc.make(MOORAGE_WORK_WS_METHODS.moorageWorkGet, {
    payload: MoorageWorkGetInput,
    success: MoorageWorkRead,
    error: getError,
  }),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkCreate, MoorageWorkCreateInput, MoorageWorkItem),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkUpdate, MoorageWorkUpdateInput, MoorageWorkItem),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkDecide, MoorageWorkDecideInput, MoorageWorkItem),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkMarkDone, MoorageWorkMarkDoneInput, MoorageWorkItem),
  change(
    MOORAGE_WORK_WS_METHODS.moorageWorkRecordLanding,
    MoorageWorkRecordLandingInput,
    MoorageWorkItem,
  ),
  change(
    MOORAGE_WORK_WS_METHODS.moorageWorkRecordMerged,
    MoorageWorkRecordMergedInput,
    MoorageWorkRecordMerged,
  ),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkAddNote, MoorageWorkAddNoteInput, MoorageWorkNote),
  change(
    MOORAGE_WORK_WS_METHODS.moorageWorkSetMilestone,
    MoorageWorkSetMilestoneInput,
    MoorageWorkMilestone.pipe(Schema.NullOr),
  ),
  change(
    MOORAGE_WORK_WS_METHODS.moorageWorkSaveMilestone,
    MoorageWorkSaveMilestoneInput,
    MoorageWorkMilestone,
  ),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkPut, MoorageWorkPutInput, Schema.Void),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkRemove, MoorageWorkRemoveInput, Schema.Void),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkTie, MoorageWorkTieInput, MoorageWorkThreadTie),
  change(MOORAGE_WORK_WS_METHODS.moorageWorkUntie, MoorageWorkUntieInput, Schema.Void),
] as const;
