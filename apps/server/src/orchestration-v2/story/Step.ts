import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as PreviewAgentActivity from "../../preview/PreviewAgentActivity.ts";
import type * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import type * as EventSink from "../EventSink.ts";
import type * as Orchestrator from "../Orchestrator.ts";
import type * as ProviderSessionManager from "../ProviderSessionManager.ts";
import type * as ProviderRuntimeRecoveryService from "../ProviderRuntimeRecoveryService.ts";
import type { CallMatcher, CallOutcome, Calls } from "./Calls.ts";
import { summarize } from "./Match.ts";
import { type ProviderEventBuilder, ProviderEvents } from "./ProviderEvents.ts";
import type { StepFailed } from "./Report.ts";
import {
  type CallReply,
  type CallView,
  makeProviderOps,
  type ProviderOp,
  type ProviderOpName,
  type ProviderOps,
} from "./ProviderOps.ts";
import { type CommandBuilder, Thread } from "./ThreadCommands.ts";

export type RunStatusSpec = OrchestrationV2Run["status"] | `${OrchestrationV2Run["status"]}:held`;

export type RejectionTag = Orchestrator.OrchestratorV2Error["_tag"];

export interface ActionContext {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly sessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly recovery: ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService["Service"];
  /** Whether the server browser keeps an agent's tab focused for a thread. */
  readonly previewActivity: PreviewAgentActivity.PreviewAgentActivity["Service"];
  /** The story's server, so a fixture can build services over the same database. */
  readonly runtime: Context.Context<
    | Orchestrator.OrchestratorV2
    | EventSink.EventSinkV2
    | ProviderSessionManager.ProviderSessionManagerV2
    | SqlClient.SqlClient
    | WorktreeSetupTracker.WorktreeSetupTracker
  >;
}

export type Step =
  | { readonly _tag: "When"; readonly command: CommandBuilder }
  | { readonly _tag: "Rejected"; readonly errorTag: RejectionTag; readonly message?: RegExp }
  | { readonly _tag: "Call"; readonly op: ProviderOp; readonly args?: unknown }
  | {
      readonly _tag: "Answer";
      readonly op: ProviderOp;
      readonly summary: string;
      readonly answer: (calls: Calls) => Effect.Effect<void, StepFailed>;
    }
  | { readonly _tag: "Emit"; readonly event: ProviderEventBuilder }
  | {
      readonly _tag: "Projection";
      readonly threadId: ThreadId;
      readonly check: (projection: OrchestrationV2ThreadProjection) => void;
    }
  | {
      readonly _tag: "Runs";
      readonly threadId: ThreadId;
      readonly expected: ReadonlyArray<RunStatusSpec>;
    }
  | { readonly _tag: "Advance"; readonly by: Duration.Input }
  | {
      readonly _tag: "Reconcile";
      readonly trigger: "startup" | "shutdown";
      readonly abortInFlightCalls: boolean;
    }
  | {
      readonly _tag: "Action";
      readonly label: string;
      readonly run: (
        ctx: ActionContext,
      ) => Effect.Effect<unknown, { readonly message: string }, Scope.Scope>;
    };

/** Story steps may be grouped; the runner flattens groups so reports point at the inner step. */
export type Steps = Step | ReadonlyArray<Step>;

/** Operation tokens that match a call on any provider instance. */
export const anyProvider = makeProviderOps();

export const when = (command: CommandBuilder): Step => ({ _tag: "When", command });

/** Dispatch errors only differ by cause, so they need a message pattern. */
export function rejected(errorTag: "OrchestratorDispatchError", message: RegExp): Step;
export function rejected(
  errorTag: Exclude<RejectionTag, "OrchestratorDispatchError">,
  message?: RegExp,
): Step;
export function rejected(errorTag: RejectionTag, message?: RegExp): Step {
  return { _tag: "Rejected", errorTag, ...(message === undefined ? {} : { message }) };
}

/** Checks that an unchecked pending call matches; only checked calls can be answered. */
export const call = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  args?: CallMatcher<Name>,
): Step => ({ _tag: "Call", op, ...(args === undefined ? {} : { args }) });

/** Names one call of `op`, for answering concurrent calls out of order. */
export const tag = <Name extends ProviderOpName>(
  name: string,
  op: ProviderOp<Name>,
): ProviderOp<Name> => ({ ...op, tag: name });

const answer = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  summary: string,
  outcome: CallOutcome<Name>,
): Step => ({ _tag: "Answer", op, summary, answer: (calls) => calls.answer(op, outcome) });

export const succeed = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  reply?: CallReply<Name>,
): Step => answer(op, reply === undefined ? "ok" : summarize(reply), () => Exit.succeed(reply));

export const fail = <Name extends ProviderOpName>(
  op: ProviderOp<Name>,
  error:
    | ProviderAdapter.ProviderAdapterV2Error
    | ((call: CallView<Name>) => ProviderAdapter.ProviderAdapterV2Error),
): Step =>
  answer(op, "fail", (view) => Exit.fail(typeof error === "function" ? error(view) : error));

export const emit = (event: ProviderEventBuilder): Step => ({ _tag: "Emit", event });

export const projection = (
  threadId: ThreadId,
  check: (projection: OrchestrationV2ThreadProjection) => void,
): Step => ({ _tag: "Projection", threadId, check });

export const runs = (threadId: ThreadId, expected: ReadonlyArray<RunStatusSpec>): Step => ({
  _tag: "Runs",
  threadId,
  expected,
});

export const advance = (by: Duration.Input): Step => ({ _tag: "Advance", by });

/** `abortInFlightCalls` models a process death: in-flight provider calls never return. */
export const reconcile = (
  trigger: "startup" | "shutdown" = "startup",
  options: { readonly abortInFlightCalls?: boolean } = {},
): Step => ({
  _tag: "Reconcile",
  trigger,
  abortInFlightCalls: options.abortInFlightCalls === true,
});

export const action = (label: string, run: Extract<Step, { _tag: "Action" }>["run"]): Step => ({
  _tag: "Action",
  label,
  run,
});

/** The provider receives a turn on `threadId`, accepts it, and reports it running. */
export const turnStarts = (
  threadId: ThreadId,
  text?: string | RegExp,
  options: { readonly provider?: ProviderOps; readonly model?: string } = {},
): ReadonlyArray<Step> => {
  const { startTurn } = options.provider ?? anyProvider;
  return [
    call(startTurn, {
      threadId,
      ...(text === undefined ? {} : { text }),
      ...(options.model === undefined ? {} : { model: options.model }),
    }),
    succeed(startTurn),
    emit(ProviderEvents.turnRunning(threadId)),
  ];
};

/** The provider receives an interrupt for `threadId`'s turn, accepts it, and confirms it. */
export const turnInterrupts = (
  threadId: ThreadId,
  options: { readonly provider?: ProviderOps } = {},
): ReadonlyArray<Step> => {
  const { interruptTurn } = options.provider ?? anyProvider;
  return [
    call(interruptTurn, { threadId }),
    succeed(interruptTurn),
    emit(ProviderEvents.turnInterrupted(threadId)),
  ];
};

/** Creates `threadId` and leaves its first turn running. */
export const runningTurn = (threadId: ThreadId, prompt: string): ReadonlyArray<Step> => [
  when(Thread.create(threadId)),
  when(Thread.send(threadId, prompt)),
  ...turnStarts(threadId, prompt),
];
