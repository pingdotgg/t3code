import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { importedMessageEvents } from "../src/orchestration-v2/importedHistory.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import * as Effect from "effect/Effect";

describe("Spec: Provider Switch & Context Handoff", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("keeps the scheduled question through a refused reply until acceptance", () => {
    const t = Thread.ref("scheduled-question");
    return story(
      Story.runningTurn(t, "Check the draft"),
      Story.emit(Provider.assistantMessage(t, "Should I publish the draft?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(
        Thread.send(t, "Check the build", {
          freshContext: true,
          scheduledTaskId: ScheduledTaskId.make("task:build"),
        }),
      ),
      Story.turnStarts(t, /Check the build/),
      Story.emit(Provider.assistantMessage(t, "Should I retry the build?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "yes")),
      Story.call(codex.startTurn, {
        threadId: t,
        text: /Should I retry the build\?[\s\S]*User message:\nyes$/,
      }),
      Story.fail(
        codex.startTurn,
        Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
      ),
      Story.runs(t, ["completed", "completed", "failed"]),
      Story.when(Thread.send(t, "yes")),
      Story.turnStarts(t, /Should I retry the build\?[\s\S]*yes$/),
      Story.emit(Provider.assistantMessage(t, "Which action do you mean?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "Retry the build")),
      Story.turnStarts(t, "Retry the build"),
      Story.emit(Provider.turnCompleted(t)),
      Story.projection(t, ({ runs }) => {
        assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[2]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[3]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[4]?.providerThreadId);
      }),
    );
  });

  it.effect("hands conversation context to the new provider and back again across switches", () => {
    const t1 = Thread.ref("round-trip-switch");
    return story(
      Story.runningTurn(t1, "investigate memory leak"),
      Story.emit(Provider.assistantMessage(t1, "Found leak in cache.ts")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Codex -> Claude: old Codex thread unloads, Claude receives the Codex handoff context.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "patch cache.ts")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /Found leak in cache\.ts[\s\S]*patch cache\.ts/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.emit(Provider.assistantMessage(t1, "Patched cache.ts cleanly")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Claude -> Codex: Claude unloads, Codex receives Claude's summary.
      Story.when(Thread.switchProvider(t1, codexModel)),
      Story.when(Thread.send(t1, "verify patch")),
      Story.call(claude.unloadThread, { threadId: t1 }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(t1, /Patched cache\.ts cleanly[\s\S]*verify patch/, {
        provider: codex,
        model: "gpt-5.4",
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
    );
  });

  const recording = ChatFileAttachment.make({
    type: "file",
    id: ChatAttachmentId.make("voice-note-12345678-1234-1234-1234-123456789abc"),
    name: "recording.wav",
    mimeType: "audio/wav",
    sizeBytes: 1,
  });

  it.effect("carries an unanswered voice note to the new provider after a usage limit", () => {
    const t1 = Thread.ref("limited-voice-note");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "", { attachments: [recording] })),
      Story.turnStarts(t1, "", { provider: codex }),
      Story.emit(
        Provider.turnFailed(t1, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),
      Story.runs(t1, ["failed"]),

      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, {
        threadId: t1,
        text: /continue$/,
        attachments: ["recording.wav"],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      // The provider drops the switched prompt, so the retry still owes the recording.
      Story.emit(Provider.turnInterrupted(t1, { promptDropped: true })),

      Story.when(Thread.send(t1, "retry")),
      Story.call(claude.startTurn, {
        threadId: t1,
        text: /retry$/,
        attachments: ["recording.wav"],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),

      // Once accepted, an unrelated question no longer carries it.
      Story.when(Thread.send(t1, "unrelated question")),
      Story.call(claude.startTurn, { threadId: t1, text: /unrelated question$/, attachments: [] }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "interrupted", "completed", "completed"]),
    );
  });

  it.effect("a merge-back with a switch does not resend a voice note a provider answered", () => {
    const parent = Thread.ref("merge-voice-parent");
    const child = Thread.ref("merge-voice-child");
    return story(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "", { attachments: [recording] })),
      Story.turnStarts(parent, "", { provider: codex }),
      Story.emit(
        Provider.turnFailed(parent, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),

      Story.when(Thread.switchProvider(parent, claudeModel)),
      Story.when(Thread.send(parent, "continue")),
      Story.call(codex.unloadThread, { threadId: parent }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, { threadId: parent, attachments: ["recording.wav"] }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, child, { title: "Spike" })),
      Story.when(Thread.send(child, "explore")),
      Story.call(claude.forkThread, { threadId: child }),
      Story.succeed(claude.forkThread),
      Story.turnStarts(child, "explore", { provider: claude }),
      Story.emit(Provider.assistantMessage(child, "FORK_FINDINGS")),
      Story.emit(Provider.turnCompleted(child)),

      Story.when(Thread.switchProvider(parent, codexModel)),
      Story.when(Thread.send(parent, "text only")),
      Story.call(claude.unloadThread, { threadId: parent }),
      Story.succeed(claude.unloadThread),
      Story.call(codex.startTurn, { threadId: parent, attachments: [] }),
      Story.succeed(codex.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(
        Provider.turnFailed(parent, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),

      Story.when(Thread.mergeBack(child, parent)),
      Story.when(Thread.switchProvider(parent, claudeModel)),
      Story.when(Thread.send(parent, "apply the fork findings")),
      Story.call(codex.unloadThread, { threadId: parent }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, {
        threadId: parent,
        text: /FORK_FINDINGS[\s\S]*apply the fork findings$/,
        attachments: [],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "finishes earlier queued turns on the current provider before handing context to a switched queued turn",
    () => {
      const t1 = Thread.ref("queued-before-switch");
      return story(
        Story.runningTurn(t1, "codex turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2")),
        Story.when(Thread.queue(t1, "claude turn 3", { modelSelection: claudeModel })),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Turn 1 completes -> turn 2 still runs on Codex first.
        Story.emit(Provider.assistantMessage(t1, "codex answer 1")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "codex turn 2", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "codex answer 2")),
        Story.emit(Provider.turnCompleted(t1)),

        // Only after Codex finishes both turns does Codex unload and hand full context to Claude.
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /codex answer 2[\s\S]*claude turn 3/, {
          provider: claude,
          model: "claude-sonnet-4-6",
        }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "changes the runtime mode during a run when only another provider's idle session detaches",
    () => {
      let claudeBusy = true;
      const fixedModeClaude = Story.make({
        name: "provider-switch-fixed-mode-claude",
        defaultModel: claudeModel,
        providers: {
          claude: {
            driver: "claudeAgent",
            capabilities: {
              sessions: {
                supportsRuntimeModeSwitchInSession: false,
                supportsMultipleProviderThreadsPerSession: false,
              },
            },
            hasPendingBackgroundWork: Effect.sync(() => claudeBusy),
          },
          codex: { driver: "codex" },
        },
      });
      const t1 = Thread.ref("runtime-mode-other-session");
      return fixedModeClaude(
        Story.runningTurn(t1, "claude turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2", { modelSelection: codexModel })),
        // Claude's background work keeps its session bound while the queued handoff runs Codex.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /codex turn 2/, { provider: fixedModeClaude.providers.codex }),
        Story.projection(t1, () => {
          claudeBusy = false;
        }),
        Story.when(Thread.setRuntimeMode(t1, "approval-required")),
        Story.projection(t1, (p) => assert.equal(p.thread.runtimeMode, "approval-required")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts a clean context boundary on freshContext and never leaks earlier runs to a later provider",
    () => {
      const t1 = Thread.ref("fresh-context-boundary");
      return story(
        Story.runningTurn(t1, "secret earlier turn"),
        Story.emit(Provider.assistantMessage(t1, "TOP_SECRET_EARLIER_CONTEXT")),
        Story.emit(Provider.turnCompleted(t1)),

        // Fresh context starts a clean boundary on Codex.
        Story.when(Thread.send(t1, "clean slate task", { freshContext: true })),
        Story.turnStarts(t1, "clean slate task", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "Fresh answer only")),
        Story.emit(Provider.turnCompleted(t1)),

        // Switching to Claude after freshContext unloads both Codex threads and hands only post-boundary context.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue after fresh")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /Fresh answer only[\s\S]*continue after fresh/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const handoff = p.contextHandoffs.at(-1);
          assert.isDefined(handoff);
          assert.notInclude(handoff.summaryText, "TOP_SECRET_EARLIER_CONTEXT");
        }),
      );
    },
  );

  it.effect(
    "hands the other bot's completed work to the next prompt once without starting a turn",
    () => {
      const bot = ThreadId.make("bot-here");
      const landed = (index: number, text: string, handoff = false) =>
        importedMessageEvents({
          prefix: handoff ? "bot-sync:handoff:bot-there" : "bot-sync:bot-there",
          threadId: bot,
          index,
          message: {
            role: handoff || index === 1 ? "assistant" : "user",
            text,
            createdAt: "2026-01-02T00:00:00.000Z",
          },
        });
      return story(
        Story.runningTurn(bot, "Remember local BLUE"),
        Story.emit(Provider.turnCompleted(bot)),
        {
          _tag: "History",
          events: [
            ...landed(0, "Ship RED"),
            ...landed(1, "RED shipped"),
            ...landed(3, "Both bots agreed: wait for approval", true),
          ],
        },
        Story.runs(bot, ["completed"]),
        Story.projection(bot, (p) => assert.equal(p.turnItems.at(-1)?.type, "assistant_message")),
        Story.when(Thread.send(bot, "Compare")),
        Story.turnStarts(
          bot,
          /history only.*do not repeat[\s\S]*Both bots agreed: wait for approval[\s\S]*bot-there[\s\S]*Ship RED[\s\S]*RED shipped[\s\S]*User message:\nCompare$/,
        ),
        Story.emit(Provider.turnCompleted(bot)),
        Story.when(Thread.send(bot, "Next")),
        Story.turnStarts(bot, "Next"),
        Story.emit(Provider.turnCompleted(bot)),
        { _tag: "History", events: landed(2, "Before clear") },
        Story.when(Thread.send(bot, "Clear", { freshContext: true })),
        Story.turnStarts(bot, "Clear"),
        Story.emit(Provider.turnCompleted(bot)),
        Story.when(Thread.send(bot, "After clear")),
        Story.turnStarts(bot, "After clear"),
        Story.emit(Provider.turnCompleted(bot)),
      );
    },
  );

  const compacted = (threadId: ThreadId, id: string, summary?: string) =>
    Provider.turnItem(threadId, {
      id,
      type: "compaction",
      driver: ProviderDriverKind.make("codex"),
      status: "completed",
      ...(summary === undefined ? {} : { summary }),
    });

  it.effect(
    "rolls the bot over to a fresh session after its provider compacts, carrying that session over",
    () => {
      const bot = ThreadId.make("bot-story-environment");
      const plain = Thread.ref("compacted-plain-thread");
      return story(
        Story.runningTurn(bot, "remember PAPAYA"),
        Story.emit(
          Provider.assistantMessage(bot, "Stored PAPAYA. I will keep it safe until you ask."),
        ),
        Story.emit(compacted(bot, "bot-compaction-1", "SUMMARY_ONE")),
        // The compacting turn finishes in its session; the message queued meanwhile starts anew.
        Story.when(Thread.queue(bot, "what was the marker?")),
        Story.emit(Provider.turnCompleted(bot)),
        Story.turnStarts(
          bot,
          /^\[T3 Code: this session continues a long-running personal assistant conversation\.[\s\S]*Summary of the previous session:\nSUMMARY_ONE\n\nTranscript of the previous session \(runs 1-1\)[\s\S]*User:\nremember PAPAYA\n\nAssistant:\nStored PAPAYA\. I will keep it …\[truncated at item [^\]]+\]\n\n[\s\S]*environmentId:"story-environment",threadId:"bot-story-environment"[\s\S]*\n\nUser message:\nwhat was the marker\?$/,
        ),
        Story.emit(Provider.assistantMessage(bot, "PAPAYA")),
        Story.emit(Provider.turnCompleted(bot)),

        // Without another compaction the new session continues.
        Story.when(Thread.send(bot, "thanks")),
        Story.turnStarts(bot, "thanks"),
        Story.emit(compacted(bot, "bot-compaction-2")),
        Story.emit(Provider.turnCompleted(bot)),

        // A message sent while idle rolls over too, carrying only the session since the last one.
        Story.when(Thread.send(bot, "next topic")),
        Story.turnStarts(
          bot,
          /^(?![\s\S]*remember PAPAYA)(?![\s\S]*Summary of the previous session)[\s\S]*\(runs 2-3\)[\s\S]*User:\nwhat was the marker\?\n\nAssistant:\nPAPAYA\n\nUser:\nthanks\n\n[\s\S]*User message:\nnext topic$/,
        ),
        Story.emit(Provider.turnCompleted(bot)),
        Story.projection(bot, (p) => {
          assert.deepEqual(
            p.turnItems.flatMap((item) =>
              item.type === "user_message" ? [item.freshContext === true] : [],
            ),
            [false, true, false, true],
          );
          assert.deepEqual(
            p.contextHandoffs.map((handoff) => [handoff.strategy, handoff.delivery?.status]),
            [
              ["full_thread_summary", "inline"],
              ["full_thread_summary", "inline"],
            ],
          );
        }),

        // Any other thread keeps its session through a compaction.
        Story.runningTurn(plain, "remember PAPAYA"),
        Story.emit(compacted(plain, "plain-compaction")),
        Story.emit(Provider.turnCompleted(plain)),
        Story.when(Thread.send(plain, "what was the marker?")),
        Story.turnStarts(plain, "what was the marker?"),
        Story.emit(Provider.turnCompleted(plain)),
      );
    },
  );

  it.effect(
    "never carries the bot's session into a /clear, and carries a refused rollover to the next provider",
    () => {
      const bot = ThreadId.make("bot-story-carry-over");
      return story(
        Story.runningTurn(bot, "remember PAPAYA"),
        Story.emit(compacted(bot, "carry-compaction-1", "SUMMARY_ONE")),
        Story.emit(Provider.turnCompleted(bot)),

        // The user's own fresh start begins bare, though the session it ends was compacted.
        Story.when(Thread.send(bot, "clean start", { freshContext: true })),
        Story.turnStarts(bot, "clean start"),
        Story.emit(Provider.turnCompleted(bot)),
        Story.projection(bot, (p) => assert.lengthOf(p.contextHandoffs, 0)),

        Story.when(Thread.send(bot, "note KIWI")),
        Story.turnStarts(bot, "note KIWI"),
        Story.emit(compacted(bot, "carry-compaction-2", "SUMMARY_TWO")),
        Story.emit(Provider.turnCompleted(bot)),

        // The rollover's prompt is refused; the carry-over waits for the turn the user sends next,
        // also on another provider.
        Story.when(Thread.send(bot, "which fruit?")),
        Story.call(Provider.startTurn, { threadId: bot, text: /SUMMARY_TWO[\s\S]*which fruit\?$/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
        ),
        Story.runs(bot, ["completed", "completed", "completed", "failed"]),
        Story.when(Thread.switchProvider(bot, claudeModel)),
        Story.when(Thread.send(bot, "try again")),
        // One Codex session per conversation: the first, the /clear one and the refused rollover.
        ...[1, 2, 3].flatMap(() => [
          Story.call(codex.unloadThread, { threadId: bot }),
          Story.succeed(codex.unloadThread),
        ]),
        Story.turnStarts(
          bot,
          /^(?![\s\S]*PAPAYA)[\s\S]*SUMMARY_TWO[\s\S]*User:\nclean start\n\nUser:\nnote KIWI[\s\S]*try again$/,
          { provider: claude },
        ),
        Story.emit(compacted(bot, "carry-compaction-3", "SUMMARY_THREE")),
        Story.emit(Provider.turnCompleted(bot)),

        // A /clear after another refused rollover drops the carry-over that waited for it.
        Story.when(Thread.send(bot, "which vegetable?")),
        Story.call(claude.startTurn, { threadId: bot, text: /SUMMARY_THREE[\s\S]*vegetable\?$/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
        ),
        Story.when(Thread.send(bot, "fresh again", { freshContext: true })),
        Story.turnStarts(bot, "fresh again", { provider: claude }),
        Story.emit(Provider.turnCompleted(bot)),
        Story.when(Thread.send(bot, "plain")),
        Story.turnStarts(bot, "plain", { provider: claude }),
        Story.emit(Provider.turnCompleted(bot)),
        Story.projection(bot, (p) => {
          // The switch also hands Claude the refused run itself, as a provider handoff.
          assert.deepEqual(
            p.contextHandoffs
              .filter((handoff) => handoff.transferId === null)
              .map((handoff) => [
                handoff.targetRunId,
                handoff.status,
                handoff.delivery?.status,
                handoff.delivery?.runId,
              ]),
            [
              [p.runs[3]?.id, "ready", "inline", p.runs[4]?.id],
              [p.runs[5]?.id, "superseded", undefined, undefined],
            ],
          );
        }),
      );
    },
  );

  it.effect(
    "rolls the bot over only for compactions of its own session, not a schedule's or a rewound turn's",
    () => {
      const bot = ThreadId.make("bot-story-own-compactions");
      return story(
        Story.runningTurn(bot, "first"),
        Story.emit(Provider.turnCompleted(bot)),
        Story.when(Thread.send(bot, "second")),
        Story.turnStarts(bot, "second"),
        Story.emit(compacted(bot, "rewound-compaction", "REWOUND_SUMMARY")),
        Story.emit(Provider.turnCompleted(bot)),
        Story.when(Thread.rollback(bot, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: bot }),
        Story.succeed(Provider.rollbackThread),
        Story.when(Thread.send(bot, "third")),
        Story.turnStarts(bot, "third"),
        Story.emit(Provider.turnCompleted(bot)),

        // A fresh-session schedule is a side conversation; its compaction leaves the bot's alone.
        Story.when(
          Thread.send(bot, "daily digest", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:bot-digest"),
          }),
        ),
        Story.turnStarts(bot, /daily digest$/),
        Story.emit(compacted(bot, "schedule-compaction", "SCHEDULE_SUMMARY")),
        Story.emit(Provider.turnCompleted(bot)),
        Story.when(Thread.send(bot, "back to us")),
        Story.turnStarts(bot, "back to us"),
        Story.emit(Provider.turnCompleted(bot)),
        Story.projection(bot, (p) => assert.lengthOf(p.contextHandoffs, 0)),
      );
    },
  );

  it.effect(
    "applies a same-provider model change on the next turn without unloading the thread",
    () => {
      const t1 = Thread.ref("same-provider-model-change");
      const nextCodexModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
      };
      return story(
        Story.runningTurn(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.setModel(t1, nextCodexModel)),
        Story.when(Thread.send(t1, "second on mini")),
        Story.turnStarts(t1, "second on mini", { provider: codex, model: "gpt-5.4-mini" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );
});

describe("Spec: Turn Lifecycle, Runtime Requests & Provider Switch", () => {
  const story = Story.make({
    name: "turn-lifecycle",
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("routes the next turn to the new provider after provider.switch", () => {
    const t1 = Thread.ref("provider-switch");
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    return story(
      Story.runningTurn(t1, "start on codex"),
      Story.emit(Provider.assistantMessage(t1, "Codex reply")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),

      // Switch thread to Claude: old Codex thread unloads, then the next turn routes to Claude.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue on claude")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),

      // Specifically assert Claude (and NOT Codex) receives the new turn with handoff context.
      Story.turnStarts(t1, /continue on claude/, { provider: claude, model: "claude-sonnet-4-6" }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });
});

/**
 * High-consequence regression guards migrated from legacy ProviderSwitch & ThreadFork suites.
 */
describe("Regressions: Provider Switch & Fork Recovery", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch-fork-regressions",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect(
    "[PR #40670] preserves handoff context on the next turn when the first switched turn fails",
    () => {
      const t1 = Thread.ref("failed-first-handoff");
      return story(
        Story.runningTurn(t1, "analyze bug"),
        Story.emit(Provider.assistantMessage(t1, "ROOT_CAUSE_XYZ")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "fix xyz")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),

        // First Claude turn fails before the provider accepts the prompt.
        Story.call(claude.startTurn, { threadId: t1, text: /ROOT_CAUSE_XYZ[\s\S]*fix xyz/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
        ),
        Story.runs(t1, ["completed", "failed"]),

        // Retry on Claude still receives the Codex handoff context.
        Story.when(Thread.send(t1, "retry fix xyz")),
        Story.turnStarts(t1, /ROOT_CAUSE_XYZ[\s\S]*retry fix xyz/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "failed", "completed"]),
      );
    },
  );

  it.effect(
    "[#22748] does not corrupt an active run when provider.switch is sent while a turn is running",
    () => {
      const t1 = Thread.ref("switch-while-running");
      return story(
        Story.runningTurn(t1, "still working on codex"),

        // Switching while a run is active is rejected rather than corrupting the live session.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.rejected("OrchestratorProviderSelectionBusyError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#58695] a provider another one compacted past starts a new session from the full handoff",
    () => {
      const t1 = Thread.ref("switch-back-after-compaction");
      return story(
        Story.runningTurn(t1, "read the big file"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue on claude")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /CODEX_FIRST_ANSWER[\s\S]*continue on claude/, { provider: claude }),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-claude",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_AFTER_COMPACTION")),
        Story.emit(Provider.turnCompleted(t1)),

        // Codex's own session still holds what Claude compacted away, so it is not resumed.
        Story.when(Thread.switchProvider(t1, codexModel)),
        Story.when(Thread.send(t1, "back on codex")),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(
          t1,
          /CODEX_FIRST_ANSWER[\s\S]*CLAUDE_AFTER_COMPACTION[\s\S]*back on codex/,
          {
            provider: codex,
          },
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.equal(p.contextHandoffs.at(-1)?.strategy, "full_thread_summary");
        }),
      );
    },
  );

  it.effect(
    "[#58695] a compaction inside a fresh-session schedule run leaves the other provider's session resumable",
    () => {
      const t1 = Thread.ref("scheduled-compaction-switch-back");
      return story(
        Story.runningTurn(t1, "read the big file"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue on claude")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /CODEX_FIRST_ANSWER[\s\S]*continue on claude/, { provider: claude }),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        // The schedule's side conversation compacts; neither ordinary session did.
        Story.when(
          Thread.send(t1, "Check the build", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:build"),
          }),
        ),
        Story.turnStarts(t1, /Check the build/, { provider: claude }),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-scheduled",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, codexModel)),
        Story.when(Thread.send(t1, "back on codex")),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(t1, /back on codex/, { provider: codex }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.equal(runs[3]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
    },
  );

  it.effect(
    "[#58695] queued turns reserved before and after another provider's compaction share one new session",
    () => {
      const t1 = Thread.ref("queued-across-compaction");
      return story(
        Story.runningTurn(t1, "first on codex"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "long claude turn")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /long claude turn/, { provider: claude }),

        // Reserved on Codex's old session, then Claude compacts, then a second Codex turn queues.
        Story.when(Thread.queue(t1, "remember code 7319", { modelSelection: codexModel })),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-claude",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.when(Thread.queue(t1, "what was the code", { modelSelection: codexModel })),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_AFTER_COMPACTION")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(
          t1,
          /CODEX_FIRST_ANSWER[\s\S]*CLAUDE_AFTER_COMPACTION[\s\S]*remember code 7319/,
          {
            provider: codex,
          },
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "what was the code", { provider: codex }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.equal(runs[3]?.providerThreadId, runs[2]?.providerThreadId);
          assert.lengthOf(
            p.contextHandoffs.filter((handoff) => handoff.targetRunId === runs[3]?.id),
            0,
          );
        }),
      );
    },
  );

  it.effect(
    "preserves inherited parent history and side-chat context across provider switches, parent rewinds, dropped prompts, forks, and /clear",
    () => {
      const parent = Thread.ref("side-chat-switch-parent");
      const side = Thread.ref("side-chat-switch-child");
      const promoted = Thread.ref("side-chat-switch-promoted");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(parent, "second parent step")),
        Story.turnStarts(parent, "second parent step"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_TURN_TWO")),
        Story.emit(Provider.turnCompleted(parent)),

        // Side chat forks natively on Codex and keeps parent rows out of its own timeline.
        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "check side detail")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*check side detail/,
        ),
        Story.emit(Provider.assistantMessage(side, "SIDE_ANSWER_BETA")),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          assert.isFalse(p.visibleTurnItems.some((row) => row.visibility === "inherited"));
        }),

        // Rewinding the parent after the side chat forked must not drop the inherited parent run.
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: parent }),
        Story.succeed(codex.rollbackThread),

        // A scheduled fresh-session run must not act as a /clear boundary or block side-chat
        // handoff redelivery when the side chat later switches providers.
        Story.when(
          Thread.send(side, "scheduled side check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:side-check"),
          }),
        ),
        Story.turnStarts(side, /scheduled side check/),
        Story.emit(Provider.assistantMessage(side, "SCHEDULED_SIDE_OK")),
        Story.emit(Provider.turnCompleted(side)),

        // Switching the side chat to Claude defers side-chat framing across a leading slash command
        // and hands over parent history, side chat turns, and framing on the first real prompt.
        Story.when(Thread.switchProvider(side, claudeModel)),
        Story.when(Thread.send(side, "/status")),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(side, "/status", { provider: claude }),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.isDefined(manual);
          assert.isUndefined(manual!.delivery);
        }),

        Story.when(Thread.send(side, "follow up on claude")),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*follow up on claude/,
          { provider: claude },
        ),
        // Dropping the switched prompt restores the side-chat context as pending for the next turn.
        Story.emit(Provider.turnInterrupted(side, { promptDropped: true })),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.isDefined(manual);
          assert.isUndefined(manual!.delivery);
        }),

        Story.when(Thread.send(side, "retry on claude")),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*retry on claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),

        // Forking the side chat into a regular thread on another provider also keeps parent history.
        Story.when(Thread.fork(side, promoted, { title: "Promoted side chat" })),
        Story.when(Thread.switchProvider(promoted, codexModel)),
        Story.when(Thread.send(promoted, "continue as main thread")),
        Story.turnStarts(
          promoted,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*continue as main thread/,
          { provider: codex },
        ),
        Story.emit(Provider.turnCompleted(promoted)),

        // /clear retires the active side-chat handoff so fresh context starts cleanly.
        Story.when(Thread.send(side, "fresh start", { freshContext: true })),
        Story.turnStarts(side, "fresh start", { provider: claude }),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.equal(manual?.status, "superseded");
        }),
      );
    },
  );

  it.effect(
    "preserves inherited parent history when a natively forked side chat rewinds all local turns before switching providers",
    () => {
      const parent = Thread.ref("side-chat-rewind-switch-parent");
      const side = Thread.ref("side-chat-rewind-switch-child");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "first side question")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*first side question/,
        ),
        Story.emit(Provider.assistantMessage(side, "SIDE_ANSWER_ROLLED_BACK")),
        Story.emit(Provider.turnCompleted(side)),

        // Rewinding the first side-chat message leaves zero non-rolled-back local runs.
        Story.when(Thread.rollback(side, 0, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: side }),
        Story.succeed(codex.rollbackThread),

        // Switching providers before re-sending must still hand over parent history and side-chat
        // framing without replaying the rolled-back local turn.
        Story.when(Thread.switchProvider(side, claudeModel)),
        Story.when(Thread.send(side, "edited first question on claude")),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          side,
          /^(?![\s\S]*SIDE_ANSWER_ROLLED_BACK)[\s\S]*PARENT_DECISION_ALPHA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*edited first question on claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),
      );
    },
  );

  it.effect(
    "preserves inherited parent history when a queued explicit-model provider switch starts after rewinding all local side-chat turns",
    () => {
      const parent = Thread.ref("side-chat-queued-rewind-parent");
      const side = Thread.ref("side-chat-queued-rewind-child");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "first side question")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*first side question/,
        ),

        // Queue a follow-up with an explicit Claude model selection while Codex is still running.
        Story.when(
          Thread.queue(side, "queued explicit claude question", { modelSelection: claudeModel }),
        ),

        // Stop Codex (holding the queue) and rewind all local turns, leaving the explicit-model
        // queued run intact.
        Story.when(Thread.stop(side)),
        Story.call(codex.interruptTurn, { threadId: side }),
        Story.succeed(codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(side)),
        Story.when(Thread.rollback(side, 0, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: side }),
        Story.succeed(codex.rollbackThread),

        // Starting the held explicit-model queued run must still hand over inherited parent history
        // and side-chat framing.
        Story.when(Thread.startQueued(side)),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*queued explicit claude question/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),
      );
    },
  );
});
