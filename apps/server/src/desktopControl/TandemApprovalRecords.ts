/** What a bubble was allowed to do that can't be undone. Pure; the session keeps one list a bubble. */
import type {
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
}

type Records = ReadonlyArray<ApprovalRecord>;

const isPending = ({ approval }: ApprovalRecord) => approval.approved === undefined;
const stepOf = ({ action, what, to }: Step): Step => ({ action, what, to });

/** Asks about a step, or tells that the one being asked about changed. */
export const ask = (records: Records, bubbleId: string, step: Step, newId: string): Records => {
  const pending = records.filter(isPending);
  const known =
    pending.find(({ approval }) => approval.action === step.action && approval.to === step.to) ??
    (pending.length === 1 ? pending[0] : undefined);
  if (known === undefined) {
    const approval = { id: newId, bubbleId, version: 1, ...stepOf(step) };
    return [...records, { approval, versions: [stepOf(step)] }];
  }
  const { action, what, to, version } = known.approval;
  if (action === step.action && what === step.what && to === step.to) return records;
  const changed: ApprovalRecord = {
    ...known,
    approval: { ...known.approval, ...stepOf(step), version: version + 1 },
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
) => ({
  records: records.map((one): ApprovalRecord =>
    one === record
      ? { approval: { ...record.approval, approved: { version, via } }, versions: record.versions }
      : one,
  ),
  told: approvedText(record.versions, version),
});

/**
 * An approval was given. `seen` is the version on screen as the user said yes. With `words` it rests
 * on words that can still change, and counts once they no longer can.
 */
export const approve = (
  records: Records,
  via: TandemApprovalVia,
  seen: (approvalId: string) => number | undefined,
  words?: number,
): Approved => {
  const record = via === "instruction" ? records.findLast(isPending) : asking(records);
  if (record === undefined || record.held !== undefined) return { records, told: undefined };
  const { id, version: current } = record.approval;
  const version = via === "instruction" ? current : (seen(id) ?? current);
  if (words === undefined) return count(records, record, via, version);
  return {
    records: records.map((one) =>
      one === record ? { ...record, held: { via, version, words } } : one,
    ),
    told: undefined,
  };
};

/**
 * The words moved on: `settled` of them can't change any more, and from `changedFrom` on they did.
 * A yes that was rewritten was none.
 */
export const settle = (
  records: Records,
  { settled, changedFrom }: { readonly settled: number; readonly changedFrom: number | null },
): Approved => {
  let next = records;
  const told: Array<string> = [];
  for (const record of records) {
    if (record.held === undefined) continue;
    const { via, version, words } = record.held;
    if (changedFrom !== null && changedFrom < words) {
      const { held: _, ...asked } = record;
      next = next.flatMap((one) => (one !== record ? [one] : via === "instruction" ? [] : [asked]));
    } else if (settled >= words) {
      const counted = count(next, record, via, version);
      next = counted.records;
      if (counted.told !== undefined) told.push(counted.told);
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
