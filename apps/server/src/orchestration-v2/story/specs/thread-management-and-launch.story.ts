import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type * as ThreadManagement from "../../ThreadManagementService.ts";
import { Provider, Story, Thread } from "../Story.ts";
import * as ThreadEntry from "../ThreadEntryFixture.ts";

const wait = { timeoutMs: 60 * 60 * 1_000 };
const outputSchema = {
  type: "object",
  properties: { head: { type: "string" } },
  required: ["head"],
};
const worktree = { type: "worktree", baseRef: "main" } as const;

describe("Spec: Waiting on a thread", () => {
  const projectId = ProjectId.make("project:thread-waits");
  const story = Story.make({ name: "thread-waits", continueThreadsAfterServerUpdate: true });
  const entry = ThreadEntry.make({ projects: [{ id: projectId, workspaceRoot: "/repo" }] });
  const waitFor = (
    handle: ThreadEntry.Background<ThreadManagement.ThreadManagementWaitResult>,
    threadId: ThreadId,
    options: { readonly untilDelegatedWorkSettled?: boolean; readonly untilOutput?: boolean } = {},
  ) =>
    entry.start(handle, "wait for the first run", (world) =>
      ThreadEntry.runOf(world, threadId, 0).pipe(
        Effect.flatMap((run) =>
          world.threads.waitForThread({ projectId, threadId, runId: run.id, ...wait, ...options }),
        ),
      ),
    );

  it.effect("follows a restart continuation across cuts to the run that answers", () => {
    const thread = Thread.ref("wait-restart");
    const waited = ThreadEntry.background<ThreadManagement.ThreadManagementWaitResult>();
    return story(
      Story.runningTurn(thread, "long analysis"),
      waitFor(waited, thread),

      // Two restarts cut the run and then its continuation; the wait follows both.
      Story.reconcile("startup"),
      Story.turnStarts(thread),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.turnStarts(thread),
      Story.emit(Provider.assistantMessage(thread, "ANALYSIS_DONE")),
      Story.emit(Provider.turnCompleted(thread)),

      entry.join(waited, "the wait answers with the last continuation", (result) => {
        assert.isFalse(result.timedOut);
        assert.equal(result.run?.status, "completed");
        assert.equal(result.run?.ordinal, 3);
        assert.isNotNull(result.run?.restartContinuationOfRunId ?? null);
      }),
      Story.runs(thread, ["cancelled", "cancelled", "completed"]),
    );
  });

  it.effect("follows the run's delegated result into the wake that answers it", () => {
    const parent = Thread.ref("wait-delegated");
    const child = Thread.ref("wait-delegated-child");
    const waited = ThreadEntry.background<ThreadManagement.ThreadManagementWaitResult>();
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /review diff/),
      Story.emit(Provider.turnCompleted(parent)),

      // Without the option, the ended run is the answer.
      entry.step("a plain wait answers with the ended run", (world) =>
        ThreadEntry.runOf(world, parent, 0).pipe(
          Effect.flatMap((run) =>
            world.threads.waitForThread({ projectId, threadId: parent, runId: run.id, ...wait }),
          ),
          Effect.map((result) => {
            assert.equal(result.run?.ordinal, 1);
            assert.isUndefined(result.resultRun);
          }),
        ),
      ),
      waitFor(waited, parent, { untilDelegatedWorkSettled: true }),

      Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FOUND_BUG_42/),
      Story.emit(Provider.turnCompleted(parent)),

      entry.join(waited, "the wake answers for the run", (result) => {
        assert.isFalse(result.timedOut);
        assert.equal(result.run?.ordinal, 1);
        assert.equal(result.resultRun?.ordinal, 2);
        assert.equal(result.resultRun?.status, "completed");
      }),
    );
  });

  it.effect("follows a delegated result steered into a later send's run", () => {
    const parent = Thread.ref("wait-steered");
    const child = Thread.ref("wait-steered-child");
    const waited = ThreadEntry.background<ThreadManagement.ThreadManagementWaitResult>();
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /review diff/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "independent work")),
      Story.turnStarts(parent, "independent work"),
      waitFor(waited, parent, { untilDelegatedWorkSettled: true }),

      // The child's result is steered into the send's running turn, which then answers.
      Story.emit(Provider.assistantMessage(child, "STEERED_RESULT")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(parent)),

      entry.join(waited, "the send's run answers for the run", (result) => {
        assert.equal(result.run?.ordinal, 1);
        assert.equal(result.resultRun?.ordinal, 2);
      }),
    );
  });

  it.effect("does not wait on an independent send queued behind the run", () => {
    const thread = Thread.ref("wait-independent");
    const waited = ThreadEntry.background<ThreadManagement.ThreadManagementWaitResult>();
    return story(
      Story.runningTurn(thread, "first task"),
      Story.when(Thread.queue(thread, "independent follow-up")),
      waitFor(waited, thread, { untilDelegatedWorkSettled: true }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "independent follow-up"),

      entry.join(waited, "the run answers for itself", (result) => {
        assert.equal(result.resultRun?.ordinal, 1);
      }),
      Story.runs(thread, ["completed", "running"]),
    );
  });

  it.effect(
    "waits past a turn that ended owing its result, which a later turn submits once",
    () => {
      const thread = Thread.ref("wait-output");
      const waited = ThreadEntry.background<ThreadManagement.ThreadManagementWaitResult>();
      const send = (
        world: ThreadEntry.EntryWorld,
        name: string,
        mode: "auto" | "queue",
        schema: typeof outputSchema | undefined,
      ) =>
        world.threads.sendToThread({
          projectId,
          threadId: thread,
          commandId: CommandId.make(`wait-output:${name}`),
          messageId: MessageId.make(`wait-output:${name}`),
          text: name,
          attachments: [],
          mode,
          ...(schema === undefined ? {} : { outputSchema: schema }),
          createdBy: "agent",
          creationSource: "mcp",
        });
      return story(
        Story.when(Thread.create(thread)),
        entry.step("ask for the head as a result", (world) =>
          send(world, "find the head", "auto", outputSchema),
        ),
        Story.turnStarts(thread, /find the head/),
        // The agent ends its turn to wait for something, without the result.
        Story.emit(Provider.turnCompleted(thread)),
        waitFor(waited, thread, { untilOutput: true }),

        // Something wakes the thread; a request queued behind it asks for a result of its own.
        Story.when(Thread.send(thread, "wake up")),
        Story.turnStarts(thread, "wake up"),
        entry.step("queue a request with its own schema", (world) =>
          send(world, "another result", "queue", outputSchema),
        ),
        entry.step("the waking turn submits the owed result to the first run", (world) =>
          world.threads
            .submitRunOutput({
              threadId: thread,
              commandId: CommandId.make("wait-output:submit"),
              json: '{"head":"abc"}',
            })
            .pipe(
              Effect.flatMap((accepted) =>
                ThreadEntry.runOf(world, thread, 0).pipe(
                  Effect.map((first) => assert.equal(accepted.runId, first.id)),
                ),
              ),
            ),
        ),
        entry.join(waited, "the wait answers with the submitted result", (result) => {
          assert.isFalse(result.timedOut);
          assert.equal(result.run?.ordinal, 1);
          assert.deepEqual(result.run?.output?.value, { head: "abc" });
        }),
        entry.step("the result is given only once", (world) =>
          world.threads
            .submitRunOutput({
              threadId: thread,
              commandId: CommandId.make("wait-output:again"),
              json: '{"head":"def"}',
            })
            .pipe(
              ThreadEntry.failureOf,
              Effect.map((error) => assert.include(error.message, "not asked for a result")),
            ),
        ),
        Story.runs(thread, ["completed", "running", "queued"]),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, /another result/),
      );
    },
  );
});

describe("Spec: Launching a thread", () => {
  const projectId = ProjectId.make("project:thread-launch");
  const story = Story.make({ name: "thread-launch" });
  const project = { id: projectId, workspaceRoot: "/repo" };
  const launchInput = (spec: Omit<ThreadEntry.LaunchSpec, "projectId">) =>
    ThreadEntry.launchInput({ ...spec, projectId });

  it.effect("creates the thread with its first message at once and replays it idempotently", () => {
    const entry = ThreadEntry.make({ projects: [project] });
    const thread = Thread.ref("launch-atomic");
    const input = launchInput({ command: "launch-atomic", thread, message: "Fix the parser" });
    return story(
      entry.step("launch and replay", (world) =>
        Effect.gen(function* () {
          const first = yield* world.launches.launch(input);
          // One commit holds the thread and its first run, so no client sees it idle between.
          const commits = yield* world.threads.streamStoredEventsFrom({ threadId: thread }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "thread.created" || stored.event.type === "run.created",
            ),
            Stream.take(2),
            Stream.runCollect,
          );
          assert.deepEqual(
            Array.from(commits, (stored) => stored.commandId),
            [input.commandId, input.commandId],
          );
          const replay = yield* world.launches.launch(input);
          assert.isFalse(first.resumed);
          assert.isTrue(replay.resumed);
          assert.equal(replay.threadId, first.threadId);
          assert.isNumber(first.sequence);
          assert.equal(replay.sequence, first.sequence);
          assert.deepEqual(
            replay.projection.messages.map((message) => message.id),
            first.projection.messages.map((message) => message.id),
          );
          assert.deepEqual(
            replay.projection.runs.map((run) => run.id),
            first.projection.runs.map((run) => run.id),
          );
        }),
      ),
      Story.turnStarts(thread, "Fix the parser"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
    );
  });

  it.effect("holds the provider until a blocking setup script finishes", () => {
    const entry = ThreadEntry.make({
      projects: [project],
      setup: (gates) => (input) =>
        Effect.succeed({
          status: "started",
          scriptId: "prepare",
          scriptName: "Prepare",
          scriptCommand: "node setup.cjs",
          terminalId: "prepare-terminal",
          cwd: input.worktreePath,
          async: false,
          completion: gates
            .reach("setup")
            .pipe(Effect.andThen(gates.wait("setup")), Effect.as({ exitCode: 0, durationMs: 1 })),
        }),
    });
    const thread = Thread.ref("launch-blocking-setup");
    return story(
      entry.step("launch into a new worktree", (world) =>
        world.launches.launch(
          launchInput({
            command: "launch-blocking",
            thread,
            message: "Use the setup",
            workspace: worktree,
          }),
        ),
      ),
      entry.reached("setup"),
      Story.runs(thread, ["preparing"]),
      entry.open("setup"),
      entry.awaitEvent(thread, "preparation releases the run", ThreadEntry.preparationEnded),
      Story.turnStarts(thread, "Use the setup"),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("starts the provider before an async setup script finishes", () => {
    const entry = ThreadEntry.make({
      projects: [project],
      setup: (gates) => (input) =>
        Effect.succeed({
          status: "started",
          scriptId: "install",
          scriptName: "Install",
          scriptCommand: "vp install",
          terminalId: "install-terminal",
          cwd: input.worktreePath,
          async: true,
          completion: gates.wait("setup").pipe(Effect.as({ exitCode: 0, durationMs: 1 })),
        }),
    });
    const thread = Thread.ref("launch-async-setup");
    return story(
      entry.step("launch into a new worktree", (world) =>
        world.launches.launch(
          launchInput({
            command: "launch-async",
            thread,
            message: "Start now",
            workspace: worktree,
          }),
        ),
      ),
      entry.awaitEvent(thread, "preparation releases the run", ThreadEntry.preparationEnded),
      Story.turnStarts(thread, "Start now"),
      entry.step("the setup script still runs", (world) =>
        world.tracker
          .get(thread)
          .pipe(Effect.map((setup) => assert.equal(setup?.phase, "running"))),
      ),
      entry.open("setup"),
      entry.step("the setup script finishes on its own", (world) =>
        world.tracker.stream(thread).pipe(
          Stream.filter((setup) => setup?.phase === "done"),
          Stream.runHead,
        ),
      ),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("starts the agent only after its generated branch name lands", () => {
    const entry = ThreadEntry.make({
      projects: [project],
      generateBranchName: (gates) => () =>
        gates
          .reach("naming")
          .pipe(Effect.andThen(gates.wait("naming")), Effect.as({ branch: "fix-parser" })),
    });
    const thread = Thread.ref("launch-branch-name");
    return story(
      entry.step("launch into a new worktree", (world) =>
        world.launches.launch(
          launchInput({
            command: "launch-name",
            thread,
            message: "Fix the parser",
            workspace: worktree,
          }),
        ),
      ),
      entry.reached("naming"),
      Story.runs(thread, ["preparing"]),
      entry.open("naming"),
      entry.awaitEvent(thread, "preparation releases the run", ThreadEntry.preparationEnded),
      entry.step("the branch was renamed first", (world) =>
        world.threads.getThreadProjection(thread).pipe(
          Effect.map((projection) => {
            assert.equal(projection.thread.branch, "fix-parser");
            assert.deepEqual(world.recorded("renameBranch"), ["fix-parser"]);
          }),
        ),
      ),
      Story.turnStarts(thread, "Fix the parser"),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("starts the agent on the temporary branch when naming times out", () => {
    const entry = ThreadEntry.make({
      projects: [project],
      generateBranchName: (gates) => () => gates.reach("naming").pipe(Effect.andThen(Effect.never)),
    });
    const thread = Thread.ref("launch-branch-timeout");
    return story(
      entry.step("launch into a new worktree", (world) =>
        world.launches.launch(
          launchInput({ command: "launch-timeout", thread, message: "Start", workspace: worktree }),
        ),
      ),
      entry.reached("naming"),
      Story.advance("20 seconds"),
      entry.awaitEvent(thread, "preparation releases the run", ThreadEntry.preparationEnded),
      entry.step("the branch keeps its temporary name", (world) =>
        world.threads.getThreadProjection(thread).pipe(
          Effect.map((projection) => {
            assert.deepEqual(world.recorded("renameBranch"), []);
            assert.deepEqual(world.recorded("createWorktree"), [projection.thread.branch ?? ""]);
            const notice = projection.turnItems.find((item) => item.type === "system_notice");
            assert.include(
              notice?.type === "system_notice" ? notice.message : "",
              `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Timed out after 20 seconds.`,
            );
          }),
        ),
      ),
      Story.turnStarts(thread, "Start"),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("generates the title after the first message, unless the user renamed it", () => {
    const entry = ThreadEntry.make({ projects: [project] });
    const generated = Thread.ref("launch-title");
    const renamed = Thread.ref("launch-title-renamed");
    const titled = (name: string, thread: ThreadId) => ({
      ...launchInput({ command: name, thread, message: "Generate my title" }),
      title: "Generate my title",
      generateTitle: true,
    });
    const generate = (world: ThreadEntry.EntryWorld, thread: ThreadId, name: string) =>
      world.titles.execute({
        threadId: thread,
        requestId: CommandId.make(name),
        kind: { type: "initial", messageId: MessageId.make(`${name}:message`) },
      });
    return story(
      entry.step("launch with a provisional title", (world) =>
        world.launches.launch(titled("launch-title", generated)).pipe(
          Effect.map(({ projection }) => {
            assert.equal(projection.thread.title, "Generate my title");
            assert.equal(projection.thread.titleRegeneration?.requestId, "launch-title");
          }),
        ),
      ),
      Story.turnStarts(generated, "Generate my title"),
      entry.step("generation replaces the provisional title", (world) =>
        generate(world, generated, "launch-title").pipe(
          Effect.andThen(world.threads.getThreadProjection(generated)),
          Effect.map((projection) => assert.equal(projection.thread.title, "Generated title")),
        ),
      ),
      // The provider's own thread takes the title too.
      Story.call(Provider.applyThreadTitle, { threadId: generated, title: "Generated title" }),
      Story.succeed(Provider.applyThreadTitle),
      Story.emit(Provider.turnCompleted(generated)),

      entry.step("launch another, then rename it before generation finishes", (world) =>
        world.launches.launch(titled("launch-title-renamed", renamed)).pipe(
          Effect.andThen(
            world.threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("launch-title-renamed:rename"),
              threadId: renamed,
              title: "Keep my title",
            }),
          ),
        ),
      ),
      Story.call(Provider.applyThreadTitle, { threadId: renamed, title: "Keep my title" }),
      Story.succeed(Provider.applyThreadTitle),
      Story.turnStarts(renamed, "Generate my title"),
      entry.step("late generation keeps the user's title", (world) =>
        generate(world, renamed, "launch-title-renamed").pipe(
          Effect.andThen(world.threads.getThreadProjection(renamed)),
          Effect.map((projection) => assert.equal(projection.thread.title, "Keep my title")),
        ),
      ),
      Story.emit(Provider.turnCompleted(renamed)),
    );
  });

  it.effect("lists only top-level threads, not delegated tasks or workflow steps", () => {
    const entry = ThreadEntry.make({ projects: [project] });
    return story(
      entry.step("launch a thread, a delegated task, and a workflow step", (world) =>
        Effect.gen(function* () {
          const top = yield* world.launches.launch(
            launchInput({ command: "list-top", thread: Thread.ref("list-top") }),
          );
          const delegated = yield* world.launches.launch({
            ...launchInput({ command: "list-delegated", thread: Thread.ref("list-delegated") }),
            createdBy: "agent",
            creationSource: "mcp",
            linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop" },
            delegatedFrom: {
              environmentId: EnvironmentId.make("environment:linked"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote parent",
            },
          });
          const step = yield* world.launches.launch({
            ...launchInput({ command: "list-step", thread: Thread.ref("list-step") }),
            createdBy: "system",
            creationSource: "server",
            workflowRun: {
              environmentId: EnvironmentId.make("environment:local"),
              runId: "run:1",
              workflow: "review",
              step: "agent",
            },
          });
          const listed = yield* world.threads.listProjectThreads({
            projectId,
            includeSubagents: false,
          });
          assert.deepEqual(
            listed.map((thread) => thread.id),
            [top.threadId],
          );
          const all = yield* world.threads.listProjectThreads({
            projectId,
            includeSubagents: true,
          });
          assert.includeMembers(
            all.map((thread) => thread.id),
            [delegated.threadId, step.threadId],
          );
        }),
      ),
    );
  });
});

describe("Spec: Automation in a bound thread", () => {
  const projectId = ProjectId.make("project:thread-automation");
  const story = Story.make({
    name: "thread-automation",
    providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
  });
  const entry = ThreadEntry.make({
    projects: [{ id: projectId, workspaceRoot: "/repo" }],
    settings: {
      providerInstances: {
        [ProviderInstanceId.make("claude")]: { driver: "claudeAgent", enabled: true },
      },
    },
  });
  const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-model" };

  it.effect("runs on the provider the thread uses now and keeps its attribution", () => {
    const thread = Thread.ref("automation-bound");
    const scheduledTaskId = ScheduledTaskId.make("scheduled-task:audit");
    const sender = Thread.ref("automation-sender");
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.setModel(thread, claude)),
      entry.step("the automation fires into the thread", (world) =>
        world.threads.sendToThread({
          projectId,
          threadId: thread,
          commandId: CommandId.make("automation-bound:fire"),
          messageId: MessageId.make("automation-bound:fire"),
          scheduledTaskId,
          senderThreadId: sender,
          text: "Audit performance and crashes.",
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        }),
      ),
      Story.turnStarts(thread, /Audit performance and crashes\./, {
        provider: story.providers.claude,
        model: "claude-model",
      }),
      Story.projection(thread, (projection) => {
        const message = projection.messages.find(
          (item) => item.scheduledTaskId === scheduledTaskId,
        );
        assert.equal(message?.senderThreadId, sender);
        assert.equal(message?.createdBy, "agent");
        assert.equal(message?.text, "Audit performance and crashes.");
        assert.deepEqual(projection.runs[0]?.modelSelection, claude);
      }),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });
});
