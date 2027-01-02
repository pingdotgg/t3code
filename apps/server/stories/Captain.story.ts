import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Captains", () => {
  const story = Story.make({
    name: "captain",
    settings: { captainsEnabled: true },
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });
  const captain = Thread.ref("captain");
  const sent = (id: string, text: string) =>
    Provider.turnItem(captain, {
      type: "dynamic_tool",
      id,
      status: "completed",
      toolName: "mcp__t3-code__message_user",
      input: { message: text },
      output: { sentMessage: text },
    });

  it.effect("briefs a promoted thread, keeps its private work quiet, and hands it back", () =>
    story(
      Story.runningTurn(captain, "ship the release"),
      Story.emit(Provider.turnCompleted(captain)),

      Story.advance("1 minute"),

      // Taking the role starts nothing. The brief rides on the user's next message instead.
      Story.when(Thread.captain(captain, true)),
      Story.call(Provider.unloadThread, { threadId: captain }),
      Story.succeed(Provider.unloadThread),
      Story.runs(captain, ["completed"]),
      Story.projection(captain, (projection) => {
        assert.strictEqual(projection.turnItems.at(-1)?.type, "system_notice");
      }),
      Story.shell(captain, (shell) => {
        assert.isNotNull(shell?.captain ?? null);
      }),
      Story.when(Thread.queue(captain, "take over the release")),
      Story.turnStarts(captain, /^take over the release\n[\s\S]*You are this thread's captain/),

      // The user is never queued behind the captain's own work.
      Story.when(Thread.queue(captain, "hold the android build")),
      Story.call(Provider.steerTurn, {
        threadId: captain,
        text: /^hold the android build\n\n\[T3 Code: you are the captain; never do work yourself\. The user sees only `message_user`\. Call it before any other tool/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(captain, { status: "completed" })),
      Story.when(Thread.askUser(captain, "Ship iOS without it?", ["Yes", "No"])),
      Story.emit(sent("told", "Android is on hold.")),
      Story.emit(Provider.turnCompleted(captain)),
      Story.shell(captain, (shell) => {
        assert.isFalse(shell?.latestRunQuiet ?? false);
      }),

      // Text nobody can see must not mark the thread unread or notify.
      Story.when(Thread.queue(captain, "a worker finished", { createdBy: "agent" })),
      Story.turnStarts(
        captain,
        /^a worker finished\n\n\[[^[]*only when a request finishes[^[]*\]$/,
      ),
      Story.emit(Provider.assistantMessage(captain, "Noted, nothing to report.")),
      Story.emit(Provider.turnCompleted(captain)),
      Story.shell(captain, (shell) => {
        assert.isTrue(shell?.latestRunQuiet);
        // What it said before is still there to read.
        assert.isNotNull(shell?.lastResultAt ?? null);
      }),

      // Its question is still open, and closes with the role.
      Story.advance("1 minute"),
      Story.when(Thread.captain(captain, false)),
      Story.call(Provider.unloadThread, { threadId: captain }),
      Story.succeed(Provider.unloadThread),
      Story.shell(captain, (shell) => {
        assert.isNull(shell?.pendingRuntimeRequest ?? null);
      }),
      Story.when(Thread.send(captain, "thanks")),
      Story.turnStarts(captain, /^thanks\n\n\[T3 Code: You are no longer a captain/),
      Story.emit(Provider.turnCompleted(captain)),
      Story.when(Thread.send(captain, "bye")),
      Story.turnStarts(captain, "bye"),
      Story.shell(captain, (shell) => {
        assert.isNull(shell?.captain ?? null);
      }),
    ),
  );

  it.effect(
    "delivers user messages and worker reports as soon as the captain's turn starts",
    () => {
      const report = (text: string) =>
        Thread.send(captain, text, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("worker"),
          deliveryIntent: "auto",
        });
      return story(
        Story.when(Thread.create(captain, { captain: true })),
        Story.when(Thread.send(captain, "coordinate the release")),
        Story.call(Provider.startTurn, { threadId: captain }),
        Story.succeed(Provider.startTurn),
        Story.when(
          report("build ready"),
          Thread.queue(captain, "hold android"),
          report("tests passed"),
          Thread.send(captain, "ship iOS", { deliveryIntent: "auto" }),
        ),
        Story.emit(Provider.turnRunning(captain)),
        Story.call(Provider.steerTurn, { threadId: captain, text: /build ready/ }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: captain, text: /^hold android/ }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: captain, text: /tests passed/ }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: captain, text: /^ship iOS/ }),
        Story.succeed(Provider.steerTurn),
        Story.runs(captain, ["running", "cancelled", "cancelled", "cancelled", "cancelled"]),
      );
    },
  );

  it.effect("starts a new thread as a captain", () =>
    story(
      Story.when(Thread.create(captain, { captain: true })),
      Story.when(Thread.send(captain, "ship the release")),
      Story.turnStarts(captain, /^ship the release\n[\s\S]*You are this thread's captain/),
      Story.emit(Provider.turnCompleted(captain)),
      Story.when(Thread.send(captain, "hold android")),
      Story.turnStarts(captain, /^hold android\n\n\[[^[]*\]$/),
    ),
  );

  it.effect(
    "keeps a captain's own question open until the user answers or writes something else",
    () => {
      const asks = (open: boolean) =>
        Story.shell(captain, (shell) => {
          assert.strictEqual(shell?.pendingRuntimeRequest?.kind === "user_input", open);
        });
      return story(
        Story.when(Thread.create(captain, { captain: true })),
        Story.when(Thread.send(captain, "ship the release")),
        Story.turnStarts(captain),
        Story.when(Thread.askUser(captain, "Which store first?", ["iOS", "Android"])),
        // The captain goes on, and the question outlives its turn.
        asks(true),
        Story.emit(sent("asked", "Both builds are ready.")),
        Story.emit(Provider.turnCompleted(captain)),
        Story.runs(captain, ["completed"]),
        asks(true),
        Story.when(Thread.answer(captain, "Android")),
        asks(false),
        Story.turnStarts(
          captain,
          /^Which store first\?\nAndroid\n\n\[T3 Code: you are the captain/,
        ),

        Story.when(Thread.askUser(captain, "Announce it now?", [])),
        asks(true),
        // A schedule writes in the user's name, but the user has read nothing.
        Story.when(
          Thread.queue(captain, "nightly check", {
            scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly"),
          }),
        ),
        Story.call(Provider.steerTurn, { threadId: captain, text: /nightly check/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(captain, { status: "completed" })),
        asks(true),
        Story.emit(Provider.turnCompleted(captain)),
        // No agent reads /compact, so it answers nothing.
        Story.when(Thread.send(captain, "/compact")),
        Story.call(Provider.compactThread, { threadId: captain }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(captain)),
        Story.emit(Provider.turnCompleted(captain)),
        asks(true),
        Story.when(Thread.send(captain, "wait for the Android build")),
        asks(false),
        Story.turnStarts(captain, /^wait for the Android build\n/),
      );
    },
  );

  it.effect("records no question for a turn the user stopped", () =>
    story(
      Story.when(Thread.create(captain, { captain: true })),
      Story.when(Thread.send(captain, "ship the release")),
      Story.turnStarts(captain),
      Story.when(Thread.interrupt(captain)),
      Story.call(Provider.interruptTurn),
      Story.when(Thread.askUser(captain, "Which store first?", [])),
      Story.rejected("OrchestratorDispatchError", /without an active captain turn/),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(captain)),
      Story.shell(captain, (shell) => {
        assert.isNull(shell?.pendingRuntimeRequest ?? null);
      }),
    ),
  );

  it.effect("keeps a captain's status until it is stopped", () => {
    const status = (expected: string | undefined) =>
      Story.shell(captain, (shell) => {
        assert.strictEqual(shell?.captain?.status, expected);
      });
    return story(
      Story.when(Thread.create(captain, { captain: true })),
      Story.when(Thread.send(captain, "ship the release")),
      Story.turnStarts(captain),
      Story.when(Thread.setStatus(captain, "Building both apps")),
      Story.emit(Provider.turnCompleted(captain)),
      status("Building both apps"),

      Story.when(Thread.send(captain, "how is it going?")),
      Story.turnStarts(captain),
      Story.when(Thread.stop(captain)),
      Story.call(Provider.interruptTurn),
      status(undefined),
      Story.when(Thread.setStatus(captain, "Building both apps")),
      Story.rejected("OrchestratorDispatchError", /without an active captain turn/),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(captain)),
      status(undefined),
    );
  });

  it.effect("repeats a captain's brief after a compaction dropped it", () =>
    story(
      Story.when(Thread.create(captain, { captain: true })),
      Story.when(Thread.send(captain, "ship the release")),
      Story.turnStarts(captain, /You are this thread's captain/),
      Story.advance("1 second"),
      Story.emit(
        Provider.turnItem(captain, {
          type: "compaction",
          id: "compacted",
          status: "completed",
          driver: ProviderDriverKind.make("codex"),
        }),
      ),
      Story.emit(sent("told", "On it.")),
      Story.emit(Provider.turnCompleted(captain)),
      Story.advance("1 second"),
      Story.when(Thread.send(captain, "and the docs")),
      Story.turnStarts(captain, /^and the docs\n[\s\S]*You are this thread's captain/),
      Story.emit(sent("docs", "Docs too.")),
      Story.emit(Provider.turnCompleted(captain)),
      Story.when(Thread.send(captain, "thanks")),
      Story.turnStarts(captain, /^thanks\n(?![\s\S]*You are this thread's captain)/),
    ),
  );

  it.effect("a conversation that knew the captain hears that the role ended", () => {
    const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    const switching = Story.make({
      name: "captain-switch",
      settings: { captainsEnabled: true },
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    });
    const { codex, claude } = switching.providers;
    return switching(
      Story.when(Thread.create(captain, { captain: true })),
      Story.when(Thread.send(captain, "ship the release")),
      Story.turnStarts(captain, /You are this thread's captain/, { provider: codex }),
      Story.emit(sent("ready", "On it.")),
      Story.emit(Provider.turnCompleted(captain)),
      Story.advance("1 minute"),
      Story.when(Thread.captain(captain, false)),
      Story.call(codex.unloadThread, { threadId: captain }),
      Story.succeed(codex.unloadThread),
      Story.when(Thread.switchProvider(captain, claudeModel)),
      Story.when(Thread.send(captain, "thanks")),
      Story.turnStarts(captain, /thanks/, { provider: claude }),
      Story.emit(Provider.turnCompleted(captain)),
      Story.advance("1 minute"),
      Story.when(Thread.switchProvider(captain, codexModel)),
      Story.when(Thread.send(captain, "bye")),
      Story.call(claude.unloadThread, { threadId: captain }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(captain, /You are no longer a captain/, { provider: codex }),
    );
  });

  it.effect("starts no captain while the lab is off", () =>
    Story.make({ name: "captain-off" })(
      Story.when(Thread.create(captain, { captain: true })),
      Story.rejected("OrchestratorDispatchError", /T3 Captains is off/),
    ),
  );

  it.effect("starts workers as ordinary threads", () => {
    const worker = Thread.ref("captain-worker");
    return story(
      Story.runningTurn(captain, "ship the release"),
      Story.emit(Provider.turnCompleted(captain)),
      Story.when(Thread.captain(captain, true)),
      Story.call(Provider.unloadThread, { threadId: captain }),
      Story.succeed(Provider.unloadThread),
      Story.when(Thread.send(captain, "take over the release")),
      Story.turnStarts(captain),
      Story.when(Thread.delegate(captain, "fix the login crash", { as: worker })),
      // A worker that inherited the role would answer into a chat that hides its words.
      Story.turnStarts(worker, /fix the login crash$/),
      Story.shell(worker, (shell) => {
        assert.isNull(shell?.captain ?? null);
      }),
    );
  });

  it.effect("does not replace the session under a running turn", () =>
    story(
      Story.runningTurn(captain, "ship the release"),
      Story.when(Thread.captain(captain, true)),
      Story.rejected("OrchestratorDispatchError", /current turn to finish/),
      Story.runs(captain, ["running"]),
    ),
  );

  describe("moving threads", () => {
    const thread = Thread.ref("moved");
    const runBy = (parentThreadId: string | null) =>
      Story.shell(thread, (shell) => {
        assert.strictEqual(shell?.lineage.parentThreadId ?? null, parentThreadId);
      });
    const markers = (expected: ReadonlyArray<string>) =>
      Story.projection(captain, (projection) => {
        assert.deepStrictEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "system_notice" && item.status !== "cancelled" ? [item.message] : [],
          ),
          expected,
        );
      });
    const startCaptain = [
      Story.when(Thread.create(captain, { captain: true })),
      Story.when(Thread.send(captain, "ship the release")),
      Story.turnStarts(captain),
      Story.emit(sent("ready", "On it.")),
      Story.emit(Provider.turnCompleted(captain)),
    ] as const;

    it.effect("a captain takes over a running thread, hears how it ends, and gives it back", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.advance("10 seconds"),

        // Nothing starts: the thread goes on and the captain hears about it later.
        Story.when(Thread.moveToCaptain(thread, captain)),
        runBy(captain),
        markers(["Took over thread:moved"]),
        Story.runs(captain, ["completed"]),
        Story.runs(thread, ["running"]),
        Story.shell(captain, (shell) => {
          assert.strictEqual(shell?.runningSubagentCount, 1);
        }),

        Story.emit(Provider.assistantMessage(thread, "The crash is fixed.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(
          captain,
          /The user assigned these threads to you[\s\S]*"thread:moved" \(threadId `thread:moved`\)/,
        ),
        Story.emit(Provider.turnCompleted(captain)),

        // Later work reports as well, and what the captain already heard is not repeated.
        Story.advance("10 seconds"),
        Story.when(Thread.send(thread, "add a test", { createdBy: "agent" })),
        Story.turnStarts(thread, "add a test"),
        Story.advance("10 seconds"),
        Story.when(Thread.removeFromCaptain(thread)),
        runBy(null),
        markers(["Took over thread:moved", "Gave back thread:moved"]),
        Story.runs(thread, ["completed", "running"]),
        Story.shell(captain, (shell) => {
          assert.strictEqual(shell?.runningSubagentCount ?? 0, 0);
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(captain, ["completed", "completed"]),
        Story.when(Thread.send(captain, "what is left?")),
        Story.turnStarts(
          captain,
          /^what is left\?\n(?![\s\S]*assigned these threads to you)[\s\S]*took these threads back/,
        ),
      ),
    );

    it.effect("a captain that had not run yet hears how a thread moved to it ends", () =>
      story(
        Story.when(Thread.create(captain, { captain: true })),
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.send(captain, "watch it")),
        Story.turnStarts(captain, /assigned these threads to you/),
        Story.emit(sent("watching", "Watching it.")),
        Story.emit(Provider.turnCompleted(captain)),
        Story.emit(Provider.assistantMessage(thread, "The crash is fixed.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(captain, /The crash is fixed/),
      ),
    );

    it.effect.each([{ during: "its first run" }, { during: "no run" }])(
      "Stop during $during is final for a captain that had not run when it took a thread over",
      ({ during }) => {
        const idle = during === "no run";
        const end = Story.emit(Provider.turnCompleted(captain));
        return story(
          Story.when(Thread.create(captain, { captain: true })),
          Story.runningTurn(thread, "fix the login crash"),
          Story.when(Thread.moveToCaptain(thread, captain)),
          Story.when(Thread.send(captain, "watch it")),
          Story.turnStarts(captain, /assigned these threads to you/),
          Story.emit(sent("watching", "Watching it.")),
          ...(idle ? [end] : []),
          Story.when(Thread.stop(captain)),
          Story.call(Provider.interruptTurn, { threadId: captain }),
          Story.succeed(Provider.interruptTurn),
          ...(idle ? [] : [Story.emit(Provider.turnInterrupted(captain))]),
          Story.call(Provider.interruptTurn, { threadId: thread }),
          Story.succeed(Provider.interruptTurn),
          Story.emit(Provider.turnInterrupted(thread)),
          Story.runs(thread, ["interrupted"]),
          Story.runs(captain, [idle ? "completed" : "interrupted"]),
        );
      },
    );

    it.effect("another agent's work in a moved thread does not wake the captain", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(
          Thread.send(thread, "peer check", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: Thread.ref("peer"),
          }),
        ),
        Story.turnStarts(thread, /peer check/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(captain, ["completed"]),
      ),
    );

    it.effect("a thread moved to a captain that is stopping goes on", () =>
      story(
        ...startCaptain,
        Story.when(Thread.send(captain, "and the docs")),
        Story.turnStarts(captain),
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.stop(captain)),
        Story.call(Provider.interruptTurn, { threadId: captain }),
        Story.advance("1 second"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.succeed(Provider.interruptTurn),
        Story.advance("10 seconds"),
        Story.runs(captain, ["completed", "interrupted"]),
        runBy(captain),
        Story.runs(thread, ["running"]),
      ),
    );

    it.effect("an undone move leaves no trace in the captain's chat", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        markers(["Took over thread:moved"]),
        Story.when(Thread.removeFromCaptain(thread)),
        markers([]),
        runBy(null),
        Story.when(Thread.send(captain, "hi")),
        Story.turnStarts(captain, /^hi\n\n\[[^[]*\]$/),
      ),
    );

    it.effect("taking a thread back drops the result its captain has yet to hear", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.send(captain, "write the notes")),
        Story.turnStarts(captain),
        // The captain is busy, so the wake waits for its turn to end.
        Story.emit(Provider.turnCompleted(thread)),
        Story.call(Provider.steerTurn, { threadId: captain }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.runs(captain, ["completed", "running", "queued"]),
        Story.when(Thread.removeFromCaptain(thread)),
        Story.emit(Provider.turnCompleted(captain)),
        Story.runs(captain, ["completed", "completed", "cancelled"]),
      ),
    );

    it.effect("taking a thread back mid-delivery keeps the captain's records its own", () => {
      const other = Thread.ref("moved-too");
      return story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.runningTurn(other, "update the docs"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.moveToCaptain(other, captain)),
        Story.when(Thread.send(captain, "what is next?")),
        Story.turnStarts(captain),
        Story.emit(Provider.assistantMessage(thread, "CRASH_FIXED")),
        Story.emit(Provider.turnCompleted(thread)),
        // The result joined the captain's running turn, and is not read yet.
        Story.call(Provider.steerTurn, { threadId: captain, text: /CRASH_FIXED/ }),
        Story.emit(Provider.assistantMessage(other, "DOCS_UPDATED")),
        Story.emit(Provider.turnCompleted(other)),
        Story.when(Thread.removeFromCaptain(thread)),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: captain, text: /DOCS_UPDATED/ }),
        Story.succeed(Provider.steerTurn),
        Story.projection(thread, ({ runs }) => assert.lengthOf(runs, 1)),
      );
    });

    it.effect("a thread keeps running its own subagents under a captain", () => {
      const worker = Thread.ref("moved-worker");
      return story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.delegate(thread, "find the cause", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.assistantMessage(worker, "A null token.")),
        Story.emit(Provider.turnCompleted(worker)),
        // Its subagent reports to it, not to the captain.
        Story.turnStarts(thread, /A null token/),
        Story.runs(captain, ["completed"]),
        Story.projection(worker, ({ thread }) => assert.isNull(thread.takenOver ?? null)),
      );
    });

    it.effect("a captain hears of a thread that waited for its subagent when it moved", () => {
      const worker = Thread.ref("moved-worker");
      return story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.delegate(thread, "find the cause", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.shell(captain, (shell) => {
          assert.strictEqual(shell?.runningSubagentCount, 1);
        }),
        Story.emit(Provider.assistantMessage(worker, "A null token.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(thread, /A null token/),
        Story.emit(Provider.assistantMessage(thread, "The crash is fixed.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(captain, /The crash is fixed/),
      );
    });

    it.effect("a provider's own subagent does not report to the captain on its own", () => {
      const native = Thread.ref("native");
      return story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.nativeChild(thread, { child: native, status: "running" })),
        Story.emit(Provider.assistantMessage(thread, "An agent looks for the cause.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.moveToCaptain(thread, captain)),
        // The thread's next turn, which its provider starts, is what the captain hears of.
        Story.emit(Provider.nativeChild(thread, { child: native, status: "completed" })),
        Story.advance("1 minute"),
        Story.runs(captain, ["completed"]),
      );
    });

    it.effect("a captain hears what a schedule found in a thread it took over", () => {
      const nightly = { scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly") };
      return story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.send(thread, "is main green?", nightly)),
        Story.turnStarts(thread, /is main green/),
        Story.emit(Provider.turnCompleted(thread)),
        // A check that found nothing wakes nobody.
        Story.runs(captain, ["completed"]),
        Story.when(Thread.send(thread, "and now?", nightly)),
        Story.turnStarts(thread, /and now/),
        Story.emit(Provider.assistantMessage(thread, "The login test fails on main.")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(captain, /The login test fails on main/),
      );
    });

    it.effect(
      "Stop reaches work under a thread that was idle when the captain took it over",
      () => {
        const worker = Thread.ref("moved-worker");
        return story(
          ...startCaptain,
          Story.runningTurn(thread, "fix the login crash"),
          Story.when(Thread.delegate(thread, "find the cause", { as: worker })),
          Story.turnStarts(worker),
          Story.emit(Provider.turnCompleted(thread)),
          Story.when(Thread.moveToCaptain(thread, captain)),
          Story.when(Thread.stop(captain)),
          Story.call(Provider.interruptTurn, { threadId: captain }),
          Story.succeed(Provider.interruptTurn),
          Story.call(Provider.interruptTurn, { threadId: worker }),
          Story.succeed(Provider.interruptTurn),
          Story.emit(Provider.turnInterrupted(worker)),
          Story.call(Provider.interruptTurn, { threadId: thread }),
          Story.succeed(Provider.interruptTurn),
          Story.runs(worker, ["interrupted"]),
        );
      },
    );

    it.effect("deleting a captain deletes the threads it took over", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.delete(captain)),
        Story.call(Provider.unloadThread, { threadId: captain }),
        Story.succeed(Provider.unloadThread),
        Story.call(Provider.unloadThread, { threadId: thread }),
        Story.succeed(Provider.unloadThread),
        Story.projection(thread, ({ thread }) => assert.isNotNull(thread.deletedAt)),
      ),
    );

    it.effect("a captain that continues on another machine gives back its threads", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("10 seconds"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.send(thread, "write the notes")),
        Story.turnStarts(thread),
        Story.when(Thread.movedAway(captain)),
        runBy(null),
        Story.shell(captain, (shell) => {
          assert.isUndefined(shell?.runningSubagentCount);
        }),
      ),
    );

    it.effect("a captain hears once from a thread that sees its pull request through", () => {
      const worker = Thread.ref("captain-worker");
      return story(
        ...startCaptain,
        Story.when(Thread.send(captain, "fix the login crash")),
        Story.turnStarts(captain),
        Story.when(Thread.delegate(captain, "fix it", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(sent("started", "On it.")),
        Story.emit(Provider.turnCompleted(captain)),
        Story.emit(Provider.assistantMessage(worker, "Fixed locally.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(captain, /Fixed locally/),
        Story.emit(Provider.turnCompleted(captain)),
        Story.advance("10 seconds"),

        // The thread gets more work, opens a pull request and waits for its checks.
        Story.when(
          Thread.send(worker, "open a PR", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: captain,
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
        Story.runs(captain, ["completed", "completed", "completed"]),
        Story.when(
          Thread.prNews(worker, 7, "CI passed on #7", { outcome: "updated", checksPending: false }),
        ),
        Story.turnStarts(worker, /CI passed/),
        Story.runs(captain, ["completed", "completed", "completed"]),
        Story.emit(Provider.assistantMessage(worker, "#7 is ready to merge.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(captain, /#7 is ready to merge/),
        Story.emit(Provider.turnCompleted(captain)),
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
        Story.turnStarts(captain, /main broke #7/),
        Story.emit(Provider.turnCompleted(captain)),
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
        Story.turnStarts(captain, /asks for a rewrite/),
      );
    });

    describe("a pull request update queued during a worker's first task", () => {
      const worker = Thread.ref("captain-worker");
      const update = (text: string) =>
        Story.when(
          Thread.prNews(worker, 7, text, {
            outcome: "updated",
            checksPending: false,
            headSha: "abc1234",
          }),
        );
      const working = [
        ...startCaptain,
        Story.when(Thread.send(captain, "fix the login crash")),
        Story.turnStarts(captain),
        Story.when(Thread.delegate(captain, "fix it and open a PR", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(sent("started", "On it.")),
        Story.emit(Provider.turnCompleted(captain)),
        Story.when(Thread.watchPr(worker, 7)),
        Story.emit(Provider.assistantMessage(worker, "Opened #7.")),
      ];

      it.effect("holds the result until the worker handled it", () =>
        story(
          ...working,
          update("New review on #7"),
          Story.emit(Provider.turnCompleted(worker)),
          Story.turnStarts(worker, /New review/),
          Story.advance("10 seconds"),
          Story.runs(captain, ["completed", "completed"]),
          Story.emit(Provider.assistantMessage(worker, "The review asks for a rewrite.")),
          Story.emit(Provider.turnCompleted(worker)),
          Story.turnStarts(captain, /asks for a rewrite/),
        ),
      );

      it.effect("keeps the earlier reply when the worker says nothing to it", () =>
        story(
          ...working,
          update("New review on #7"),
          Story.emit(Provider.turnCompleted(worker)),
          Story.turnStarts(worker, /New review/),
          update("New comment on #7"),
          Story.emit(Provider.assistantMessage(worker, "The review found a blocker.")),
          Story.emit(Provider.turnCompleted(worker)),
          Story.turnStarts(worker, /New comment/),
          Story.emit(Provider.turnCompleted(worker)),
          Story.turnStarts(captain, /found a blocker/),
        ),
      );

      it.effect("does not hold back a failure", () =>
        story(
          ...working,
          update("Checks await approval on #7"),
          Story.when(Thread.pushPr(worker)),
          Story.emit(Provider.turnFailed(worker, { message: "The provider broke" })),
          Story.turnStarts(captain, /The provider broke/),
        ),
      );
    });

    it.effect("a settled captain reopens only when it, or its thread, needs the user", () => {
      const worker = Thread.ref("captain-worker");
      // The reactor works beside the story, which a look at the clock lets catch up.
      const settled = (expected: boolean) => [
        Story.advance("0 seconds"),
        Story.advance("0 seconds"),
        Story.projection(captain, (projection) => {
          assert.strictEqual(projection.thread.settledOverride === "settled", expected);
        }),
      ];
      const settle = [
        Story.advance("1 minute"),
        Story.when(Thread.settle(captain)),
        Story.call(Provider.unloadThread, { threadId: captain }),
        Story.succeed(Provider.unloadThread),
        Story.advance("1 minute"),
      ];
      const signIn = {
        kind: "command",
        taskId: "sign-in",
        description: "gh auth login",
        awaited: true,
        needsUserAction: true,
      } as const;
      const followUp = (text: string) =>
        Thread.send(worker, text, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: captain,
        });
      return Story.make({
        name: "captain-settled",
        settings: { captainsEnabled: true },
        captainReactor: true,
        providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
      })(
        ...startCaptain,
        Story.when(Thread.send(captain, "fix the login crash")),
        Story.turnStarts(captain),
        Story.when(Thread.delegate(captain, "fix it", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(sent("started", "On it.")),
        Story.emit(Provider.turnCompleted(captain)),
        ...settle,

        // It hears its thread, follows up and keeps its status without coming back.
        Story.emit(Provider.assistantMessage(worker, "Fixed locally.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(captain, /Fixed locally/),
        Story.when(Thread.setStatus(captain, "Testing the login fix")),
        Story.when(followUp("test it")),
        Story.turnStarts(worker, /test it/),
        Story.emit(Provider.turnCompleted(captain)),
        Story.advance("10 seconds"),
        ...settled(true),
        Story.emit(Provider.assistantMessage(worker, "It passes.")),
        Story.emit(Provider.turnCompleted(worker)),
        Story.turnStarts(captain, /It passes/),
        ...settled(true),
        Story.emit(sent("done", "The login crash is fixed.")),
        ...settled(false),
        Story.when(followUp("clean up")),
        Story.turnStarts(worker, /clean up/),
        Story.emit(Provider.turnCompleted(captain)),
        ...settle,

        // Only the captain's chat shows what its thread asks.
        Story.emit(
          Provider.userInputRequest(worker, { id: "which-branch", responseMode: "message" }),
        ),
        ...settled(false),
        Story.advance("1 minute"),
        Story.when(Thread.settle(captain)),

        // A sign-in only the user can finish has a card too. Hearing of it again is not news.
        Story.advance("1 minute"),
        Story.emit(Provider.backgroundTasks(worker, [signIn])),
        ...settled(false),
        Story.advance("1 minute"),
        Story.when(Thread.settle(captain)),
        Story.emit(Provider.backgroundTasks(worker, [signIn])),
        ...settled(true),

        Story.when(Thread.send(captain, "what is left?")),
        Story.turnStarts(captain, /what is left/),
        ...settled(false),
      );
    });

    it.effect("a captain settles in the middle of its work, which goes on out of sight", () => {
      const settled = (expected: boolean) => [
        Story.advance("0 seconds"),
        Story.advance("0 seconds"),
        Story.projection(captain, ({ thread }) => {
          assert.strictEqual(thread.settledOverride === "settled", expected);
        }),
      ];
      return Story.make({
        name: "captain-settled-at-work",
        settings: { captainsEnabled: true },
        captainReactor: true,
        providers: { codex: { driver: "codex" } },
      })(
        ...startCaptain,
        Story.when(Thread.send(captain, "fix the login crash")),
        Story.turnStarts(captain),
        Story.emit(sent("started", "Looking.")),
        Story.when(
          Thread.queue(captain, "the signup fix is done", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: thread,
          }),
        ),
        Story.when(Thread.steer(captain, "and the logout one")),
        Story.call(Provider.steerTurn, { threadId: captain, text: /and the logout one/ }),
        Story.emit(Provider.approvalRequest(captain, { id: "may-i" })),
        Story.advance("1 minute"),
        Story.when(Thread.settle(captain)),

        // Its session stays, and a declined approval lets the turn go on.
        Story.call(Provider.respondToRuntimeRequest, { threadId: captain, decision: "decline" }),
        Story.succeed(Provider.respondToRuntimeRequest),
        ...settled(true),
        Story.runs(captain, ["completed", "running", "queued"]),

        // What it could not read before its turn ended starts the next one, still out of sight.
        Story.emit(Provider.turnCompleted(captain)),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
        Story.turnStarts(captain, /the signup fix is done/),
        ...settled(true),
        Story.projection(captain, ({ runs, messages }) => {
          const steer = messages.find(({ text }) => text === "and the logout one");
          assert.strictEqual(runs.find((run) => run.id === steer?.runId)?.status, "queued");
        }),
        Story.emit(sent("done", "Both are fixed.")),
        ...settled(false),
      );
    });

    it.effect("a captain settled at work goes on after T3 restarts", () =>
      Story.make({
        name: "captain-settled-restart",
        settings: { captainsEnabled: true },
        continueThreadsAfterServerUpdate: true,
        captainReactor: true,
        providers: { codex: { driver: "codex" } },
      })(
        ...startCaptain,
        Story.when(Thread.send(captain, "fix the login crash")),
        Story.turnStarts(captain),
        Story.emit(sent("started", "Looking.")),
        Story.advance("1 minute"),
        Story.when(Thread.settle(captain)),
        Story.reconcile("startup"),
        Story.turnStarts(captain, /Continue where you left off/),
        Story.projection(captain, ({ thread }) => {
          assert.strictEqual(thread.settledOverride, "settled");
        }),
        Story.emit(sent("done", "Fixed.")),
        Story.advance("0 seconds"),
        Story.advance("0 seconds"),
        Story.projection(captain, ({ thread }) => {
          assert.notStrictEqual(thread.settledOverride, "settled");
        }),
      ),
    );

    it.effect("a settled captain that hit a usage limit still hears its other threads", () => {
      const login = Thread.ref("captain-login");
      const logout = Thread.ref("captain-logout");
      return story(
        ...startCaptain,
        Story.when(Thread.send(captain, "fix both crashes")),
        Story.turnStarts(captain),
        Story.when(Thread.delegate(captain, "fix the login", { as: login })),
        Story.turnStarts(login),
        Story.when(Thread.delegate(captain, "fix the logout", { as: logout })),
        Story.turnStarts(logout),
        Story.emit(sent("started", "On it.")),
        Story.emit(Provider.turnCompleted(captain)),
        Story.advance("1 minute"),
        Story.when(Thread.settle(captain)),
        Story.call(Provider.unloadThread, { threadId: captain }),
        Story.succeed(Provider.unloadThread),
        Story.emit(Provider.assistantMessage(login, "Login fixed.")),
        Story.emit(Provider.turnCompleted(login)),
        Story.turnStarts(captain, /Login fixed/),
        Story.emit(
          Provider.turnFailed(captain, { class: "usage_limit", message: "Usage limit reached" }),
        ),
        Story.advance("6 hours"),
        Story.emit(Provider.assistantMessage(logout, "Logout fixed.")),
        Story.emit(Provider.turnCompleted(logout)),
        Story.turnStarts(captain, /Logout fixed/),
      );
    });

    for (const [name, leave] of [
      ["archived", Thread.archive],
      ["settled", Thread.settle],
    ] as const) {
      it.effect(
        `the threads of a captain that is ${name} stop watching their pull requests`,
        () => {
          const worker = Thread.ref("captain-worker");
          return story(
            ...startCaptain,
            Story.when(Thread.send(captain, "fix the login crash")),
            Story.turnStarts(captain),
            Story.when(Thread.delegate(captain, "fix it and open a PR", { as: worker })),
            Story.turnStarts(worker),
            Story.emit(sent("started", "On it.")),
            Story.emit(Provider.turnCompleted(captain)),
            Story.when(Thread.watchPr(worker, 7)),
            Story.emit(Provider.assistantMessage(worker, "Opened #7, waiting on its checks.")),
            Story.emit(Provider.turnCompleted(worker)),
            Story.advance("10 seconds"),
            Story.when(leave(captain)),
            Story.call(Provider.unloadThread, { threadId: captain }),
            Story.succeed(Provider.unloadThread),
            Story.advance("10 seconds"),
            Story.projection(worker, ({ thread }) =>
              assert.isUndefined(thread.pullRequests?.[0]?.watch),
            ),
            // Nothing wakes the captain about the watch that ended.
            Story.runs(captain, ["completed", "completed"]),
            Story.when(Thread.watchPr(worker, 7)),
            Story.rejected("OrchestratorDispatchError", /settled or archived/),
          );
        },
      );
    }

    it.effect("a captain hears what the user wrote straight to its thread", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToCaptain(thread, captain)),
        // It joins the running turn, which the captain is not told of on its own.
        Story.when(Thread.steer(thread, "leave the signup page alone")),
        Story.call(Provider.steerTurn, { threadId: thread, text: "leave the signup page alone" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(thread, { status: "completed" })),
        Story.runs(captain, ["completed"]),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(
          captain,
          /wrote straight to threads you run[\s\S]*"thread:moved" \(threadId `thread:moved`\): "leave the signup page alone"/,
        ),
        Story.emit(Provider.turnCompleted(captain)),
        Story.when(Thread.send(captain, "thanks")),
        Story.turnStarts(captain, /^thanks\n(?![\s\S]*wrote straight to)/),
      ),
    );

    it.effect("a resumed captain still hears what happened to its threads", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.send(captain, "what is next?")),
        Story.turnStarts(captain),
        Story.emit(Provider.turnInterrupted(captain)),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.continue(captain)),
        Story.turnStarts(
          captain,
          /^Continue where you left off\.\n[\s\S]*assigned these threads to you/,
        ),
      ),
    );

    it.effect("a thread the captain started becomes the user's own", () => {
      const worker = Thread.ref("captain-worker");
      return story(
        ...startCaptain,
        Story.when(Thread.send(captain, "write the notes")),
        Story.turnStarts(captain),
        Story.when(Thread.delegate(captain, "draft them", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.turnCompleted(captain)),
        Story.when(Thread.removeFromCaptain(worker)),
        Story.when(Thread.stop(captain)),
        Story.runs(worker, ["running"]),
        Story.emit(Provider.turnCompleted(worker)),
        Story.runs(captain, ["completed", "completed"]),
        Story.when(Thread.moveToCaptain(worker, captain)),
        Story.when(Thread.captain(captain, false)),
        Story.call(Provider.unloadThread, { threadId: captain }),
        Story.succeed(Provider.unloadThread),
        Story.shell(worker, (shell) => {
          assert.isNull(shell?.lineage.parentThreadId ?? null);
        }),
      );
    });

    it.effect("moves only ordinary threads, and only to captains", () =>
      story(
        ...startCaptain,
        Story.runningTurn(thread, "fix the login crash"),
        Story.when(Thread.moveToCaptain(captain, thread)),
        Story.rejected("OrchestratorDispatchError", /is not a captain/),
        Story.when(Thread.moveToCaptain(captain, captain)),
        Story.rejected("OrchestratorDispatchError", /cannot run another captain/),
        Story.when(Thread.removeFromCaptain(thread)),
        Story.rejected("OrchestratorDispatchError", /No captain runs this thread/),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.when(Thread.moveToCaptain(thread, captain)),
        Story.rejected("OrchestratorDispatchError", /cannot move to a captain/),
      ),
    );
  });
});
