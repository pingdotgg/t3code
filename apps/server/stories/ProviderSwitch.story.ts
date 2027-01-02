import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ScheduledTaskId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import type { ProviderEventBuilder } from "../testkit/story/ProviderEvents.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import * as Effect from "effect/Effect";

const recording = ChatFileAttachment.make({
  type: "file",
  id: ChatAttachmentId.make("voice-note-12345678-1234-1234-1234-123456789abc"),
  name: "recording.wav",
  mimeType: "audio/wav",
  sizeBytes: 1,
});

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

  const daily = { freshContext: true, scheduledTaskId: ScheduledTaskId.make("task:daily") };

  const askToDelete = (t: ThreadId, id = "ask"): ProviderEventBuilder => {
    const request = Provider.userInputRequest(t, { id, responseMode: "message" });
    const questions = [{ id: "q", header: "Clean up", question: "Delete these?", options: [] }];
    return {
      ...request,
      build: (turn, ctx) =>
        Effect.map(request.build(turn, ctx), (built) => ({
          ...built,
          events: built.events.map((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
              ? { ...event, turnItem: { ...event.turnItem, questions } }
              : event,
          ),
        })),
    };
  };

  const scheduledRunAsks = (t: ThreadId) =>
    [
      Story.runningTurn(t, "plan the release"),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "check the branches", daily)),
      Story.turnStarts(t, /check the branches/),
      Story.emit(askToDelete(t)),
      Story.emit(Provider.assistantMessage(t, "REPORT_1")),
      Story.emit(Provider.turnCompleted(t)),
    ] as const;

  it.effect(
    "[#63583] the answer to a scheduled run's question continues the session that asked",
    () => {
      const t = Thread.ref("scheduled-ask");
      return story(
        ...scheduledRunAsks(t),
        Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
        Story.turnStarts(t, /Delete these\?\nYes$/),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("[#63583] the answer to a scheduled run's question does not quote a later run", () => {
    const t = Thread.ref("scheduled-ask-rerun");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.send(t, "check the branches", daily)),
      Story.turnStarts(t, /check the branches/),
      Story.emit(Provider.assistantMessage(t, "REPORT_2")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.turnStarts(t, /^(?![\s\S]*REPORT_2)[\s\S]*Delete these\?\nYes$/),
    );
  });

  it.effect(
    "[#63583] an answer given during a conversation turn waits for the session that asked",
    () => {
      const t = Thread.ref("scheduled-ask-busy");
      return story(
        ...scheduledRunAsks(t),
        Story.when(Thread.send(t, "keep planning")),
        Story.turnStarts(t, /keep planning$/),
        Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /Delete these\?\nYes$/),
        Story.emit(Provider.assistantMessage(t, "Deleted A. Delete B too?")),
        Story.emit(Provider.turnCompleted(t)),
        // The conversation never saw the session's reply, so a bare "yes" needs it quoted.
        Story.when(Thread.send(t, "yes")),
        Story.turnStarts(t, /Deleted A\. Delete B too\?[\s\S]*User message:\nyes$/),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
          assert.equal(runs[4]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("[#63583] resuming a stopped answer turn stays on the session that asked", () => {
    const t = Thread.ref("scheduled-ask-resume");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.emit(Provider.turnInterrupted(t, { promptDropped: true })),
      Story.when(Thread.continue(t)),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
      }),
    );
  });

  it.effect("[#65699] Send now on a queued answer keeps it for the session that asked", () => {
    const t = Thread.ref("scheduled-ask-promote");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.send(t, "keep planning")),
      Story.turnStarts(t, /keep planning$/),
      Story.when(Thread.queue(t, "then summarize")),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      // A turn on another session can't take the answer, so Send now only moves it to the front.
      Story.when(Thread.promoteQueued(t, 1)),
      Story.when(Thread.promoteQueued(t)),
      Story.rejected("OrchestratorDispatchError", /An answer to a scheduled task's question/),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, "then summarize"),
      Story.projection(t, ({ runs, messages }) => {
        const sessionOf = (prompt: RegExp) =>
          runs.find((run) =>
            prompt.test(messages.find((message) => message.id === run.userMessageId)?.text ?? ""),
          )?.providerThreadId;
        assert.equal(sessionOf(/Delete these\?/), runs[1]?.providerThreadId);
        assert.equal(sessionOf(/^then summarize$/), runs[0]?.providerThreadId);
      }),
    );
  });

  it.effect(
    "[#63779] the answer to the chat's own question quotes a scheduled report only beside a typed reply",
    () => {
      const t = Thread.ref("chat-ask");
      const refused = Provider.startError("rate limit exceeded", { refusedBeforePrompt: true });
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.emit(askToDelete(t, "first")),
        Story.emit(askToDelete(t, "second")),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "check the branches", daily)),
        Story.turnStarts(t, /check the branches/),
        Story.emit(Provider.assistantMessage(t, "REPORT_1")),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.respond(t, "first", { answers: { q: "Yes" } })),
        Story.call(codex.startTurn, {
          threadId: t,
          text: /^(?![\s\S]*REPORT_1)[\s\S]*Delete these\?\nYes$/,
        }),
        Story.fail(codex.startTurn, refused),
        Story.when(Thread.send(t, "yes")),
        Story.call(codex.startTurn, { threadId: t, text: /REPORT_1[\s\S]*yes$/ }),
        Story.fail(codex.startTurn, refused),
        // The unsent "yes" goes along with this answer and may be about the report.
        Story.when(Thread.respond(t, "second", { answers: { q: "Yes" } })),
        Story.turnStarts(t, /REPORT_1[\s\S]*Delete these\?\nYes$/),
      );
    },
  );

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
      // Delivery is the first write of a retry handoff, so it must carry the body.
      Story.projection(t, ({ contextHandoffs }) => {
        assert.equal(contextHandoffs.at(-1)?.delivery?.status, "inline");
        assert.isNotEmpty(contextHandoffs.at(-1)?.history?.messages ?? []);
      }),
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

  it.effect("returning to a provider whose only turn was rewound shows one handoff", () => {
    const thread = Thread.ref("return-to-rewound-provider");
    return Story.make({
      name: "return-to-rewound-provider",
      defaultModel: claudeModel,
      providers: {
        claude: { driver: "claudeAgent", scriptResumeThread: true },
        codex: { driver: "codex" },
      },
    })(
      Story.runningTurn(thread, "refused prompt"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.streamEnded(thread)),
      Story.when(Thread.rollback(thread, 0, { restoreFiles: false })),
      Story.call(claude.rollbackThread, { threadId: thread }),
      Story.succeed(claude.rollbackThread),

      Story.when(Thread.send(thread, "build the app", { modelSelection: codexModel })),
      Story.call(claude.unloadThread, { threadId: thread }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(thread, "build the app", { provider: codex }),
      Story.emit(Provider.assistantMessage(thread, "App built")),
      Story.emit(Provider.turnCompleted(thread)),

      Story.when(Thread.send(thread, "explain it", { modelSelection: claudeModel })),
      Story.call(codex.unloadThread, { threadId: thread }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.resumeThread, { threadId: thread }),
      Story.fail(
        claude.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: ProviderSessionId.make("story-session"),
            providerThreadId,
          }),
      ),
      Story.turnStarts(thread, /build the app[\s\S]*App built[\s\S]*explain it$/, {
        provider: claude,
      }),
      Story.projection(thread, ({ turnItems }) => {
        assert.deepEqual(
          turnItems.flatMap((item) =>
            item.type === "handoff" ? [item.fromProviderInstanceIds] : [],
          ),
          [[codexModel.instanceId]],
        );
      }),
    );
  });

  it.effect("a pick on another provider moves waiting messages that follow the thread", () => {
    const t1 = Thread.ref("queue-follows-provider-pick");
    return story(
      Story.runningTurn(t1, "first on codex"),
      Story.when(Thread.queue(t1, "pinned to codex", { modelSelection: codexModel })),
      Story.when(Thread.queue(t1, "follows the thread")),
      Story.when(Thread.setQueueModel(t1, claudeModel)),
      Story.projection(t1, (p) => {
        assert.deepEqual(p.thread.modelSelection, codexModel);
        assert.equal(p.runs[0]?.status, "running");
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /pinned to codex/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /follows the thread/, { provider: claude }),
      Story.projection(t1, (p) => assert.deepEqual(p.thread.modelSelection, claudeModel)),
    );
  });

  it.effect("picking the thread's own provider again keeps waiting messages on it", () => {
    const t1 = Thread.ref("queue-pick-undone");
    return story(
      Story.runningTurn(t1, "first on codex"),
      Story.when(Thread.queue(t1, "follows the thread")),
      Story.when(Thread.setQueueModel(t1, claudeModel)),
      Story.when(Thread.setModel(t1, codexModel)),
      Story.call(codex.applyModelSelection, { threadId: t1 }),
      Story.succeed(codex.applyModelSelection),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /follows the thread/, { provider: codex }),
    );
  });

  it.effect("[#65727] Stop settles old-provider work while a new-provider turn waits", () => {
    const thread = Thread.ref("stop-during-provider-handoff");
    return story(
      Story.runningTurn(thread, "start background work"),
      Story.emit(Provider.commandItem(thread, { id: "cmd:background", command: "vp run dev" })),
      Story.emit(Provider.turnCompleted(thread, { childTurnsContinue: true })),

      Story.when(Thread.stop(thread)),
      Story.call(Provider.interruptTurn, { threadId: thread }),

      Story.when(
        Thread.send(thread, "continue on the new provider", { modelSelection: claudeModel }),
      ),
      Story.projection(thread, ({ runs }) => {
        assert.equal(runs.at(-1)?.status, "starting");
        assert.notEqual(runs[0]?.providerThreadId, runs.at(-1)?.providerThreadId);
      }),

      Story.succeed(Provider.interruptTurn),
      Story.projection(thread, ({ turnItems }) => {
        assert.equal(turnItems.find((item) => item.id === "cmd:background")?.status, "interrupted");
      }),

      Story.call(codex.unloadThread, { threadId: thread }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(thread, /continue on the new provider/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "completed"]),
    );
  });

  it.effect(
    "[#65727] Stop reaches roster-only work on the previous provider after a handoff",
    () => {
      let claudeBusy = true;
      const handoff = Story.make({
        name: "stop-roster-during-handoff",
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
      const thread = Thread.ref("stop-roster-during-handoff");
      return handoff(
        Story.runningTurn(thread, "start background work"),
        Story.emit(
          Provider.backgroundTasks(thread, [{ taskId: "nested-child", kind: "subagent" }]),
        ),
        Story.when(
          Thread.queue(thread, "continue on another provider", { modelSelection: codexModel }),
        ),
        Story.emit(Provider.turnCompleted(thread, { childTurnsContinue: true })),
        Story.turnStarts(thread, /continue on another provider/, {
          provider: handoff.providers.codex,
        }),
        Story.when(Thread.stop(thread)),
        Story.turnInterrupts(thread, { provider: handoff.providers.codex }),
        Story.call(handoff.providers.claude.interruptTurn, {
          threadId: thread,
        }),
        Story.projection(thread, () => {
          claudeBusy = false;
        }),
        Story.succeed(handoff.providers.claude.interruptTurn),
        Story.shell(thread, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
      );
    },
  );

  it.effect(
    "[#64439] the handoff ends its sources with the model used right before the switch",
    () => {
      const t = Thread.ref("model-return-switch");
      const miniModel = { ...codexModel, model: "gpt-5.4-mini" };
      return story(
        Story.runningTurn(t, "first"),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, miniModel)),
        Story.when(Thread.send(t, "second")),
        Story.turnStarts(t, /second/),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, codexModel)),
        Story.when(Thread.send(t, "third")),
        Story.turnStarts(t, /third/),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(Thread.send(t, "fourth")),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /fourth/, { provider: claude, model: "claude-sonnet-4-6" }),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ runs, turnItems }) => {
          assert.deepEqual(
            runs.map((run) => run.modelSelection.model),
            ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4", "claude-sonnet-4-6"],
          );
          const handoff = turnItems.find((item) => item.type === "handoff");
          assert(handoff?.type === "handoff");
          assert.equal(handoff.fromModelSelections?.at(-1)?.model, "gpt-5.4");
        }),
      );
    },
  );

  it.effect("reads only the newest tool items of a long history for the new provider", () => {
    const t1 = Thread.ref("long-history-switch");
    const command = (index: number) =>
      Provider.commandItem(t1, {
        id: `command-${index}`,
        command: `step ${index}`,
        status: "completed",
      });
    return story(
      Story.runningTurn(t1, "run every step"),
      ...Array.from({ length: 300 }, (_, index) => Story.emit(command(index))),
      Story.emit(Provider.assistantMessage(t1, "All steps passed")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "summarize")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /run every step[\s\S]*step 299\n[\s\S]*All steps passed/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.projection(t1, ({ contextHandoffs, runs }) => {
        const history = contextHandoffs.at(-1)?.history;
        assert.isDefined(history);
        // Every item is still accounted for; the unread ones are covered by their run, not by ID.
        assert.equal(history.messages.length + history.omittedItems, 302);
        assert.equal(history.omittedItems - (history.omittedItemIds?.length ?? 0), 300 - 256);
        assert.deepEqual(
          history.omittedRuns?.map((run) => run.runId),
          [runs[0]!.id],
        );
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect(
    "a retry carries messages added to a run after its restart handoff left items out",
    () => {
      const t1 = Thread.ref("restart-then-retry");
      return story(
        Story.runningTurn(t1, "run every step"),
        ...Array.from({ length: 300 }, (_, index) =>
          Story.emit(
            Provider.commandItem(t1, {
              id: `restart-command-${index}`,
              command: `step ${index}`,
              status: "completed",
            }),
          ),
        ),
        // The restart keeps the run, so its handoff and the later steer share one run ID.
        Story.when(Thread.restart(t1, "continue on Claude", { modelSelection: claudeModel })),
        Story.turnInterrupts(t1),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /run every step[\s\S]*continue on Claude/, { provider: claude }),
        Story.when(Thread.restart(t1, "SKIP_THE_LINTER", { modelSelection: claudeModel })),
        Story.turnInterrupts(t1, { provider: claude }),
        Story.call(claude.startTurn, { threadId: t1, text: /SKIP_THE_LINTER/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
        ),
        Story.runs(t1, ["failed"]),
        Story.when(Thread.send(t1, "go on")),
        Story.turnStarts(t1, /SKIP_THE_LINTER[\s\S]*go on/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect(
    "a queued message steered onto another provider hands over every run in context",
    () => {
      const t1 = Thread.ref("promote-across-providers");
      return story(
        Story.when(Thread.create(t1)),
        // The handoff picks its runs from the fresh session on, so a run left unread is lost.
        ...["first", "second", "third"].flatMap((name, index) => [
          Story.when(Thread.send(t1, `${name} request`, index === 0 ? { freshContext: true } : {})),
          Story.turnStarts(t1, new RegExp(`${name} request`)),
          Story.emit(Provider.assistantMessage(t1, `${name} reply`)),
          Story.emit(Provider.turnCompleted(t1)),
        ]),
        Story.when(Thread.send(t1, "active request")),
        Story.turnStarts(t1, /active request/),
        Story.when(Thread.queue(t1, "continue on Claude", { modelSelection: claudeModel })),
        Story.when(Thread.promoteQueued(t1)),
        Story.turnInterrupts(t1),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          t1,
          /first reply[\s\S]*second reply[\s\S]*third reply[\s\S]*continue on Claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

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
          // Delivery events leave the body out; the stored record keeps it.
          assert.equal(handoff.delivery?.status, "inline");
          assert.include(handoff.summaryText, "Fresh answer only");
          assert.isNotEmpty(handoff.history?.messages ?? []);
          assert.isUndefined(handoff.bodyOmitted);
        }),
        Story.events(t1, (events) => {
          const written = events.flatMap((event) =>
            event.type === "context-handoff.updated" ? [event.payload] : [],
          );
          assert.deepEqual(
            written.map(({ delivery, history }) => [delivery?.status, history !== undefined]),
            [
              [undefined, true],
              ["pending", false],
              ["inline", false],
            ],
          );
        }),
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

  it.effect(
    "[#62929] the first message after a fresh scheduled run on a new provider gets the conversation",
    () => {
      const t = Thread.ref("scheduled-reply");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(
          Thread.send(t, "daily check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "first reply")),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*first reply/, { provider: claude }),
      );
    },
  );

  it.effect(
    "[#62929] a message queued behind a fresh scheduled run on a new provider gets the conversation",
    () => {
      const t = Thread.ref("queued-reply");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(
          Thread.send(t, "daily check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.when(Thread.queue(t, "queued reply")),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*queued reply/, { provider: claude }),
      );
    },
  );

  it.effect(
    "[#62929] queued messages that name their model do not follow a scheduled run queued ahead of them",
    () => {
      const t = Thread.ref("queued-behind-queued-schedule");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.when(
          Thread.queue(t, "daily check", {
            modelSelection: claudeModel,
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.when(Thread.queue(t, "queued reply", { modelSelection: claudeModel })),
        Story.when(Thread.queue(t, "second reply", { modelSelection: claudeModel })),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*queued reply/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, "second reply", { provider: claude }),
        Story.projection(t, (p) => {
          const runs = p.runs.toSorted((a, b) => a.ordinal - b.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
          assert.equal(runs[3]?.providerThreadId, runs[2]?.providerThreadId);
        }),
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

  it.effect(
    "[#65641] a grouped command runs bare and leaves history and files for the next prompt",
    () => {
      const command = Thread.ref("grouped-command-handoff");
      const path = Thread.ref("path-prompt-handoff");
      const removed = Thread.ref("removed-command-handoff");
      const withFile = Thread.ref("grouped-command-with-file");
      const steered = Thread.ref("grouped-command-with-startup-steer");
      const dropped = Thread.ref("dropped-file-before-command");
      const switched = Thread.ref("dropped-file-before-switch");
      const withCommands = Story.make({
        name: "provider-switch-grouped-commands",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "opencode", commands: ["git/hello"] },
          claude: { driver: "claudeAgent", commands: ["git/hello"], scriptEnsureThread: true },
        },
      });
      // `git/removed` is still in T3 Code's cached list, but the provider no longer has it.
      const cachedCommands = Effect.provideServiceEffect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed(
            [codexModel, claudeModel].map(({ instanceId }) => ({
              instanceId,
              driver: ProviderDriverKind.make("opencode"),
              enabled: true,
              installed: true,
              version: null,
              status: "ready" as const,
              auth: { status: "authenticated" as const },
              checkedAt: "2026-12-25T00:00:00.000Z",
              models: [],
              slashCommands: [{ name: "git/hello" }, { name: "git/removed" }],
              skills: [],
            })),
          ),
        })).pipe(Effect.provide(ProviderRegistry.layerEmpty)),
      );
      const switchToClaude = (
        thread: ThreadId,
        text: string,
        options: {
          readonly attachments?: ReadonlyArray<typeof recording>;
          readonly steer?: string;
        } = {},
      ) => [
        Story.when(Thread.switchProvider(thread, claudeModel)),
        Story.when(
          Thread.send(
            thread,
            text,
            options.attachments === undefined ? {} : { attachments: options.attachments },
          ),
        ),
        Story.call(codex.unloadThread, { threadId: thread }),
        Story.succeed(codex.unloadThread),
        Story.call(claude.ensureThread, { threadId: thread }),
        ...(options.steer === undefined ? [] : [Story.when(Thread.steer(thread, options.steer))]),
        Story.succeed(claude.ensureThread),
      ];
      const turn = (
        thread: ThreadId,
        provider: typeof codex,
        prompt: { readonly text?: string | RegExp; readonly attachments?: ReadonlyArray<string> },
      ) =>
        [
          Story.call(provider.startTurn, { threadId: thread, ...prompt }),
          Story.succeed(provider.startTurn),
          Story.emit(Provider.turnRunning(thread)),
          Story.emit(Provider.turnCompleted(thread)),
        ] as const;
      const reviewed = (thread: ThreadId) =>
        [
          Story.runningTurn(thread, "Review the release plan"),
          Story.emit(Provider.assistantMessage(thread, "Ship the cache fix first.")),
          Story.emit(Provider.turnCompleted(thread)),
        ] as const;
      const droppedRecording = (thread: ThreadId) =>
        [
          Story.when(Thread.create(thread)),
          Story.when(Thread.send(thread, "", { attachments: [recording] })),
          Story.turnStarts(thread, ""),
          Story.emit(Provider.turnInterrupted(thread, { promptDropped: true })),
          Story.when(Thread.send(thread, "/git/hello WORLD")),
          ...turn(thread, codex, { text: "/git/hello WORLD", attachments: [] }),
        ] as const;
      return withCommands(
        ...reviewed(command),
        ...switchToClaude(command, "/git/hello WORLD"),
        ...turn(command, claude, { text: "/git/hello WORLD" }),
        Story.when(Thread.send(command, "What changed?")),
        ...turn(command, claude, { text: /Ship the cache fix first\.[\s\S]*What changed\?$/ }),
        Story.when(Thread.send(command, "Thanks")),
        ...turn(command, claude, { text: "Thanks" }),

        // None of these can run as a command without losing something, so each takes the history.
        ...reviewed(path),
        ...switchToClaude(path, "/etc/hosts looks wrong"),
        ...turn(path, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/etc\/hosts looks wrong$/,
        }),
        Story.when(Thread.send(path, "Thanks")),
        ...turn(path, claude, { text: "Thanks" }),
        ...reviewed(removed),
        ...switchToClaude(removed, "/git/removed WORLD"),
        ...turn(removed, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/removed WORLD$/,
        }),
        Story.when(Thread.send(removed, "Thanks")),
        ...turn(removed, claude, { text: "Thanks" }),
        ...reviewed(withFile),
        ...switchToClaude(withFile, "/git/hello WORLD", { attachments: [recording] }),
        ...turn(withFile, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/hello WORLD$/,
          attachments: ["recording.wav"],
        }),
        ...reviewed(steered),
        ...switchToClaude(steered, "/git/hello WORLD", { steer: "Also check the new files" }),
        ...turn(steered, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/hello WORLD\s+Also check the new files$/,
        }),

        ...droppedRecording(dropped),
        Story.when(Thread.send(dropped, "continue")),
        ...turn(dropped, codex, { attachments: ["recording.wav"] }),
        Story.when(Thread.send(dropped, "Thanks")),
        ...turn(dropped, codex, { text: "Thanks", attachments: [] }),

        ...droppedRecording(switched),
        ...switchToClaude(switched, "continue"),
        ...turn(switched, claude, { attachments: ["recording.wav"] }),
      ).pipe(cachedCommands);
    },
  );
});
