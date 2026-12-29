import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { parseSilentRoutineReply } from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as BotThreads from "./BotThreads.ts";
import { extractBotRunReply } from "./botReply.ts";
import { BOT_SEND_TO_USER_TOOL, botToolAllowed } from "./toolPolicy.ts";

/**
 * Keeps a bot thread's title on what the bot is doing, so the Bots sidebar shows it: a short status
 * when a turn starts and what it did when the turn completes, from the text generation model.
 */
export class BotActivity extends Context.Service<
  BotActivity,
  {
    /** Best effort and slow (a model call); callers fork it. Never fails. */
    readonly observe: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/bots/BotActivity") {}

type Phase = "start" | "finish";

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const REQUEST_MAX_CHARS = 2_000;
const REPLY_MAX_CHARS = 400;
const TITLE_MAX_CHARS = 60;

// The title prompt lets these win over its own rules, so the thread-title model writes a status.
const INSTRUCTIONS: Record<Phase, string> = {
  start:
    "This is not a thread title. It is a live status line for an AI assistant (a bot) shown in a sidebar. " +
    'Say what the bot is doing right now for this request, 3-6 words, starting with an -ing verb, such as "Checking Q4 marketing notes" or "Drafting follow-up email". ' +
    "No quotes, no trailing punctuation, never the bot's name. Set needsRefinement to false.",
  finish:
    "This is not a thread title. It is a status line for an AI assistant (a bot) shown in a sidebar after it finished a request. " +
    'Say what the bot did or found, 3-7 words, in the past tense, such as "Found 2 urgent client emails" or "Drafted follow-up email". ' +
    "Prefer a concrete finding from the reply over restating the request. No quotes, no trailing punctuation, never the bot's name. Set needsRefinement to false.",
};

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const cleanTitle = (raw: string) =>
  clip(
    raw
      .replaceAll(/\s+/gu, " ")
      .trim()
      .replace(/^["'“”‘’`]+|["'“”‘’`]+$/gu, "")
      .replace(/[.!?:;,]+$/u, "")
      .trim(),
    TITLE_MAX_CHARS,
  );

/** Later runs win, and a run's finish wins over its own start, whatever order the fibers run in. */
const rank = (run: Pick<OrchestrationV2Run, "ordinal">, phase: Phase) =>
  run.ordinal * 2 + (phase === "finish" ? 1 : 0);

const make = Effect.gen(function* () {
  const textGeneration = yield* TextGeneration.TextGeneration;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const botThreads = yield* BotThreads.BotThreads;
  // Highest status claimed per bot thread; in memory, as a missed update only costs a stale line.
  const latest = yield* Ref.make(new Map<ThreadId, number>());

  const isLatest = (threadId: ThreadId, claim: number) =>
    Ref.get(latest).pipe(Effect.map((current) => current.get(threadId) === claim));

  const describe = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    phase: Phase,
    claim: number,
    toolOnlyComms: boolean,
  ) {
    const { thread, messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const request = messages[0]?.text.trim() ?? "";
    let message = clip(request, REQUEST_MAX_CHARS);
    if (phase === "finish") {
      const replies = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRunIds: [run.id],
        messageRoles: ["assistant"],
        turnItemRunId: run.id,
        turnItemTypes: ["dynamic_tool"],
      });
      const trigger = messages[0];
      const automatedWake =
        trigger?.scheduledTaskId !== undefined ||
        (run.userMessageId.startsWith("bot-wake:") &&
          !/^bot-wake:.+:onboarding(?::|$)/u.test(run.userMessageId));
      const reply = extractBotRunReply({
        turnItems: replies.turnItems,
        messages: replies.messages,
        allowAssistantFallback: !(toolOnlyComms && automatedWake),
      })?.text;
      // Nothing said, or a routine that chose to stay quiet: the start status stays.
      if (reply === undefined || parseSilentRoutineReply(reply).silent) return;
      message = `Request:\n${message}\n\nThe bot's reply (excerpt):\n${clip(reply.trim(), REPLY_MAX_CHARS)}`;
    }
    if (request === "" && phase === "start") return;

    const project = yield* projects.get(thread.projectId);
    const cwd =
      thread.worktreePath ?? (Option.isSome(project) ? project.value.workspaceRoot : undefined);
    if (cwd === undefined) return;
    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings,
      thread.projectId,
    ).settings;
    const result = yield* textGeneration.generateThreadTitle({
      cwd,
      message,
      // Bot chats are not about source control; an empty context skips link lookups.
      linkedContext: "",
      instructions: INSTRUCTIONS[phase],
      modelSelection: settings.textGenerationModelSelection,
      projectId: thread.projectId,
    });
    const title = cleanTitle(result.title);
    if (title === "" || title === "New thread") return;
    // A newer turn, or this turn's finish, claimed the line while the model was answering.
    if (!(yield* isLatest(threadId, claim))) return;
    const current = yield* projections.findThread(threadId);
    if (current === null || current.title === title) return;
    yield* engine.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`bot-activity:${run.id}:${phase}`),
      threadId,
      title,
    });
  });

  const observe: BotActivity["Service"]["observe"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated") return;
      const run = event.payload;
      const phase: Phase | undefined = ACTIVE_RUN_STATUSES.has(run.status)
        ? "start"
        : run.status === "completed"
          ? "finish"
          : undefined;
      if (phase === undefined) return;
      const claim = rank(run, phase);
      // Most updates repeat a status already claimed; they stop here, before any lookup.
      const seen = (yield* Ref.get(latest)).get(event.threadId);
      if (seen !== undefined && seen >= claim) return;
      const policy = yield* botThreads.forThread(event.threadId);
      if (policy === undefined) return;
      const claimed = yield* Ref.modify(latest, (current) => {
        const previous = current.get(event.threadId);
        if (previous !== undefined && previous >= claim) return [false, current];
        return [true, new Map(current).set(event.threadId, claim)];
      });
      if (!claimed) return;
      const toolOnlyComms =
        policy.ownerChat === true && botToolAllowed(policy.toolPolicy, BOT_SEND_TO_USER_TOOL);
      yield* describe(event.threadId, run, phase, claim, toolOnlyComms);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("updating a bot's activity status failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  return BotActivity.of({ observe });
});

export const layer = Layer.effect(BotActivity, make);
