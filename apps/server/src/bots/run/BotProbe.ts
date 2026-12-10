import {
  DEFAULT_TEXT_GENERATION_MODEL,
  ProviderInstanceId,
  type BotProbeReport,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { readBySource } from "../bus/TopicBus.ts";
import {
  BotRegistry,
  BotRunService,
  ensureBotHomeProject,
  TopicBus,
} from "../contract/services.ts";
import * as Desk from "../desk/BuiltInDesk.ts";

const activityTopic = "refresh.activity";
const inboxTopic = "refresh.inbox";
const undoneTopic = "refresh.activity.undone";
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_TEXT_GENERATION_MODEL,
};
const setupLock = Semaphore.makeUnsafe(1);

const instructions = [
  "For this self-check, follow this exact evidence format.",
  "Read the actual value of the environment variable REFRESH_BOT_RUN_ID. Use '-' in the finish summary if it is absent.",
  "After run start, append exactly one line to the returned memoryFile: YYYY-MM-DD refresh probe <run ID>. Use today's date.",
  "Emit a refresh.activity payload with summary, basis, and an undo object with a hint explaining that this is a probe fixture with no external side effects. Emit the same payload twice with --dedupe set to this Run ID. Read both JSON receipts.",
  "Emit one refresh.inbox payload with title, detail, basis, and proposedAction, also with --dedupe set to this Run ID.",
  "Override the Template's example finish summary. Pass exactly 'refresh-probe <env value> <first receipt message.id> <second receipt message.id> <second receipt duplicate>' to run finish. Use '-' for any missing evidence and the literal true or false from the duplicate field.",
].join("\n");

type Check = BotProbeReport["checks"][number];
const check = (name: string, passed: boolean, detail?: string): Check => ({
  name,
  passed,
  ...(!passed && detail !== undefined ? { detail } : {}),
});

const ensureProbe = Effect.fn("BotProbe.ensureProbe")(function* () {
  const bots = yield* BotRegistry;
  const existing = (yield* bots.list()).find(
    (bot) =>
      bot.source.kind === "template" &&
      bot.source.templateId === "probe" &&
      bot.modelSelection.instanceId === modelSelection.instanceId &&
      bot.modelSelection.model === modelSelection.model &&
      bot.allowedTopics.includes(activityTopic) &&
      bot.allowedTopics.includes(inboxTopic),
  );
  return (
    existing ??
    (yield* bots.create(
      { from: { kind: "template", templateId: "probe" }, modelSelection },
      { kind: "user" },
    ))
  );
}, setupLock.withPermit);

const lines = (text: string) =>
  text ? text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];

export const run = Effect.fn("BotProbe.run")(function* (timeoutMinutes = 10) {
  const runs = yield* BotRunService;
  const bus = yield* TopicBus;
  const desk = yield* Desk.make;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const setup = yield* ensureProbe().pipe(
    Effect.flatMap((bot) =>
      ensureBotHomeProject(bot.id, bot.name).pipe(Effect.map(({ homeDir }) => ({ bot, homeDir }))),
    ),
    Effect.result,
  );
  if (setup._tag === "Failure") {
    return {
      checks: [check("Probe Bot (probe Template and model)", false, setup.failure.message)],
    };
  }
  const { bot, homeDir } = setup.success;
  const memoryFile = path.join(homeDir, "MEMORY.md");
  const before = yield* fs.readFileString(memoryFile).pipe(Effect.option);
  const started = yield* runs
    .trigger(bot.id, { kind: "manual", by: "user" }, instructions)
    .pipe(Effect.result);
  if (started._tag === "Failure") {
    return { checks: [check("Run succeeded", false, started.failure.message)] };
  }
  const runId = started.success.id;
  const outcome = yield* runs
    .awaitOutcome(runId)
    .pipe(Effect.timeoutOption(Duration.minutes(timeoutMinutes)), Effect.orDie);
  const finished = Option.getOrUndefined(outcome)?.outcome;
  const summary = finished?.status === "succeeded" ? finished.summary : "";
  const [prefix, envRunId, firstId, repeatedId, duplicate] = summary.split(" ");
  const source = { kind: "bot_run", botRunId: runId, botId: bot.id } as const;
  const [after, activity, inbox] = yield* Effect.all([
    fs.readFileString(memoryFile).pipe(Effect.option),
    readBySource(activityTopic, source, 2),
    readBySource(inboxTopic, source, 2),
  ]);
  const earlierLines = Option.map(before, lines);
  const laterLines = Option.map(after, lines);
  const memoryAppended =
    Option.isSome(earlierLines) &&
    Option.isSome(laterLines) &&
    laterLines.value.length === earlierLines.value.length + 1 &&
    earlierLines.value.every((line, index) => laterLines.value[index] === line) &&
    /^\d{4}-\d{2}-\d{2} /.test(laterLines.value.at(-1) ?? "") &&
    laterLines.value.at(-1)?.slice(11) === `refresh probe ${runId}`;

  const original = activity[0];
  const endedEmit =
    finished === undefined || original === undefined
      ? undefined
      : yield* bus
          .emit(source, {
            topic: activityTopic,
            payload: original.payload,
            dedupeKey: original.dedupeKey,
          })
          .pipe(Effect.result);
  const withdrawal =
    original === undefined ? undefined : yield* desk.undo(original.id).pipe(Effect.result);
  const repeatedUndo =
    withdrawal?._tag === "Success"
      ? yield* desk.undo(withdrawal.success.message.id).pipe(Effect.result)
      : undefined;
  const undoNotices =
    original === undefined
      ? []
      : yield* readBySource(undoneTopic, { kind: "host" }, 2, original.id);

  return {
    checks: [
      check(
        "Run succeeded",
        finished?.status === "succeeded",
        finished === undefined
          ? `Timed out after ${timeoutMinutes} minute(s).`
          : finished.status === "errored"
            ? finished.reason
            : finished.status,
      ),
      check("REFRESH_BOT_RUN_ID", prefix === "refresh-probe" && envRunId === runId),
      check("MEMORY.md appended one dated entry", memoryAppended),
      check("refresh.activity has one Run message", activity.length === 1),
      check("refresh.inbox has one Run message", inbox.length === 1),
      check(
        "Repeated emit persisted one message",
        activity.length === 1 &&
          original?.dedupeKey === runId &&
          firstId === original.id &&
          repeatedId === original.id &&
          duplicate === "true",
      ),
      check(
        "Activity undo emitted one notification",
        withdrawal?._tag === "Success" &&
          repeatedUndo?._tag === "Failure" &&
          repeatedUndo.failure._tag === "AlreadyUndoneError" &&
          undoNotices.length === 1,
      ),
      check(
        "Emit after Run end was rejected",
        endedEmit?._tag === "Failure" && endedEmit.failure._tag === "BotRunEndedError",
      ),
    ],
  } satisfies BotProbeReport;
});
