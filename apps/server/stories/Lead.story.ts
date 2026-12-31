import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Leads", () => {
  const story = Story.make({
    name: "lead",
    settings: { leadsEnabled: true },
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });
  const lead = Thread.ref("lead");
  const sent = (id: string, text: string) =>
    Provider.turnItem(lead, {
      type: "dynamic_tool",
      id,
      status: "completed",
      toolName: "mcp__t3-code__message_user",
      input: { message: text },
      output: { sentMessage: text },
    });

  it.effect("briefs a promoted thread, keeps its private work quiet, and hands it back", () =>
    story(
      Story.runningTurn(lead, "ship the release"),
      Story.emit(Provider.turnCompleted(lead)),

      Story.advance("1 minute"),

      // Taking the role starts nothing. The brief rides on the user's next message instead.
      Story.when(Thread.lead(lead, true)),
      Story.call(Provider.unloadThread, { threadId: lead }),
      Story.succeed(Provider.unloadThread),
      Story.runs(lead, ["completed"]),
      Story.projection(lead, (projection) => {
        assert.strictEqual(projection.turnItems.at(-1)?.type, "system_notice");
      }),
      Story.shell(lead, (shell) => {
        assert.isNotNull(shell?.lead ?? null);
      }),
      Story.when(Thread.queue(lead, "take over the release")),
      Story.turnStarts(lead, /^take over the release\n[\s\S]*You are this thread's lead/),

      // The user is never queued behind the lead's own work.
      Story.when(Thread.queue(lead, "hold the android build")),
      Story.call(Provider.steerTurn, {
        threadId: lead,
        text: /^hold the android build\n\n\[T3 Code: you are the lead; never do work yourself\. The user sees only `message_user`\. Call it before any other tool/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(lead, { status: "completed" })),
      Story.when(Thread.askUser(lead, "Ship iOS without it?", ["Yes", "No"])),
      Story.emit(sent("told", "Android is on hold.")),
      Story.emit(Provider.turnCompleted(lead)),
      Story.shell(lead, (shell) => {
        assert.isFalse(shell?.latestRunQuiet ?? false);
      }),

      // Text nobody can see must not mark the thread unread or notify.
      Story.when(Thread.queue(lead, "a worker finished", { createdBy: "agent" })),
      Story.turnStarts(lead, /^a worker finished\n\n\[[^[]*only when a request finishes[^[]*\]$/),
      Story.emit(Provider.assistantMessage(lead, "Noted, nothing to report.")),
      Story.emit(Provider.turnCompleted(lead)),
      Story.shell(lead, (shell) => {
        assert.isTrue(shell?.latestRunQuiet);
        // What it said before is still there to read.
        assert.isNotNull(shell?.lastResultAt ?? null);
      }),

      // Its question is still open, and closes with the role.
      Story.advance("1 minute"),
      Story.when(Thread.lead(lead, false)),
      Story.call(Provider.unloadThread, { threadId: lead }),
      Story.succeed(Provider.unloadThread),
      Story.shell(lead, (shell) => {
        assert.isNull(shell?.pendingRuntimeRequest ?? null);
      }),
      Story.when(Thread.send(lead, "thanks")),
      Story.turnStarts(lead, /^thanks\n\n\[T3 Code: You are no longer a lead/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.when(Thread.send(lead, "bye")),
      Story.turnStarts(lead, "bye"),
      Story.shell(lead, (shell) => {
        assert.isNull(shell?.lead ?? null);
      }),
    ),
  );

  it.effect("starts a new thread as a lead", () =>
    story(
      Story.when(Thread.create(lead, { lead: true })),
      Story.when(Thread.send(lead, "ship the release")),
      Story.turnStarts(lead, /^ship the release\n[\s\S]*You are this thread's lead/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.when(Thread.send(lead, "hold android")),
      Story.turnStarts(lead, /^hold android\n\n\[[^[]*\]$/),
    ),
  );

  it.effect(
    "keeps a lead's own question open until the user answers or writes something else",
    () => {
      const asks = (open: boolean) =>
        Story.shell(lead, (shell) => {
          assert.strictEqual(shell?.pendingRuntimeRequest?.kind === "user_input", open);
        });
      return story(
        Story.when(Thread.create(lead, { lead: true })),
        Story.when(Thread.send(lead, "ship the release")),
        Story.turnStarts(lead),
        Story.when(Thread.askUser(lead, "Which store first?", ["iOS", "Android"])),
        // The lead goes on, and the question outlives its turn.
        asks(true),
        Story.emit(sent("asked", "Both builds are ready.")),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["completed"]),
        asks(true),
        Story.when(Thread.answer(lead, "Android")),
        asks(false),
        Story.turnStarts(lead, /^Which store first\?\nAndroid\n\n\[T3 Code: you are the lead/),

        Story.when(Thread.askUser(lead, "Announce it now?", [])),
        asks(true),
        // A schedule writes in the user's name, but the user has read nothing.
        Story.when(
          Thread.queue(lead, "nightly check", {
            scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly"),
          }),
        ),
        Story.call(Provider.steerTurn, { threadId: lead, text: /nightly check/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(lead, { status: "completed" })),
        asks(true),
        Story.emit(Provider.turnCompleted(lead)),
        // No agent reads /compact, so it answers nothing.
        Story.when(Thread.send(lead, "/compact")),
        Story.call(Provider.compactThread, { threadId: lead }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(lead)),
        Story.emit(Provider.turnCompleted(lead)),
        asks(true),
        Story.when(Thread.send(lead, "wait for the Android build")),
        asks(false),
        Story.turnStarts(lead, /^wait for the Android build\n/),
      );
    },
  );

  it.effect("records no question for a turn the user stopped", () =>
    story(
      Story.when(Thread.create(lead, { lead: true })),
      Story.when(Thread.send(lead, "ship the release")),
      Story.turnStarts(lead),
      Story.when(Thread.interrupt(lead)),
      Story.call(Provider.interruptTurn),
      Story.when(Thread.askUser(lead, "Which store first?", [])),
      Story.rejected("OrchestratorDispatchError", /without an active lead turn/),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(lead)),
      Story.shell(lead, (shell) => {
        assert.isNull(shell?.pendingRuntimeRequest ?? null);
      }),
    ),
  );

  it.effect("keeps a lead's status until it is stopped", () => {
    const status = (expected: string | undefined) =>
      Story.shell(lead, (shell) => {
        assert.strictEqual(shell?.lead?.status, expected);
      });
    return story(
      Story.when(Thread.create(lead, { lead: true })),
      Story.when(Thread.send(lead, "ship the release")),
      Story.turnStarts(lead),
      Story.when(Thread.setStatus(lead, "Building both apps")),
      Story.emit(Provider.turnCompleted(lead)),
      status("Building both apps"),

      Story.when(Thread.send(lead, "how is it going?")),
      Story.turnStarts(lead),
      Story.when(Thread.stop(lead)),
      Story.call(Provider.interruptTurn),
      status(undefined),
      Story.when(Thread.setStatus(lead, "Building both apps")),
      Story.rejected("OrchestratorDispatchError", /without an active lead turn/),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(lead)),
      status(undefined),
    );
  });

  it.effect("repeats a lead's brief after a compaction dropped it", () =>
    story(
      Story.when(Thread.create(lead, { lead: true })),
      Story.when(Thread.send(lead, "ship the release")),
      Story.turnStarts(lead, /You are this thread's lead/),
      Story.advance("1 second"),
      Story.emit(
        Provider.turnItem(lead, {
          type: "compaction",
          id: "compacted",
          status: "completed",
          driver: ProviderDriverKind.make("codex"),
        }),
      ),
      Story.emit(sent("told", "On it.")),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("1 second"),
      Story.when(Thread.send(lead, "and the docs")),
      Story.turnStarts(lead, /^and the docs\n[\s\S]*You are this thread's lead/),
      Story.emit(sent("docs", "Docs too.")),
      Story.emit(Provider.turnCompleted(lead)),
      Story.when(Thread.send(lead, "thanks")),
      Story.turnStarts(lead, /^thanks\n(?![\s\S]*You are this thread's lead)/),
    ),
  );

  it.effect("a conversation that knew the lead hears that the role ended", () => {
    const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    const switching = Story.make({
      name: "lead-switch",
      settings: { leadsEnabled: true },
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    });
    const { codex, claude } = switching.providers;
    return switching(
      Story.when(Thread.create(lead, { lead: true })),
      Story.when(Thread.send(lead, "ship the release")),
      Story.turnStarts(lead, /You are this thread's lead/, { provider: codex }),
      Story.emit(sent("ready", "On it.")),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("1 minute"),
      Story.when(Thread.lead(lead, false)),
      Story.call(codex.unloadThread, { threadId: lead }),
      Story.succeed(codex.unloadThread),
      Story.when(Thread.switchProvider(lead, claudeModel)),
      Story.when(Thread.send(lead, "thanks")),
      Story.turnStarts(lead, /thanks/, { provider: claude }),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("1 minute"),
      Story.when(Thread.switchProvider(lead, codexModel)),
      Story.when(Thread.send(lead, "bye")),
      Story.call(claude.unloadThread, { threadId: lead }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(lead, /You are no longer a lead/, { provider: codex }),
    );
  });

  it.effect("starts no lead while the lab is off", () =>
    Story.make({ name: "lead-off" })(
      Story.when(Thread.create(lead, { lead: true })),
      Story.rejected("OrchestratorDispatchError", /T3 Leads is off/),
    ),
  );

  it.effect("starts workers as ordinary threads", () => {
    const worker = Thread.ref("lead-worker");
    return story(
      Story.runningTurn(lead, "ship the release"),
      Story.emit(Provider.turnCompleted(lead)),
      Story.when(Thread.lead(lead, true)),
      Story.call(Provider.unloadThread, { threadId: lead }),
      Story.succeed(Provider.unloadThread),
      Story.when(Thread.send(lead, "take over the release")),
      Story.turnStarts(lead),
      Story.when(Thread.delegate(lead, "fix the login crash", { as: worker })),
      // A worker that inherited the role would answer into a chat that hides its words.
      Story.turnStarts(worker, /fix the login crash$/),
      Story.shell(worker, (shell) => {
        assert.isNull(shell?.lead ?? null);
      }),
    );
  });

  it.effect("does not replace the session under a running turn", () =>
    story(
      Story.runningTurn(lead, "ship the release"),
      Story.when(Thread.lead(lead, true)),
      Story.rejected("OrchestratorDispatchError", /current turn to finish/),
      Story.runs(lead, ["running"]),
    ),
  );

  describe("moving threads", () => {
    const thread = Thread.ref("moved");
    const runBy = (parentThreadId: string | null) =>
      Story.shell(thread, (shell) => {
        assert.strictEqual(shell?.lineage.parentThreadId ?? null, parentThreadId);
      });
    const markers = (expected: ReadonlyArray<string>) =>
      Story.projection(lead, (projection) => {
        assert.deepStrictEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "system_notice" && item.status !== "cancelled" ? [item.message] : [],
          ),
          expected,
        );
      });
    const startLead = [
      Story.when(Thread.create(lead, { lead: true })),
      Story.when(Thread.send(lead, "ship the release")),
      Story.turnStarts(lead),
      Story.emit(sent("ready", "On it.")),
      Story.emit(Provider.turnCompleted(lead)),
    ] as const;

    it.effect("a lead takes over a running thread, hears how it ends, and gives it back", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.advance("10 seconds"),

        // Nothing starts: the thread goes on and the lead hears about it later.
        Story.when(Thread.moveToLead(thread, lead)),
        runBy(lead),
        markers(["Took over thread:moved"]),
        Story.runs(lead, ["completed"]),
        Story.runs(thread, ["running"]),
        Story.shell(lead, (shell) => {
          assert.strictEqual(shell?.runningSubagentCount, 1);
        }),

        Story.emit(Provider.assistantMessage(thread, "The crash is fixed.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(
          lead,
          /The user assigned these threads to you[\s\S]*"thread:moved" \(threadId `thread:moved`\)/,
        ),
        Story.emit(Provider.turnCompleted(lead)),

        // Later work reports as well, and what the lead already heard is not repeated.
        Story.advance("10 seconds"),
        Story.when(Thread.send(thread, "add a test", { createdBy: "agent" })),
        Story.turnStarts(thread, "add a test"),
        Story.advance("10 seconds"),
        Story.when(Thread.removeFromLead(thread)),
        runBy(null),
        markers(["Took over thread:moved", "Gave back thread:moved"]),
        Story.runs(thread, ["completed", "running"]),
        Story.shell(lead, (shell) => {
          assert.strictEqual(shell?.runningSubagentCount ?? 0, 0);
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(lead, ["completed", "completed"]),
        Story.when(Thread.send(lead, "what is left?")),
        Story.turnStarts(
          lead,
          /^what is left\?\n(?![\s\S]*assigned these threads to you)[\s\S]*took these threads back/,
        ),
      ),
    );

    it.effect("a lead that had not run yet hears how a thread moved to it ends", () =>
      story(
        Story.when(Thread.create(lead, { lead: true })),
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.send(lead, "watch it")),
        Story.turnStarts(lead, /assigned these threads to you/),
        Story.emit(sent("watching", "Watching it.")),
        Story.emit(Provider.turnCompleted(lead)),
        Story.emit(Provider.assistantMessage(thread, "The crash is fixed.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(lead, /The crash is fixed/),
      ),
    );

    it.effect.each([{ during: "its first run" }, { during: "no run" }])(
      "Stop during $during is final for a lead that had not run when it took a thread over",
      ({ during }) => {
        const idle = during === "no run";
        const end = Story.emit(Provider.turnCompleted(lead));
        return story(
          Story.when(Thread.create(lead, { lead: true })),
          Story.runningTurn(thread, "fix the login crash"),
          Story.when(Thread.moveToLead(thread, lead)),
          Story.when(Thread.send(lead, "watch it")),
          Story.turnStarts(lead, /assigned these threads to you/),
          Story.emit(sent("watching", "Watching it.")),
          ...(idle ? [end] : []),
          Story.when(Thread.stop(lead)),
          Story.call(Provider.interruptTurn, { threadId: lead }),
          Story.succeed(Provider.interruptTurn),
          ...(idle ? [] : [Story.emit(Provider.turnInterrupted(lead))]),
          Story.call(Provider.interruptTurn, { threadId: thread }),
          Story.succeed(Provider.interruptTurn),
          Story.emit(Provider.turnInterrupted(thread)),
          Story.runs(thread, ["interrupted"]),
          Story.runs(lead, [idle ? "completed" : "interrupted"]),
        );
      },
    );

    it.effect("another agent's work in a moved thread does not wake the lead", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(
          Thread.send(thread, "peer check", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: Thread.ref("peer"),
          }),
        ),
        Story.turnStarts(thread, /peer check/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(lead, ["completed"]),
      ),
    );

    it.effect("a thread moved to a lead that is stopping goes on", () =>
      story(
        ...startLead,
        Story.when(Thread.send(lead, "and the docs")),
        Story.turnStarts(lead),
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.stop(lead)),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.advance("1 second"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.succeed(Provider.interruptTurn),
        Story.advance("10 seconds"),
        Story.runs(lead, ["completed", "interrupted"]),
        runBy(lead),
        Story.runs(thread, ["running"]),
      ),
    );

    it.effect("an undone move leaves no trace in the lead's chat", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToLead(thread, lead)),
        markers(["Took over thread:moved"]),
        Story.when(Thread.removeFromLead(thread)),
        markers([]),
        runBy(null),
        Story.when(Thread.send(lead, "hi")),
        Story.turnStarts(lead, /^hi\n\n\[[^[]*\]$/),
      ),
    );

    it.effect("taking a thread back drops the result its lead has yet to hear", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.send(lead, "write the notes")),
        Story.turnStarts(lead),
        // The lead is busy, so the wake waits for its turn to end.
        Story.emit(Provider.turnCompleted(thread)),
        Story.call(Provider.steerTurn, { threadId: lead }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.runs(lead, ["completed", "running", "queued"]),
        Story.when(Thread.removeFromLead(thread)),
        Story.emit(Provider.turnCompleted(lead)),
        Story.runs(lead, ["completed", "completed", "cancelled"]),
      ),
    );

    it.effect("taking a thread back mid-delivery keeps the lead's records its own", () => {
      const other = Thread.ref("moved-too");
      return story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.runningTurn(other, "update the docs"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.moveToLead(other, lead)),
        Story.when(Thread.send(lead, "what is next?")),
        Story.turnStarts(lead),
        Story.emit(Provider.assistantMessage(thread, "CRASH_FIXED")),
        Story.emit(Provider.turnCompleted(thread)),
        // The result joined the lead's running turn, and is not read yet.
        Story.call(Provider.steerTurn, { threadId: lead, text: /CRASH_FIXED/ }),
        Story.emit(Provider.assistantMessage(other, "DOCS_UPDATED")),
        Story.emit(Provider.turnCompleted(other)),
        Story.when(Thread.removeFromLead(thread)),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: lead, text: /DOCS_UPDATED/ }),
        Story.succeed(Provider.steerTurn),
        Story.projection(thread, ({ runs }) => assert.lengthOf(runs, 1)),
      );
    });

    it.effect("a thread keeps running its own subagents under a lead", () => {
      const worker = Thread.ref("moved-worker");
      return story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.delegate(thread, "find the cause", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.assistantMessage(worker, "A null token.")),
        Story.emit(Provider.turnCompleted(worker)),
        // Its subagent reports to it, not to the lead.
        Story.turnStarts(thread, /A null token/),
        Story.runs(lead, ["completed"]),
        Story.projection(worker, ({ thread }) => assert.isNull(thread.takenOver ?? null)),
      );
    });

    it.effect("a lead hears of a thread that waited for its subagent when it moved", () => {
      const worker = Thread.ref("moved-worker");
      return story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.delegate(thread, "find the cause", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.shell(lead, (shell) => {
          assert.strictEqual(shell?.runningSubagentCount, 1);
        }),
        Story.emit(Provider.assistantMessage(worker, "A null token.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(thread, /A null token/),
        Story.emit(Provider.assistantMessage(thread, "The crash is fixed.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(lead, /The crash is fixed/),
      );
    });

    it.effect("a provider's own subagent does not report to the lead on its own", () => {
      const native = Thread.ref("native");
      return story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.nativeChild(thread, { child: native, status: "running" })),
        Story.emit(Provider.assistantMessage(thread, "An agent looks for the cause.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.moveToLead(thread, lead)),
        // The thread's next turn, which its provider starts, is what the lead hears of.
        Story.emit(Provider.nativeChild(thread, { child: native, status: "completed" })),
        Story.advance("1 minute"),
        Story.runs(lead, ["completed"]),
      );
    });

    it.effect("a lead hears what a schedule found in a thread it took over", () => {
      const nightly = { scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly") };
      return story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.send(thread, "is main green?", nightly)),
        Story.turnStarts(thread, /is main green/),
        Story.emit(Provider.turnCompleted(thread)),
        // A check that found nothing wakes nobody.
        Story.runs(lead, ["completed"]),
        Story.when(Thread.send(thread, "and now?", nightly)),
        Story.turnStarts(thread, /and now/),
        Story.emit(Provider.assistantMessage(thread, "The login test fails on main.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(lead, /The login test fails on main/),
      );
    });

    it.effect("Stop reaches work under a thread that was idle when the lead took it over", () => {
      const worker = Thread.ref("moved-worker");
      return story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.delegate(thread, "find the cause", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.stop(lead)),
        Story.call(Provider.interruptTurn, { threadId: lead }),
        Story.succeed(Provider.interruptTurn),
        Story.call(Provider.interruptTurn, { threadId: worker }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(worker)),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.succeed(Provider.interruptTurn),
        Story.runs(worker, ["interrupted"]),
      );
    });

    it.effect("deleting a lead deletes the threads it took over", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.delete(lead)),
        Story.call(Provider.unloadThread, { threadId: lead }),
        Story.succeed(Provider.unloadThread),
        Story.call(Provider.unloadThread, { threadId: thread }),
        Story.succeed(Provider.unloadThread),
        Story.projection(thread, ({ thread }) => assert.isNotNull(thread.deletedAt)),
      ),
    );

    it.effect("a lead that continues on another machine gives back its threads", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.send(thread, "write the notes")),
        Story.turnStarts(thread),
        Story.when(Thread.movedAway(lead)),
        runBy(null),
        Story.shell(lead, (shell) => {
          assert.isUndefined(shell?.runningSubagentCount);
        }),
      ),
    );

    it.effect("a lead hears once from a thread that sees its pull request through", () => {
      const worker = Thread.ref("lead-worker");
      return story(
        ...startLead,
        Story.when(Thread.send(lead, "fix the login crash")),
        Story.turnStarts(lead),
        Story.when(Thread.delegate(lead, "fix it", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(sent("started", "On it.")),
        Story.emit(Provider.turnCompleted(lead)),
        Story.emit(Provider.assistantMessage(worker, "Fixed locally.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(lead, /Fixed locally/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.advance("10 seconds"),

        // The thread gets more work, opens a pull request and waits for its checks.
        Story.when(
          Thread.send(worker, "open a PR", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: lead,
          }),
        ),
        Story.turnStarts(worker, /open a PR/),
        Story.when(Thread.watchPr(worker, 7)),
        Story.emit(Provider.assistantMessage(worker, "Opened #7, waiting on its checks.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.advance("10 seconds"),
        Story.when(
          Thread.prNews(worker, 7, "CI failed on #7", { outcome: "failed", checksPending: true }),
        ),
        Story.turnStarts(worker, /CI failed/),
        Story.emit(Provider.assistantMessage(worker, "Fixed the test.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.advance("10 seconds"),
        Story.runs(lead, ["completed", "completed", "completed"]),
        Story.when(
          Thread.prNews(worker, 7, "CI passed on #7", { outcome: "updated", checksPending: false }),
        ),
        Story.turnStarts(worker, /CI passed/),
        Story.runs(lead, ["completed", "completed", "completed"]),
        Story.emit(Provider.assistantMessage(worker, "#7 is ready to merge.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(lead, /#7 is ready to merge/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.advance("10 seconds"),

        // Trouble after the thread reported is news of its own.
        Story.when(
          Thread.prNews(worker, 7, "CI failed again on #7", {
            outcome: "failed",
            checksPending: false,
          }),
        ),
        Story.turnStarts(worker, /CI failed again/),
        Story.emit(Provider.assistantMessage(worker, "main broke #7.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(lead, /main broke #7/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.advance("10 seconds"),
        Story.when(
          Thread.prNews(worker, 7, "New review on #7", {
            outcome: "updated",
            checksPending: false,
          }),
        ),
        Story.turnStarts(worker, /New review/),
        Story.emit(Provider.assistantMessage(worker, "The review asks for a rewrite.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(lead, /asks for a rewrite/),
      );
    });

    for (const [name, leave] of [
      ["archived", Thread.archive],
      ["settled", Thread.settle],
    ] as const) {
      it.effect(`the threads of a lead that is ${name} stop watching their pull requests`, () => {
        const worker = Thread.ref("lead-worker");
        return story(
          ...startLead,
          Story.when(Thread.send(lead, "fix the login crash")),
          Story.turnStarts(lead),
          Story.when(Thread.delegate(lead, "fix it and open a PR", { as: worker })),
          Story.turnStarts(worker),
          Story.emit(sent("started", "On it.")),
          Story.emit(Provider.turnCompleted(lead)),
          Story.when(Thread.watchPr(worker, 7)),
          Story.emit(Provider.assistantMessage(worker, "Opened #7, waiting on its checks.")),
          Story.emit(Provider.turnCompleted(worker)),
          Story.advance("10 seconds"),
          Story.when(leave(lead)),
          Story.call(Provider.unloadThread, { threadId: lead }),
          Story.succeed(Provider.unloadThread),
          Story.advance("10 seconds"),
          Story.projection(worker, ({ thread }) =>
            assert.isUndefined(thread.pullRequests?.[0]?.watch),
          ),
          // Nothing wakes the lead about the watch that ended.
          Story.runs(lead, ["completed", "completed"]),
          Story.when(Thread.watchPr(worker, 7)),
          Story.rejected("OrchestratorDispatchError", /settled or archived/),
        );
      });
    }

    it.effect("a lead hears what the user wrote straight to its thread", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToLead(thread, lead)),
        // It joins the running turn, which the lead is not told of on its own.
        Story.when(Thread.steer(thread, "leave the signup page alone")),
        Story.call(Provider.steerTurn, { threadId: thread, text: "leave the signup page alone" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(thread, { status: "completed" })),
        Story.runs(lead, ["completed"]),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(
          lead,
          /wrote straight to threads you run[\s\S]*"thread:moved" \(threadId `thread:moved`\): "leave the signup page alone"/,
        ),
        Story.emit(Provider.turnCompleted(lead)),
        Story.when(Thread.send(lead, "thanks")),
        Story.turnStarts(lead, /^thanks\n(?![\s\S]*wrote straight to)/),
      ),
    );

    it.effect("a resumed lead still hears what happened to its threads", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.send(lead, "what is next?")),
        Story.turnStarts(lead),
        Story.emit(Provider.turnInterrupted(lead)),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.continue(lead)),
        Story.turnStarts(
          lead,
          /^Continue where you left off\.\n[\s\S]*assigned these threads to you/,
        ),
      ),
    );

    it.effect("a thread the lead started becomes the user's own", () => {
      const worker = Thread.ref("lead-worker");
      return story(
        ...startLead,
        Story.when(Thread.send(lead, "write the notes")),
        Story.turnStarts(lead),
        Story.when(Thread.delegate(lead, "draft them", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(lead)),
        Story.when(Thread.removeFromLead(worker)),
        Story.when(Thread.stop(lead)),
        Story.runs(worker, ["running"]),
        Story.emit(Provider.turnCompleted(worker)),
        Story.runs(lead, ["completed", "completed"]),
        Story.when(Thread.moveToLead(worker, lead)),
        Story.when(Thread.lead(lead, false)),
        Story.call(Provider.unloadThread, { threadId: lead }),
        Story.succeed(Provider.unloadThread),
        Story.shell(worker, (shell) => {
          assert.isNull(shell?.lineage.parentThreadId ?? null);
        }),
      );
    });

    it.effect("moves only ordinary threads, and only to leads", () =>
      story(
        ...startLead,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToLead(lead, thread)),
        Story.rejected("OrchestratorDispatchError", /is not a lead/),
        Story.when(Thread.moveToLead(lead, lead)),
        Story.rejected("OrchestratorDispatchError", /cannot run another lead/),
        Story.when(Thread.removeFromLead(thread)),
        Story.rejected("OrchestratorDispatchError", /No lead runs this thread/),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.when(Thread.moveToLead(thread, lead)),
        Story.rejected("OrchestratorDispatchError", /cannot move to a lead/),
      ),
    );
  });
});
