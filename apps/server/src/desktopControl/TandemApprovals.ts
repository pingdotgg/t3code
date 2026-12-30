/**
 * The check on steps that can't be undone (docs/internals/26_tandem-turns-redesign.md): a bubble's
 * call of one of The Hub's own tools runs only with an approval on record. The live session keeps
 * the records; no tool can write one.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemIrreversibleAction } from "@t3tools/contracts/tandemSession";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

/** The Hub's tools that send, delete or change access. `t3_thread_send` asks for itself. */
const IRREVERSIBLE_TOOLS: Readonly<Record<string, TandemIrreversibleAction>> = {
  t3_messaging_send: "send",
  slack_send_message: "send",
  t3_bot_message: "send",
  t3_bot_message_owner: "send",
  t3_thread_send_attachments: "send",
  t3_feedback: "send",
  create_issue: "send",
  comment_on_issue: "send",
  pull_request_create: "send",
  pull_request_respond: "send",
  pull_request_review: "send",
  t3_project_delete: "delete",
  delete_scheduled_task: "delete",
  t3_widget_delete: "delete",
  t3_bot_forget: "delete",
  t3_environment_link: "change-access",
  t3_environment_unlink: "change-access",
  t3_mcp_server_update: "change-access",
};

export const irreversibleAction = (tool: string): TandemIrreversibleAction | undefined =>
  Object.hasOwn(IRREVERSIBLE_TOOLS, tool) ? IRREVERSIBLE_TOOLS[tool] : undefined;

export interface StepCall {
  readonly threadId: ThreadId;
  readonly action: TandemIrreversibleAction;
  readonly tool: string;
  /** What the tool was called with. For the orchestrator only, never for a log. */
  readonly input: unknown;
}

/** `free`: not a bubble's call, so nothing to check. */
export type Verdict = "free" | "approved" | "refused";

/** What a bubble reads when its step had no approval. */
export const NOT_APPROVED =
  "Not done: this can't be undone, and the user has not approved it yet. Tandem knows what you want to do and asks them if it has to. Don't try another way. Tell them with tandem_speak_reply what is ready if you haven't, then end your turn: once they approve, you get a message that starts with [Approved by the user].";

interface Answers {
  readonly check: (call: StepCall) => Effect.Effect<Verdict>;
  readonly declined: (approvalId: string) => Effect.Effect<void>;
}

export class TandemApprovals extends Context.Service<
  TandemApprovals,
  {
    /** The session answers the checks from now on. */
    readonly serve: (answers: Answers) => Effect.Effect<void>;
    readonly check: (call: StepCall) => Effect.Effect<Verdict>;
    /** The user said no to an approval without a word: they closed the window it stood beside. */
    readonly declined: (approvalId: string) => Effect.Effect<void>;
    /** A version of an approval is on screen. */
    readonly shown: (approvalId: string, version: number) => Effect.Effect<void>;
    /** The version of each approval that was on screen at a time, in ms since the epoch. */
    readonly seenAt: (at: number) => Effect.Effect<(approvalId: string) => number | undefined>;
  }
>()("t3/desktopControl/TandemApprovals") {}

const make = Effect.gen(function* () {
  const session = yield* Ref.make<Answers>({
    check: () => Effect.succeed("free"),
    declined: () => Effect.void,
  });
  const sightings = yield* Ref.make<
    ReadonlyArray<{ readonly approvalId: string; readonly version: number; readonly at: number }>
  >([]);

  return TandemApprovals.of({
    serve: Effect.fn("TandemApprovals.serve")((answers) => Ref.set(session, answers)),
    check: Effect.fn("TandemApprovals.check")((call) =>
      Effect.flatMap(Ref.get(session), ({ check }) => check(call)),
    ),
    declined: Effect.fn("TandemApprovals.declined")((approvalId) =>
      Effect.flatMap(Ref.get(session), ({ declined }) => declined(approvalId)),
    ),
    shown: Effect.fn("TandemApprovals.shown")(function* (approvalId, version) {
      const at = yield* Clock.currentTimeMillis;
      yield* Ref.update(sightings, (all) => [...all.slice(-200), { approvalId, version, at }]);
    }),
    seenAt: Effect.fn("TandemApprovals.seenAt")((at) =>
      Effect.map(Ref.get(sightings), (all) => (approvalId: string) => {
        const own = all.filter((one) => one.approvalId === approvalId);
        // A yes from just before the first one appeared can only mean that one.
        return (own.findLast((one) => one.at <= at) ?? own[0])?.version;
      }),
    ),
  });
});

export const layer = Layer.effect(TandemApprovals, make);
