import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { GitCommandError } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import { ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TriageService from "./TriageService.ts";
import { pickSourceRef } from "./TriageService.ts";

const MAIN = "a1dc856ee61278d0199c36d4bcdef5fdea4d21fe\trefs/heads/main";

it("clones the server's release tag, peeling annotated tags to their commit", () => {
  assert.deepEqual(pickSourceRef(`${MAIN}\n7027b1f\trefs/tags/v0.1.1\n`, "0.1.1"), {
    ref: "v0.1.1",
    commit: "7027b1f",
  });
  assert.deepEqual(
    pickSourceRef(`${MAIN}\n1111111\trefs/tags/v0.1.1\n2222222\trefs/tags/v0.1.1^{}\n`, "0.1.1"),
    { ref: "v0.1.1", commit: "2222222" },
  );
});

it("falls back to main when the server's version has no tag", () => {
  assert.deepEqual(pickSourceRef(`${MAIN}\n`, "0.1.2-dev"), {
    ref: "main",
    commit: "a1dc856ee61278d0199c36d4bcdef5fdea4d21fe",
  });
  assert.isUndefined(pickSourceRef("", "0.1.1"));
});

const TestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-triage-service-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const RELEASE_COMMIT = "7027b1f";

/** The service over a stub git that answers each command with `answer`. */
const makeTriage = (
  answer: (
    command: string,
    input: GitVcsDriver.ExecuteGitInput,
  ) => Effect.Effect<string, GitCommandError> = (command) =>
    Effect.succeed(
      command === "ls-remote"
        ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
        : command === "rev-parse"
          ? `${RELEASE_COMMIT}\n`
          : "",
    ),
) =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const commands: string[] = [];
    const argsList: Array<ReadonlyArray<string>> = [];
    const triage = yield* Layer.build(TriageService.layer).pipe(
      Effect.map(Context.get(TriageService.TriageService)),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) => {
          const command = input.args[0] ?? "";
          commands.push(command);
          argsList.push(input.args);
          return answer(command, input).pipe(
            Effect.map((stdout) => ({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            })),
          );
        },
      }),
    );
    return { triage, commands, argsList };
  });

const readContext = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const sessions = `${config.stateDir}/triage`;
  const [session] = yield* fs.readDirectory(sessions);
  return yield* fs.readFileString(`${sessions}/${session}/context.md`);
});

it.effect("sessions started during a clone share it, and a release tag is looked up once", () =>
  Effect.gen(function* () {
    const fetches = yield* Queue.unbounded<void>();
    const { triage, commands } = yield* makeTriage((command) =>
      command === "fetch"
        ? Queue.offer(fetches, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed(
            command === "ls-remote" ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n` : "",
          ),
    );

    yield* triage.prepare({ client: {} });
    yield* triage.prepare({ client: {} });
    yield* Queue.take(fetches);

    assert.deepEqual(
      commands.filter((command) => command === "ls-remote" || command === "init"),
      ["ls-remote", "init"],
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("reuses a finished clone without fetching", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(`${config.baseDir}/source/${RELEASE_COMMIT}/.git`, {
      recursive: true,
    });
    const { triage, commands } = yield* makeTriage();

    yield* triage.prepare({ client: {} });

    assert.deepEqual(commands, ["ls-remote", "rev-parse"]);
    assert.include(yield* readContext, "The server cloned the source for its own version");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("still starts triage when the source lookup fails", () =>
  Effect.gen(function* () {
    const { triage } = yield* makeTriage(() =>
      Effect.fail(
        new GitCommandError({
          operation: "TriageService.resolveSourceRef",
          command: "git ls-remote",
          cwd: "/",
          detail: "Could not resolve host: github.com",
        }),
      ),
    );

    const { prompt } = yield* triage.prepare({ client: {} });

    assert.include(prompt, "triage-playbook.md");
    assert.include(yield* readContext, "Could not resolve host: github.com");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("does not trust a folder without its own .git, even inside a repo at that commit", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(`${config.baseDir}/source/${RELEASE_COMMIT}`, { recursive: true });
    // The stub answers rev-parse with the commit, as a parent repository could.
    const { triage, commands } = yield* makeTriage();

    yield* triage.prepare({ client: {} });

    assert.notInclude(commands, "rev-parse");
    assert.include(yield* readContext, "is not a complete checkout");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("defaults triage repository to AgentVela and honors T3CODE_TRIAGE_REPOSITORY_URL", () =>
  Effect.gen(function* () {
    const { triage, argsList } = yield* makeTriage();
    yield* triage.prepare({ client: {} });
    assert.equal(argsList[0]?.[1], "https://github.com/redwolf2019/AgentVela");
    assert.include(yield* readContext, "- Repo: https://github.com/redwolf2019/AgentVela");

    const custom = yield* makeTriage().pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_TRIAGE_REPOSITORY_URL: "https://git.internal.example/org/agentvela",
      }),
    );
    yield* custom.triage.prepare({ client: {} });
    assert.equal(custom.argsList[0]?.[1], "https://git.internal.example/org/agentvela");
    assert.include(yield* readContext, "- Repo: https://git.internal.example/org/agentvela");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("disables triage source cloning when T3CODE_TRIAGE_REPOSITORY_URL is off", () =>
  Effect.gen(function* () {
    const { triage, commands } = yield* makeTriage().pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_TRIAGE_REPOSITORY_URL: "off",
      }),
    );
    yield* triage.prepare({ client: {} });
    assert.deepEqual(commands, []);
    const context = yield* readContext;
    assert.include(context, "source cloning is disabled by T3CODE_TRIAGE_REPOSITORY_URL.");
    assert.include(context, "- Repo: disabled");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("removes clean clones of earlier builds from the source cache", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const source = `${config.baseDir}/source`;
    yield* fs.makeDirectory(`${source}/${RELEASE_COMMIT}/.git`, { recursive: true });
    yield* fs.makeDirectory(`${source}/24a5119/.git`, { recursive: true });
    const { triage } = yield* makeTriage();

    yield* triage.prepare({ client: {} });
    yield* triage.drain;

    assert.deepEqual((yield* fs.readDirectory(source)).toSorted(), [RELEASE_COMMIT]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("opens triage without waiting to check or remove clones of earlier builds", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const source = `${config.baseDir}/source`;
    yield* fs.makeDirectory(`${source}/${RELEASE_COMMIT}/.git`, { recursive: true });
    yield* fs.makeDirectory(`${source}/24a5119/.git`, { recursive: true });
    // Held until triage opens: on large clones this check takes seconds.
    const staleCheckDone = yield* Deferred.make<void>();
    const { triage } = yield* makeTriage((command) =>
      command === "status"
        ? Deferred.await(staleCheckDone).pipe(Effect.as(""))
        : Effect.succeed(
            command === "ls-remote"
              ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
              : command === "rev-parse"
                ? `${RELEASE_COMMIT}\n`
                : "",
          ),
    );

    const { prompt } = yield* triage.prepare({ client: {} });
    yield* Deferred.succeed(staleCheckDone, undefined);

    assert.include(prompt, "triage-playbook.md");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("keeps a clone a later session reused while the prune was checking it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const source = `${config.baseDir}/source`;
    const [first, second] = ["1111111", "2222222"];
    yield* fs.makeDirectory(`${source}/${first}/.git`, { recursive: true });
    yield* fs.makeDirectory(`${source}/${second}/.git`, { recursive: true });
    const mains = [first, second];
    const checking = yield* Deferred.make<void>();
    const reused = yield* Deferred.make<void>();
    const { triage } = yield* makeTriage((command, input) =>
      command === "ls-remote"
        ? Effect.succeed(`${mains.shift()}\trefs/heads/main\n`)
        : command === "status"
          ? Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Deferred.await(reused)),
              Effect.as(""),
            )
          : Effect.succeed(command === "rev-parse" ? `${input.cwd.split("/").at(-1)}\n` : ""),
    );

    yield* triage.prepare({ client: {} });
    yield* Deferred.await(checking);
    yield* triage.prepare({ client: {} });
    yield* Deferred.succeed(reused, undefined);
    yield* triage.drain;

    assert.isTrue(yield* fs.exists(`${source}/${second}`));
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("keeps clones of earlier builds that hold local work", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const source = `${config.baseDir}/source`;
    const run = (cwd: string, ...args: string[]) =>
      git
        .execute({
          operation: "test",
          cwd,
          args: [
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
            ...args,
          ],
        })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const makeClone = Effect.fn(function* (
      name: string,
      setup: (cwd: string) => Effect.Effect<unknown, PlatformError.PlatformError | GitCommandError>,
    ) {
      const staging = yield* fs.makeTempDirectory({ directory: config.baseDir });
      yield* run(staging, "init", "--quiet");
      yield* fs.writeFileString(`${staging}/file.txt`, name);
      yield* run(staging, "add", "file.txt");
      yield* run(staging, "commit", "--quiet", "-m", "a");
      const commit = yield* run(staging, "rev-parse", "HEAD");
      yield* fs.rename(staging, `${source}/${commit}`);
      yield* setup(`${source}/${commit}`);
      return commit;
    });
    yield* fs.makeDirectory(source, { recursive: true });
    const stashed = yield* makeClone("stashed", (cwd) =>
      fs.writeFileString(`${cwd}/file.txt`, "b").pipe(Effect.andThen(run(cwd, "stash", "--quiet"))),
    );
    const untracked = yield* makeClone("untracked", (cwd) =>
      run(cwd, "config", "status.showUntrackedFiles", "no").pipe(
        Effect.andThen(fs.writeFileString(`${cwd}/repro.txt`, "x")),
      ),
    );
    const tagged = yield* makeClone("tagged", (cwd) =>
      run(cwd, "checkout", "--quiet", "--detach").pipe(
        Effect.andThen(run(cwd, "commit", "--quiet", "--allow-empty", "-m", "repro")),
        Effect.andThen(run(cwd, "tag", "repro")),
        Effect.andThen(run(cwd, "checkout", "--quiet", "-")),
      ),
    );
    const linked = `${config.baseDir}/linked`;
    const withWorktree = yield* makeClone("worktree", (cwd) =>
      run(cwd, "worktree", "add", "--quiet", "--detach", linked).pipe(
        Effect.andThen(run(linked, "commit", "--quiet", "--allow-empty", "-m", "repro")),
      ),
    );
    yield* makeClone("clean", () => Effect.void);
    yield* fs.makeDirectory(`${source}/${RELEASE_COMMIT}/.git`, { recursive: true });
    const { triage } = yield* makeTriage((command, input) =>
      ["status", "rev-list", "worktree"].includes(command)
        ? git.execute(input).pipe(Effect.map((result) => result.stdout))
        : Effect.succeed(
            command === "ls-remote"
              ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
              : `${RELEASE_COMMIT}\n`,
          ),
    );

    yield* triage.prepare({ client: {} });
    yield* triage.drain;

    assert.deepEqual(
      (yield* fs.readDirectory(source)).toSorted(),
      [RELEASE_COMMIT, stashed, untracked, tagged, withWorktree].toSorted(),
    );
    assert.notEqual(yield* run(linked, "rev-parse", "HEAD"), withWorktree);
  }).pipe(Effect.provide(TestLayer)),
);
