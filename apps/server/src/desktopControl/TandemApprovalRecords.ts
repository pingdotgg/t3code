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

/** A call that was refused. */
export interface Tried {
  /** Tells calls apart by whom or what they are for, and not by what they say. */
  readonly call: string;
  readonly step: Step;
  /** What the call says, where it has any words. */
  readonly texts: ReadonlyArray<string>;
}

/** Which words a yes was found in, where a quote says so; compared with those of another. */
type By = ReadonlyArray<string> | undefined;

export interface ApprovalRecord {
  readonly approval: TandemApproval;
  /** Every version so far, the current one last. */
  readonly versions: ReadonlyArray<Step>;
  /** An instruction on words that can still change, up to and without word `words`, or a yes in a
   * sentence that goes on. */
  readonly held?: {
    readonly via: TandemApprovalVia;
    readonly version: number;
    readonly words: number;
    /** For a yes: how far the model had read when it last meant it. */
    readonly read: number;
    readonly said: number;
    readonly by?: By;
    /** For an instruction: where its words end, if their sentence was still going on. */
    readonly ends?: number | undefined;
    /** The step waited for an answer already, so this one is a yes, whatever the model calls it. */
    readonly answers?: true;
    /** From the call: a model is asked whether they meant it. */
    readonly confirm?: true;
    /** That question is out, about a sentence that ends here. */
    readonly asked?: number | undefined;
  };
  /** The sentence up to here was no answer to it. */
  readonly noAnswer?: number | undefined;
  /** Once approved by a yes: the sentence it was in. */
  readonly answer?: string | undefined;
  /** Once approved: when the words for it were said, so one from before Stop is known. */
  readonly said?: number;
  readonly by?: By;
  /** When the bubble did it, null if it only tried. The next time needs newer words. */
  readonly done?: number | null;
  /** The refused call it is about, with its texts for as long as the question is in its words. */
  readonly tried?: Pick<Tried, "call" | "texts"> & {
    /** The question is in the call's words, which don't name whom it is for. */
    readonly unnamed?: true;
  };
}

/** A bubble took the steps it had approvals for. */
export interface Taken {
  readonly bubbleId: string;
  readonly at: number;
  readonly steps: ReadonlyArray<Step & { readonly by?: By }>;
}

/** One time a step was done, and the words that approved it, which are used up. */
export interface Use {
  readonly at: number;
  readonly by?: By;
}

type Records = ReadonlyArray<ApprovalRecord>;
type Held = NonNullable<ApprovalRecord["held"]>;

/** It counts once its sentence has ended, where an instruction that brings its own step starts. */
export const isAnswer = (held: Held | undefined) =>
  held?.via === "spoken-yes" || held?.answers === true;
const isBeingSaid = ({ held }: ApprovalRecord) => held !== undefined && !isAnswer(held);
/** Whether it still needs the end of its sentence, or a model that read on. */
export const isOpen = ({ held }: ApprovalRecord) => isAnswer(held) && held?.asked === undefined;

export const isPending = ({ approval }: ApprovalRecord) => approval.approved === undefined;
const stepOf = ({ action, what, to }: Step): Step => ({ action, what, to });

/** What else an answer said, which tells another step from a new version of one. */
export interface Beside {
  /** The other steps it names for this bubble. */
  readonly others: ReadonlyArray<Step>;
  /** It adds to the bubble's work, so a new recipient comes on top. */
  readonly adds: boolean;
  /** The bubble's refused calls that nobody was asked about yet. */
  readonly refused?: ReadonlyArray<Tried>;
  /** The answer approves it too, and doesn't leave that to the user. */
  readonly given?: boolean;
}

const sameStep = (a: Step, b: Step) => a.action === b.action && a.what === b.what && a.to === b.to;

const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** The model says "the message “Running late”" for "Running late". */
const repeats = (what: string, texts: ReadonlyArray<string>) => {
  const said = wordsOf(what);
  const quoted = /["“”„«](.+)["“”»]/su.exec(what)?.[1];
  return texts.map(wordsOf).some(
    (text) =>
      text !== "" &&
      (said === text ||
        (quoted !== undefined && wordsOf(quoted) === text) ||
        // A few words can be part of any other message.
        (` ${said} `.includes(` ${text} `) && text.length * 2 >= said.length)),
  );
};

/** Whether it is about this call. One record is about one call, so two calls that read alike have two. */
export const isAbout = ({ approval, tried }: ApprovalRecord, { call, step, texts }: Tried) =>
  approval.action === step.action &&
  (tried === undefined ? texts.length === 0 || repeats(approval.what, texts) : tried.call === call);

/** The Hub asks about a refused call itself, in the call's words. */
export const askTried = (
  records: Records,
  bubbleId: string,
  { call, step, texts }: Tried,
  newId: string,
): Records => [
  ...records,
  {
    approval: { id: newId, bubbleId, version: 1, ...stepOf(step) },
    versions: [stepOf(step)],
    // Nobody receives a deletion, and its words are what is deleted.
    tried: { call, texts, ...(step.action !== "delete" && { unnamed: true as const }) },
  },
];

/** Asks about a step. The same action with another recipient or other content is its next version. */
export const ask = (
  records: Records,
  bubbleId: string,
  step: Step,
  newId: string,
  { others, adds, refused = [], given = false }: Beside = { others: [], adds: false },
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
  const alike = pending.filter(
    ({ approval, tried }) =>
      approval.what === step.what || repeats(step.what, tried === undefined ? [] : tried.texts),
  );
  const [first] = alike;
  // A call names its recipient by an id, so with two that read alike nobody knows which this is.
  const isUnclear =
    (alike.length > 1 && alike.some(({ tried }) => tried !== undefined)) ||
    refused.some(
      (one) =>
        first !== undefined &&
        one.step.action === step.action &&
        repeats(step.what, one.texts) &&
        !isAbout(first, one),
    );
  const known =
    pending.find(({ approval }) => approval.to === step.to) ??
    (adds || isUnclear ? undefined : first);
  if (known === undefined) {
    const approval = { id: newId, bubbleId, version: 1, ...stepOf(step) };
    return [...records, { approval, versions: [stepOf(step)] }];
  }
  if (sameStep(known.approval, step)) {
    if (given || !isBeingSaid(known)) return records;
    // They went on, and the model now wants them asked about what it had taken for clear.
    const { held: _, ...asked } = known;
    return records.map((one) => (one === known ? asked : one));
  }
  // While their yes is being asked about, the model has read on, and it changed the step instead.
  const { held, tried, ...asked } =
    known.held?.asked === undefined ? known : { ...known, held: undefined };
  const changed: ApprovalRecord = {
    ...asked,
    ...(tried && { tried: { call: tried.call, texts: [] } }),
    // A yes is for the version they saw; an instruction being said is for what it ends up as.
    ...(held !== undefined && isAnswer(held) ? { held } : {}),
    approval: { ...known.approval, ...stepOf(step), version: known.approval.version + 1 },
    versions: [...known.versions, stepOf(step)],
  };
  return records.map((record) => (record === known ? changed : record));
};

/** Its question is open. One that is still being said is no question yet. */
export const isAsked = (record: ApprovalRecord) => isPending(record) && !isBeingSaid(record);

/** The one the user is asked about now: the oldest, so a yes never reaches past what was shown. */
export const asking = (records: Records) => records.find(isAsked);

const kindOf = (bubbleId: string, { action }: Pick<Step, "action">) => `${bubbleId} ${action}`;

/** The steps that wait for the user's answer, or for the end of the sentence with it. */
export const waitingOn = (records: Records) => records.filter(isAsked);

/** Those steps, and their kinds. */
export const waiting = (records: Records) =>
  waitingOn(records).flatMap(({ approval }) => [
    approval.id,
    approval.action,
    kindOf(approval.bubbleId, approval),
  ]);

/**
 * Whether approving this step answers one of those that waited. One of its kind is enough, as the
 * same decision can replace the step they were asked about, in `anyBubble` also by one elsewhere.
 */
export const answersOne = (
  records: Records,
  bubbleId: string,
  step: Step,
  waited: ReadonlySet<string>,
  anyBubble: boolean,
) =>
  waited.has(anyBubble ? step.action : kindOf(bubbleId, step)) ||
  records.some((one) => isFor(step)(one) && waited.has(one.approval.id));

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
  { said, by }: Pick<Grounds, "said" | "by">,
  answer?: string,
) => ({
  records: records.map((one): ApprovalRecord =>
    one === record
      ? {
          approval: { ...record.approval, approved: { version, via } },
          versions: record.versions,
          said,
          by,
          answer,
        }
      : one,
  ),
  told: approvedText(record.versions, version, answer),
});

const isFor =
  (step: Step) =>
  ({ approval }: ApprovalRecord) =>
    sameStep(approval, step);

/** The newest approval of this kind of step, or of this very one. */
export const lastApproved = (
  records: Records,
  action: TandemIrreversibleAction,
  step?: Step,
): ApprovalRecord | undefined =>
  records.findLast(
    (record) =>
      !isPending(record) &&
      record.approval.action === action &&
      (step === undefined || isFor(step)(record)),
  );

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** Nobody receives a deletion, so it is known by what is deleted. */
const sameEnd = (a: Step, b: Step) =>
  a.action === b.action && (a.action === "delete" ? same(a.what, b.what) : same(a.to, b.to));

/** Every time a step was done, by whichever bubble or by any but `besides`. */
export const usesOf = (
  { done }: Pick<Used, "done">,
  step: Step,
  besides?: string,
): ReadonlyArray<Use> =>
  done.flatMap(({ bubbleId, at, steps }) =>
    bubbleId === besides
      ? []
      : steps.flatMap((one) => (sameEnd(one, step) ? [{ at, by: one.by }] : [])),
  );

/** The user said no to a step, whatever they had said about it until then. */
export interface No {
  readonly at: number;
  readonly step: Step;
  /** What else it is a no to: other texts for the same person, or steps for anyone at all. */
  readonly covers: "step" | "person" | "anyone";
  /** It may have been none, so older words make a question instead of nothing. */
  readonly asks: boolean;
}

/** The questions among these, now that the user said no to them. */
export const noTo = (
  records: Records,
  at: number,
  /** Other work came with it, and these are its steps. */
  instead?: Records,
): ReadonlyArray<No> =>
  records.filter(isAsked).flatMap(({ approval, tried }): ReadonlyArray<No> => {
    const no = { at, step: stepOf(approval) };
    // Nobody knows whom that step was for.
    if (tried?.unnamed === true) return [{ ...no, covers: "anyone", asks: true }];
    const next = (instead ?? []).filter((one) => sameEnd(one.approval, approval));
    // The step only moved.
    if (next.some((one) => same(one.approval.what, approval.what))) return [];
    return [{ ...no, covers: next.length > 0 ? "step" : "person", asks: instead !== undefined }];
  });

/** Every no to this step. Each uses up the words from before it, as doing the step does. */
export const noesTo = (noes: ReadonlyArray<No>, step: Step) =>
  noes.filter(
    (no) =>
      no.step.action === step.action &&
      (no.covers === "anyone" ||
        (sameEnd(no.step, step) && (no.covers === "person" || same(no.step.what, step.what)))),
  );

/** Words from before this are used up. Uses known to rest on other words than `by` don't matter. */
export const spentAt = (uses: ReadonlyArray<Use>, by?: By) =>
  uses.reduce(
    (latest, use) =>
      by !== undefined && use.by !== undefined && !use.by.some((one) => by.includes(one))
        ? latest
        : Math.max(latest, use.at),
    -Infinity,
  );

/** No use of its step took its words. */
export const isUnspent = ({ said = -Infinity, by }: ApprovalRecord, uses: ReadonlyArray<Use>) =>
  said > spentAt(uses, by);

/** Whether a step of this kind may be taken, or its approval waits for its words. */
export const standing = (
  records: Records,
  action: TandemIrreversibleAction,
  /** When the user last pressed Stop, and when other bubbles took that step. */
  stoppedAt: number,
  uses: (step: Step) => ReadonlyArray<Use>,
): "approved" | "hearing" | "refused" => {
  const own = records.filter(({ approval }) => approval.action === action);
  const counts = (record: ApprovalRecord) =>
    !isPending(record) &&
    (record.said ?? -Infinity) > stoppedAt &&
    isUnspent(record, uses(record.approval));
  if (own.some(counts)) {
    return "approved";
  }
  return own.some(({ held }) => held !== undefined) ? "hearing" : "refused";
};

export interface Used {
  readonly records: Records;
  readonly done: ReadonlyArray<Taken>;
}

/** The bubble takes the steps it was approved for: those of one kind, or whatever it hasn't tried. */
export const take = (
  { records, done }: Used,
  bubbleId: string,
  at: number,
  action?: TandemIrreversibleAction,
): Used | undefined => {
  const taken = records.filter(
    (one) =>
      !isPending(one) &&
      (action === undefined ? one.done === undefined : one.approval.action === action),
  );
  if (taken.length === 0) return undefined;
  return {
    records: records.map((one) => (taken.includes(one) ? { ...one, done: at } : one)),
    done: [
      ...done.slice(-50),
      { bubbleId, at, steps: taken.map(({ approval, by }) => ({ ...stepOf(approval), by })) },
    ],
  };
};

/** What it last took of this kind failed, so that was not done. */
export const untake = (
  { records, done }: Used,
  bubbleId: string,
  action: TandemIrreversibleAction,
): Used | undefined => {
  const index = done.findLastIndex(
    (one) => one.bubbleId === bubbleId && one.steps.some((step) => step.action === action),
  );
  const failed = done[index];
  if (failed === undefined) return undefined;
  const left = done.toSpliced(index, 1);
  const own = { done: left.filter((one) => one.bubbleId === bubbleId) };
  return {
    records: records.map((one) => {
      if (one.approval.action !== action || one.done !== failed.at) return one;
      const uses = usesOf(own, one.approval);
      return { ...one, done: isUnspent(one, uses) ? null : spentAt(uses, one.by) };
    }),
    done: left,
  };
};

/** Without the instructions still being heard that this one, for the same request, took over from. */
export const withoutReplaced = (records: Records, step: Step): Records => {
  const left = records.filter(
    (record) =>
      !isBeingSaid(record) || record.approval.action !== step.action || isFor(step)(record),
  );
  return left.length === records.length ? records : left;
};

/** What a yes or an instruction rests on. */
export interface Grounds {
  /** When its words were said. */
  readonly said: number;
  readonly by?: By;
  /** The version on screen as the user said yes. */
  readonly seen?: (approvalId: string) => number | undefined;
  /** It was said before that question was there, so it answers something else. */
  readonly isEarly?: (approvalId: string) => boolean;
  /** Words up to here can still change, and it counts once they no longer can. */
  readonly unsettled?: number | undefined;
  /** How far the model has read, where that is not up to `unsettled`. */
  readonly read?: number | undefined;
  /** For an instruction: where its words end, if their sentence is still going on. */
  readonly ends?: number | undefined;
  /** They were rewritten since, so it was none. */
  readonly stale?: boolean | undefined;
  /** For an instruction that answers a step which waited: what it rests on as a yes. */
  readonly asYes?: Pick<Grounds, "unsettled" | "read" | "stale"> | undefined;
  /** From the call, whose answer to a step that waited is asked about. */
  readonly confirms?: boolean | undefined;
}

/** What an instruction is for: the step it names, or else the last that has no approval. */
export const pendingFor = (records: Records, step?: Step) =>
  records.findLast((one) => isPending(one) && (step === undefined || isFor(step)(one)));

/** An approval was given; an instruction may name the step it is for. */
export const approve = (
  records: Records,
  via: TandemApprovalVia,
  { said, by: quoted, seen, asYes, confirms = false, ...rest }: Grounds,
  step?: Step,
): Approved => {
  // A yes answers what was asked for before it, so all of that is used up along with it.
  const by = via === "spoken-yes" ? undefined : quoted;
  const record = via === "spoken-yes" ? asking(records) : pendingFor(records, step);
  if (record === undefined) return { records, told: undefined };
  const { unsettled: words, read = words, stale = false } = asYes ?? rest;
  // Given again, it rests on all that was read by now, unless this answer is the older one.
  if (isBeingSaid(record) && (stale || (read ?? Infinity) < record.held!.read)) {
    return { records, told: undefined };
  }
  const asks = confirms && (via === "spoken-yes" || asYes !== undefined);
  // That sentence was asked about already, or is now.
  const answered = Math.max(record.noAnswer ?? 0, record.held?.asked ?? 0);
  if (asks && words !== undefined && words <= answered) return { records, told: undefined };
  if (stale) {
    return {
      records: via === "instruction" && !asYes ? records.filter((one) => one !== record) : records,
      told: undefined,
    };
  }
  const { id, version: current } = record.approval;
  const version = via === "instruction" ? current : (seen?.(id) ?? current);
  if (words === undefined || read === undefined) {
    return count(records, record, via, version, { said, by });
  }
  const held: Held = {
    via,
    version,
    words,
    read,
    said,
    by,
    ends: asYes ? undefined : rest.ends,
    ...(asYes && { answers: true as const }),
    ...(asks && { confirm: true as const }),
  };
  return {
    records: records.map((one) => (one === record ? { ...record, held } : one)),
    told: undefined,
  };
};

/** An instruction that was none leaves nothing to ask about; a yes that was none leaves its question. */
const dropped = ({ held, ...asked }: ApprovalRecord): Records =>
  held === undefined || isAnswer(held) ? [asked] : [];

/** Nobody could read how the user went on, so what they were still saying is theirs to confirm. */
export const unreadable = (records: Records): Records =>
  records.map((record) => {
    const { held, ...asked } = record;
    return held?.asked === undefined ? asked : record;
  });

/** The words from here on changed, and an approval that rested on one of them was none. */
export const rewritten = (records: Records, from: number): Records =>
  records.some(
    ({ held, noAnswer = 0 }) => noAnswer > from || (held !== undefined && held.read > from),
  )
    ? records.flatMap((one): Records => {
        const record = (one.noAnswer ?? 0) > from ? { ...one, noAnswer: from } : one;
        const { held } = record;
        if (held === undefined || held.read <= from) return [record];
        return held.words > from
          ? dropped(record)
          : [{ ...record, held: { ...held, read: Math.min(held.read, from), asked: undefined } }];
      })
    : records;

/** The model read on this far, so a yes that waits for the end counts only if it gives it again. */
export const takeYesBack = (records: Records, read: number): Records =>
  records.some((record) => isOpen(record) && record.held!.read <= read)
    ? records.flatMap((record) =>
        isOpen(record) && record.held!.read <= read ? dropped(record) : [record],
      )
    : records;

export interface Hearing {
  /** This many words can't change any more. */
  readonly settled: number;
  /** How far the model has read, where the user has said more since. */
  readonly readTo?: number | undefined;
  /** How far the last decision on all words had read. */
  readonly decidedTo?: number | undefined;
  /** The same model is asked again once the words from here on can't change any more. */
  readonly rereads?: number | undefined;
  /** No more words are coming, so whatever has not settled is dropped. */
  readonly over?: boolean;
  /** Where the sentence with a word ends. */
  readonly endOf: (word: number) => number | "open" | "lost";
  readonly sentence?: (word: number) => string;
}

/** Whether they meant this step is asked before their words count. */
export interface Question {
  readonly held: Held;
  readonly step: Step;
}

/**
 * What became of the sentence that an instruction is in. It is finished only if the model gave the
 * instruction with all of it read, or with nothing worth a decision after that.
 */
const sentenceOf = (
  { ends, read }: Held,
  { readTo, decidedTo = 0, rereads = Infinity, over = false, endOf }: Hearing,
): "finished" | "open" | "went on" | "lost" => {
  if (ends === undefined) return "finished";
  const end = endOf(ends - 1);
  if (end === "lost") return "lost";
  if (typeof end === "number" && end <= read) return "finished";
  if (end === "open") return over ? "went on" : "open";
  if (decidedTo <= read) return readTo === undefined ? "finished" : over ? "went on" : "open";
  return !over && Math.min(readTo ?? Infinity, rereads) < end ? "open" : "went on";
};

/** The words moved on. */
export const settle = (
  records: Records,
  hearing: Hearing,
): Approved & { readonly questions: ReadonlyArray<Question> } => {
  const { settled, readTo, over = false, endOf } = hearing;
  let next = records;
  const told: Array<string> = [];
  const questions: Array<Question> = [];
  for (const record of records) {
    if (record.held === undefined || record.held.asked !== undefined) continue;
    const { via, version, words, read } = record.held;
    const end = isAnswer(record.held) ? endOf(words - 1) : undefined;
    if (record.held.confirm === true && typeof end === "number" && end <= read) {
      const held = { ...record.held, asked: end };
      next = next.map((one) => (one === record ? { ...record, held } : one));
      questions.push({ held, step: record.versions[version - 1] ?? record.approval });
      continue;
    }
    const sentence = end === undefined ? sentenceOf(record.held, hearing) : undefined;
    if (sentence === "went on" || sentence === "lost") {
      // The model read the rest and did not give it again, or nobody will: the user has to say.
      const { held: _, ...asked } = record;
      next = next.map((one) => (one === record ? asked : one));
      continue;
    }
    // A next sentence can take it back, until the model read that and left it as it was.
    const whole = end !== undefined || readTo === undefined || readTo > words;
    const counts = sentence === "finished" && settled >= words && whole;
    if (typeof end === "number" ? end <= read : counts) {
      const answer = isAnswer(record.held) ? hearing.sentence?.(words - 1) : undefined;
      const counted = count(next, record, via, version, record.held, answer);
      next = counted.records;
      if (counted.told !== undefined) told.push(counted.told);
    } else if (over || end === "lost") {
      // Nobody will read the rest of an instruction, so it is the user's to confirm.
      const { held: _, ...asked } = record;
      next = next.flatMap((one) => (one !== record ? [one] : whole ? dropped(record) : [asked]));
    }
  }
  return { records: next, told: told.length === 0 ? undefined : told.join("\n\n"), questions };
};

/** Whoever asked about them doesn't find them any more, so they are asked about again. */
export const unasked = (records: Records): Records =>
  records.map((one) =>
    one.held?.asked === undefined ? one : { ...one, held: { ...one.held, asked: undefined } },
  );

/** They said more while it was asked about, so it is asked about again once its sentence has ended. */
export const reopened = (records: Records, held: Held, read: number): Records =>
  records.map((one) =>
    one.held === held
      ? { ...one, held: { ...held, read: Math.max(held.read, read), asked: undefined } }
      : one,
  );

/** The answer to a question, undefined for none. The step waits on, unless they meant it. */
export const answered = (
  records: Records,
  held: Held,
  meant: boolean | undefined,
  said?: string,
): Approved | undefined => {
  const record = records.find((one) => one.held === held);
  if (record === undefined || !isPending(record)) return undefined;
  if (meant === true) return count(records, record, held.via, held.version, held, said);
  const { held: _, ...asked } = record;
  const left = meant === false ? { ...asked, noAnswer: held.asked } : asked;
  return { records: records.map((one) => (one === record ? left : one)), told: undefined };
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

function approvedText(versions: ReadonlyArray<Step>, version: number, answer = "") {
  const seen = versions[version - 1];
  if (seen === undefined) return undefined;
  const latest = versions.at(-1);
  return [
    `${APPROVED} ${stepText(seen)}`,
    ...(latest === undefined || latest === seen
      ? []
      : [
          `They were asked exactly that${answer === "" ? "" : ` and answered: "${answer}"`}. It has changed since to: ${stepText(latest)}\nIf their answer is a yes to only a part of it, or changes it, do just what they answered. If it changed after their answer, do what they said yes to, then edit it to match the change, or follow up if it can't be edited. That needs no second yes.`,
        ]),
  ].join("\n\n");
}

/** What was approved, for a bubble that takes over another's work. */
export const approvedTexts = (records: Records) =>
  records.flatMap(({ approval, versions, answer }) =>
    approval.approved === undefined
      ? []
      : (approvedText(versions, approval.approved.version, answer) ?? []),
  );

/** What the rest of an answer means for one of its actions. */
export interface Turn {
  /** For an instruction: the step it was given for. */
  readonly step?: Step | undefined;
  /** For a step: the instruction for it. */
  readonly instruction?: Given | undefined;
  readonly beside?: Beside;
}

type Asked = Extract<TandemAction, { readonly kind: "approve" }>;
type Given = Extract<TandemAction, { readonly kind: "approved" }>;

/** An instruction approves the step asked for last before it that has none yet. */
export const turnsIn = (actions: ReadonlyArray<TandemAction>) => {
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
    return {
      instruction: instructions.get(action),
      beside: {
        others: own.flatMap((one) =>
          one.kind === "approve" && !sameStep(one, action) ? [one] : [],
        ),
        adds: own.some(({ kind }) => kind === "add"),
      },
    };
  };
};
