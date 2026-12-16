import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../Story.ts";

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
    "rolls the bot over to a fresh session after its provider compacts, carrying that session over",
    () => {
      const bot = ThreadId.make("bot-story-environment");
      const plain = Thread.ref("compacted-plain-thread");
      const compacted = (threadId: ThreadId, id: string, summary?: string) =>
        Provider.turnItem(threadId, {
          id,
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status: "completed",
          ...(summary === undefined ? {} : { summary }),
        });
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
