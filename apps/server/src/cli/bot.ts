import { BotProbeReport, REFRESH_BOTS_MCP_TOOL, type RefreshBotsRequest } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { baseDirFlag } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

type BotRequest = typeof RefreshBotsRequest.Encoded;

const runFlag = Flag.String("run").pipe(Flag.optional);
const decodePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

const callBot = (baseDir: Option.Option<string>, request: BotRequest, json = false) =>
  withThreadTools({ baseDir, json, clientLabel: "refresh bot CLI" }, (tools) =>
    tools
      .call(REFRESH_BOTS_MCP_TOOL, request, Schema.Struct({ result: Schema.Json }))
      .pipe(Effect.flatMap(({ result }) => printJson(result))),
  );

const runIdentity = (run: Option.Option<string>, env: Record<string, string | undefined>) =>
  Option.getOrUndefined(run) ?? env.REFRESH_BOT_RUN_ID?.trim();

// DD-782 List, Run receipts and trigger.
const listCommand = Command.make("list", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("List Bots."),
  Command.withHandler(({ baseDir }) =>
    callBot(baseDir, { action: "list" }).pipe(reportThreadErrors),
  ),
);

const scheduleToggleCommand = (action: "enable" | "disable") =>
  Command.make(action, {
    baseDir: baseDirFlag,
    botId: Argument.String("botId"),
    scheduleId: Argument.String("scheduleId"),
  }).pipe(
    Command.withDescription(
      action === "enable" ? "Enable a Bot Schedule." : "Disable a Bot Schedule.",
    ),
    Command.withHandler(({ baseDir, botId, scheduleId }) =>
      callBot(baseDir, {
        action: "setScheduleEnabled",
        botId,
        scheduleId,
        enabled: action === "enable",
      }).pipe(reportThreadErrors),
    ),
  );

const scheduleCommand = Command.make("schedule").pipe(
  Command.withDescription("Manage Bot Schedules."),
  Command.withSubcommands([scheduleToggleCommand("enable"), scheduleToggleCommand("disable")]),
);

const runStartCommand = Command.make("start", {
  baseDir: baseDirFlag,
  run: runFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Get a Bot Run's start receipt."),
  Command.withHandler(({ baseDir, run, json }) =>
    Effect.gen(function* () {
      const runId = runIdentity(run, yield* HostProcess.Environment);
      yield* callBot(baseDir, { action: "runStart", ...(runId ? { runId } : {}) }, json);
    }).pipe(reportThreadErrors),
  ),
);

const runFinishCommand = Command.make("finish", {
  baseDir: baseDirFlag,
  run: runFlag,
  summary: Flag.String("summary"),
}).pipe(
  Command.withDescription("Submit a Bot Run's finish receipt."),
  Command.withHandler(({ baseDir, run, summary }) =>
    Effect.gen(function* () {
      const runId = runIdentity(run, yield* HostProcess.Environment);
      yield* callBot(baseDir, { action: "runFinish", summary, ...(runId ? { runId } : {}) });
    }).pipe(reportThreadErrors),
  ),
);

const runCommand = Command.make("run").pipe(
  Command.withDescription("Submit Bot Run receipts."),
  Command.withSubcommands([runStartCommand, runFinishCommand]),
);

const triggerCommand = Command.make("trigger", {
  baseDir: baseDirFlag,
  botId: Argument.String("botId"),
  input: Flag.String("input").pipe(Flag.optional),
  wait: Flag.Boolean("wait").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Trigger a Bot Run."),
  Command.withHandler(({ baseDir, botId, input, wait }) =>
    callBot(baseDir, {
      action: "trigger",
      botId,
      wait,
      ...(Option.isSome(input) ? { input: input.value } : {}),
    }).pipe(reportThreadErrors),
  ),
);

// DD-781 Emit from the current Run or conversation.
const emitCommand = Command.make("emit", {
  baseDir: baseDirFlag,
  topic: Argument.String("topic"),
  payload: Argument.String("json"),
  dedupe: Flag.String("dedupe").pipe(Flag.optional),
  run: runFlag,
}).pipe(
  Command.withDescription("Emit a topic message."),
  Command.withHandler(({ baseDir, topic, payload, dedupe, run }) =>
    Effect.gen(function* () {
      const value = yield* decodePayload(payload).pipe(
        Effect.mapError(() => new ThreadUsageError({ detail: "The topic payload must be JSON." })),
      );
      const env = yield* HostProcess.Environment;
      const runId = runIdentity(run, env);
      const threadId = env.T3CODE_THREAD_ID?.trim();
      yield* callBot(baseDir, {
        action: "emit",
        topic,
        payload: value,
        ...(runId ? { runId } : threadId ? { threadId } : {}),
        ...(Option.isSome(dedupe) ? { dedupeKey: dedupe.value } : {}),
      });
    }).pipe(reportThreadErrors),
  ),
);

// DD-786 Run the probe.
export const printProbeReport = Effect.fn("cli.bot.printProbeReport")(function* (
  report: BotProbeReport,
) {
  for (const check of report.checks) {
    yield* Console.log(
      `${check.passed ? "PASS" : "FAIL"} ${check.name}${check.detail ? ` (${check.detail})` : ""}`,
    );
  }
  const failures = report.checks.filter((check) => !check.passed);
  if (failures.length > 0) {
    return yield* new ThreadUsageError({
      detail: `Probe failed: ${failures.map(({ name }) => name).join(", ")}.`,
    });
  }
});

const probeCommand = Command.make("probe", {
  baseDir: baseDirFlag,
  timeout: Flag.Int("timeout").pipe(Flag.optional, Flag.withDescription("Timeout in minutes.")),
}).pipe(
  Command.withDescription("Check the Bot lifecycle on a running Refresh server."),
  Command.withHandler(({ baseDir, timeout }) =>
    withThreadTools({ baseDir, json: true, clientLabel: "refresh bot probe" }, (tools) =>
      tools
        .call(
          REFRESH_BOTS_MCP_TOOL,
          { action: "probe", ...(Option.isSome(timeout) ? { timeoutMinutes: timeout.value } : {}) },
          Schema.Struct({ result: BotProbeReport }),
        )
        .pipe(Effect.flatMap(({ result }) => printProbeReport(result))),
    ).pipe(reportThreadErrors),
  ),
);

export const botCommand = Command.make("bot").pipe(
  Command.withDescription("Manage Refresh Bots."),
  Command.withSubcommands([
    listCommand,
    runCommand,
    emitCommand,
    triggerCommand,
    probeCommand,
    scheduleCommand,
  ]),
);
