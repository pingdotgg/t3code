/** What a bubble was allowed to do that can't be undone. Pure; the session keeps one list a bubble. */
import type {
  TandemAction,
  TandemApproval,
  TandemApprovalVia,
  TandemIrreversibleAction,
} from "@t3tools/contracts/tandemSession";

/** What an approval is for. */
export interface Step {
  readonly action: TandemIrreversibleAction;
  readonly what: string;
  readonly to: string;
}

export interface ApprovalRecord {
  readonly approval: TandemApproval;
  /** Every version so far, the current one last. */
  readonly versions: ReadonlyArray<Step>;
  /** A yes that rests on words that can still change, up to and without word `words`. */
  readonly held?: {
    readonly via: TandemApprovalVia;
    readonly version: number;
    readonly words: number;
  };
  /** Once approved: the end of the words that rested on, by which a second reading of them is known. */
  readonly rests?: number | undefined;
}

type Records = ReadonlyArray<ApprovalRecord>;

const isPending = ({ approval }: ApprovalRecord) => approval.approved === undefined;
const stepOf = ({ action, what, to }: Step): Step => ({ action, what, to });

/** What else an answer said, which tells another step from a new version of one. */
export interface Beside {
  /** The other steps it names for this bubble. */
  readonly others: ReadonlyArray<Step>;
  /** It adds to the bubble's work, so a new recipient comes on top. */
  readonly adds: boolean;
}

const sameStep = (a: Step, b: Step) => a.action === b.action && a.what === b.what && a.to === b.to;

/** Asks about a step. The same action with another recipient or other content is its next version. */
export const ask = (
  records: Records,
  bubbleId: string,
  step: Step,
  newId: string,
  { others, adds }: Beside = { others: [], adds: false },
): Records => {
  const pending = records.filter(
    (record) =>
      isPending(record) &&
      record.approval.action === step.action &&
      !others.some(
        (other) =>
          sameStep(other, record.approval) ||
          (other.action === step.action && other.to === record.approval.to && other.to !== step.to),
      ),
  );
  const known =
    pending.find(({ approval }) => approval.to === step.to) ??
    (adds ? undefined : pending.find(({ approval }) => approval.what === step.what));
  if (known === undefined) {
    const approval = { id: newId, bubbleId, version: 1, ...stepOf(step) };
    return [...records, { approval, versions: [stepOf(step)] }];
  }
  if (sameStep(known.approval, step)) return records;
  const { held, ...asked } = known;
  const changed: ApprovalRecord = {
    ...asked,
    // A yes is for the version they saw; an instruction being said is for what it ends up as.
    ...(held?.via === "spoken-yes" ? { held } : {}),
    approval: { ...known.approval, ...stepOf(step), version: known.approval.version + 1 },
    versions: [...known.versions, stepOf(step)],
  };
  return records.map((record) => (record === known ? changed : record));
};

/** The one the user is asked about now: the oldest, so a yes never reaches past what was shown. */
export const asking = (records: Records) =>
  records.find((record) => isPending(record) && record.held?.via !== "instruction");

/** What clients see: the question that is open, or else what was last approved. */
export const onBoard = (records: Records): TandemApproval | undefined =>
  (asking(records) ?? records.findLast((record) => !isPending(record)))?.approval;

export interface Approved {
  readonly records: Records;
  /** For the bubble, once the approval counts. */
  readonly told: string | undefined;
}

const count = (
  records: Records,
  record: ApprovalRecord,
  via: TandemApprovalVia,
  version: number,
  rests: number | undefined,
) => ({
  records: records.map((one): ApprovalRecord =>
    one === record
      ? {
          approval: { ...record.approval, approved: { version, via } },
          versions: record.versions,
          rests,
        }
      : one,
  ),
  told: approvedText(record.versions, version),
});

const isFor =
  (step: Step) =>
  ({ approval }: ApprovalRecord) =>
    sameStep(approval, step);

/** This very step has its approval. */
export const isApproved = (records: Records, step: Step) =>
  records.some((record) => !isPending(record) && isFor(step)(record));

/** Whether a step of this kind may be taken, or its approval waits for its words. */
export const standing = (
  records: Records,
  action: TandemIrreversibleAction,
): "approved" | "hearing" | "refused" => {
  const own = records.filter(({ approval }) => approval.action === action);
  if (own.some((record) => !isPending(record))) return "approved";
  return own.some(({ held }) => held !== undefined) ? "hearing" : "refused";
};

/** What tells whether a step was asked for again. */
export interface Again {
  /** The end of the words it rests on. */
  readonly rests: number | undefined;
  /** All that was read was acted on before. */
  readonly old: boolean;
  /** Whether what was said after a word can ask for it again, where its own words are not known. */
  readonly asked?: ((since: number) => boolean | undefined) | undefined;
}

/** The words that approved this step already are all there is for it. */
export const isRepeat = (records: Records, step: Step, { rests, old, asked }: Again) =>
  records.some(
    (record) =>
      !isPending(record) &&
      isFor(step)(record) &&
      (old ||
        (rests !== undefined &&
          record.rests !== undefined &&
          (rests <= record.rests || asked?.(record.rests) === false))),
  );

/** Without the instructions still being heard that this one, for the same request, took over from. */
export const withoutReplaced = (records: Records, step: Step): Records => {
  const left = records.filter(
    (record) =>
      record.held?.via !== "instruction" ||
      record.approval.action !== step.action ||
      isFor(step)(record),
  );
  return left.length === records.length ? records : left;
};

/** What a yes or an instruction rests on. */
export interface Grounds {
  /** The version on screen as the user said yes. */
  readonly seen?: (approvalId: string) => number | undefined;
  /** Words up to here can still change, and it counts once they no longer can. */
  readonly unsettled?: number | undefined;
  /** The end of those words, settled or not. */
  readonly rests?: number | undefined;
  /** They were rewritten since, so it was none. */
  readonly stale?: boolean;
}

/** An approval was given; an instruction may name the step it is for. */
export const approve = (
  records: Records,
  via: TandemApprovalVia,
  { seen, unsettled: words, rests, stale = false }: Grounds,
  step?: Step,
): Approved => {
  const record =
    via === "spoken-yes"
      ? asking(records)
      : records.findLast((one) => isPending(one) && (step === undefined || isFor(step)(one)));
  if (record === undefined || record.held !== undefined) return { records, told: undefined };
  if (stale) {
    return {
      records: via === "instruction" ? records.filter((one) => one !== record) : records,
      told: undefined,
    };
  }
  const { id, version: current } = record.approval;
  const version = via === "instruction" ? current : (seen?.(id) ?? current);
  if (words === undefined) return count(records, record, via, version, rests);
  return {
    records: records.map((one) =>
      one === record ? { ...record, held: { via, version, words } } : one,
    ),
    told: undefined,
  };
};

/** An instruction that was none leaves nothing to ask about; a yes that was none leaves its question. */
const dropped = ({ held, ...asked }: ApprovalRecord): Records =>
  held?.via === "instruction" ? [] : [asked];

/** What was still being heard never counts. */
export const withdraw = (records: Records): Records =>
  records.flatMap((record) => (record.held === undefined ? [record] : dropped(record)));

/** The words from here on changed, and an approval that rested on one of them was none. */
export const rewritten = (records: Records, from: number): Records =>
  records.some(({ held }) => held !== undefined && held.words > from)
    ? records.flatMap((record) =>
        record.held !== undefined && record.held.words > from ? dropped(record) : [record],
      )
    : records;

export interface Hearing {
  /** This many words can't change any more. */
  readonly settled: number;
  /** How far the model has read, where the user has said more since. */
  readonly readTo?: number | undefined;
  /** No more words are coming, so whatever has not settled is dropped. */
  readonly over?: boolean;
  /** Nobody is deciding on what the model has not read. */
  readonly missed?: boolean;
}

/** The words moved on. */
export const settle = (
  records: Records,
  { settled, readTo, over = false, missed = false }: Hearing,
): Approved => {
  let next = records;
  const told: Array<string> = [];
  for (const record of records) {
    if (record.held === undefined) continue;
    const { via, version, words } = record.held;
    // More may belong to an instruction, until the model read on and left it as it was.
    const whole = via === "spoken-yes" || readTo === undefined || readTo > words;
    if (settled >= words && whole) {
      const counted = count(next, record, via, version, words);
      next = counted.records;
      if (counted.told !== undefined) told.push(counted.told);
    } else if (over || (missed && !whole)) {
      // Nobody will read the rest of an instruction, so it is the user's to confirm.
      const { held: _, ...asked } = record;
      next = next.flatMap((one) => (one !== record ? [one] : whole ? dropped(record) : [asked]));
    }
  }
  return { records: next, told: told.length === 0 ? undefined : told.join("\n\n") };
};

const VERB: Readonly<Record<TandemIrreversibleAction, string>> = {
  send: "send",
  delete: "delete",
  buy: "buy",
  "change-access": "change access",
};

export const stepText = ({ action, what, to }: Step) => `${VERB[action]} (${to}): ${what}`;

/** Every approval begins with this; the bubble's rules name it. */
export const APPROVED = "[Approved by the user]";

function approvedText(versions: ReadonlyArray<Step>, version: number) {
  const seen = versions[version - 1];
  if (seen === undefined) return undefined;
  const latest = versions.at(-1);
  return [
    `${APPROVED} ${stepText(seen)}`,
    ...(latest === undefined || latest === seen
      ? []
      : [
          `They said yes to exactly that, and it has changed since to: ${stepText(latest)}\nDo what they said yes to, then edit it to match the change, or follow up if it can't be edited. That needs no second yes.`,
        ]),
  ].join("\n\n");
}

/** What was approved, for a bubble that takes over another's work. */
export const approvedTexts = (records: Records) =>
  records.flatMap(({ approval, versions }) =>
    approval.approved === undefined
      ? []
      : (approvedText(versions, approval.approved.version) ?? []),
  );

/** What the rest of an answer means for one of its actions. */
export interface Turn {
  /** For an instruction: the step it was given for. */
  readonly step?: Step | undefined;
  /** For a step: where the words quoted for its instruction end. */
  readonly quoted?: number | undefined;
  /** For a step: the instruction for it. */
  readonly instruction?: Given | undefined;
  readonly beside?: Beside;
}

type Asked = Extract<TandemAction, { readonly kind: "approve" }>;
type Given = Extract<TandemAction, { readonly kind: "approved" }>;

/** An instruction approves the step asked for last before it that has none yet. */
export const turnsIn = (
  actions: ReadonlyArray<TandemAction>,
  quoted: (instruction: TandemAction) => number | undefined = () => undefined,
) => {
  const instructions = new Map<TandemAction, Given>();
  const steps = new Map<TandemAction, Asked>();
  const open: Array<Asked> = [];
  for (const action of actions) {
    if (action.kind === "approve") open.push(action);
    if (action.kind !== "approved" || action.via !== "instruction") continue;
    const index = open.findLastIndex(({ bubbleId }) => bubbleId === action.bubbleId);
    const [step] = index === -1 ? [] : open.splice(index, 1);
    if (step === undefined) continue;
    steps.set(action, step);
    instructions.set(step, action);
  }
  return (action: TandemAction): Turn => {
    if (action.kind !== "approve") return { step: steps.get(action) };
    const own = actions.filter((one) => "bubbleId" in one && one.bubbleId === action.bubbleId);
    const instruction = instructions.get(action);
    return {
      instruction,
      quoted: instruction && quoted(instruction),
      beside: {
        others: own.flatMap((one) =>
          one.kind === "approve" && !sameStep(one, action) ? [one] : [],
        ),
        adds: own.some(({ kind }) => kind === "add"),
      },
    };
  };
};
