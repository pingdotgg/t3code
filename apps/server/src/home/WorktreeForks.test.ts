// oxlint-disable effecttsgo/node-builtin-import -- real git plays the host's worktree; logs and outputs are real files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type FleetForkRunInput,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { SandboxError } from "e2b";

import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type { ForkExecRequest } from "./forkExecProtocol.ts";
import type { Pressure } from "./localFirst.ts";
import * as WorktreeForks from "./WorktreeForks.ts";
import {
  claimCopyBack,
  type JobRecord,
  jobDir,
  jobsRoot,
  writeBatch,
  writeJob,
} from "./worktreeForkJobs.ts";
import {
  baseKey,
  type CopyUsage,
  type E2bPlatform,
  type ForkPlatform,
  type ForkRepository,
  type LocalFirstSettings,
  type ModalPlatform,
  SandboxesBusy,
  type WorktreeForksHost,
} from "./worktreeForksConfig.ts";
import { gate, isCommand, isStep, makeFakeSandboxes } from "./worktreeForksTestkit.ts";

const owner = ThreadId.make("thread-owner");

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "user.name=T3",
      "-c",
      "user.email=t3@example.com",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();

const tempDir = (label: string) =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `t3wf-${label}-`)));

const modal: ModalPlatform = {
  kind: "modal",
  tokenId: "ak",
  tokenSecret: "as",
  imageId: "im-template",
  app: "app",
  environment: undefined,
};
const e2b: E2bPlatform = { kind: "e2b", apiKey: "e2b-key", templateId: "tpl", resizable: null };

/**
 * A worktree of acme/widgets on this host whose repository already has a base at its first
 * commit, the service over a fake Modal (the default) and, with `e2b`, a fake E2B with a base of
 * its own, and what it needs from the server.
 */
const setup = (
  options: {
    readonly maxConcurrent?: number;
    readonly e2bRoom?: number;
    readonly localFirst?: LocalFirstSettings;
    readonly services?: ReadonlyArray<string>;
    readonly e2b?: true;
    /** Lists E2B before Modal, so it is the host's default, as when its `platform` is e2b. */
    readonly e2bDefault?: true;
    /** Makes the fake E2B bill each copy's own size, as a resizable template does. */
    readonly e2bUsage?: (sandboxId: string) => CopyUsage;
  } = {},
) => {
  const home = tempDir("t3home");
  const upstream = tempDir("upstream");
  git(upstream, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(upstream, "a.txt"), "one\n");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-qm", "first");
  const baseSha = git(upstream, "rev-parse", "HEAD");
  const root = NodePath.join(tempDir("host"), "widgets");
  git(NodePath.dirname(root), "clone", "-q", upstream, root);
  // GitHub, as the repository list sees it, served from the local upstream.
  git(root, "remote", "set-url", "origin", "https://github.com/acme/widgets.git");
  git(root, "config", `url.${upstream}.insteadOf`, "https://github.com/acme/widgets.git");
  NodeFS.writeFileSync(NodePath.join(root, "a.txt"), "edited\n");
  const repository: ForkRepository = {
    repository: "acme/widgets",
    workDir: "/work/widgets",
    prepare: [],
    services: options.services ?? [],
    ship: [],
  };
  const host: WorktreeForksHost = {
    platforms: !options.e2b ? [modal] : options.e2bDefault ? [e2b, modal] : [modal, e2b],
    sizes: new Map([
      ["default", { cpu: 8, memoryMiB: 16384, cpuRequest: 2, memoryRequestMiB: 8192 }],
      ["large", { cpu: 16, memoryMiB: 32768, cpuRequest: 4, memoryRequestMiB: 16384 }],
    ]),
    defaultSize: "default",
    maxConcurrent: options.maxConcurrent ?? 8,
    e2bRoom: options.e2bRoom ?? 95,
    localFirst: options.localFirst ?? null,
    maxJobMs: 120 * 60_000,
    maxCopyBackBytes: 100 * 1024 * 1024,
    baseRefreshMs: 10 * 60_000,
    repositories: new Map([[repository.repository, repository]]),
    bunShim: null,
  };
  const stateDir = NodePath.join(home, "userdata");
  NodeFS.mkdirSync(NodePath.join(stateDir, "worktree-forks"), { recursive: true });
  for (const [platform, imageId] of [
    [modal, "im-base"],
    [e2b, "e2b-base"],
  ] as const)
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "worktree-forks", `acme__widgets.${platform.kind}.json`),
      JSON.stringify({
        repository: "acme/widgets",
        key: baseKey(platform, repository),
        bases: [{ imageId, sha: baseSha, builtAt: 0 }],
        checkedAt: 0,
        failure: null,
      }),
    );
  const fake = makeFakeSandboxes();
  const e2bFake = makeFakeSandboxes({
    directoryImages: false,
    ...(options.e2bUsage === undefined ? {} : { usage: options.e2bUsage }),
  });
  const layer = Layer.mergeAll(
    ProcessRunner.layer,
    ServerConfig.layerTest(process.cwd(), home),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({ environmentId: EnvironmentId.make("env-host") } as never),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () =>
        Effect.succeed({
          worktreePath: root,
          projectId: ProjectId.make("project"),
        } as unknown as OrchestrationV2ThreadShell),
    }),
    Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
  ).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, "/Users/me")),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, { PATH: "/usr/bin", SERVER_ONLY: "yes" }),
    ),
  );
  /** What the host's pressure reads as; null is a host that does not report it. */
  const pressure: { reading: Pressure | null } = { reading: { cpu: 0, io: 0, memory: 0 } };
  const start = WorktreeForks.make(
    host,
    (platform: ForkPlatform) => (platform.kind === "modal" ? fake.port : e2bFake.port),
    Effect.sync(() => pressure.reading),
  );
  return { root, stateDir, fake, e2bFake, layer, start, pressure };
};

const request = (root: string, overrides: Partial<ForkExecRequest> = {}): ForkExecRequest => ({
  command: "bun test",
  cwd: root,
  environment: {
    HOME: "/Users/me",
    PATH: `${root}/node_modules/.bin:/usr/bin`,
    T3CODE_HOME: "/Users/me/.t3",
    API_URL: "https://api.example.com",
  },
  ...overrides,
});

/** Records what a fork-exec caller sees, in order. */
const watcher = () => {
  const seen: Array<string> = [];
  const started = Deferred.makeUnsafe<void>();
  return {
    seen,
    started,
    observer: {
      started: (jobId: string) =>
        Effect.sync(() => seen.push(`started ${jobId.length > 0}`)).pipe(
          Effect.andThen(Deferred.succeed(started, undefined)),
        ),
      output: (stream: "stdout" | "stderr", text: string) => void seen.push(`${stream} ${text}`),
    },
  };
};

const labels = (fake: ReturnType<typeof makeFakeSandboxes>) =>
  fake.calls.map((call) =>
    call.op === "exec" ? (call.argv?.[0] === "bash" ? call.argv[2] : call.argv?.[3]) : call.op,
  );

it.effect(
  "runs a command in a copy of the worktree and streams its output after the banner",
  () => {
    const { root, fake, layer, start } = setup();
    return Effect.gen(function* () {
      fake.onExec(isCommand("bun test"), {
        exitCode: 3,
        chunks: [
          ["stdout", "pass 1\n"],
          ["stderr", "warn\n"],
          ["stdout", "fail 2\n"],
        ],
      });
      const forks = yield* start;
      const { seen, observer } = watcher();
      const outcome = yield* forks.exec(request(root, { size: "large" }), observer);

      expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 3, timedOut: false });
      expect(seen).toEqual(["started true", "stdout pass 1\n", "stderr warn\n", "stdout fail 2\n"]);
      expect(labels(fake)).toEqual([
        "create",
        "upload",
        "t3-verify",
        "saveDirectory",
        "t3-apply",
        "t3-place",
        "t3-launch",
        "stream",
        "terminate",
      ]);
      const create = fake.calls.find((call) => call.op === "create");
      expect(create).toMatchObject({
        imageId: "im-base",
        cpu: 16,
        tags: { purpose: "t3-worktree-fork", host: "env-host" },
      });
      expect(fake.calls.find((call) => call.argv?.[3] === "t3-place")?.argv?.slice(4)).toEqual([
        root,
        "/work/widgets",
      ]);
      const run = fake.calls.find((call) => call.argv?.[3] === "t3-launch");
      expect(run?.argv?.slice(-3)).toEqual(["bash", "-lc", "bun test"]);
      expect(run).toMatchObject({
        workdir: root,
        env: {
          HOME: "/home/user",
          API_URL: "https://api.example.com",
          PATH: `${root}/node_modules/.bin:/home/user/.bun/bin:/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
        },
      });
      expect(run?.env).not.toHaveProperty("T3CODE_HOME");
      expect(fake.running().size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "anything that fails before the command starts leaves the caller to run it, with no banner",
  () =>
    Effect.gen(function* () {
      const cases: Array<{
        readonly arrange: (fake: ReturnType<typeof makeFakeSandboxes>) => void;
        readonly overrides?: Partial<ForkExecRequest>;
        readonly services?: ReadonlyArray<string>;
        readonly message: RegExp;
      }> = [
        {
          arrange: () => {},
          overrides: { size: "huge" },
          message: /no size huge; it has default, large/,
        },
        {
          arrange: () => {},
          overrides: { cwd: tempDir("elsewhere") },
          message: /not inside a git checkout/,
        },
        {
          arrange: () => {},
          overrides: { inputs: ["/nonexistent/t3wf-input.json"] },
          message: /given as an input does not exist/,
        },
        {
          arrange: (fake) => fake.failNext("create", new Error("no capacity")),
          message: /Modal could not start a copy/,
        },
        {
          arrange: (fake) => fake.onExec(isStep("t3-apply"), { exitCode: 1, stdout: "bad tar" }),
          message: /could not apply this worktree's state/,
        },
        {
          arrange: (fake) =>
            fake.onExec(isStep("t3-services"), { exitCode: 2, stdout: "redis would not start" }),
          services: ["bash backend.sh start"],
          message: /exited 2 in the copy:\nredis would not start/,
        },
      ];
      for (const { arrange, overrides, services, message } of cases) {
        const { root, fake, layer, start } = setup(services ? { services } : {});
        arrange(fake);
        const { seen, observer } = watcher();
        const outcome = yield* Effect.gen(function* () {
          const forks = yield* start;
          return yield* forks.exec(request(root, overrides), observer);
        }).pipe(Effect.scoped, Effect.provide(layer));
        expect(outcome._tag).toBe("NotStarted");
        expect(outcome._tag === "NotStarted" ? outcome.message : "").toMatch(message);
        expect(seen).toEqual([]);
        expect(fake.calls.some((call) => call.op === "stream")).toBe(false);
        expect(fake.running().size).toBe(0);
      }
    }),
);

it.effect("a repository's first run stays local while its base is built", () => {
  const { root, stateDir, fake, layer, start } = setup();
  NodeFS.rmSync(NodePath.join(stateDir, "worktree-forks", "acme__widgets.modal.json"));
  return Effect.gen(function* () {
    const held = fake.hold("create");
    const forks = yield* start;
    const outcome = yield* forks.exec(request(root), watcher().observer);
    expect(outcome).toEqual({
      _tag: "NotStarted",
      message: "This repository's first copy is being built; this run stays here.",
    });
    yield* Effect.promise(() => held.reached);
    expect(fake.calls.at(-1)).toMatchObject({
      op: "create",
      imageId: "im-template",
      tags: { job: "base-modal-acme__widgets" },
    });
    held.open();
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a copy lost after the banner is reported lost, and its sandbox still ends", () => {
  const { root, fake, layer, start } = setup();
  return Effect.gen(function* () {
    fake.failNext("stream", new Error("connection reset"));
    const forks = yield* start;
    const { seen, observer } = watcher();
    const outcome = yield* forks.exec(request(root), observer);
    expect(outcome).toEqual({ _tag: "Lost", message: "Its Modal sandbox stopped answering." });
    expect(seen).toEqual(["started true"]);
    expect(fake.running().size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("inputs reach the copy at their own paths, and outputs come back to theirs", () => {
  const { root, fake, layer, start } = setup();
  const input = NodePath.join(tempDir("inputs"), "snapshot.json");
  NodeFS.writeFileSync(input, "{}\n");
  const output = NodePath.join(tempDir("outputs"), "run");
  // What the copy packs from its root: the output's own path without the leading slash.
  const packed = tempDir("packed");
  NodeFS.mkdirSync(NodePath.join(packed, output), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(packed, output, "report.json"), "done\n");
  NodeChildProcess.execFileSync("tar", ["-czf", "out.tgz", output.slice(1)], { cwd: packed });
  return Effect.gen(function* () {
    let shipped: Array<string> = [];
    fake.onExec(isStep("t3-inputs"), {
      run: (argv, uploaded) => {
        shipped = NodeChildProcess.execFileSync("tar", ["-tzf", uploaded.get(argv[4]!)!])
          .toString()
          .split("\n")
          .filter((line) => line !== "");
        return 0;
      },
    });
    fake.onExec(isStep("t3-outputs"), { exitCode: 0, stdout: "/nowhere\0" });
    fake.downloadFrom(NodePath.join(packed, "out.tgz"));
    const forks = yield* start;
    const { seen, observer } = watcher();
    const outcome = yield* forks.exec(
      request(root, { inputs: [input], outputs: [output, "/nowhere"] }),
      observer,
    );

    expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 0 });
    expect(labels(fake)).toEqual([
      "create",
      "upload",
      "t3-verify",
      "saveDirectory",
      "t3-apply",
      "t3-place",
      "upload",
      "t3-verify",
      "saveDirectory",
      "t3-inputs",
      "t3-launch",
      "stream",
      "t3-outputs",
      "download",
      "terminate",
    ]);
    expect(shipped).toEqual([input.slice(1)]);
    expect(fake.calls.find((call) => call.argv?.[3] === "t3-outputs")?.argv?.slice(4)).toEqual([
      "/",
      String(100 * 1024 * 1024),
      output,
      "/nowhere",
    ]);
    expect(NodeFS.readFileSync(NodePath.join(output, "report.json"), "utf8")).toBe("done\n");
    expect(seen.at(-1)).toBe("stderr [t3] Not found: /nowhere.\n");
  }).pipe(Effect.scoped, Effect.provide(layer));
});

/** A gzip tar as a copy packs it from its root: each file at its own path, less the slash. */
const packedArchive = (
  files: Readonly<Record<string, string>>,
  links: Readonly<Record<string, string>> = {},
) => {
  const packed = tempDir("packed");
  for (const [path, text] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(packed, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(packed, path), text);
  }
  for (const [path, target] of Object.entries(links)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(packed, path)), { recursive: true });
    NodeFS.symlinkSync(target, NodePath.join(packed, path));
  }
  const top = NodeFS.readdirSync(packed);
  NodeChildProcess.execFileSync("tar", ["-czf", "out.tgz", ...top], { cwd: packed });
  return NodePath.join(packed, "out.tgz");
};

it.effect("outputs come back only whole and as asked, or leave the host as it was", () => {
  const { root, fake, layer, start } = setup();
  const output = NodePath.join(tempDir("outputs"), "run");
  const elsewhere = NodePath.join(tempDir("elsewhere"), "authorized_keys");
  NodeFS.mkdirSync(output);
  NodeFS.writeFileSync(NodePath.join(output, "stale.txt"), "old\n");
  const garbage = NodePath.join(tempDir("garbage"), "out.tgz");
  NodeFS.writeFileSync(garbage, "not a tar");
  return Effect.gen(function* () {
    fake.onExec(isStep("t3-outputs"), { exitCode: 0 });
    const forks = yield* start;
    const copyBack = (archive: string) =>
      Effect.gen(function* () {
        fake.downloadFrom(archive);
        const { seen, observer } = watcher();
        yield* forks.exec(request(root, { outputs: [output] }), observer);
        return seen.at(-1);
      });
    const untouched = () => {
      expect(NodeFS.readdirSync(output)).toEqual(["stale.txt"]);
      expect(NodeFS.existsSync(elsewhere)).toBe(false);
      expect(NodeFS.readdirSync(NodePath.dirname(output))).toEqual(["run"]);
    };

    expect(
      yield* copyBack(
        packedArchive({ [`${output}/report.json`]: "new\n", [elsewhere]: "ssh-ed25519 x\n" }),
      ),
    ).toBe(
      `stderr [t3] The outputs were not copied back: ${NodePath.dirname(elsewhere)} is not a requested output.\n`,
    );
    untouched();
    expect(yield* copyBack(packedArchive({}, { [`${output}/keys`]: elsewhere }))).toBe(
      `stderr [t3] The outputs were not copied back: ${output}/keys is not a plain file or directory.\n`,
    );
    untouched();
    expect(yield* copyBack(garbage)).toBe(
      "stderr [t3] The outputs were not copied back: Copying the outputs back failed.\n",
    );
    untouched();

    expect(yield* copyBack(packedArchive({ [`${output}/report.json`]: "new\n" }))).toBe(
      "started true",
    );
    // The output replaced its host path whole: the stale file went with the old directory.
    expect(NodeFS.readdirSync(output)).toEqual(["report.json"]);
    expect(NodeFS.readdirSync(NodePath.dirname(output))).toEqual(["run"]);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a copy may not read or write T3 home, nor replace the home directory", () => {
  const { root, stateDir, fake, layer, start } = setup();
  const t3Home = NodePath.dirname(stateDir);
  return Effect.gen(function* () {
    const forks = yield* start;
    const cases: Array<readonly [Partial<ForkExecRequest>, RegExp]> = [
      [
        { inputs: [NodePath.join(stateDir, "settings.json")] },
        /T3 home, which a copy may not read/,
      ],
      [{ outputs: [NodePath.join(t3Home, "secrets")] }, /T3 home, which a copy may not write/],
      [{ outputs: [NodePath.dirname(t3Home)] }, /T3 home, which a copy may not write/],
      [{ outputs: ["/Users/me"] }, /home directory, which an output may not replace/],
    ];
    // macOS and Windows ignore case, so another spelling names the same T3 home there.
    const otherCase = NodePath.join(
      NodePath.dirname(t3Home),
      NodePath.basename(t3Home).toUpperCase(),
      "secrets",
    );
    if (!otherCase.startsWith(t3Home) && NodeFS.existsSync(NodePath.dirname(otherCase))) {
      cases.push([{ outputs: [otherCase] }, /T3 home, which a copy may not write/]);
    }
    for (const [overrides, message] of cases) {
      const outcome = yield* forks.exec(request(root, overrides), watcher().observer);
      expect(outcome._tag === "NotStarted" ? outcome.message : outcome._tag).toMatch(message);
    }
    expect(fake.calls.some((call) => call.op === "create")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

const capturedLogs = () => {
  const logs: Array<ReadonlyArray<unknown>> = [];
  const logger = Logger.make(({ message }) => {
    logs.push(Array.isArray(message) ? message : [message]);
  });
  return { logs, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

it.effect("each finished copy logs its caller, command, size, exit code and phase times", () => {
  const { root, fake, layer, start } = setup();
  const { logs, layer: logging } = capturedLogs();
  const command = `API_TOKEN='s3cret value' bun test ${"packages/api ".repeat(20)}`;
  return Effect.gen(function* () {
    fake.onExec(isCommand(command), { exitCode: 3 });
    const forks = yield* start;
    let jobId = "";
    const shimmed = request(root, { command });
    yield* forks.exec(
      { ...shimmed, environment: { ...shimmed.environment, T3CODE_FORK_CALLER: "bun-shim" } },
      { started: (id) => Effect.sync(() => (jobId = id)), output: () => {} },
    );
    const finished = logs.filter(([text]) => text === "worktree fork job finished");
    expect(finished).toEqual([
      [
        "worktree fork job finished",
        {
          job: jobId,
          caller: "bun-shim",
          platform: "modal",
          command: `API_TOKEN=… bun test ${"packages/api ".repeat(20)}`.slice(0, 159) + "…",
          repository: "acme/widgets",
          cpu: 8,
          memoryMiB: 16384,
          shippedBytes: expect.any(Number),
          uploadedBytes: expect.any(Number),
          exitCode: 3,
          timedOut: false,
          queuedMs: expect.any(Number),
          setupMs: expect.any(Number),
          commandMs: expect.any(Number),
        },
      ],
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, logging)));
});

it.effect("a copy that does not start logs its caller and command", () => {
  const { root, layer, start } = setup();
  const { logs, layer: logging } = capturedLogs();
  return Effect.gen(function* () {
    const forks = yield* start;
    yield* forks.exec(request(root, { size: "huge" }), watcher().observer);
    expect(logs.filter(([text]) => text === "worktree fork copy did not start")).toEqual([
      [
        "worktree fork copy did not start",
        expect.objectContaining({ cwd: root, caller: "fork-exec", command: "bun test" }),
      ],
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, logging)));
});

it.effect("a command past its timeout exits 124 and its copy ends", () => {
  const { root, fake, layer, start } = setup();
  return Effect.gen(function* () {
    fake.onExec(isCommand("bun test"), { exitCode: new Promise<number>(() => {}) });
    const forks = yield* start;
    const streaming = fake.next("stream");
    const { seen, observer } = watcher();
    const fiber = yield* forks
      .exec(request(root, { timeoutSeconds: 60, outputs: [`${root}/dist`] }), observer)
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => streaming);
    yield* TestClock.adjust("60 seconds");
    expect(yield* Fiber.join(fiber)).toMatchObject({
      _tag: "Exited",
      exitCode: 124,
      timedOut: true,
    });
    expect(seen.at(-1)).toBe(
      "stderr [t3] The command timed out, so its outputs were not copied back.\n",
    );
    expect(fake.running().size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a caller that goes away ends its copy", () => {
  const { root, fake, layer, start } = setup();
  return Effect.gen(function* () {
    fake.onExec(isCommand("bun test"), { exitCode: new Promise<number>(() => {}) });
    const forks = yield* start;
    const { started, observer } = watcher();
    const fiber = yield* forks.exec(request(root), observer).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(fake.calls.at(-1)?.op).toBe("terminate");
    expect(fake.running().size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "runs a batch in the thread's worktree, with logs on disk and outputs copied back",
  () => {
    const { root, fake, layer, start } = setup();
    const packed = tempDir("packed");
    NodeFS.mkdirSync(NodePath.join(packed, "coverage"));
    NodeFS.writeFileSync(NodePath.join(packed, "coverage", "lcov.info"), "TN:\n");
    NodeChildProcess.execFileSync("tar", ["-czf", "out.tgz", "coverage"], { cwd: packed });
    return Effect.gen(function* () {
      fake.onExec(isCommand("bun test --shard=1/2"), {
        exitCode: 0,
        chunks: [["stdout", "ok 1\n"]],
      });
      fake.onExec(isCommand("bun test --shard=2/2"), {
        exitCode: 1,
        chunks: [["stderr", "boom\n"]],
      });
      fake.onExec(isStep("t3-outputs"), { exitCode: 0, stdout: "missing.txt\0" });
      fake.downloadFrom(NodePath.join(packed, "out.tgz"));
      const forks = yield* start;
      const input: FleetForkRunInput = {
        jobs: [
          { command: "bun test --shard=1/2", outputs: ["coverage", "missing.txt"] },
          { command: "bun test --shard=2/2" },
        ],
      };
      const started = yield* forks.run(owner, input);
      expect(started.jobs.map((job) => job.state)).toEqual(["queued", "queued"]);
      const done = yield* forks.status(owner, { batchId: started.batchId, waitSeconds: 45 });

      expect(done.state).toBe("finished");
      const [first, second] = done.jobs;
      expect(first).toMatchObject({ state: "exited", exitCode: 0, stdoutTail: "ok 1\n" });
      expect(second).toMatchObject({ state: "exited", exitCode: 1, stderrTail: "boom\n" });
      const logs = first?.state === "exited" ? first.logsUri! : "";
      expect(NodeFS.readFileSync(NodePath.join(logs, "stdout.log"), "utf8")).toBe("ok 1\n");
      expect(first?.state === "exited" && first.outputsProblem).toBe("Not found: missing.txt.");
      const copiedTo = first?.state === "exited" ? first.copiedTo! : "";
      expect(NodeFS.readFileSync(NodePath.join(copiedTo, "coverage", "lcov.info"), "utf8")).toBe(
        "TN:\n",
      );
      // Both jobs ran in the same shipped state, sent from this host once, in the thread's worktree.
      expect(fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);
      expect(fake.calls.filter((call) => call.op === "mount")).toHaveLength(1);
      expect(
        fake.calls
          .filter((call) => call.argv?.[3] === "t3-launch")
          .map((call) => [call.workdir, call.env?.SERVER_ONLY]),
      ).toEqual([
        [root, "yes"],
        [root, "yes"],
      ]);
      expect(fake.running().size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect("outputs over the copy-back limit stay in the copy, with the reason", () => {
  const { fake, layer, start } = setup();
  return Effect.gen(function* () {
    fake.onExec(isStep("t3-outputs"), { exitCode: 4, chunks: [["stderr", "209715200\n"]] });
    const forks = yield* start;
    const { batchId } = yield* forks.run(owner, { jobs: [{ command: "make", outputs: ["dist"] }] });
    const done = yield* forks.status(owner, { batchId, waitSeconds: 45 });
    expect(done.jobs[0]).toMatchObject({
      state: "exited",
      outputsProblem: "The outputs are 200 MiB compressed, over the 100 MiB copy-back limit.",
    });
    expect(done.jobs[0]).not.toHaveProperty("copiedTo");
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("cancelling ends a running job's copy and keeps a queued one from starting", () => {
  const { fake, layer, start } = setup({ maxConcurrent: 1 });
  return Effect.gen(function* () {
    fake.onExec(isCommand("sleep 1000"), { exitCode: new Promise<number>(() => {}) });
    const forks = yield* start;
    const streaming = fake.next("stream");
    const { batchId } = yield* forks.run(owner, {
      jobs: [{ command: "sleep 1000" }, { command: "sleep 1000" }],
    });
    yield* Effect.promise(() => streaming);
    expect((yield* forks.status(owner, { batchId })).jobs.map((job) => job.state)).toEqual([
      "running",
      "queued",
    ]);
    yield* forks.cancel(owner, { batchId });
    const done = yield* forks.status(owner, { batchId, waitSeconds: 45 });
    expect(done).toMatchObject({
      state: "finished",
      jobs: [
        { index: 0, state: "cancelled" },
        { index: 1, state: "cancelled" },
      ],
    });
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(1);
    expect(fake.running().size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("fork-exec and batches share the host's copies first come, first served", () => {
  const { root, fake, layer, start } = setup({ maxConcurrent: 1 });
  return Effect.gen(function* () {
    const first = gate<number>();
    fake.onExec(isCommand("bun test"), { exitCode: first.value });
    const forks = yield* start;
    const { started, observer } = watcher();
    const exec = yield* forks.exec(request(root), observer).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const { batchId } = yield* forks.run(owner, { jobs: [{ command: "make" }] });
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(1);
    first.open(0);
    yield* Fiber.join(exec);
    const done = yield* forks.status(owner, { batchId, waitSeconds: 45 });
    expect(done.jobs[0]).toMatchObject({ state: "exited", exitCode: 0 });
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("refuses bad batches, a fifth running batch, and another thread's batch", () => {
  const { fake, layer, start } = setup();
  return Effect.gen(function* () {
    fake.onExec(isCommand("sleep 1000"), { exitCode: new Promise<number>(() => {}) });
    const forks = yield* start;
    const refused = (input: FleetForkRunInput) =>
      forks.run(owner, input).pipe(
        Effect.flip,
        Effect.map((error) => error.code),
      );
    expect(yield* refused({ jobs: [{ command: "make", cwd: "relative/dir" }] })).toBe(
      "invalid_request",
    );
    expect(yield* refused({ jobs: [{ command: "make", outputs: ["../up"] }] })).toBe(
      "invalid_request",
    );
    expect(yield* refused({ jobs: [{ command: "make", size: "huge" }] })).toBe("invalid_request");
    let batchId = "";
    for (let count = 0; count < 4; count += 1)
      batchId = (yield* forks.run(owner, { jobs: [{ command: "sleep 1000" }] })).batchId;
    expect(yield* refused({ jobs: [{ command: "make" }] })).toBe("invalid_request");
    const stranger = yield* forks
      .status(ThreadId.make("thread-other"), { batchId })
      .pipe(Effect.flip);
    expect(stranger.code).toBe("invalid_request");
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("the sweep ends this host's sandboxes no job owns, and nothing else", () => {
  const { root, fake, layer, start } = setup();
  return Effect.gen(function* () {
    fake.onExec(isCommand("bun test"), { exitCode: new Promise<number>(() => {}) });
    const forks = yield* start;
    const { started, observer } = watcher();
    yield* forks.exec(request(root), observer).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const [running] = fake.running();
    const elsewhere = fake.plant({ purpose: "t3-worktree-fork", host: "env-other", job: "x" });
    const orphan = fake.plant({ purpose: "t3-worktree-fork", host: "env-host", job: "gone" });
    const swept = fake.next("terminate");
    const pruned = fake.nextPrune();
    yield* TestClock.adjust("10 minutes");
    expect((yield* Effect.promise(() => swept)).sandboxId).toBe(orphan);
    expect(fake.running()).toEqual(new Set([running, elsewhere]));
    // Images that no record holds are the platform's to delete; the base the record holds is kept.
    expect(yield* Effect.promise(() => pruned)).toEqual(["im-base"]);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "with two platforms a job runs on the one it names, else the default, each copy says it is one, and each platform prunes only its own bases",
  () => {
    const { root, fake, e2bFake, layer, start } = setup({ e2b: true });
    return Effect.gen(function* () {
      const forks = yield* start;
      const run = (platform?: "modal" | "e2b") =>
        forks.exec(request(root, platform === undefined ? {} : { platform }), watcher().observer);
      expect(yield* run()).toMatchObject({ _tag: "Exited", exitCode: 0 });
      expect(yield* run("e2b")).toMatchObject({ _tag: "Exited", exitCode: 0 });
      expect(yield* run("modal")).toMatchObject({ _tag: "Exited", exitCode: 0 });
      const creates = (on: typeof fake) =>
        on.calls.filter((call) => call.op === "create").map((call) => call.imageId);
      expect([creates(fake), creates(e2bFake)]).toEqual([["im-base", "im-base"], ["e2b-base"]]);
      for (const on of [fake, e2bFake])
        expect(on.calls.find((call) => call.argv?.[3] === "t3-launch")?.env).toMatchObject({
          T3_FORK_COPY: "1",
        });
      const pruned = [fake.nextPrune(), e2bFake.nextPrune()];
      yield* TestClock.adjust("10 minutes");
      expect(yield* Effect.forEach(pruned, (result) => Effect.promise(() => result))).toEqual([
        ["im-base"],
        ["e2b-base"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "on a resizable E2B a command measured before gets what it used, an unseen one the least memory, one naming a size its CPU with the memory it needed, and each finished copy's usage is read",
  () => {
    const { root, stateDir, e2bFake, layer, start } = setup({
      e2b: true,
      e2bUsage: () => ({ samples: 4, cpu: 8, memoryMiB: 16008, peakCpu: 1, peakMemoryMiB: 3000 }),
    });
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "worktree-forks", "copy-sizes.e2b.json"),
      JSON.stringify({
        "bun test": [{ cpu: 2, memoryMiB: 8192 }],
        "bun lint": [{ cpu: 2, memoryMiB: 12288 }],
      }),
    );
    return Effect.gen(function* () {
      const forks = yield* start;
      const run = (overrides: Partial<ForkExecRequest> = {}) =>
        forks.exec(request(root, { platform: "e2b", ...overrides }), watcher().observer);
      const read = e2bFake.next("usage");
      expect(yield* run()).toMatchObject({ _tag: "Exited", exitCode: 0 });
      const creates = () => e2bFake.calls.filter((call) => call.op === "create");
      expect((yield* Effect.promise(() => read)).sandboxId).toBe(
        e2bFake.calls.find((call) => call.op === "exec")?.sandboxId,
      );
      yield* run({ command: "bun run check" });
      yield* run({ size: "large" });
      yield* run({ command: "bun lint", size: "large" });
      expect(creates().map((call) => [call.cpu, call.memoryMiB])).toEqual([
        [2, 8192],
        [8, 8192],
        [8, 8192],
        [8, 12288],
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "a caller that rejoins a memory rerun across a restart gets the rest of the rerun's output, counted on from what the killed copy sent",
  () => {
    const { root, e2bFake, layer, start } = setup({
      e2b: true,
      e2bUsage: () => ({ samples: 0, cpu: 8, memoryMiB: 8000, peakCpu: 0, peakMemoryMiB: 0 }),
    });
    const notice = "[t3] The copy ran out of memory, so the command runs again in a larger one.\n";
    return Effect.gen(function* () {
      let killFirst = (_code: number) => {};
      let endRerun = (_code: number) => {};
      e2bFake.onExec(isCommand("bun run hog"), {
        chunks: [["stdout", "first run\n"]],
        exitCode: new Promise<number>((resolve) => (killFirst = resolve)),
      });
      let following = (_reached: Promise<void>) => {};
      const rerunFollowed = new Promise<Promise<void>>((resolve) => (following = resolve));
      const first = yield* Scope.make();
      const before = yield* start.pipe(Scope.provide(first));
      const { started, observer } = watcher();
      let jobId = "";
      yield* before
        .exec(request(root, { platform: "e2b", command: "bun run hog" }), {
          started: (id) =>
            Effect.sync(() => (jobId = id)).pipe(Effect.andThen(observer.started(id))),
          output: (stream, text) => {
            observer.output(stream, text);
            if (text !== notice) return;
            // The rerun launches after this returns: it runs on, and this server dies following it.
            e2bFake.onExec(isCommand("bun run hog"), {
              chunks: [["stdout", "rerun ok\n"]],
              exitCode: new Promise<number>((resolve) => (endRerun = resolve)),
            });
            following(e2bFake.hold("stream").reached);
          },
        })
        .pipe(Effect.forkDetach);
      yield* Deferred.await(started);
      killFirst(137);
      yield* Effect.promise(() => rerunFollowed.then((reached) => reached));
      yield* Scope.close(first, Exit.void);

      const after = yield* start;
      endRerun(0);
      const { sent, output: rejoined } = rejoiner();
      // The caller had the killed copy's line, the notice, and the rerun's first three bytes.
      const outcome = yield* after.attach(
        jobId,
        { stdout: "first run\n".length + 3, stderr: notice.length },
        rejoined,
      );
      expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 0 });
      expect(sent).toEqual({ stdout: "un ok\n", stderr: "" });
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "on a resizable E2B a copy killed for memory runs its command once more at the most, as the same job, even when it named a size, and one already at the most does not",
  () => {
    const { root, e2bFake, layer, start } = setup({
      e2b: true,
      e2bUsage: () => ({ samples: 0, cpu: 8, memoryMiB: 8000, peakCpu: 0, peakMemoryMiB: 0 }),
    });
    return Effect.gen(function* () {
      let runs = 0;
      e2bFake.onExec(isCommand("bun run hog"), { run: () => (++runs === 1 ? 137 : 0) });
      e2bFake.onExec(isCommand("bun run huge"), { exitCode: 137 });
      const forks = yield* start;
      const { seen, observer } = watcher();
      const outcome = yield* forks.exec(
        request(root, { platform: "e2b", command: "bun run hog" }),
        observer,
      );
      expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 0 });
      expect(seen).toEqual([
        "started true",
        "stderr [t3] The copy ran out of memory, so the command runs again in a larger one.\n",
      ]);
      const huge = () =>
        forks.exec(
          request(root, { platform: "e2b", command: "bun run huge", size: "large" }),
          watcher().observer,
        );
      expect(yield* huge()).toMatchObject({ _tag: "Exited", exitCode: 137 });
      // The kill was learned, so the next run starts at the most and is not run again.
      expect(yield* huge()).toMatchObject({ _tag: "Exited", exitCode: 137 });
      expect(
        e2bFake.calls
          .filter((call) => call.op === "create")
          .map((call) => [call.cpu, call.memoryMiB]),
      ).toEqual([
        [8, 8192],
        [8, 16384],
        [8, 8192],
        [8, 16384],
        [8, 16384],
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect("a job naming a platform this host lacks is refused before any copy exists", () => {
  const { root, fake, layer, start } = setup();
  return Effect.gen(function* () {
    const forks = yield* start;
    const outcome = yield* forks.exec(request(root, { platform: "e2b" }), watcher().observer);
    expect(outcome).toEqual({
      _tag: "Refused",
      message: "This host has no e2b platform for fork jobs; it has modal.",
    });
    expect(fake.calls).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a host without worktree-forks.json, or a cloud box, has no backend", () =>
  Effect.gen(function* () {
    const { root, stateDir, layer } = setup();
    const forksOf = (environment: NodeJS.ProcessEnv) =>
      WorktreeForks.WorktreeForks.pipe(
        Effect.provide(
          WorktreeForks.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
            Layer.provide(layer),
          ),
        ),
      );
    const none = yield* forksOf({});
    expect(none.enabled).toBe(false);
    expect((yield* none.exec(request(root), watcher().observer))._tag).toBe("NotStarted");
    expect((yield* none.run(owner, { jobs: [{ command: "make" }] }).pipe(Effect.flip)).code).toBe(
      "environment_unavailable",
    );
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "worktree-forks.json"),
      JSON.stringify({
        modal: { tokenId: "ak", tokenSecret: "as", imageId: "im" },
        repositories: [],
      }),
    );
    expect((yield* forksOf({ T3CODE_USAGE_HOST_ID: "host" })).enabled).toBe(false);
  }).pipe(Effect.scoped),
);

/** A job record as a run killed mid-command leaves it, for a sandbox `sandboxId`. */
const leftRecord = (
  stateDir: string,
  overrides: Partial<JobRecord> & Pick<JobRecord, "id" | "sandboxId">,
): JobRecord => {
  const record: JobRecord = {
    caller: "fork-exec",
    command: "bun test",
    cwd: "/work/widgets",
    repository: "acme/widgets",
    size: { cpu: 8, memoryMiB: 16384 },
    batch: null,
    startedAt: 0,
    timeoutMs: 60 * 60_000,
    outputs: null,
    logs: NodePath.join(stateDir, "worktree-forks", "tmp", `job-${overrides.id}`),
    ...overrides,
  };
  writeJob(jobsRoot(stateDir), record);
  return record;
};

/** Collects what a rejoining caller is sent, per stream. */
const rejoiner = () => {
  const sent = { stdout: "", stderr: "" };
  return {
    sent,
    output: (stream: "stdout" | "stderr", text: string) => void (sent[stream] += text),
  };
};

it.effect(
  "a fork-exec job in flight across a restart is adopted, its outputs come back once, and its caller rejoins",
  () => {
    const { root, stateDir, fake, layer, start } = setup();
    const output = NodePath.join(tempDir("outputs"), "run");
    return Effect.gen(function* () {
      fake.onExec(isCommand("bun test"), {
        exitCode: 3,
        chunks: [
          ["stdout", "pass 1\n"],
          ["stderr", "warn\n"],
          ["stdout", "pass 2\n"],
        ],
      });
      fake.onExec(isStep("t3-outputs"), { exitCode: 0 });
      fake.downloadFrom(packedArchive({ [`${output}/report.json`]: "done\n" }));
      // The first run dies while it follows the command: its follow never answers.
      fake.hold("stream");
      const first = yield* Scope.make();
      const before = yield* start.pipe(Scope.provide(first));
      const { started, observer } = watcher();
      let jobId = "";
      // As on the socket, the caller's fiber is not the server's to end.
      yield* before
        .exec(request(root, { outputs: [output] }), {
          ...observer,
          started: (id) =>
            Effect.sync(() => (jobId = id)).pipe(Effect.andThen(observer.started(id))),
        })
        .pipe(Effect.forkDetach);
      yield* Deferred.await(started);
      yield* Scope.close(first, Exit.void);
      expect(fake.running().size).toBe(1);

      const after = yield* start;
      const { sent, output: rejoined } = rejoiner();
      // The caller had seen the first line before the socket closed.
      const outcome = yield* after.attach(jobId, { stdout: 7, stderr: 0 }, rejoined);

      expect(outcome).toEqual({ _tag: "Exited", exitCode: 3, timedOut: false, durationMs: 0 });
      expect(sent).toEqual({ stdout: "pass 2\n", stderr: "warn\n" });
      expect(NodeFS.readFileSync(NodePath.join(output, "report.json"), "utf8")).toBe("done\n");
      expect(fake.calls.filter((call) => call.op === "download")).toHaveLength(1);
      expect(fake.calls.filter((call) => call.argv?.[3] === "t3-launch")).toHaveLength(1);
      expect(fake.running().size).toBe(0);
      expect(NodeFS.existsSync(jobDir(jobsRoot(stateDir), jobId))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

/** Outputs as `t3 fork-exec` asks for them, staged in the job's own directory. */
const execOutputs = (stateDir: string, id: string, paths: ReadonlyArray<string>) => ({
  paths,
  root: "/",
  into: NodePath.join(jobDir(jobsRoot(stateDir), id), "outputs"),
  archive: NodePath.join(jobDir(jobsRoot(stateDir), id), "outputs.tgz"),
  place: true as const,
});

it.effect("outputs a run already placed on this host are never placed again", () => {
  const { stateDir, fake, layer, start } = setup();
  const output = NodePath.join(tempDir("outputs"), "run");
  return Effect.gen(function* () {
    fake.onExec(isStep("t3-outputs"), { exitCode: 0 });
    fake.downloadFrom(packedArchive({ [`${output}/report.json`]: "again\n" }));
    const sandboxId = fake.plant({ purpose: "t3-worktree-fork", host: "env-host", job: "job-a" });
    leftRecord(stateDir, {
      id: "job-a",
      sandboxId,
      outputs: execOutputs(stateDir, "job-a", [output]),
    });
    expect(claimCopyBack(jobsRoot(stateDir), "job-a")).toBe(true);
    const forks = yield* start;
    const { sent, output: rejoined } = rejoiner();
    const outcome = yield* forks.attach("job-a", { stdout: 0, stderr: 0 }, rejoined);
    expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 0 });
    expect(sent.stderr).toBe(
      "[t3] The outputs were not copied back: T3 Code restarted while the outputs were coming back, so they were not copied again.\n",
    );
    expect(NodeFS.existsSync(output)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a fork-exec job its socket ends once the server pauses is left for the next run", () => {
  const { root, fake, layer, start } = setup();
  return Effect.gen(function* () {
    fake.onExec(isCommand("bun test"), { exitCode: 0, chunks: [["stdout", "ok\n"]] });
    const following = fake.hold("stream");
    const first = yield* Scope.make();
    const before = yield* start.pipe(Scope.provide(first));
    const { started, observer } = watcher();
    let jobId = "";
    const caller = yield* before
      .exec(request(root), {
        ...observer,
        started: (id) => Effect.sync(() => (jobId = id)).pipe(Effect.andThen(observer.started(id))),
      })
      .pipe(Effect.forkDetach);
    yield* Deferred.await(started);
    yield* Effect.promise(() => following.reached);
    // Shutdown pauses forks, then ends each caller's request as it closes the socket.
    yield* before.pause;
    yield* Fiber.interrupt(caller);
    yield* Scope.close(first, Exit.void);
    expect(fake.calls.some((call) => call.op === "terminate")).toBe(false);

    const after = yield* start;
    const outcome = yield* after.attach(jobId, { stdout: 0, stderr: 0 }, () => {});
    expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 0 });
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "a run killed while downloading outputs leaves them for the run that adopts the job",
  () => {
    const { root, fake, layer, start } = setup();
    const output = NodePath.join(tempDir("outputs"), "run");
    return Effect.gen(function* () {
      fake.onExec(isCommand("bun test"), { exitCode: 0 });
      fake.onExec(isStep("t3-outputs"), { exitCode: 0 });
      fake.downloadFrom(packedArchive({ [`${output}/report.json`]: "done\n" }));
      const downloading = fake.hold("download");
      const first = yield* Scope.make();
      const before = yield* start.pipe(Scope.provide(first));
      let jobId = "";
      yield* before
        .exec(request(root, { outputs: [output] }), {
          started: (id) => Effect.sync(() => (jobId = id)),
          output: () => {},
        })
        .pipe(Effect.forkDetach);
      yield* Effect.promise(() => downloading.reached);
      yield* Scope.close(first, Exit.void);

      const after = yield* start;
      const outcome = yield* after.attach(jobId, { stdout: 0, stderr: 0 }, () => {});
      expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 0 });
      expect(NodeFS.readFileSync(NodePath.join(output, "report.json"), "utf8")).toBe("done\n");
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "an adopted job whose command exited by its deadline keeps its exit code and outputs",
  () => {
    const { stateDir, fake, layer, start } = setup();
    const output = NodePath.join(tempDir("outputs"), "run");
    return Effect.gen(function* () {
      fake.onExec(isStep("t3-outputs"), { exitCode: 0 });
      fake.downloadFrom(packedArchive({ [`${output}/report.json`]: "done\n" }));
      const sandboxId = fake.plant(
        { purpose: "t3-worktree-fork", host: "env-host", job: "job-late" },
        { exitCode: 0, chunks: [["stdout", "ok\n"]] },
      );
      // The server came back after the job's deadline, which its command beat.
      leftRecord(stateDir, {
        id: "job-late",
        sandboxId,
        startedAt: -120_000,
        timeoutMs: 60_000,
        outputs: execOutputs(stateDir, "job-late", [output]),
      });
      const forks = yield* start;
      const { sent, output: rejoined } = rejoiner();
      const outcome = yield* forks.attach("job-late", { stdout: 0, stderr: 0 }, rejoined);
      expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 0, timedOut: false });
      expect(sent).toEqual({ stdout: "ok\n", stderr: "" });
      expect(NodeFS.readFileSync(NodePath.join(output, "report.json"), "utf8")).toBe("done\n");
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect("a job in flight across a restart is followed on the platform it ran on", () => {
  const { stateDir, fake, e2bFake, layer, start } = setup({ e2b: true });
  return Effect.gen(function* () {
    const sandboxId = e2bFake.plant(
      { purpose: "t3-worktree-fork", host: "env-host", job: "job-e2b" },
      { exitCode: 4, chunks: [["stdout", "on e2b\n"]] },
    );
    leftRecord(stateDir, { id: "job-e2b", sandboxId, platform: "e2b" });
    const forks = yield* start;
    const { sent, output } = rejoiner();
    const outcome = yield* forks.attach("job-e2b", { stdout: 0, stderr: 0 }, output);
    expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 4 });
    expect(sent.stdout).toBe("on e2b\n");
    expect(fake.calls.some((call) => call.op === "stream")).toBe(false);
    expect(e2bFake.running().size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "a batch in flight across a restart answers status and copies its outputs back once",
  () => {
    const { fake, layer, start } = setup();
    const packed = tempDir("packed");
    NodeFS.mkdirSync(NodePath.join(packed, "coverage"));
    NodeFS.writeFileSync(NodePath.join(packed, "coverage", "lcov.info"), "TN:\n");
    NodeChildProcess.execFileSync("tar", ["-czf", "out.tgz", "coverage"], { cwd: packed });
    return Effect.gen(function* () {
      fake.onExec(isCommand("bun test"), { exitCode: 1, chunks: [["stderr", "boom\n"]] });
      fake.onExec(isStep("t3-outputs"), { exitCode: 0 });
      fake.downloadFrom(NodePath.join(packed, "out.tgz"));
      fake.hold("stream");
      const following = fake.next("stream");
      const first = yield* Scope.make();
      const before = yield* start.pipe(Scope.provide(first));
      const { batchId } = yield* before.run(owner, {
        jobs: [{ command: "bun test", outputs: ["coverage"] }],
      });
      yield* Effect.promise(() => following);
      yield* Scope.close(first, Exit.void);
      // A server shutting down leaves the copy for the next run.
      expect(fake.calls.some((call) => call.op === "terminate")).toBe(false);

      const after = yield* start;
      const done = yield* after.status(owner, { batchId, waitSeconds: 45 });
      expect(done).toMatchObject({
        state: "finished",
        jobs: [{ index: 0, state: "exited", exitCode: 1, stderrTail: "boom\n" }],
      });
      const copiedTo = done.jobs[0]?.state === "exited" ? done.jobs[0].copiedTo! : "";
      expect(NodeFS.readFileSync(NodePath.join(copiedTo, "coverage", "lcov.info"), "utf8")).toBe(
        "TN:\n",
      );
      expect(fake.calls.filter((call) => call.op === "download")).toHaveLength(1);
      expect(fake.running().size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect("a record whose sandbox is gone fails its job, and a queued job fails too", () => {
  const { stateDir, fake, layer, start } = setup();
  return Effect.gen(function* () {
    leftRecord(stateDir, { id: "job-gone", sandboxId: "sb-gone" });
    const resultsDir = NodePath.join(stateDir, "fork-results", "batch-1");
    leftRecord(stateDir, {
      id: "batch-1-0",
      sandboxId: "sb-gone-too",
      caller: "fork-run",
      batch: { id: "batch-1", owner, index: 0 },
      logs: NodePath.join(resultsDir, "job-0"),
    });
    writeBatch(resultsDir, {
      owner,
      jobs: [
        { index: 0, state: "running" },
        { index: 1, state: "queued" },
      ],
      finishedAt: null,
    });
    const forks = yield* start;
    expect(yield* forks.attach("job-gone", { stdout: 0, stderr: 0 }, () => {})).toEqual({
      _tag: "Lost",
      message: "Its Modal sandbox ended while T3 Code restarted.",
    });
    expect(yield* forks.status(owner, { batchId: "batch-1", waitSeconds: 45 })).toEqual({
      batchId: "batch-1",
      state: "finished",
      jobs: [
        { index: 0, state: "failed", message: "Its Modal sandbox ended while T3 Code restarted." },
        { index: 1, state: "failed", message: "T3 Code restarted before this job's copy started." },
      ],
    });
    expect(NodeFS.readdirSync(jobsRoot(stateDir))).toEqual([]);
    expect(fake.calls.some((call) => call.op === "stream")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("at start the sweep ends sandboxes no record owns and keeps adopted ones", () => {
  const { stateDir, fake, layer, start } = setup();
  return Effect.gen(function* () {
    const kept = fake.plant({ purpose: "t3-worktree-fork", host: "env-host", job: "job-kept" });
    const orphan = fake.plant({ purpose: "t3-worktree-fork", host: "env-host", job: "job-orphan" });
    leftRecord(stateDir, { id: "job-kept", sandboxId: kept });
    fake.hold("stream");
    const swept = fake.next("terminate");
    yield* start;
    expect((yield* Effect.promise(() => swept)).sandboxId).toBe(orphan);
    expect(fake.running()).toEqual(new Set([kept]));
  }).pipe(Effect.scoped, Effect.provide(layer));
});

/** What each `t3-inputs` step unpacked: every archive it was given, listed and read back. */
const unpackedInputs = (fake: ReturnType<typeof makeFakeSandboxes>) => {
  const unpacked: Array<ReadonlyArray<string>> = [];
  fake.onExec(isStep("t3-inputs"), {
    run: (argv, uploaded) => {
      unpacked.push(
        argv.slice(4).map((path) => {
          const dir = tempDir("unpacked");
          NodeChildProcess.execFileSync("tar", ["-xzf", uploaded.get(path)!, "-C", dir]);
          return NodeChildProcess.execFileSync(
            "find",
            [".", "-type", "f", "-exec", "cat", "{}", ";"],
            {
              cwd: dir,
              encoding: "utf8",
            },
          );
        }),
      );
      return 0;
    },
  });
  return unpacked;
};

const callsOf = (fake: ReturnType<typeof makeFakeSandboxes>, op: string, from = 0) =>
  fake.calls.slice(from).filter((call) => call.op === op);

it.effect("a second job with the same state and inputs uploads nothing from this host", () => {
  const { root, fake, layer, start } = setup();
  const { logs, layer: logging } = capturedLogs();
  const inputs = tempDir("inputs");
  const snapshot = NodePath.join(inputs, "snapshot");
  NodeFS.mkdirSync(snapshot);
  NodeFS.writeFileSync(NodePath.join(snapshot, "moment.json"), '{"moment":1}\n');
  const owners = NodePath.join(inputs, "owners.json");
  NodeFS.writeFileSync(owners, "[1]\n");
  return Effect.gen(function* () {
    const unpacked = unpackedInputs(fake);
    const forks = yield* start;
    const run = () => forks.exec(request(root, { inputs: [snapshot, owners] }), watcher().observer);

    expect(yield* run()).toMatchObject({ _tag: "Exited", exitCode: 0 });
    expect(callsOf(fake, "upload")).toHaveLength(3);
    expect(callsOf(fake, "saveDirectory")).toHaveLength(3);

    const second = fake.calls.length;
    expect(yield* run()).toMatchObject({ _tag: "Exited", exitCode: 0 });
    expect(callsOf(fake, "upload", second)).toEqual([]);
    expect(callsOf(fake, "mount", second)).toHaveLength(3);
    // The same content as the first job's, from the mounted copies.
    expect(unpacked[1]).toEqual(unpacked[0]);
    expect(unpacked[1]).toEqual(['{"moment":1}\n', "[1]\n"]);
    const apply = fake.calls.slice(second).find((call) => call.argv?.[3] === "t3-apply");
    expect(apply?.argv?.[4]).toMatch(/^\/tmp\/t3-cache\/[0-9a-f]{64}\/archive$/);

    // Only what changed goes up again.
    NodeFS.writeFileSync(owners, "[2]\n");
    const third = fake.calls.length;
    yield* run();
    expect(callsOf(fake, "upload", third)).toHaveLength(1);
    expect(unpacked[2]).toEqual(['{"moment":1}\n', "[2]\n"]);

    const finished = logs.filter(([text]) => text === "worktree fork job finished");
    expect(
      finished.map(([, fields]) => (fields as { uploadedBytes: number }).uploadedBytes),
    ).toEqual([expect.any(Number), 0, expect.any(Number)]);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, logging)));
});

it.effect("jobs that need the same new content at once upload it once", () => {
  const { root, fake, layer, start } = setup();
  const input = NodePath.join(tempDir("inputs"), "policy.json");
  NodeFS.writeFileSync(input, "{}\n");
  return Effect.gen(function* () {
    const unpacked = unpackedInputs(fake);
    const forks = yield* start;
    const creating = fake.holdAll("create");
    const jobs = yield* Effect.all(
      Array.from({ length: 4 }, () =>
        forks.exec(request(root, { inputs: [input] }), watcher().observer),
      ),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    // Every job has its copy before any uploads, so all four need the content at once.
    yield* Effect.promise(() => creating.reached(4));
    creating.open();
    const outcomes = yield* Fiber.join(jobs);

    expect(outcomes.map((outcome) => outcome._tag)).toEqual([
      "Exited",
      "Exited",
      "Exited",
      "Exited",
    ]);
    // One for the state and one for the input, then the other three mount both.
    expect(callsOf(fake, "upload")).toHaveLength(2);
    expect(callsOf(fake, "saveDirectory")).toHaveLength(2);
    expect(callsOf(fake, "mount")).toHaveLength(6);
    expect(unpacked).toEqual(Array.from({ length: 4 }, () => ["{}\n"]));
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("an upload cut short is never served to another job", () => {
  const { root, fake, layer, start } = setup();
  return Effect.gen(function* () {
    const forks = yield* start;

    // The stream broke and the upload failed: nothing ran, and nothing was kept.
    fake.failNext("upload", new Error("stream reset"));
    const failed = yield* forks.exec(request(root), watcher().observer);
    expect(failed._tag === "NotStarted" ? failed.message : failed._tag).toMatch(
      /could not receive this worktree's state/,
    );

    // The upload "succeeded" but landed garbled: its check fails, so it goes up again directly.
    fake.garbleNextUpload();
    const garbled = fake.calls.length;
    expect(yield* forks.exec(request(root), watcher().observer)).toMatchObject({
      _tag: "Exited",
    });
    expect(labels(fake).slice(garbled, garbled + 5)).toEqual([
      "create",
      "upload",
      "t3-verify",
      "upload",
      "t3-apply",
    ]);
    expect(fake.calls.slice(garbled).find((call) => call.argv?.[3] === "t3-apply")?.argv?.[4]).toBe(
      "/tmp/t3-state.tar",
    );
    expect(callsOf(fake, "saveDirectory")).toEqual([]);

    // So the next job uploads its own, which is the first one kept.
    const next = fake.calls.length;
    yield* forks.exec(request(root), watcher().observer);
    expect(callsOf(fake, "upload", next)).toHaveLength(1);
    expect(callsOf(fake, "mount", next)).toEqual([]);
    expect(callsOf(fake, "saveDirectory", next)).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

/** This host's processes as they run, with `around` wrapped about each. */
const watchedRunner = (
  around: (
    input: ProcessRunner.ProcessRunInput,
    run: ReturnType<ProcessRunner.ProcessRunner["Service"]["run"]>,
  ) => ReturnType<ProcessRunner.ProcessRunner["Service"]["run"]>,
) =>
  Layer.effect(
    ProcessRunner.ProcessRunner,
    Effect.gen(function* () {
      const real = yield* ProcessRunner.ProcessRunner;
      return ProcessRunner.ProcessRunner.of({
        ...real,
        run: (input) => around(input, real.run(input)),
      });
    }),
  );

it.effect("an input torn while tar packs it is used by its job and never cached", () => {
  const { root, fake, layer, start } = setup();
  const input = NodePath.join(tempDir("inputs"), "policy.json");
  NodeFS.writeFileSync(input, '{"allow":true}\n');
  // A formatter's truncate-then-write: tar reads the file empty, and it is whole again after.
  let tear = true;
  const tearing = watchedRunner((process, run) =>
    tear && process.command === "tar" && process.stdin === `${input.slice(1)}\0`
      ? Effect.sync(() => NodeFS.writeFileSync(input, "")).pipe(
          Effect.andThen(run),
          Effect.ensuring(Effect.sync(() => NodeFS.writeFileSync(input, '{"allow":true}\n'))),
        )
      : run,
  );
  return Effect.gen(function* () {
    const unpacked = unpackedInputs(fake);
    const forks = yield* start;
    const stages = () =>
      callsOf(fake, "saveDirectory").filter((call) =>
        call.argv?.[0]?.startsWith("/tmp/t3-cache-stage/"),
      );

    expect(yield* forks.exec(request(root, { inputs: [input] }), watcher().observer)).toMatchObject(
      {
        _tag: "Exited",
      },
    );
    expect(unpacked[0]).toEqual([""]);
    // Only the worktree's state was kept; the torn input went to its own job alone.
    expect(stages()).toHaveLength(1);

    tear = false;
    const next = fake.calls.length;
    yield* forks.exec(request(root, { inputs: [input] }), watcher().observer);
    expect(unpacked[1]).toEqual(['{"allow":true}\n']);
    expect(callsOf(fake, "upload", next)).toHaveLength(1);
    expect(stages()).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(tearing.pipe(Layer.provideMerge(layer))));
});

it.effect("a job waiting for a copy runs the worktree as it was sent, not as it is later", () => {
  const { root, fake, layer, start } = setup({ maxConcurrent: 1 });
  let packs = 0;
  const packed = Deferred.makeUnsafe<void>();
  // Settles once the second job's state is packed, as it is sent.
  const watching = watchedRunner((process, run) =>
    process.command === "tar" && process.args[1]?.endsWith("state.tar")
      ? run.pipe(
          Effect.tap(() => (++packs === 2 ? Deferred.succeed(packed, undefined) : Effect.void)),
        )
      : run,
  );
  return Effect.gen(function* () {
    const applied: Array<string> = [];
    fake.onExec(isStep("t3-apply"), {
      run: (argv, uploaded) => {
        const dir = tempDir("applied");
        NodeChildProcess.execFileSync("tar", ["-xf", uploaded.get(argv[4]!)!, "-C", dir]);
        applied.push(
          NodeChildProcess.execFileSync(
            "tar",
            ["-xOzf", NodePath.join(dir, "delta.tgz"), "a.txt"],
            {
              encoding: "utf8",
            },
          ),
        );
        return 0;
      },
    });
    const forks = yield* start;
    const holding = fake.hold("stream");
    const first = yield* forks.exec(request(root), watcher().observer).pipe(Effect.forkChild);
    yield* Effect.promise(() => holding.reached);

    NodeFS.writeFileSync(NodePath.join(root, "a.txt"), "as sent\n");
    const second = yield* forks.exec(request(root), watcher().observer).pipe(Effect.forkChild);
    yield* Deferred.await(packed);
    // The second job waits for the only copy slot while its worktree moves on.
    NodeFS.writeFileSync(NodePath.join(root, "a.txt"), "edited after\n");
    holding.open();
    yield* Fiber.join(first);
    expect(yield* Fiber.join(second)).toMatchObject({ _tag: "Exited" });

    expect(applied).toEqual(["edited\n", "as sent\n"]);
  }).pipe(Effect.scoped, Effect.provide(watching.pipe(Layer.provideMerge(layer))));
});

/** Two other sandboxes on the E2B account: a chat's and another home host's copy. */
const plantOthers = (e2bFake: ReturnType<typeof makeFakeSandboxes>) => [
  e2bFake.plant({ purpose: "t3-chat" }),
  e2bFake.plant({ purpose: "t3-worktree-fork", host: "env-other", job: "j" }),
];

it.effect("E2B copies take only the room other sandboxes on the account leave", () => {
  const { root, e2bFake, layer, start } = setup({ e2b: true, e2bRoom: 3 });
  return Effect.gen(function* () {
    const [chat] = plantOthers(e2bFake);
    const first = gate<number>();
    e2bFake.onExec(isCommand("bun test"), { exitCode: first.value });
    const forks = yield* start;
    const e2bJob = () => forks.exec(request(root, { platform: "e2b" }), watcher().observer);
    const running = watcher();
    yield* forks.exec(request(root, { platform: "e2b" }), running.observer).pipe(Effect.forkChild);
    yield* Deferred.await(running.started);
    const created = () => e2bFake.calls.filter((call) => call.op === "create").length;
    yield* TestClock.adjust("11 seconds");
    const counted = e2bFake.next("count");
    const second = yield* e2bJob().pipe(Effect.forkChild);
    yield* Effect.promise(() => counted);
    yield* TestClock.adjust("30 seconds");
    expect(created()).toBe(1);

    yield* Effect.promise(() => e2bFake.port.terminate(chat!));
    yield* TestClock.adjust("30 seconds");
    first.open(0);
    expect(yield* Fiber.join(second)).toMatchObject({ _tag: "Exited", exitCode: 0 });
    expect(created()).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a count that fails leaves the room as it was until a count succeeds", () => {
  const { root, e2bFake, layer, start } = setup({ e2b: true, e2bRoom: 3 });
  return Effect.gen(function* () {
    const [chat] = plantOthers(e2bFake);
    const first = gate<number>();
    e2bFake.onExec(isCommand("bun test"), { exitCode: first.value });
    const forks = yield* start;
    const running = watcher();
    yield* forks.exec(request(root, { platform: "e2b" }), running.observer).pipe(Effect.forkChild);
    yield* Deferred.await(running.started);
    const created = () => e2bFake.calls.filter((call) => call.op === "create").length;
    yield* TestClock.adjust("11 seconds");
    const counted = e2bFake.next("count");
    const second = yield* forks
      .exec(request(root, { platform: "e2b" }), watcher().observer)
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => counted);

    yield* Effect.promise(() => e2bFake.port.terminate(chat!));
    e2bFake.failNext("count", new Error("E2B is down"));
    yield* TestClock.adjust("30 seconds");
    expect(created()).toBe(1);

    yield* TestClock.adjust("30 seconds");
    first.open(0);
    expect(yield* Fiber.join(second)).toMatchObject({ _tag: "Exited", exitCode: 0 });
    expect(created()).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a copy E2B refuses for want of room is retried instead of refused", () => {
  const { root, e2bFake, layer, start } = setup({ e2b: true });
  return Effect.gen(function* () {
    e2bFake.failNext("create", new SandboxesBusy({ cause: new Error("429") }));
    const forks = yield* start;
    const refused = e2bFake.next("create");
    const job = yield* forks
      .exec(request(root, { platform: "e2b" }), watcher().observer)
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => refused);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(job)).toMatchObject({ _tag: "Exited", exitCode: 0 });
    expect(e2bFake.calls.filter((call) => call.op === "create")).toHaveLength(2);
    expect(e2bFake.running().size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "a copy E2B cannot place for its base's missing files drops that base and rebuilds it",
  () => {
    const { root, stateDir, e2bFake, layer, start } = setup({ e2b: true });
    return Effect.gen(function* () {
      e2bFake.failNext(
        "create",
        Object.assign(
          new SandboxError("500: Failed to place sandbox: sandbox files for 'e2b-base' not found"),
          { statusCode: 500 },
        ),
      );
      const rebuild = e2bFake.hold("create");
      const deleted = e2bFake.next("deleteImage");
      const forks = yield* start;
      const outcome = yield* forks.exec(request(root, { platform: "e2b" }), watcher().observer);

      expect(outcome._tag).toBe("NotStarted");
      const record = JSON.parse(
        NodeFS.readFileSync(
          NodePath.join(stateDir, "worktree-forks", "acme__widgets.e2b.json"),
          "utf8",
        ),
      );
      expect(record.bases).toEqual([]);
      expect(yield* Effect.promise(() => deleted)).toEqual({
        op: "deleteImage",
        imageId: "e2b-base",
      });
      yield* Effect.promise(() => rebuild.reached);
      expect(e2bFake.calls.at(-1)).toMatchObject({
        op: "create",
        imageId: "tpl",
        tags: { job: "base-e2b-acme__widgets" },
      });
      rebuild.open();
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

const localFirst = { cpuBelow: 30, ioBelow: 10, memoryBelow: 5, maxPerMinute: 2 };

/** A call from a named caller; the bun shim and `light` are the local-first ones. */
const callerRequest = (root: string, caller: string, overrides: Partial<ForkExecRequest> = {}) =>
  request(root, {
    ...overrides,
    environment: { ...request(root).environment, T3CODE_FORK_CALLER: caller },
  });

const shimRequest = (root: string, overrides: Partial<ForkExecRequest> = {}) =>
  callerRequest(root, "bun-shim", overrides);

it.effect("a shim job stays local while the host is under every pressure ceiling", () => {
  const { root, fake, layer, start, pressure } = setup({ localFirst });
  return Effect.gen(function* () {
    pressure.reading = { cpu: 29.9, io: 9.9, memory: 4.9 };
    const forks = yield* start;
    expect(yield* forks.exec(shimRequest(root), watcher().observer)).toEqual({
      _tag: "Local",
    });
    expect(fake.calls).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a shim job goes to a copy once any one pressure reaches its ceiling", () => {
  const { root, fake, layer, start, pressure } = setup({
    localFirst: { ...localFirst, maxPerMinute: 100 },
  });
  return Effect.gen(function* () {
    const forks = yield* start;
    for (const busy of [
      { cpu: 30, io: 0, memory: 0 },
      { cpu: 0, io: 10, memory: 0 },
      { cpu: 0, io: 0, memory: 5 },
    ]) {
      pressure.reading = busy;
      expect(yield* forks.exec(shimRequest(root), watcher().observer)).toMatchObject({
        _tag: "Exited",
      });
    }
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(3);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a burst of shim jobs is held to the per-minute budget, which refills", () => {
  const { root, fake, layer, start } = setup({ localFirst });
  return Effect.gen(function* () {
    const forks = yield* start;
    const outcome = () => forks.exec(shimRequest(root), watcher().observer);
    expect((yield* outcome())._tag).toBe("Local");
    yield* TestClock.adjust("30 seconds");
    expect((yield* outcome())._tag).toBe("Local");
    expect((yield* outcome())._tag).toBe("Exited");
    yield* TestClock.adjust("30 seconds");
    expect((yield* outcome())._tag).toBe("Local");
    expect((yield* outcome())._tag).toBe("Exited");
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("only the bun shim without a named platform is local-first", () => {
  const { root, fake, e2bFake, layer, start } = setup({ localFirst, e2b: true });
  return Effect.gen(function* () {
    const forks = yield* start;
    expect(yield* forks.exec(request(root), watcher().observer)).toMatchObject({ _tag: "Exited" });
    expect(
      yield* forks.exec(shimRequest(root, { platform: "e2b" }), watcher().observer),
    ).toMatchObject({ _tag: "Exited" });
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(1);
    expect(e2bFake.calls.filter((call) => call.op === "create")).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a light job is kept local under low pressure and copied under high pressure", () => {
  const { root, fake, layer, start, pressure } = setup({
    localFirst: { ...localFirst, maxPerMinute: 100 },
  });
  return Effect.gen(function* () {
    const forks = yield* start;
    const light = () => forks.exec(callerRequest(root, "light"), watcher().observer);
    pressure.reading = { cpu: 5, io: 1, memory: 1 };
    expect(yield* light()).toEqual({ _tag: "Local" });
    expect(fake.calls).toEqual([]);
    pressure.reading = { cpu: 60, io: 1, memory: 1 };
    expect(yield* light()).toMatchObject({ _tag: "Exited" });
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("an unknown caller is copied even when the host is calm", () => {
  const { root, fake, layer, start, pressure } = setup({ localFirst });
  return Effect.gen(function* () {
    pressure.reading = { cpu: 0, io: 0, memory: 0 };
    const forks = yield* start;
    expect(
      yield* forks.exec(callerRequest(root, "from-the-future"), watcher().observer),
    ).toMatchObject({ _tag: "Exited" });
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a shim job goes to a copy when the host's pressure cannot be read", () => {
  const { root, fake, layer, start, pressure } = setup({ localFirst });
  return Effect.gen(function* () {
    pressure.reading = null;
    const forks = yield* start;
    expect(yield* forks.exec(shimRequest(root), watcher().observer)).toMatchObject({
      _tag: "Exited",
    });
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "a job waiting for E2B room gives up after a minute for the bun shim and light callers, half an hour otherwise",
  () => {
    const { root, e2bFake, layer, start } = setup({ e2b: true, e2bRoom: 3 });
    return Effect.gen(function* () {
      plantOthers(e2bFake);
      e2bFake.plant({ purpose: "t3-chat" });
      const forks = yield* start;
      const noRoom = {
        _tag: "NotStarted",
        message: "E2B has no room for another copy right now.",
      };
      for (const caller of ["bun-shim", "light"]) {
        const counted = e2bFake.next("count");
        const quick = yield* forks
          .exec(callerRequest(root, caller, { platform: "e2b" }), watcher().observer)
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => counted);
        yield* TestClock.adjust("60 seconds");
        expect(yield* Fiber.join(quick)).toEqual(noRoom);
      }

      const recounted = e2bFake.next("count");
      const other = yield* forks
        .exec(request(root, { platform: "e2b" }), watcher().observer)
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => recounted);
      yield* TestClock.adjust("60 seconds");
      expect(other.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("30 minutes");
      expect(yield* Fiber.join(other)).toEqual(noRoom);
      expect(e2bFake.calls.filter((call) => call.op === "create")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

const E2B_ROOM = 3;

const fillE2b = (e2bFake: ReturnType<typeof makeFakeSandboxes>) => {
  for (let taken = 0; taken < E2B_ROOM; taken++) e2bFake.plant({ purpose: "t3-chat" });
};

const pastCountCache = "11 seconds";

it.effect(
  "a job that names no platform starts on another platform with room when the default's has none, and logs the move",
  () => {
    const { root, fake, e2bFake, layer, start } = setup({
      e2b: true,
      e2bDefault: true,
      e2bRoom: E2B_ROOM,
    });
    const { logs, layer: logging } = capturedLogs();
    return Effect.gen(function* () {
      fillE2b(e2bFake);
      const forks = yield* start;
      expect(yield* forks.exec(request(root), watcher().observer)).toMatchObject({
        _tag: "Exited",
        exitCode: 0,
      });
      expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(1);
      expect(e2bFake.calls.filter((call) => call.op === "create")).toEqual([]);
      expect(logs.filter(([text]) => text === "worktree fork job overflowed")).toEqual([
        ["worktree fork job overflowed", expect.objectContaining({ from: "e2b", to: "modal" })],
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, logging)));
  },
);

it.effect("a job that names a platform never moves to another, however full its own is", () => {
  const { root, fake, e2bFake, layer, start } = setup({
    e2b: true,
    e2bDefault: true,
    e2bRoom: E2B_ROOM,
  });
  return Effect.gen(function* () {
    fillE2b(e2bFake);
    const forks = yield* start;
    const counted = e2bFake.next("count");
    const job = yield* forks
      .exec(request(root, { platform: "e2b" }), watcher().observer)
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => counted);
    yield* TestClock.adjust("60 seconds");
    yield* TestClock.adjust("30 minutes");
    expect(yield* Fiber.join(job)).toEqual({
      _tag: "NotStarted",
      message: "E2B has no room for another copy right now.",
    });
    expect(fake.calls.filter((call) => call.op === "create")).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "a job that names no platform waits for the default's room when no other platform has a base",
  () => {
    const { root, stateDir, fake, e2bFake, layer, start } = setup({
      e2b: true,
      e2bDefault: true,
      e2bRoom: 1,
    });
    const { logs, layer: logging } = capturedLogs();
    return Effect.gen(function* () {
      NodeFS.rmSync(NodePath.join(stateDir, "worktree-forks", "acme__widgets.modal.json"));
      const first = gate<number>();
      e2bFake.onExec(isCommand("bun test"), { exitCode: first.value });
      const forks = yield* start;
      const holding = watcher();
      const holder = yield* forks
        .exec(request(root, { platform: "e2b" }), holding.observer)
        .pipe(Effect.forkChild);
      yield* Deferred.await(holding.started);
      yield* TestClock.adjust(pastCountCache);
      const counted = e2bFake.next("count");
      const waiter = yield* forks.exec(request(root), watcher().observer).pipe(Effect.forkChild);
      yield* Effect.promise(() => counted);
      first.open(0);
      expect(yield* Fiber.join(waiter)).toMatchObject({ _tag: "Exited", exitCode: 0 });
      yield* Fiber.join(holder);
      expect(e2bFake.calls.filter((call) => call.op === "create")).toHaveLength(2);
      expect(fake.calls).toEqual([]);
      expect(logs.filter(([text]) => text === "worktree fork job overflowed")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, logging)));
  },
);

it("a job that names no platform takes the default's lane while it has room, else the first other with room, else the default's to wait on", () => {
  const lane = (kind: string, startsNow: boolean) => ({ kind, startsNow });
  type TestLane = ReturnType<typeof lane>;
  const pick = (...lanes: readonly [TestLane, ...Array<TestLane>]) =>
    WorktreeForks.laneForUnnamedJob(lanes).kind;
  expect(pick(lane("e2b", true), lane("modal", true))).toBe("e2b");
  expect(pick(lane("e2b", false), lane("modal", true))).toBe("modal");
  expect(pick(lane("e2b", false), lane("modal", false))).toBe("e2b");
  expect(pick(lane("e2b", false), lane("modal", false), lane("gcp", true))).toBe("gcp");
});

it.effect("a copy retrying a busy start gives up the host-wide slot while it waits", () => {
  const { root, fake, e2bFake, layer, start } = setup({ e2b: true, maxConcurrent: 1 });
  return Effect.gen(function* () {
    e2bFake.failNext("create", new SandboxesBusy({ cause: new Error("429") }));
    const forks = yield* start;
    const refused = e2bFake.next("create");
    const waiting = yield* forks
      .exec(request(root, { platform: "e2b" }), watcher().observer)
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => refused);
    expect(yield* forks.exec(request(root), watcher().observer)).toMatchObject({
      _tag: "Exited",
    });
    expect(fake.calls.filter((call) => call.op === "create")).toHaveLength(1);
    expect(e2bFake.calls.filter((call) => call.op === "create")).toHaveLength(1);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(waiting)).toMatchObject({ _tag: "Exited", exitCode: 0 });
    expect(e2bFake.calls.filter((call) => call.op === "create")).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("a job adopted into a full E2B pool does not wait for room", () => {
  const { stateDir, e2bFake, layer, start } = setup({ e2b: true, e2bRoom: 1 });
  return Effect.gen(function* () {
    plantOthers(e2bFake);
    const sandboxId = e2bFake.plant(
      { purpose: "t3-worktree-fork", host: "env-host", job: "job-e2b" },
      { exitCode: 4, chunks: [["stdout", "on e2b\n"]] },
    );
    leftRecord(stateDir, { id: "job-e2b", sandboxId, platform: "e2b" });
    const forks = yield* start;
    const { sent, output } = rejoiner();
    const outcome = yield* forks.attach("job-e2b", { stdout: 0, stderr: 0 }, output);
    expect(outcome).toMatchObject({ _tag: "Exited", exitCode: 4 });
    expect(sent.stdout).toBe("on e2b\n");
  }).pipe(Effect.scoped, Effect.provide(layer));
});
