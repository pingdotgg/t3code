import {
  CommandId,
  type ExecutionEnvironmentDescriptor,
  MessageId,
  ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import type { CapturedTurn } from "../../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import {
  box,
  type Environment,
  type EnvironmentOptions,
  git,
  idle,
  laptop,
  layerTestHost,
  link,
  makeEnvironment,
  makeRepos,
  seedThread,
  threadId,
  until,
} from "./ThreadHandoff.testkit.ts";

// A move whose import commits on the other side while its reply is lost, followed by both
// servers restarting, must still end with one writable copy of the thread.

/** One server: the environment and the scope that closing stops it with, as a restart does. */
interface Server {
  readonly environment: Environment;
  readonly scope: Scope.Closeable;
}

const boot = (descriptor: ExecutionEnvironmentDescriptor, options: EnvironmentOptions) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Scope.Scope, "sequential");
    const environment = yield* makeEnvironment(descriptor, { ...options, durable: true }).pipe(
      Scope.provide(scope),
    );
    return { environment, scope } satisfies Server;
  });

/** Stops both servers, then starts both again over the same files and addresses. */
const restartBoth = (
  servers: ReadonlyArray<{
    readonly server: Server;
    readonly descriptor: ExecutionEnvironmentDescriptor;
    readonly options: EnvironmentOptions;
  }>,
) =>
  Effect.gen(function* () {
    for (const { server } of servers) yield* Scope.close(server.scope, Exit.void);
    const restarted = yield* Effect.forEach(servers, ({ server, descriptor, options }) =>
      boot(descriptor, { ...options, port: server.environment.port }),
    );
    for (const server of restarted) {
      yield* server.environment.handoff.start_().pipe(Scope.provide(server.scope));
    }
    return restarted;
  });

/**
 * The thread's work on the laptop: a commit no remote has, an uncommitted edit, an untracked
 * file and a plan under a git-ignored `.claude/`. Returns the commit.
 */
const workOnLaptop = (laptopRepo: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(path.join(laptopRepo, ".gitignore"), ".claude/\n");
    yield* fileSystem.writeFileString(path.join(laptopRepo, "lib.ts"), "export const lib = 1;\n");
    yield* git(laptopRepo, ["add", ".gitignore", "lib.ts"]);
    yield* git(laptopRepo, ["commit", "--quiet", "-m", "unpushed fix"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 3;\n",
    );
    yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");
    yield* fileSystem.makeDirectory(path.join(laptopRepo, ".claude", "plans"), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, ".claude", "plans", "x.md"),
      "# the plan\n",
    );
    return (yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim();
  });

const sendTo = (environment: Environment, id: ThreadId, text: string) =>
  environment.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:send:${id}:${text}`),
    threadId: id,
    messageId: MessageId.make(`message:${id}:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

const flakyThreads = (environment: Environment) =>
  environment.orchestrator
    .getShellSnapshot()
    .pipe(
      Effect.map((snapshot) =>
        snapshot.threads.filter((shell) => shell.title === "Flaky login test").map((s) => s.id),
      ),
    );

const statusOf = (checkout: string) =>
  git(checkout, ["status", "--porcelain", "--untracked-files=all"]).pipe(
    Effect.map((status) =>
      status
        .split("\n")
        .filter((line) => line !== "")
        .toSorted(),
    ),
  );

const excludeLines = (checkout: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const common = (yield* git(checkout, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).trim();
    const exclude = yield* fileSystem
      .readFileString(path.join(common, "info", "exclude"))
      .pipe(Effect.orElseSucceed(() => ""));
    return exclude.split("\n").filter((line) => line.startsWith("/.claude"));
  });

it.live(
  "a return whose reply is lost, then two restarts, leaves only the original thread writable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const laptopOptions: EnvironmentOptions = {
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        };
        const boxReplies = yield* Ref.make(0);
        const boxOptions: EnvironmentOptions = {
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
          lostImportReplies: boxReplies,
        };
        const a = yield* boot(laptop, laptopOptions);
        const b = yield* boot(box, boxOptions);
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        const tip = yield* workOnLaptop(laptopRepo);

        const moved = yield* a.environment.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        });
        if (moved.state !== "departed") return yield* Effect.die("not departed");
        const boxThreadId = moved.threadId;
        const there = yield* idle(b.environment.orchestrator, boxThreadId);
        yield* sendTo(b.environment, boxThreadId, "BOX_FOLLOWUP: also fix the logout test.");
        yield* until(
          b.environment.orchestrator,
          boxThreadId,
          ({ runs }) => runs.length === 2 && runs.every((run) => run.status === "completed"),
        );
        yield* fileSystem.writeFileString(
          path.join(there.thread.worktreePath!, "lib.ts"),
          "export const lib = 2;\n",
        );

        // The laptop takes the thread back, and both the reply and its retry are lost.
        yield* Ref.set(boxReplies, 2);
        yield* Effect.flip(
          b.environment.handoff.start({
            threadId: boxThreadId,
            environmentId: laptop.environmentId,
            projectId: ProjectId.make("project:laptop"),
          }),
        );
        const cut = yield* b.environment.orchestrator.getThreadProjection(boxThreadId);
        expect(cut.thread.handoff).toMatchObject({ state: "departing", confirmingImport: true });
        yield* until(
          a.environment.orchestrator,
          threadId,
          ({ thread, runs }) =>
            thread.handoff === undefined &&
            runs.length === 2 &&
            runs.every((run) => run.status === "completed"),
        );

        const [a2, b2] = yield* restartBoth([
          { server: a, descriptor: laptop, options: laptopOptions },
          { server: b, descriptor: box, options: { ...boxOptions, lostImportReplies: undefined } },
        ]);
        const laptopEnv = a2!.environment;
        const boxEnv = b2!.environment;
        const settled = yield* until(
          boxEnv.orchestrator,
          boxThreadId,
          ({ thread }) => thread.handoff?.state === "departed",
        );
        expect(settled.thread.handoff).toMatchObject({ state: "departed", threadId });
        yield* sendTo(laptopEnv, threadId, "LAPTOP_AGAIN: carry on.");
        const refused = yield* Effect.flip(sendTo(boxEnv, boxThreadId, "Still here?"));
        expect(refused.message).toBe("This thread moved to Laptop. Continue it there.");
        expect(yield* flakyThreads(laptopEnv)).toEqual([threadId]);
        expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(tip);
        expect((yield* git(laptopRepo, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(
          "fix/login",
        );
        expect(yield* statusOf(laptopRepo)).toEqual([" M app.ts", " M lib.ts", "?? notes.md"]);
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "lib.ts"))).toBe(
          "export const lib = 2;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "notes.md"))).toBe(
          "# findings\n",
        );
        expect(
          yield* fileSystem.readFileString(path.join(laptopRepo, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
        expect(yield* excludeLines(laptopRepo)).toEqual(["/.claude/plans/"]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a first move whose reply is lost, then two restarts, leaves only the moved thread writable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const laptopReplies = yield* Ref.make(0);
        const laptopOptions: EnvironmentOptions = {
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
          lostImportReplies: laptopReplies,
        };
        const boxOptions: EnvironmentOptions = {
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        };
        const a = yield* boot(laptop, laptopOptions);
        const b = yield* boot(box, boxOptions);
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        yield* workOnLaptop(laptopRepo);

        yield* Ref.set(laptopReplies, 2);
        yield* Effect.flip(
          a.environment.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
          }),
        );
        const cut = yield* a.environment.orchestrator.getThreadProjection(threadId);
        expect(cut.thread.handoff).toMatchObject({ state: "departing", confirmingImport: true });
        const arrived = yield* flakyThreads(b.environment);
        expect(arrived).toHaveLength(1);
        const boxThreadId = arrived[0]!;
        yield* idle(b.environment.orchestrator, boxThreadId);

        const [a2, b2] = yield* restartBoth([
          {
            server: a,
            descriptor: laptop,
            options: { ...laptopOptions, lostImportReplies: undefined },
          },
          { server: b, descriptor: box, options: boxOptions },
        ]);
        const laptopEnv = a2!.environment;
        const boxEnv = b2!.environment;
        const settled = yield* until(
          laptopEnv.orchestrator,
          threadId,
          ({ thread }) => thread.handoff?.state === "departed",
        );
        expect(settled.thread.handoff).toMatchObject({ state: "departed", threadId: boxThreadId });

        // Only the box's thread takes messages, and the retry made no second copy there.
        yield* sendTo(boxEnv, boxThreadId, "BOX_AGAIN: carry on.");
        const refused = yield* Effect.flip(sendTo(laptopEnv, threadId, "Still here?"));
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
        expect(yield* flakyThreads(boxEnv)).toEqual([boxThreadId]);

        const worktree = (yield* boxEnv.orchestrator.getThreadProjection(boxThreadId)).thread
          .worktreePath!;
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* statusOf(worktree)).toEqual([" M app.ts", "?? notes.md"]);
        expect(
          yield* fileSystem.readFileString(path.join(worktree, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** A nested repository at `relative` with one commit; returns that commit. */
const nestedRepository = (checkout: string, relative: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(checkout, relative);
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    yield* git(directory, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(directory, "README.md"), `# ${relative}\n`);
    yield* git(directory, ["add", "."]);
    yield* git(directory, ["commit", "--quiet", "-m", "nested start"]);
    return (yield* git(directory, ["rev-parse", "HEAD"])).trim();
  });

const shellOf = (environment: Environment, id: ThreadId) =>
  environment.orchestrator
    .getShellSnapshot()
    .pipe(Effect.map((snapshot) => snapshot.threads.find((shell) => shell.id === id)));

it.live(
  "a move leaves nested repositories on the laptop and names them, and the return stays in place",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const a = yield* boot(laptop, {
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        });
        const b = yield* boot(box, {
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        });
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        yield* workOnLaptop(laptopRepo);
        const vendorHead = yield* nestedRepository(laptopRepo, "vendor/lib");
        const runbooksHead = yield* nestedRepository(laptopRepo, ".claude/docs/runbooks");

        const moved = yield* a.environment.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        });
        if (moved.state !== "departed") return yield* Effect.die("not departed");
        const boxThreadId = moved.threadId;
        const there = yield* idle(b.environment.orchestrator, boxThreadId);

        expect((yield* shellOf(b.environment, boxThreadId))?.handoffLeftOut).toEqual({
          paths: [".claude/docs/runbooks", "vendor/lib"],
          total: 2,
        });
        const worktree = there.thread.worktreePath!;
        for (const left of ["vendor/lib", ".claude/docs/runbooks"]) {
          expect(yield* fileSystem.exists(path.join(worktree, left))).toBe(false);
        }
        expect(
          yield* fileSystem.readFileString(path.join(worktree, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
        expect(
          (yield* git(path.join(laptopRepo, "vendor/lib"), ["rev-parse", "HEAD"])).trim(),
        ).toBe(vendorHead);
        expect(
          (yield* git(path.join(laptopRepo, ".claude/docs/runbooks"), [
            "rev-parse",
            "HEAD",
          ])).trim(),
        ).toBe(runbooksHead);

        yield* b.environment.handoff.start({
          threadId: boxThreadId,
          environmentId: laptop.environmentId,
          projectId: ProjectId.make("project:laptop"),
        });
        yield* until(
          a.environment.orchestrator,
          threadId,
          ({ thread, runs }) =>
            thread.handoff === undefined &&
            runs.length === 2 &&
            runs.every((run) => run.status === "completed"),
        );
        expect(yield* flakyThreads(a.environment)).toEqual([threadId]);
        expect((yield* shellOf(a.environment, threadId))?.handoffLeftOut).toBeUndefined();
        expect(yield* statusOf(laptopRepo)).toEqual([" M app.ts", "?? notes.md", "?? vendor/lib/"]);
        expect(
          (yield* git(path.join(laptopRepo, "vendor/lib"), ["rev-parse", "HEAD"])).trim(),
        ).toBe(vendorHead);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move with nothing left out leaves the moved thread without a left-out list", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const a = yield* boot(laptop, {
        root,
        repo: laptopRepo,
        captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
      });
      const b = yield* boot(box, {
        root,
        repo: boxRepo,
        captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
      });
      yield* link(a.environment, b.environment, "full-access");
      yield* link(b.environment, a.environment, "full-access");
      yield* seedThread(a.environment, laptopRepo);
      yield* workOnLaptop(laptopRepo);

      const moved = yield* a.environment.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      yield* idle(b.environment.orchestrator, moved.threadId);
      const shell = yield* shellOf(b.environment, moved.threadId);
      expect(shell).toBeDefined();
      expect(shell?.handoffLeftOut).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
