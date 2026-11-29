import { WorkflowQuestion, WorkflowHook, WorkflowRun, WorkflowStep } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Command } from "effect/cli";

import {
  printJson,
  reportThreadErrors,
  type ThreadTools,
  ThreadUsageError,
  withThreadTools,
} from "./threadRuntime.ts";
import type {
  startCommandConfig,
  listCommandConfig,
  showCommandConfig,
  resumeCommandConfig,
  cancelCommandConfig,
  signalCommandConfig,
  withdrawCommandConfig,
  questionsCommandConfig,
  hooksCommandConfig,
  storeListCommandConfig,
  storeSetCommandConfig,
  storeDeleteCommandConfig,
} from "./workflow.ts";

const RunResult = Schema.Struct({ run: WorkflowRun, steps: Schema.Array(WorkflowStep) });

const RunsResult = Schema.Struct({ runs: Schema.Array(WorkflowRun) });

const QuestionsResult = Schema.Struct({ questions: Schema.Array(WorkflowQuestion) });

const HooksResult = Schema.Struct({ hooks: Schema.Array(WorkflowHook) });

const WithdrawResult = Schema.Struct({
  ...RunResult.fields,
  withdrawal: Schema.Literals(["withdrawn", "not_open"]),
});

const ThreadTitleResult = Schema.Struct({ thread: Schema.Struct({ title: Schema.String }) });
const SignalResult = Schema.Struct({
  delivery: Schema.Literals(["delivered", "buffered"]),
  alreadyDelivered: Schema.optional(Schema.Boolean),
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

const jsonArgument = (text: string, what: string) =>
  decodeJson(text).pipe(
    Effect.mapError(() => new ThreadUsageError({ detail: `${what} is not valid JSON.` })),
  );

const runLine = (run: WorkflowRun) =>
  [run.runId, run.status.padEnd(9), run.workflow, run.title, run.detail ?? ""].join("  ").trimEnd();

const printRun = Effect.fn("cli.workflow.printRun")(function* (
  result: typeof RunResult.Type,
  json: boolean,
) {
  if (json) return yield* printJson(result);
  yield* Console.log(runLine(result.run));
  for (const step of result.steps) {
    yield* Console.log(
      `  ${step.status.padEnd(9)}  ${step.kind.padEnd(5)}  ${step.name}${
        step.attempts > 1 ? `  (${step.attempts} tries)` : ""
      }${step.environmentId === null ? "" : `  in ${step.environmentId}`}${
        step.detail === null ? "" : `  ${step.detail}`
      }`,
    );
  }
  if (result.run.result !== null) yield* printJson(result.run.result);
});

const readRun = (tools: ThreadTools, runId: string) =>
  tools.call("t3_workflow", { action: "read", runId }, RunResult);

const noOpReason = (action: "resume" | "cancel", run: WorkflowRun) => {
  if (action === "cancel") {
    return run.endedAt === null
      ? undefined
      : `Run ${run.runId} is ${run.status}; nothing to cancel.`;
  }
  return run.status === "paused"
    ? undefined
    : `Run ${run.runId} is ${run.status}; nothing to resume.`;
};

const steer = Effect.fn("cli.workflow.steer")(function* (
  tools: ThreadTools,
  action: "resume" | "cancel",
  flags: { readonly run: string; readonly json: boolean; readonly reason: Option.Option<string> },
) {
  const before = yield* readRun(tools, flags.run);
  const skipped = noOpReason(action, before.run);
  if (skipped !== undefined) {
    // Stderr, so --json output stays the run alone.
    yield* Console.error(skipped);
    return yield* printRun(before, flags.json);
  }
  const after = yield* tools.call(
    "t3_workflow",
    {
      action,
      runId: flags.run,
      ...(Option.isSome(flags.reason) ? { reason: flags.reason.value } : {}),
    },
    RunResult,
  );
  yield* printRun(after, flags.json);
});

const StoreResult = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })),
});

export const startCommandHandler = Effect.fn("cli.workflow.start")(function* (
  flags: Command.Command.Config.Infer<typeof startCommandConfig>,
) {
  const input = yield* jsonArgument(flags.input, "--input");
  if (flags.key.trim() === "") {
    return yield* new ThreadUsageError({ detail: "--key cannot be blank." });
  }
  yield* withThreadTools(
    flags,
    Effect.fn("cli.workflow.start")(function* (tools) {
      const started = yield* tools.call(
        "t3_workflow",
        { action: "start", workflow: flags.workflow, input, idempotencyKey: flags.key },
        RunResult,
      );
      yield* printRun(started, flags.json);
    }),
  );
}, reportThreadErrors);

export const listCommandHandler = (flags: Command.Command.Config.Infer<typeof listCommandConfig>) =>
  withThreadTools(
    flags,
    Effect.fn("cli.workflow.list")(function* (tools) {
      const { runs } = yield* tools.call(
        "t3_workflow",
        {
          action: "list",
          ...(Option.isSome(flags.status) ? { status: flags.status.value } : {}),
          ...(Option.isSome(flags.tag) ? { tag: flags.tag.value } : {}),
          ...(Option.isSome(flags.subject) ? { subject: flags.subject.value } : {}),
        },
        RunsResult,
      );
      // A workflow skips what was never its to do, and that is most of what a trigger brings.
      const listed = Option.isSome(flags.status)
        ? runs
        : runs.filter((run) => run.status !== "skipped" || run.parentRunId !== null);
      if (flags.json) return yield* printJson(listed);
      for (const run of listed) yield* Console.log(runLine(run));
    }),
  ).pipe(reportThreadErrors);

export const showCommandHandler = (flags: Command.Command.Config.Infer<typeof showCommandConfig>) =>
  withThreadTools(
    flags,
    Effect.fn("cli.workflow.show")(function* (tools) {
      yield* printRun(yield* readRun(tools, flags.run), flags.json);
    }),
  ).pipe(reportThreadErrors);

export const resumeCommandHandler = (
  flags: Command.Command.Config.Infer<typeof resumeCommandConfig>,
) =>
  withThreadTools(flags, (tools) =>
    steer(tools, "resume", { ...flags, reason: Option.none() }),
  ).pipe(reportThreadErrors);

export const cancelCommandHandler = (
  flags: Command.Command.Config.Infer<typeof cancelCommandConfig>,
) => withThreadTools(flags, (tools) => steer(tools, "cancel", flags)).pipe(reportThreadErrors);

export const signalCommandHandler = Effect.fn("cli.workflow.signal")(function* (
  flags: Command.Command.Config.Infer<typeof signalCommandConfig>,
) {
  const value = yield* jsonArgument(flags.value, "The value");
  const byRun = Option.isSome(flags.run) || Option.isSome(flags.wait);
  const byChannel = Option.isSome(flags.workflow) || Option.isSome(flags.channel);
  if (byRun && byChannel) {
    return yield* new ThreadUsageError({
      detail: "Address a signal with --run and --wait, or with --workflow and --channel, not both.",
    });
  }
  const completeRun = Option.isSome(flags.run) && Option.isSome(flags.wait);
  const completeChannel = Option.isSome(flags.workflow) && Option.isSome(flags.channel);
  if (!completeRun && !completeChannel) {
    return yield* new ThreadUsageError({
      detail: "Address a signal with --run and --wait, or with --workflow and --channel.",
    });
  }
  // An agent answers through this command, so its answer is named after its thread.
  const callingThread = (yield* HostProcess.Environment).T3CODE_THREAD_ID?.trim();
  const threadTitle =
    callingThread === undefined || callingThread === ""
      ? undefined
      : yield* withThreadTools({ ...flags, json: false }, (tools) =>
          tools.call(
            "t3_thread_read",
            { threadId: callingThread, limit: 1, runLimit: 1 },
            ThreadTitleResult,
          ),
        ).pipe(
          Effect.map(({ thread }) => thread.title.trim()),
          Effect.orElseSucceed(() => undefined),
        );
  yield* withThreadTools(
    // Named on the answer to a question it sends.
    { ...flags, json: false, clientLabel: threadTitle || "t3 workflow signal" },
    Effect.fn("cli.workflow.signal")(function* (tools) {
      const { delivery, alreadyDelivered } = yield* tools.call(
        "t3_workflow",
        {
          action: "signal",
          value,
          ...(Option.isSome(flags.run) ? { runId: flags.run.value } : {}),
          ...(Option.isSome(flags.wait) ? { wait: flags.wait.value } : {}),
          ...(Option.isSome(flags.workflow) ? { workflow: flags.workflow.value } : {}),
          ...(Option.isSome(flags.channel) ? { channel: flags.channel.value } : {}),
          ...(Option.isSome(flags.id) ? { signalId: flags.id.value } : {}),
        },
        SignalResult,
      );
      yield* Console.log(
        alreadyDelivered === true
          ? "Already delivered."
          : delivery === "delivered"
            ? "Delivered."
            : "Kept until a run waits for it.",
      );
    }),
  );
}, reportThreadErrors);

export const withdrawCommandHandler = (
  flags: Command.Command.Config.Infer<typeof withdrawCommandConfig>,
) =>
  withThreadTools(
    flags,
    Effect.fn("cli.workflow.withdraw")(function* (tools) {
      const { withdrawal, ...result } = yield* tools.call(
        "t3_workflow",
        {
          action: "withdraw",
          runId: flags.run,
          wait: flags.wait,
          ...(Option.isSome(flags.reason) ? { reason: flags.reason.value } : {}),
        },
        WithdrawResult,
      );
      if (withdrawal === "not_open") {
        // Stderr, so --json output stays the run alone.
        yield* Console.error(
          `Run ${flags.run} has no open question "${flags.wait}"; nothing to withdraw.`,
        );
      }
      yield* printRun(result, flags.json);
    }),
  ).pipe(reportThreadErrors);

export const questionsCommandHandler = (
  flags: Command.Command.Config.Infer<typeof questionsCommandConfig>,
) =>
  withThreadTools(
    flags,
    Effect.fn("cli.workflow.questions")(function* (tools) {
      const { questions } = yield* tools.call(
        "t3_workflow",
        { action: "questions", ...(Option.isSome(flags.kind) ? { kind: flags.kind.value } : {}) },
        QuestionsResult,
      );
      if (flags.json) return yield* printJson(questions);
      for (const question of questions) {
        yield* Console.log(
          [question.runId, question.name, question.kind ?? ""].join("  ").trimEnd(),
        );
        yield* printJson(question.request);
      }
    }),
  ).pipe(reportThreadErrors);

export const hooksCommandHandler = (
  flags: Command.Command.Config.Infer<typeof hooksCommandConfig>,
) =>
  withThreadTools(
    flags,
    Effect.fn("cli.workflow.hooks")(function* (tools) {
      const { hooks } = yield* tools.call("t3_workflow", { action: "hooks" }, HooksResult);
      if (flags.json) return yield* printJson(hooks);
      for (const hook of hooks) {
        yield* Console.log(`${hook.workflow}  ${hook.name}  ${hook.path}`);
      }
    }),
  ).pipe(reportThreadErrors);

export const storeListCommandHandler = (
  flags: Command.Command.Config.Infer<typeof storeListCommandConfig>,
) =>
  withThreadTools(
    flags,
    Effect.fn("cli.workflow.store.list")(function* (tools) {
      const { entries } = yield* tools.call(
        "t3_workflow",
        { action: "store", ...(flags.prefix === "" ? {} : { key: flags.prefix }) },
        StoreResult,
      );
      if (flags.json) return yield* printJson(entries);
      for (const entry of entries) {
        yield* Console.log(entry.key);
        yield* printJson(entry.value);
      }
    }),
  ).pipe(reportThreadErrors);

export const storeSetCommandHandler = Effect.fn("cli.workflow.storeSet")(function* (
  flags: Command.Command.Config.Infer<typeof storeSetCommandConfig>,
) {
  const value = yield* jsonArgument(flags.value, "The value");
  yield* withThreadTools(
    { ...flags, json: false },
    Effect.fn("cli.workflow.store.set")(function* (tools) {
      yield* tools.call("t3_workflow", { action: "store_set", key: flags.key, value }, StoreResult);
      yield* Console.log(`Set ${flags.key}.`);
    }),
  );
}, reportThreadErrors);

export const storeDeleteCommandHandler = (
  flags: Command.Command.Config.Infer<typeof storeDeleteCommandConfig>,
) =>
  withThreadTools(
    { ...flags, json: false },
    Effect.fn("cli.workflow.store.delete")(function* (tools) {
      yield* tools.call("t3_workflow", { action: "store_delete", key: flags.key }, StoreResult);
      yield* Console.log(`Deleted ${flags.key}.`);
    }),
  ).pipe(reportThreadErrors);
