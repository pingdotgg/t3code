import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  GitCommandError,
  MessageId,
  type OrchestrationV2ForceStopThreadResult,
  ProjectId,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

import { Provider, Story, Thread } from "../Story.ts";
import * as ThreadEntry from "../ThreadEntryFixture.ts";

const fetchFailure = () =>
  new GitCommandError({
    operation: "GitVcsDriver.fetchRemote",
    command: "git",
    cwd: "/repo",
    detail: "Git could not reach the remote.",
    exitCode: 128,
  });

const settledAt = (world: ThreadEntry.EntryWorld, threadId: ThreadId) =>
  world.threads.getThreadProjection(threadId).pipe(Effect.map(({ thread }) => thread.settledAt));

describe("Regressions: Thread management", () => {
  const projectId = ProjectId.make("project:thread-management");
  const story = Story.make({ name: "thread-management" });
  const project = { id: projectId, workspaceRoot: "/repo" };

  it.effect(
    "[PR #17879] refuses a new continuation on a project-disabled provider but replays an accepted one",
    () => {
      const entry = ThreadEntry.make({ projects: [project] });
      const thread = Thread.ref("disabled-continuation");
      const continuation = (command: string) => ({
        type: "message.dispatch" as const,
        commandId: CommandId.make(command),
        threadId: thread,
        messageId: MessageId.make(command),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" as const },
        createdBy: "agent" as const,
        creationSource: "server" as const,
      });
      return story(
        Story.when(Thread.create(thread)),
        entry.step("a continuation is accepted while the provider is enabled", (world) =>
          world.threads.dispatch(continuation("disabled:accepted")),
        ),
        Story.turnStarts(thread, "Background task completed."),
        entry.step("the project disables the provider", (world) =>
          world.settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [ThreadEntry.defaultModel.instanceId]: { enabled: false } },
              },
            },
          }),
        ),
        entry.step("the accepted command replays without new work", (world) =>
          world.threads.dispatch(continuation("disabled:accepted")),
        ),
        entry.step("a new continuation is refused", (world) =>
          world.threads.dispatch(continuation("disabled:new")).pipe(
            ThreadEntry.failureOf,
            Effect.map((error) => {
              assert.equal(error._tag, "ThreadManagementProviderInstanceDisabledError");
            }),
          ),
        ),
        Story.runs(thread, ["running"]),
        Story.projection(thread, (projection) => assert.equal(projection.messages.length, 1)),
        Story.emit(Provider.turnCompleted(thread)),
      );
    },
  );

  it.effect(
    "[#36225] steers a live turn in a lost worktree but fails sends that would start a new turn there",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreePath = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "story-worktree-gone-",
        });
        const entry = ThreadEntry.make({ projects: [project], unrestorableWorktrees: true });
        const thread = Thread.ref("worktree-gone");
        const sendToThread = (
          world: ThreadEntry.EntryWorld,
          name: string,
          extra: { readonly freshContext?: boolean; readonly outputSchema?: { type: "object" } },
        ) =>
          world.threads.sendToThread({
            projectId,
            threadId: thread,
            commandId: CommandId.make(`worktree-gone:${name}`),
            messageId: MessageId.make(`worktree-gone:${name}`),
            text: name,
            attachments: [],
            mode: "auto",
            ...extra,
            createdBy: "agent",
            creationSource: "mcp",
          });
        const refused = (name: string, extra: Parameters<typeof sendToThread>[2] = {}) =>
          entry.step(`${name} is refused`, (world) =>
            sendToThread(world, name, extra).pipe(
              ThreadEntry.failureOf,
              Effect.map((error) =>
                assert.equal(error._tag, "ThreadManagementWorktreeRestoreError"),
              ),
            ),
          );
        yield* story(
          entry.step("a thread in a worktree", (world) =>
            world.threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("worktree-gone:create"),
              threadId: thread,
              projectId,
              title: "Gone",
              modelSelection: ThreadEntry.defaultModel,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "t3/gone",
              worktreePath,
              createdBy: "user",
              creationSource: "web",
            }),
          ),
          Story.when(Thread.send(thread, "already running")),
          Story.turnStarts(thread, "already running"),
          entry.step("the worktree disappears while the turn runs", () =>
            fileSystem.remove(worktreePath, { recursive: true }),
          ),
          entry.step("a steer still reaches the live turn", (world) =>
            sendToThread(world, "also check the tests", {}),
          ),
          Story.call(Provider.steerTurn, { threadId: thread }),
          Story.succeed(Provider.steerTurn),
          refused("a fresh-context send", { freshContext: true }),
          refused("a send asking for a result", { outputSchema: { type: "object" } }),
          Story.runs(thread, ["running"]),
          Story.emit(Provider.turnCompleted(thread)),
          refused("a send that starts a turn"),
          Story.runs(thread, ["completed"]),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("settleAfterRun", () => {
    const entry = ThreadEntry.make({ projects: [project] });
    const settle = (handle: ThreadEntry.Background<void>, threadId: ThreadId) =>
      entry.start(handle, "settle once the run ends", (world) =>
        ThreadEntry.runOf(world, threadId, 0).pipe(
          Effect.flatMap((run) =>
            world.threads.settleAfterRun({ projectId, threadId, runId: run.id }),
          ),
        ),
      );
    const settled = (threadId: ThreadId, expected: boolean) =>
      entry.step(expected ? "the thread settled" : "the thread stays open", (world) =>
        settledAt(world, threadId).pipe(Effect.map((at) => assert.equal(at !== null, expected))),
      );

    it.effect("[PR #31815] settles a completed run", () => {
      const thread = Thread.ref("settle-completed");
      const settling = ThreadEntry.background<void>();
      return story(
        Story.runningTurn(thread, "finish up"),
        settle(settling, thread),
        Story.emit(Provider.turnCompleted(thread)),
        entry.join(settling, "settlement finishes", () => undefined),
        settled(thread, true),
        // A settled thread's provider thread is unloaded.
        Story.call(Provider.unloadThread, { threadId: thread }),
        Story.succeed(Provider.unloadThread),
      );
    });

    it.effect("[PR #31815] leaves a failed run's thread open", () => {
      const thread = Thread.ref("settle-failed");
      const settling = ThreadEntry.background<void>();
      return story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "will fail")),
        settle(settling, thread),
        Story.call(Provider.startTurn, { threadId: thread }),
        Story.fail(Provider.startTurn, Provider.startError("provider crashed")),
        entry.join(settling, "settlement gives up", () => undefined),
        Story.runs(thread, ["failed"]),
        settled(thread, false),
      );
    });

    it.effect("[PR #31815] waits through a started delegated wake before settling", () => {
      const parent = Thread.ref("settle-wake");
      const child = Thread.ref("settle-wake-child");
      const settling = ThreadEntry.background<void>();
      return story(
        Story.runningTurn(parent, "delegate then settle"),
        Story.when(Thread.delegate(parent, "side job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /side job/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "SIDE_JOB_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /SIDE_JOB_DONE/),
        // The agent asked to settle after its first run; the wake it started holds that open.
        settle(settling, parent),
        settled(parent, false),
        Story.emit(Provider.turnCompleted(parent)),
        entry.join(settling, "settlement finishes after the wake", () => undefined),
        settled(parent, true),
        Story.call(Provider.unloadThread, { threadId: parent }),
        Story.succeed(Provider.unloadThread),
      );
    });

    it.effect("[PR #31815] leaves the thread open when the user sends a new message", () => {
      const thread = Thread.ref("settle-user");
      const settling = ThreadEntry.background<void>();
      return story(
        Story.runningTurn(thread, "first"),
        Story.when(Thread.queue(thread, "a person's follow-up")),
        settle(settling, thread),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "a person's follow-up"),
        Story.emit(Provider.turnCompleted(thread)),
        entry.join(settling, "settlement gives up", () => undefined),
        settled(thread, false),
      );
    });

    it.effect(
      "[#42072] leaves the thread open after a steer delivered once settling was requested",
      () => {
        const thread = Thread.ref("settle-steer");
        const settling = ThreadEntry.background<void>();
        return story(
          Story.runningTurn(thread, "first"),
          settle(settling, thread),
          Story.when(Thread.steer(thread, "one more thing")),
          Story.call(Provider.steerTurn, { threadId: thread }),
          Story.succeed(Provider.steerTurn),
          Story.emit(Provider.turnCompleted(thread)),
          entry.join(settling, "settlement gives up", () => undefined),
          settled(thread, false),
        );
      },
    );
  });

  describe("Force stop", () => {
    const entry = ThreadEntry.make({ projects: [project] });

    it.effect(
      "[PR #27252] ends the targeted turn but keeps a process another working thread shares",
      () => {
        const stopped = Thread.ref("force-stop-target");
        const sibling = Thread.ref("force-stop-sibling");
        const result = ThreadEntry.background<OrchestrationV2ForceStopThreadResult>();
        return story(
          Story.runningTurn(stopped, "stuck work"),
          Story.runningTurn(sibling, "other work"),
          entry.start(result, "Force stop the stuck thread", (world) =>
            ThreadEntry.runOf(world, stopped, 0).pipe(
              Effect.flatMap((run) =>
                world.threads.forceStopThread({ threadId: stopped, runId: run.id }),
              ),
            ),
          ),
          entry.join(result, "the shared process is kept", (outcome) => {
            assert.equal(outcome.outcome, "shared");
            assert.deepEqual(outcome.sharedWithThreadIds, [sibling]);
          }),
          Story.runs(stopped, ["interrupted"]),
          Story.runs(sibling, ["running"]),
          // Only the stopped thread leaves the shared process.
          Story.call(Provider.unloadThread, { threadId: stopped }),
          Story.succeed(Provider.unloadThread),
          Story.emit(Provider.turnCompleted(sibling)),
        );
      },
    );

    it.effect("[PR #27252] refuses a stale request once a newer run has started", () => {
      const thread = Thread.ref("force-stop-stale");
      return story(
        Story.runningTurn(thread, "first"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "second")),
        Story.turnStarts(thread, "second"),
        entry.step("Force stop of the first run is refused", (world) =>
          ThreadEntry.runOf(world, thread, 0).pipe(
            Effect.flatMap((run) =>
              world.threads
                .forceStopThread({ threadId: thread, runId: run.id })
                .pipe(ThreadEntry.failureOf),
            ),
            Effect.map((error) => assert.equal(error.reason, "superseded")),
          ),
        ),
        Story.runs(thread, ["completed", "running"]),
        Story.emit(Provider.turnCompleted(thread)),
      );
    });
  });
});

describe("Regressions: Thread launch", () => {
  const projectId = ProjectId.make("project:thread-launch-regressions");
  const story = Story.make({ name: "thread-launch-regressions" });
  const project = { id: projectId, workspaceRoot: "/repo" };
  const launchInput = (spec: Omit<ThreadEntry.LaunchSpec, "projectId">) =>
    ThreadEntry.launchInput({ ...spec, projectId });
  const fromOrigin = { type: "worktree", baseRef: "main", startFromOrigin: true } as const;

  it.effect(
    "[PR #16654] creates one thread, run, and preparation for concurrent first launches",
    () => {
      const entry = ThreadEntry.make({
        projects: [project],
        setup: (gates) => () =>
          gates
            .reach("setup")
            .pipe(Effect.andThen(gates.wait("setup")), Effect.as({ status: "no-script" as const })),
      });
      const thread = Thread.ref("launch-race");
      const input = launchInput({
        command: "launch-race",
        thread,
        message: "Race me",
        workspace: { type: "worktree", baseRef: "main" },
      });
      return story(
        entry.step("two launches with one command race", (world) =>
          Effect.all([world.launches.launch(input), world.launches.launch(input)], {
            concurrency: "unbounded",
          }).pipe(
            Effect.exit,
            Effect.flatMap((first) =>
              // A loser of the create race can retry and replays the winner.
              world.launches.launch(input).pipe(
                Effect.map((retry) => {
                  assert.equal(retry.threadId, thread);
                  if (Exit.isSuccess(first)) {
                    assert.deepEqual(
                      first.value.map((result) => result.threadId),
                      [thread, thread],
                    );
                  }
                }),
              ),
            ),
            Effect.andThen(
              world.threads.listProjectThreads({ projectId, includeSubagents: false }),
            ),
            Effect.map((listed) =>
              assert.deepEqual(
                listed.map((entry) => entry.id),
                [thread],
              ),
            ),
          ),
        ),
        entry.reached("setup"),
        Story.projection(thread, (projection) => {
          assert.equal(projection.messages.length, 1);
          assert.equal(projection.runs.length, 1);
        }),
        entry.open("setup"),
        entry.awaitEvent(thread, "preparation releases the run", ThreadEntry.preparationEnded),
        entry.step("setup ran once", (world) =>
          Effect.sync(() => assert.equal(world.recorded("setup").length, 1)),
        ),
        Story.turnStarts(thread, "Race me"),
        Story.emit(Provider.turnCompleted(thread)),
      );
    },
  );

  it.effect.each(["fails", "is stopped"] as const)(
    "[PR #45897] holds follow-ups and wakes when setup %s until retry releases the same run",
    (ending) => {
      let fetches = 0;
      const entry = ThreadEntry.make({
        projects: [project],
        git: (gates) => ({
          fetchWorktreeBaseCommit: () =>
            fetches++ > 0
              ? Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })
              : ending === "fails"
                ? Effect.fail(fetchFailure())
                : gates.reach("fetch").pipe(Effect.andThen(Effect.never)),
        }),
      });
      const thread = Thread.ref(`launch-held-${ending.replace(" ", "-")}`);
      const sendToThread = (name: string, mode: "queue" | "auto") =>
        entry.step(`send ${name}`, (world) =>
          world.threads
            .sendToThread({
              projectId,
              threadId: thread,
              commandId: CommandId.make(`${thread}:${name}`),
              messageId: MessageId.make(`${thread}:${name}`),
              text: name,
              attachments: [],
              mode,
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.map((sent) => assert.equal(sent.delivery, "queued"))),
        );
      return story(
        entry.step("launch from origin", (world) =>
          world.launches.launch(
            launchInput({
              command: `${thread}:launch`,
              thread,
              message: "First",
              workspace: fromOrigin,
            }),
          ),
        ),
        ending === "fails"
          ? entry.awaitEvent(thread, "preparation fails", ThreadEntry.preparationEnded)
          : [entry.reached("fetch"), Story.when(Thread.stop(thread))],
        sendToThread("queued follow-up", "queue"),
        sendToThread("fresh send", "auto"),
        entry.step("a background wake arrives", (world) =>
          world.threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${thread}:wake`),
            threadId: thread,
            messageId: MessageId.make(`${thread}:wake`),
            text: "Background task completed.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "provider",
          }),
        ),
        Story.runs(thread, [
          ending === "fails" ? "failed" : "interrupted",
          "queued:held",
          "queued:held",
          "queued:held",
        ]),
        Story.projection(thread, (projection) => assert.isNull(projection.thread.worktreePath)),

        entry.step("retry the preparation", (world) =>
          ThreadEntry.runOf(world, thread, 0).pipe(
            Effect.flatMap((run) =>
              world.launches.retryPreparation({
                commandId: CommandId.make(`${thread}:retry`),
                threadId: thread,
                runId: run.id,
              }),
            ),
          ),
        ),
        entry.awaitEvent(
          thread,
          "the retry releases the first run",
          (stored) =>
            stored.commandId === `${thread}:retry:release` && stored.event.type === "run.updated",
        ),
        Story.turnStarts(thread, "First"),
        Story.projection(thread, (projection) => {
          assert.isNotNull(projection.thread.worktreePath);
          assert.equal(projection.runs[0]?.status, "running");
          assert.isFalse(projection.runs.some((run) => run.queueHeld === true));
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "queued follow-up"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "fresh send"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, /Background task completed/),
        Story.emit(Provider.turnCompleted(thread)),
      );
    },
  );

  it.effect(
    "[PR #41994] keeps a launch's link and requesting thread authority through retry and reuse",
    () => {
      let fetches = 0;
      const entry = ThreadEntry.make({
        projects: [project],
        git: () => ({
          fetchWorktreeBaseCommit: () =>
            fetches++ === 0
              ? Effect.fail(fetchFailure())
              : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
        }),
      });
      const limited = Thread.ref("authority-limited-link");
      const reused = Thread.ref("authority-reused");
      const asker = Thread.ref("authority-asker");
      const asked = Thread.ref("authority-asked");
      const setupStage = (world: ThreadEntry.EntryWorld, threadId: ThreadId) =>
        world.tracker
          .get(threadId)
          .pipe(
            Effect.map(
              (setup) => setup?.stages.find((stage) => stage.id === "setup-script")?.status,
            ),
          );
      const linkOrigin = {
        sessionId: "mcp-session:linked",
        label: "Linked laptop",
        access: "auto-accept-edits" as const,
      };
      return story(
        // A link below full access launches; the first preparation fails, then is retried.
        entry.step("a limited link launches", (world) =>
          world.launches.launch({
            ...launchInput({
              command: "authority-limited",
              thread: limited,
              message: "Start",
              workspace: fromOrigin,
            }),
            createdBy: "agent",
            creationSource: "mcp",
            linkOrigin,
          }),
        ),
        entry.awaitEvent(limited, "preparation fails", ThreadEntry.preparationEnded),
        entry.step("retry the preparation", (world) =>
          ThreadEntry.runOf(world, limited, 0).pipe(
            Effect.flatMap((run) =>
              world.launches.retryPreparation({
                commandId: CommandId.make("authority-limited:retry"),
                threadId: limited,
                runId: run.id,
              }),
            ),
          ),
        ),
        entry.awaitEvent(
          limited,
          "the retry releases the run",
          (stored) => stored.commandId === "authority-limited:retry:release",
        ),
        entry.step("the retry reads the link from the thread and skips setup", (world) =>
          setupStage(world, limited).pipe(
            Effect.map((status) => {
              assert.equal(status, "skipped");
              assert.deepEqual(world.recorded("setup"), []);
            }),
          ),
        ),
        Story.turnStarts(limited, /Start/),
        Story.emit(Provider.turnCompleted(limited)),

        // A first message into an empty thread the link started names no link; the thread's decides.
        entry.step("the link's empty thread is reused", (world) =>
          world.threads
            .dispatch({
              type: "thread.create",
              commandId: CommandId.make("authority-reused:create"),
              threadId: reused,
              projectId,
              title: "Linked",
              modelSelection: ThreadEntry.defaultModel,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin,
            })
            .pipe(
              Effect.andThen(
                world.launches.launch({
                  ...launchInput({
                    command: "authority-reused",
                    thread: reused,
                    message: "Start",
                    workspace: { type: "worktree", baseRef: "main" },
                  }),
                  reuseExistingThread: true,
                }),
              ),
            ),
        ),
        entry.awaitEvent(reused, "preparation releases the run", ThreadEntry.preparationEnded),
        entry.step("reuse keeps setup skipped", (world) =>
          setupStage(world, reused).pipe(
            Effect.map((status) => {
              assert.equal(status, "skipped");
              assert.deepEqual(world.recorded("setup"), []);
            }),
          ),
        ),
        Story.turnStarts(reused, /Start/),
        Story.emit(Provider.turnCompleted(reused)),

        // An agent's launch is as trusted as the thread that asked, whatever modes it requests.
        Story.when(Thread.create(asker, { runtimeMode: "auto" })),
        entry.step("a thread below full access asks for a full-access launch", (world) => {
          const input = launchInput({
            command: "authority-asked",
            thread: asked,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          return world.launches.launch({
            ...input,
            initialMessage: {
              text: "Start",
              attachments: [],
              messageId: MessageId.make("authority-asked:message"),
              senderThreadId: asker,
            },
            createdBy: "agent",
            creationSource: "mcp",
          });
        }),
        entry.awaitEvent(asked, "preparation releases the run", ThreadEntry.preparationEnded),
        entry.step("the asking thread's access decides", (world) =>
          setupStage(world, asked).pipe(
            Effect.map((status) => {
              assert.equal(status, "skipped");
              assert.deepEqual(world.recorded("setup"), []);
            }),
          ),
        ),
        Story.turnStarts(asked, /Start/),
        Story.emit(Provider.turnCompleted(asked)),
      );
    },
  );

  it.effect(
    "[#36681] a rejected first message leaves neither a title change nor a new thread",
    () => {
      const entry = ThreadEntry.make({ projects: [project] });
      const existing = Thread.ref("rejected-reuse");
      const fresh = Thread.ref("rejected-new");
      const missingModel = {
        instanceId: ProviderInstanceId.make("missing-provider"),
        model: "missing-model",
      };
      return story(
        Story.when(Thread.create(existing, { title: "Original title" })),
        entry.step("a reused thread rejects the launch's message", (world) =>
          world.launches
            .launch({
              ...launchInput({
                command: "rejected-reuse",
                thread: existing,
                message: "Provisional",
              }),
              reuseExistingThread: true,
              title: "Provisional",
              generateTitle: true,
              modelSelection: missingModel,
            })
            .pipe(
              Effect.exit,
              Effect.map((exit) => assert.isTrue(Exit.isFailure(exit))),
            ),
        ),
        Story.projection(existing, (projection) => {
          assert.equal(projection.thread.title, "Original title");
          assert.isUndefined(projection.thread.titleRegeneration);
          assert.isEmpty(projection.messages);
        }),
        entry.step("a new thread whose message is rejected is not left behind", (world) =>
          world.launches
            .launch({
              ...launchInput({ command: "rejected-new", thread: fresh, message: "Start" }),
              modelSelection: missingModel,
            })
            .pipe(
              ThreadEntry.failureOf,
              Effect.andThen(world.threads.getThreadShell(fresh)),
              Effect.map((shell) => assert.isNull(shell)),
            ),
        ),
      );
    },
  );
});
