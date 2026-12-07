import {
  type AuthMcpClientAccess,
  CommandId,
  EnvironmentId,
  linkOriginIsFenced,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import type { CapturedTurn } from "../../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import {
  box,
  createThread,
  type Environment,
  git,
  idle,
  laptop,
  layerTestHost,
  link,
  makeEnvironment,
  makeRepos,
  modelSelection,
  projectAt,
  seedThread,
  threadId,
  until,
} from "./ThreadHandoff.testkit.ts";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        pauseFirstPack: Deferred.succeed(packaging, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        ),
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([0, 2])(
  "a thread moves with its conversation and work after %i lost import replies",
  (lost) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: boxTurns });
        const dropped = yield* Ref.make(lost);
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: laptopTurns,
          lostImportReplies: dropped,
        });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        expect(yield* a.handoff.options(threadId)).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          true,
        );
        const [firstTurn] = yield* Ref.get(boxTurns);
        expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move offers every checkout there that has the thread's repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const secondRepo = path.join(root, "box-second");
      yield* git(root, ["clone", "--quiet", boxRepo, secondRepo]);
      yield* git(secondRepo, [
        "remote",
        "set-url",
        "origin",
        "https://github.com/acme/handoff-app.git",
      ]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, {
        root,
        repo: boxRepo,
        captured: turns,
        projects: [projectAt("project:box", boxRepo), projectAt("project:box-second", secondRepo)],
      });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);

      expect(yield* a.handoff.options(threadId)).toMatchObject([
        {
          environmentId: box.environmentId,
          projectId: null,
          projectSelectionRequired: true,
          projectChoices: [
            { id: "project:box", workspaceRoot: boxRepo },
            { id: "project:box-second", workspaceRoot: secondRepo },
          ],
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      // The link onward is broader than the one this thread came in over.
      yield* link(a, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The laptop's thread commits on fix/login, and the box has its own commit on that branch. */
const divergeFixLogin = (laptopRepo: string, boxRepo: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 2;\n",
    );
    yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
    yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
    yield* git(boxRepo, ["add", "."]);
    yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
    yield* git(boxRepo, ["checkout", "--quiet", "main"]);
  });

/** Points the box's worktrees at a file, so no checkout can be created there. */
const blockCheckouts = (b: Environment, root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkoutParent = path.join(root, "blocked-checkout");
    yield* fileSystem.writeFileString(checkoutParent, "not a directory");
    yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });
  });

it.live("a move onto a box whose branch moved on continues on a fresh branch there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* divergeFixLogin(laptopRepo, boxRepo);
      const laptopTip = yield* git(laptopRepo, ["rev-parse", "HEAD"]);
      const boxFix = yield* git(boxRepo, ["rev-parse", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const there = (yield* b.orchestrator.getThreadProjection(moved.threadId)).thread;
      expect(there.branch).toMatch(/^fix\/login-.{8}$/);
      expect(yield* git(there.worktreePath ?? "", ["rev-parse", "HEAD"])).toBe(laptopTip);
      // The box's own branch keeps its commit.
      expect(yield* git(boxRepo, ["rev-parse", "fix/login"])).toBe(boxFix);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move refused because the worktree is unavailable releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* blockCheckouts(b, root);

      const failed = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failed.message).toContain("A checkout already sits where this one would go.");
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toMatchObject({ state: "failed" });
      // A move that will not happen keeps nothing for a return.
      expect(yield* git(laptopRepo, ["for-each-ref", "refs/t3code/"])).toBe("");
      // Released: the thread takes turns here again.
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-failure"),
        threadId,
        messageId: MessageId.make("message:after-failure"),
        text: "Keep going here then.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      // Nothing was created on the box.
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** What a server finds on restart after dying between sending an import and hearing back. */
const seedRestartedDeparture = (a: Environment) =>
  a.threads.dispatch({
    type: "thread.handoff.update",
    commandId: CommandId.make("command:restarted-departure-departure"),
    threadId,
    expected: null,
    handoff: {
      state: "departing",
      handoffId: "restarted-departure",
      environmentId: box.environmentId,
      label: "Box",
      projectId: ProjectId.make("project:box"),
      confirmingImport: true,
    },
  });

const flakyThreadsOn = (environment: Environment) =>
  environment.orchestrator
    .getShellSnapshot()
    .pipe(
      Effect.map((snapshot) =>
        snapshot.threads.filter((shell) => shell.title.includes("Flaky")).map((shell) => shell.id),
      ),
    );

it.live("a departure restarted mid-import and then refused releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* blockCheckouts(b, root);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      const refused = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(refused).toMatchObject({ state: "failed", handoffId: "restarted-departure" });
      expect(yield* git(laptopRepo, ["for-each-ref", "refs/t3code/"])).toBe("");
      // Forgotten: the next sweep has nothing to retry, and the thread takes turns again.
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toEqual(refused);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-restarted-refusal"),
        threadId,
        messageId: MessageId.make("message:after-restarted-refusal"),
        text: "Keep going here then.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(yield* flakyThreadsOn(b)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const sendAfterRestart = (a: Environment) =>
  a.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:send:while-departing"),
    threadId,
    messageId: MessageId.make("message:while-departing"),
    text: "Are you still there?",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

it.live("a departure restarted mid-import and refused by the link stays departing and fenced", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "read-only");
      const outsideGit = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.makeTempDirectoryScoped()),
      );
      yield* seedThread(a, outsideGit);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      expect(yield* sendAfterRestart(a).pipe(Effect.flip)).toBeDefined();
      expect(yield* flakyThreadsOn(b)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure restarted mid-import and refused as already imported stays departing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      const outsideGit = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.makeTempDirectoryScoped()),
      );
      yield* seedThread(a, outsideGit);
      yield* seedRestartedDeparture(a);
      yield* a.handoff.settle(threadId);
      const departed = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(departed).toMatchObject({ state: "departed", handoffId: "restarted-departure" });
      const landed = yield* flakyThreadsOn(b);
      expect(landed).toHaveLength(1);

      // The same move comes again over a new link: the box holds it from the first one.
      yield* a.links.unlink(box.environmentId);
      yield* link(a, b, "full-access");
      yield* a.threads.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:restarted-departure-again"),
        threadId,
        expected: "departed",
        handoff: {
          state: "departing",
          handoffId: "restarted-departure",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      expect(yield* flakyThreadsOn(b)).toEqual(landed);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure restarted mid-import stays departing while the answer is unknown", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const silent = yield* Ref.make(2);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        lostImportReplies: silent,
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      // The sweep that follows asks again, and the answer that arrives settles the move.
      yield* a.handoff.settle(threadId);
      const after = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(after).toMatchObject({ state: "departed", handoffId: "restarted-departure" });
      expect(yield* flakyThreadsOn(b)).toEqual([after?.state === "departed" ? after.threadId : ""]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: turns,
          holdTurn: hold,
        });
        yield* link(a, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect(yield* a.handoff.options(threadId)).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const askToMove = a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          {
            environmentId: EnvironmentId.make("unlinked-suggestion"),
            continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
          },
        );
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

const otherThreadId = ThreadId.make("thread:laptop-other");

/** A second thread of the laptop's project, in `worktreePath`, whose turn stays open. */
const startOtherThread = (laptopEnv: Environment, worktreePath: string) =>
  Effect.gen(function* () {
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-other"),
      threadId: otherThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Other work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
    });
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-other"),
      threadId: otherThreadId,
      messageId: MessageId.make("message:laptop-other:1"),
      text: "Keep going.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* until(laptopEnv.orchestrator, otherThreadId, (projection) =>
      projection.runs.some((run) => run.status === "running"),
    );
  });

/** A laptop whose turns each wait for one release, with the first turn already released. */
const makeHeldLaptop = (
  root: string,
  laptopRepo: string,
  turns: Ref.Ref<ReadonlyArray<CapturedTurn>>,
) =>
  Effect.gen(function* () {
    const releases = yield* Queue.unbounded<void>();
    const releaseTurn = Queue.offer(releases, undefined);
    const a = yield* makeEnvironment(laptop, {
      root,
      repo: laptopRepo,
      captured: turns,
      holdTurn: Queue.take(releases),
    });
    return { a, releaseTurn };
  });

it.live("a move is refused while another thread runs in the same checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* releaseTurn;
      yield* seedThread(a, laptopRepo);
      yield* startOtherThread(a, laptopRepo);

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ reason: "refused" });
      expect(refused.message).toContain("Other work");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);

      // The other thread's turn ending frees the checkout.
      yield* releaseTurn;
      yield* idle(a.orchestrator, otherThreadId);
      expect((yield* a.handoff.start({ threadId, environmentId: box.environmentId })).state).toBe(
        "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread running in another checkout does not stop a move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* releaseTurn;
      yield* seedThread(a, laptopRepo);
      const elsewhere = path.join(root, "laptop-elsewhere");
      yield* fileSystem.makeDirectory(elsewhere);
      yield* startOtherThread(a, elsewhere);

      expect((yield* a.handoff.start({ threadId, environmentId: box.environmentId })).state).toBe(
        "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["a dispatch wave run", "an open initiative"] as const)(
  "a move is refused while %s uses the checkout",
  (running) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        if (running === "a dispatch wave run") {
          yield* fileSystem.makeDirectory(path.join(laptopRepo, ".claude", "work"), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            path.join(laptopRepo, ".claude", "work", "wave-run-1.json.alive"),
            JSON.stringify({ pid: process.pid }),
          );
        } else {
          yield* fileSystem.makeDirectory(path.join(a.initiativesDir, ".live"), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            path.join(a.initiativesDir, ".live", "big-refactor.json"),
            JSON.stringify({
              orchestratorPid: process.pid,
              orchestratorCwd: laptopRepo,
              closed: false,
            }),
          );
        }

        const refused = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "refused" });
        expect(refused.message).toContain(
          running === "a dispatch wave run" ? "dispatch wave is running" : "big-refactor",
        );
        expect(
          (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move waiting for its turn is released when a wave run appears in the checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:wave-turn"),
        threadId,
        messageId: MessageId.make("message:wave-turn"),
        text: "Wrap up and move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        {},
      );
      const [card] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
        (item) => item.type === "handoff_request",
      );
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card!.id,
      });
      expect(accepted.state).toBe("pending");

      // The wave starts after the user accepted, so only the check at departure can see it.
      yield* fileSystem.makeDirectory(path.join(laptopRepo, ".claude", "work"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, ".claude", "work", "wave-run-1.json.alive"),
        JSON.stringify({ pid: process.pid }),
      );
      yield* releaseTurn;
      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "failed",
      );
      expect(after.thread.handoff).toMatchObject({ state: "failed" });
      expect(
        after.thread.handoff?.state === "failed" ? after.thread.handoff.lastError : "",
      ).toContain("dispatch wave is running");

      // Released: the thread takes turns here again.
      yield* idle(a.orchestrator, threadId);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-wave-refusal"),
        threadId,
        messageId: MessageId.make("message:after-wave-refusal"),
        text: "Keep going here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The laptop and the box, each served on its own socket and linked to the other. */
const makeRoundTrip = (laptopToBox: AuthMcpClientAccess = "full-access") =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { root, laptopRepo, boxRepo } = yield* makeRepos;
    const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: laptopTurns });
    const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: boxTurns });
    yield* link(a, b, laptopToBox);
    yield* link(b, a, "full-access");
    yield* seedThread(a, laptopRepo);
    // The thread's work on the laptop: an unpushed commit, then an uncommitted edit.
    const fileSystem = yield* FileSystem.FileSystem;
    yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 2;\n",
    );
    yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 3;\n",
    );
    const tip = (yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim();

    const moved = yield* a.handoff.start({
      threadId,
      environmentId: box.environmentId,
      projectId: ProjectId.make("project:box"),
    });
    if (moved.state !== "departed") return yield* Effect.die("not departed");
    const boxThreadId = moved.threadId;
    const there = yield* idle(b.orchestrator, boxThreadId);
    const boxCheckout = there.thread.worktreePath!;
    // Work on the box: a message and its reply, and a change to the checkout.
    yield* b.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:on-the-box"),
      threadId: boxThreadId,
      messageId: MessageId.make("message:on-the-box"),
      text: "BOX_FOLLOWUP: also fix the logout test.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* until(
      b.orchestrator,
      boxThreadId,
      (projection) =>
        projection.runs.length === 2 && projection.runs.every((run) => run.status === "completed"),
    );
    yield* fileSystem.writeFileString(
      path.join(boxCheckout, "app.ts"),
      "export const version = 4;\n",
    );
    yield* fileSystem.writeFileString(
      path.join(boxCheckout, "logout.ts"),
      "export const logout = 1;\n",
    );
    return { root, laptopRepo, tip, laptopTurns, a, b, boxThreadId, boxCheckout };
  });

/** The thread there moving back to the laptop. */
const moveBack = (trip: Effect.Success<ReturnType<typeof makeRoundTrip>>) =>
  trip.b.handoff.start({
    threadId: trip.boxThreadId,
    environmentId: laptop.environmentId,
    projectId: ProjectId.make("project:laptop"),
  });

it.live("a thread moved back continues as itself in the checkout it left", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;

      const back = yield* moveBack(trip);
      expect(back).toMatchObject({ state: "departed", threadId });

      // The laptop's own thread is live again, and its next run starts from the box's work.
      const here = yield* until(
        a.orchestrator,
        threadId,
        (projection) =>
          projection.thread.handoff === undefined &&
          projection.runs.length === 2 &&
          projection.runs.every((run) => run.status === "completed"),
      );
      expect(here.thread.worktreePath).toBe(laptopRepo);
      const [, returned, ...more] = yield* Ref.get(trip.laptopTurns);
      expect(more).toEqual([]);
      expect(returned?.threadId).toBe(threadId);
      expect(returned?.text).toContain("BOX_FOLLOWUP");
      // The box's opening is not part of what was written there; the prompt closes the message.
      expect(returned?.text.split(ThreadImportService.DEFAULT_CONTINUATION).length).toBe(2);
      expect(returned?.text.endsWith(ThreadImportService.DEFAULT_CONTINUATION)).toBe(true);
      expect(returned?.text).not.toContain("LAPTOP_QUESTION");
      expect(
        (yield* a.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toMatchObject([{ id: threadId }]);

      // The same checkout, on the same commit, with the box's changes still uncommitted.
      expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(trip.tip);
      expect((yield* git(laptopRepo, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(
        "fix/login",
      );
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 4;\n",
      );
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "logout.ts"))).toBe(
        "export const logout = 1;\n",
      );
      expect(
        (yield* git(laptopRepo, ["status", "--porcelain", "--untracked-files=all"]))
          .split("\n")
          .filter((line) => line !== "")
          .toSorted(),
      ).toEqual([" M app.ts", "?? logout.ts"]);

      // The box's copy only reads now, pointing back at the laptop's thread.
      expect(
        (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread.handoff,
      ).toMatchObject({
        state: "departed",
        threadId,
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back to a checkout changed since it left lands on a fresh branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;
      // Someone kept working in the laptop's checkout while the thread was away.
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, "app.ts"),
        "export const version = 9;\n",
      );

      const back = yield* moveBack(trip);
      if (back.state !== "departed") return yield* Effect.die("not departed");
      expect(back.threadId).not.toBe(threadId);
      const returning = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
        .handoff;
      const freshBranch = `fix/login-${returning?.handoffId.slice(0, 8)}`;

      const landed = yield* a.orchestrator.getThreadProjection(back.threadId);
      expect(landed.thread.branch).toBe(freshBranch);
      expect(landed.thread.worktreePath).not.toBe(laptopRepo);
      const reason = landed.messages.find((message) =>
        message.text.includes("changed after this thread left"),
      );
      expect(reason?.text).toContain(laptopRepo);
      expect(reason?.text).toContain(freshBranch);
      expect(
        yield* fileSystem.readFileString(path.join(landed.thread.worktreePath!, "app.ts")),
      ).toBe("export const version = 4;\n");

      // The original stays departed, and the laptop's checkout keeps its own edit.
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departed",
        threadId: trip.boxThreadId,
      });
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 9;\n",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back over a limited link comes down to that link's modes and runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // The laptop's thread runs in full access; the box got it at the link's `auto`.
      const trip = yield* makeRoundTrip("auto");
      const { a, b } = trip;
      yield* b.handoff.adopt(trip.boxThreadId);
      yield* b.orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("command:box-plan"),
        threadId: trip.boxThreadId,
        interactionMode: "plan",
      });

      const back = yield* moveBack(trip);
      expect(back).toMatchObject({ state: "departed", threadId });

      // The message carrying the box's work started a run under what the box's copy had.
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toBeUndefined();
      expect(here.runs).toHaveLength(2);
      expect(here.thread.runtimeMode).toBe("auto");
      expect(here.thread.interactionMode).toBe("plan");
      yield* idle(a.orchestrator, threadId);
      const [, returned] = yield* Ref.get(trip.laptopTurns);
      expect(returned?.text).toContain("BOX_FOLLOWUP");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back on a rewritten branch lands on a fresh branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;
      // On the box the laptop's commit was amended, so the box's branch no longer descends from it.
      yield* git(trip.boxCheckout, [
        "commit",
        "--quiet",
        "--amend",
        "-m",
        "unpushed fix, reworded",
      ]);

      const back = yield* moveBack(trip);
      if (back.state !== "departed") return yield* Effect.die("not departed");
      expect(back.threadId).not.toBe(threadId);
      const returning = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
        .handoff;
      const freshBranch = `fix/login-${returning?.handoffId.slice(0, 8)}`;
      const landed = yield* a.orchestrator.getThreadProjection(back.threadId);
      expect(landed.thread.branch).toBe(freshBranch);
      expect(
        yield* fileSystem.readFileString(path.join(landed.thread.worktreePath!, "app.ts")),
      ).toBe("export const version = 4;\n");
      const reason = landed.messages.find((message) => message.text.includes(freshBranch));
      expect(reason?.text).toContain(laptopRepo);
      expect(reason?.text).toContain("no longer builds on");

      // The original and its checkout are as the thread left them.
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departed",
        threadId: trip.boxThreadId,
      });
      expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(trip.tip);
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 3;\n",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a move back restarted mid-import and refused before any write releases the box's copy",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const trip = yield* makeRoundTrip();
        const { a, b, laptopRepo } = trip;
        // The box's work builds on a commit the box believes origin has, which the laptop cannot fetch.
        yield* git(trip.boxCheckout, ["add", "--all"]);
        yield* git(trip.boxCheckout, ["commit", "--quiet", "-m", "box work"]);
        yield* git(trip.boxCheckout, ["update-ref", "refs/remotes/origin/never-pushed", "HEAD"]);
        // What the box finds after dying between sending the import and hearing back.
        yield* b.threads.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("command:restarted-return"),
          threadId: trip.boxThreadId,
          expected: null,
          handoff: {
            state: "departing",
            handoffId: "restarted-return",
            environmentId: laptop.environmentId,
            label: "Laptop",
            projectId: ProjectId.make("project:laptop"),
            confirmingImport: true,
          },
        });

        yield* b.handoff.settle(trip.boxThreadId);

        const released = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
          .handoff;
        expect(released).toMatchObject({ state: "failed", handoffId: "restarted-return" });
        expect(released?.state === "failed" ? released.lastError : "").toContain(
          "lacks the commits",
        );
        // Nothing changed on the laptop: its thread stays departed, its checkout as it was left.
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
          state: "departed",
          threadId: trip.boxThreadId,
        });
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
