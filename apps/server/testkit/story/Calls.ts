import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { QuiescenceTracker } from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";

import { isRecord, partial, summarize } from "./Match.ts";
import {
  type CallReply,
  type CallView,
  describeOp,
  type ProviderOp,
  type ProviderOpName,
} from "./ProviderOps.ts";
import { StepFailed } from "./Report.ts";

type Matcher<T> = T extends string
  ? T | RegExp
  : T extends ReadonlyArray<unknown>
    ? T
    : T extends object
      ? { readonly [K in keyof T]?: Matcher<T[K]> }
      : T;

export type CallMatcher<Name extends ProviderOpName> = Matcher<
  Omit<CallView<Name>, "raw" | "instanceId" | "driver">
>;

export type CallOutcome<Name extends ProviderOpName> = (
  view: CallView<Name>,
) => Exit.Exit<CallReply<Name> | undefined, ProviderAdapter.ProviderAdapterError>;

export interface PendingCallOf<Name extends ProviderOpName> {
  readonly seq: number;
  readonly op: Name;
  readonly view: CallView<Name>;
  readonly deferred: Deferred.Deferred<
    CallReply<Name> | undefined,
    ProviderAdapter.ProviderAdapterError
  >;
  checked: boolean;
  tag: string | undefined;
  /** Holds the story unsettled between answering a call and its caller resuming. */
  resumed: (() => void) | undefined;
}

export type PendingCall = {
  readonly [Name in ProviderOpName]: PendingCallOf<Name>;
}[ProviderOpName];

type Buckets = { readonly [Name in ProviderOpName]: Array<PendingCallOf<Name>> };

const matchesOp = (call: PendingCall, op: ProviderOp) =>
  call.op === op.op && (op.instanceId === undefined || call.view.instanceId === op.instanceId);

export const describeCall = (call: PendingCall): string =>
  `${call.view.instanceId}.${call.op}${call.tag === undefined ? "" : ` "${call.tag}"`} ${summarize(call.view)}`;

export const make = (quiescence: QuiescenceTracker) => {
  let seq = 0;
  const buckets: Buckets = {
    openSession: [],
    ensureThread: [],
    resumeThread: [],
    nativeTurnKept: [],
    resumeTurn: [],
    startTurn: [],
    compactThread: [],
    steerTurn: [],
    interruptTurn: [],
    respondToRuntimeRequest: [],
    rollbackThread: [],
    applyModelSelection: [],
    applyThreadTitle: [],
    forkThread: [],
    stopSubagent: [],
    restoreTaskList: [],
    unloadThread: [],
  };

  const pending = (): ReadonlyArray<PendingCall> =>
    Object.values(buckets)
      .flat()
      .toSorted((a, b) => a.seq - b.seq);

  /** Parks the adapter call until the story answers it; an interrupted caller withdraws it. */
  const suspend = Effect.fn("Story.Calls.suspend")(function* <Name extends ProviderOpName>(
    op: Name,
    view: CallView<Name>,
  ) {
    const bucket: Array<PendingCallOf<Name>> = buckets[op];
    const call: PendingCallOf<Name> = {
      seq: ++seq,
      op,
      view,
      deferred: yield* Deferred.make<
        CallReply<Name> | undefined,
        ProviderAdapter.ProviderAdapterError
      >(),
      checked: false,
      tag: undefined,
      resumed: undefined,
    };
    bucket.push(call);
    return yield* quiescence.waiting(Deferred.await(call.deferred)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const index = bucket.indexOf(call);
          if (index !== -1) bucket.splice(index, 1);
          call.resumed?.();
        }),
      ),
    );
  });

  const check = (op: ProviderOp, matcher: unknown) =>
    Effect.suspend(() => {
      const { tag } = op;
      const candidates = pending().filter((call) => matchesOp(call, op));
      const match = candidates.find(
        (call) => !call.checked && (matcher === undefined || partial(matcher, call.view)),
      );
      if (match === undefined) {
        const keys = isRecord(matcher) ? Object.keys(matcher) : undefined;
        const seen = candidates.map((call) =>
          keys === undefined
            ? call.view
            : Object.fromEntries(keys.map((key) => [key, Reflect.get(call.view, key)])),
        );
        return Effect.fail(
          new StepFailed({
            message: `no unchecked pending call to ${describeOp(op)} matches`,
            label: describeOp(op),
            expected: matcher === undefined ? "a call" : summarize(matcher),
            actual: candidates.length === 0 ? "no pending calls" : summarize(seen),
          }),
        );
      }
      if (tag !== undefined && pending().some((call) => call.tag === tag)) {
        return Effect.fail(new StepFailed({ message: `"${tag}" already names a pending call` }));
      }
      match.checked = true;
      match.tag = tag;
      return Effect.void;
    });

  /** Untagged answers go to the oldest checked call, so tags only matter for out-of-order replies. */
  const answer = <Name extends ProviderOpName>(op: ProviderOp<Name>, outcome: CallOutcome<Name>) =>
    Effect.suspend(() => {
      const { tag } = op;
      const bucket: Array<PendingCallOf<Name>> = buckets[op.op];
      const candidates = bucket.filter(
        (call) => op.instanceId === undefined || call.view.instanceId === op.instanceId,
      );
      const call =
        tag === undefined
          ? candidates.find((candidate) => candidate.checked)
          : candidates.find((candidate) => candidate.tag === tag);
      if (call === undefined) {
        return Effect.fail(
          new StepFailed({
            message:
              candidates.length === 0
                ? `no pending call to ${describeOp(op)} to answer`
                : `check ${describeOp(op)} with Story.call(...) before answering it`,
          }),
        );
      }
      bucket.splice(bucket.indexOf(call), 1);
      call.resumed = quiescence.enqueue();
      return Deferred.done(call.deferred, outcome(call.view));
    });

  return { suspend, check, answer, pending };
};

export type Calls = ReturnType<typeof make>;
