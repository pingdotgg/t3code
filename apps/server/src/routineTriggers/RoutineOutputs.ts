/**
 * Typed routine outputs (docs/bots.md, "Routines and operations"): after a run completes, the host
 * posts its final answer where the routine declared. The run's model never posts these itself.
 * Each output posts at most once per run; routine_output_delivery is the marker and the record.
 */
import type { ScheduledTaskOutput } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { formatHopMarker } from "./loopGuard.ts";
import { type RoutineTriggerContext, RoutineTriggerContextJson } from "./triggerContext.ts";

export class RoutineOutputError extends Schema.TaggedError<RoutineOutputError>()(
  "RoutineOutputError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Where outputs go. Adapters (Slack, Team Relay, GitHub) register theirs at start. */
export interface OutputTargetFns {
  readonly slackPost?: (input: {
    readonly botId: string;
    readonly channel: string;
    readonly threadTs?: string;
    readonly text: string;
    /** Bot-to-bot hops this post carries; the adapter puts it in the message metadata. */
    readonly hops: number;
    readonly threadId: string;
  }) => Effect.Effect<void, RoutineOutputError>;
  readonly prComment?: (input: {
    /** The routine's project, whose forge account posts the comment. */
    readonly projectId: string;
    readonly repo: string;
    readonly pr: number;
    readonly text: string;
  }) => Effect.Effect<void, RoutineOutputError>;
  readonly teamRelayPost?: (input: {
    readonly botId: string;
    readonly groupId: string;
    readonly text: string;
    readonly hops: number;
    readonly threadId: string;
  }) => Effect.Effect<void, RoutineOutputError>;
}

export class RoutineOutputTargets extends Context.Service<
  RoutineOutputTargets,
  {
    readonly get: () => OutputTargetFns;
    readonly register: (fns: OutputTargetFns) => Effect.Effect<void>;
  }
>()("t3/routineTriggers/RoutineOutputs/RoutineOutputTargets") {}

export const makeOutputTargets = () => {
  let current: OutputTargetFns = {};
  return RoutineOutputTargets.of({
    get: () => current,
    register: Effect.fn("RoutineOutputTargets.register")((fns: OutputTargetFns) =>
      Effect.sync(() => void (current = { ...current, ...fns })),
    ),
  });
};

/** One registry per server, shared by the routine runner and the adapters that post. */
export const layer = Layer.sync(RoutineOutputTargets, makeOutputTargets);

const decodeContext = Schema.decodeUnknownOption(RoutineTriggerContextJson);

type Planned =
  | { readonly _tag: "skip"; readonly reason: string }
  | { readonly _tag: "post"; readonly post: Effect.Effect<void, RoutineOutputError> };

function plan(
  output: ScheduledTaskOutput,
  targets: OutputTargetFns,
  context: RoutineTriggerContext,
  input: { readonly answer: string; readonly threadId: string; readonly projectId: string },
): Planned {
  const hops = context.hops + 1;
  const missing = (what: string): Planned => ({ _tag: "skip", reason: `${what} is not set up` });
  switch (output.type) {
    case "none":
      return { _tag: "skip", reason: "none" };
    case "slack_post": {
      if (targets.slackPost === undefined) return missing("Slack");
      const aim =
        output.thread === "trigger"
          ? context.slack?.botId === output.botId
            ? context.slack
            : undefined
          : output.channel === undefined
            ? undefined
            : { channel: output.channel, threadTs: output.threadTs };
      if (aim === undefined)
        return { _tag: "skip", reason: "the run was not triggered from this bot's Slack" };
      return {
        _tag: "post",
        post: targets.slackPost({
          botId: output.botId,
          channel: aim.channel,
          ...(aim.threadTs === undefined ? {} : { threadTs: aim.threadTs }),
          hops,
          threadId: input.threadId,
          text: input.answer,
        }),
      };
    }
    case "pr_comment": {
      if (targets.prComment === undefined) return missing("GitHub");
      const repo = output.repo ?? context.github?.repo;
      const pr = output.pr ?? context.github?.pr;
      if (repo === undefined || pr === undefined)
        return { _tag: "skip", reason: "the run was not triggered by a pull request" };
      return {
        _tag: "post",
        post: targets.prComment({
          projectId: input.projectId,
          repo,
          pr,
          text: `${input.answer}\n\n${formatHopMarker(hops)}`,
        }),
      };
    }
    case "team_relay_post":
      if (targets.teamRelayPost === undefined) return missing("Team Relay");
      return {
        _tag: "post",
        post: targets.teamRelayPost({
          botId: output.botId,
          groupId: output.groupId,
          hops,
          threadId: input.threadId,
          text: input.answer,
        }),
      };
  }
}

export const performRoutineOutputs = Effect.fn("RoutineOutputs.perform")(function* (
  targets: RoutineOutputTargets["Service"],
  input: {
    readonly taskId: string;
    /** The run's scheduled message id: the run key its trigger context is stored under. */
    readonly messageId: string;
    readonly threadId: string;
    readonly projectId: string;
    readonly answer: string;
    readonly outputs: ReadonlyArray<ScheduledTaskOutput>;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ context_json: string }>`
    SELECT context_json FROM routine_trigger_context WHERE run_key = ${input.messageId}
  `;
  const context: RoutineTriggerContext = Option.getOrElse(
    row === undefined ? Option.none() : decodeContext(row.context_json),
    () => ({ hops: 0 }),
  );
  const fns = targets.get();
  for (const [index, output] of input.outputs.entries()) {
    if (output.type === "none") continue;
    const at = DateTime.formatIso(yield* DateTime.now);
    const claimed = yield* sql<{ output_index: number }>`
      INSERT INTO routine_output_delivery
        (message_id, output_index, task_id, output_type, outcome, error, at)
      VALUES (${input.messageId}, ${index}, ${input.taskId}, ${output.type}, 'posting', NULL, ${at})
      ON CONFLICT (message_id, output_index) DO NOTHING
      RETURNING output_index
    `;
    if (claimed.length === 0) continue;
    const planned = plan(output, fns, context, input);
    const [outcome, error] =
      planned._tag === "skip"
        ? (["skipped", planned.reason] as const)
        : yield* planned.post.pipe(
            Effect.as(["posted", null] as const),
            Effect.catchCause((cause) => {
              const error = Cause.squash(cause);
              return Effect.succeed([
                "failed",
                (error instanceof Error ? error.message : String(error)).slice(0, 300),
              ] as const);
            }),
          );
    if (outcome === "failed")
      yield* Effect.logWarning("routine output failed", {
        taskId: input.taskId,
        output: output.type,
        error,
      });
    yield* sql`
      UPDATE routine_output_delivery SET outcome = ${outcome}, error = ${error}
      WHERE message_id = ${input.messageId} AND output_index = ${index}
    `;
  }
});
