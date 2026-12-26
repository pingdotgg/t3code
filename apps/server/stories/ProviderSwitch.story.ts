import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as PortScanner from "../src/preview/PortScanner.ts";
import type { ProviderEventBuilder } from "../testkit/story/ProviderEvents.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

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

  const askToDelete = (t: ThreadId): ProviderEventBuilder => {
    const request = Provider.userInputRequest(t, { id: "ask", responseMode: "message" });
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
        // The switch releases the idle session and the fresh run detaches it; both unload the thread.
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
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
        // The switch releases the idle session and the fresh run detaches it; both unload the thread.
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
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

  it.effect.each(["direct", "queued", "switch", "steer"] as const)(
    "a %s handoff leaves the replaced session up only while its dev server listens",
    (mode) => {
      let listening = true;
      const devServerStory = Story.make({
        name: `handoff-dev-server-${mode}`,
        defaultModel: claudeModel,
        portDiscoveryLayer: PortScanner.layerTestWith({
          hasAgentServerForThreads: () => Effect.sync(() => listening),
        }),
        providers: {
          claude: {
            driver: "claudeAgent",
            capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          },
          codex: { driver: "codex" },
        },
      });
      const t1 = Thread.ref(`handoff-dev-server-${mode}`);
      const onCodex = { modelSelection: codexModel };
      const handoff = {
        direct: [
          Story.emit(Provider.turnCompleted(t1)),
          Story.when(Thread.send(t1, "continue on codex", onCodex)),
        ],
        queued: [
          Story.when(Thread.queue(t1, "continue on codex", onCodex)),
          Story.emit(Provider.turnCompleted(t1)),
        ],
        switch: [
          Story.emit(Provider.turnCompleted(t1)),
          Story.when(Thread.switchProvider(t1, codexModel)),
          Story.when(Thread.send(t1, "continue on codex")),
        ],
        steer: [
          Story.when(Thread.restart(t1, "continue on codex", onCodex)),
          Story.turnInterrupts(t1),
        ],
      }[mode];
      const claudeStatus = (expected: string) =>
        Story.projection(t1, ({ providerSessions }) => {
          const replaced = providerSessions.find(
            (session) => session.providerInstanceId === claudeModel.instanceId,
          );
          assert.equal(replaced?.status, expected);
        });
      return devServerStory(
        Story.runningTurn(t1, "start dev server"),
        ...handoff,
        Story.turnStarts(t1, /continue on codex/, { provider: devServerStory.providers.codex }),
        Story.emit(Provider.turnCompleted(t1)),
        claudeStatus("ready"),
        // The server is gone, so the session's own idle timer closes it.
        Story.projection(t1, () => {
          listening = false;
        }),
        Story.advance("31 minutes"),
        claudeStatus("stopped"),
      );
    },
  );

  it.effect.each(["direct", "queued", "steer"] as const)(
    "a %s handoff leaves the replaced session up while a command it forgot still runs",
    (mode) => {
      const commandStory = Story.make({
        name: `handoff-detached-command-${mode}`,
        defaultModel: claudeModel,
        providers: {
          claude: {
            driver: "claudeAgent",
            capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
            // Past its hold the command is no longer pending work, only a running command.
            hasPendingBackgroundWork: Effect.succeed(false),
            hasRunningDetachedCommand: Effect.succeed(true),
          },
          codex: { driver: "codex" },
        },
      });
      const t1 = Thread.ref(`handoff-detached-command-${mode}`);
      const onCodex = { modelSelection: codexModel };
      const handoff = {
        direct: [
          Story.emit(Provider.turnCompleted(t1)),
          Story.when(Thread.send(t1, "continue on codex", onCodex)),
        ],
        queued: [
          Story.when(Thread.queue(t1, "continue on codex", onCodex)),
          Story.emit(Provider.turnCompleted(t1)),
        ],
        steer: [
          Story.when(Thread.restart(t1, "continue on codex", onCodex)),
          Story.turnInterrupts(t1),
        ],
      }[mode];
      return commandStory(
        Story.runningTurn(t1, "run the long build"),
        ...handoff,
        Story.turnStarts(t1, /continue on codex/, { provider: commandStory.providers.codex }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, ({ providerSessions }) => {
          const replaced = providerSessions.find(
            (session) => session.providerInstanceId === claudeModel.instanceId,
          );
          assert.equal(replaced?.status, "ready");
        }),
      );
    },
  );

  it.effect("a dev server keeps only the session that started it across later handoffs", () => {
    const exclusive = { sessions: { supportsMultipleProviderThreadsPerSession: false } };
    const chainStory = Story.make({
      name: "handoff-dev-server-chain",
      defaultModel: claudeModel,
      portDiscoveryLayer: PortScanner.layerTestWith({
        // One server, started at the epoch by the first session.
        hasAgentServerForThreads: (_threads, startedAfter = 0) =>
          Effect.succeed(startedAfter === 0),
      }),
      providers: {
        claude: { driver: "claudeAgent", capabilities: exclusive },
        codex: { driver: "codex", capabilities: exclusive },
        opencode: { driver: "opencode", capabilities: exclusive },
      },
    });
    const opencodeModel = { instanceId: ProviderInstanceId.make("opencode"), model: "big-pickle" };
    const t1 = Thread.ref("handoff-dev-server-chain");
    return chainStory(
      Story.runningTurn(t1, "start dev server"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.advance("10 seconds"),
      Story.when(Thread.send(t1, "continue on codex", { modelSelection: codexModel })),
      Story.turnStarts(t1, /continue on codex/, { provider: chainStory.providers.codex }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "continue on opencode", { modelSelection: opencodeModel })),
      Story.turnStarts(t1, /continue on opencode/, { provider: chainStory.providers.opencode }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, ({ providerSessions }) => {
        assert.deepEqual(
          providerSessions.flatMap(({ providerInstanceId, status }) =>
            status === "stopped" ? [] : [providerInstanceId],
          ),
          [claudeModel.instanceId, opencodeModel.instanceId],
        );
      }),
    );
  });

  it.effect.each(["adapter_buffered", "message_text"] as const)(
    "after a handoff, a late %s wake from the replaced provider reaches the new one as text",
    (delivery) =>
      Effect.gen(function* () {
        const wakes =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        let discarded = 0;
        const wakeStory = Story.make({
          name: `handoff-late-wake-${delivery}`,
          defaultModel: claudeModel,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: Effect.fn("Story.ignoreOffer")(() => Effect.void),
              take: Queue.take(wakes).pipe(
                Effect.map((request) => ({ request, release: () => {}, settle: () => {} })),
              ),
            },
          ),
          providers: {
            claude: {
              driver: "claudeAgent",
              capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
              hasPendingBackgroundWork: Effect.succeed(true),
            },
            codex: { driver: "codex" },
          },
        });
        const t1 = Thread.ref(`handoff-late-wake-${delivery}`);
        yield* wakeStory(
          Story.runningTurn(t1, "wait for the build"),
          Story.emit(Provider.turnCompleted(t1)),
          Story.when(Thread.send(t1, "continue on codex", { modelSelection: codexModel })),
          Story.turnStarts(t1, /continue on codex/, { provider: wakeStory.providers.codex }),
          Story.emit(Provider.turnCompleted(t1)),
          Story.projection(t1, (p) => {
            const waker = p.providerThreads.find(
              (thread) => thread.providerInstanceId === claudeModel.instanceId,
            )!;
            Queue.offerUnsafe(wakes, {
              threadId: p.thread.id,
              providerThreadId: waker.id,
              driver: waker.driver,
              detail: "late result",
              delivery,
              discardIfCurrent: () => Effect.sync(() => void (discarded += 1)),
            });
          }),
          // The wake arrives from outside the story's own bookkeeping.
          Story.advance("1 second"),
          // Codex has no buffer to drain, so it is prompted with the result itself.
          Story.turnStarts(t1, /^late result$/, { provider: wakeStory.providers.codex }),
          Story.emit(Provider.turnCompleted(t1)),
          Story.runs(t1, ["completed", "completed", "completed"]),
        );
        // What the old agent buffered is dropped, or it would pin its session for good.
        assert.equal(discarded, delivery === "adapter_buffered" ? 1 : 0);
      }),
  );

  it.effect("an explicit switch closes an idle replaced session before any message", () => {
    const idleStory = Story.make({
      name: "handoff-idle-switch",
      defaultModel: claudeModel,
      providers: {
        claude: {
          driver: "claudeAgent",
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
        },
        codex: { driver: "codex" },
      },
    });
    const t1 = Thread.ref("handoff-idle-switch");
    return idleStory(
      Story.runningTurn(t1, "nothing left running"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.switchProvider(t1, codexModel)),
      // Left up, it could wake by itself and start a run on the provider just selected.
      Story.projection(t1, ({ providerSessions }) => {
        assert.deepEqual(
          providerSessions.filter(({ status }) => status !== "stopped"),
          [],
        );
      }),
    );
  });
});
