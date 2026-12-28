// oxlint-disable effecttsgo/node-builtin-import -- real git plays the host, and the build script runs under real sh.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  afterBuild,
  backingOff,
  type ForkBaseRecord,
  makeBases,
  pickBase,
  rebuildDue,
  refreshDue,
  sourceAfterBuild,
  withoutBase,
} from "./worktreeForkBases.ts";
import {
  baseKey,
  type E2bPlatform,
  type ForkRepository,
  SandboxesBusy,
  type WorktreeForksHost,
} from "./worktreeForksConfig.ts";
import { gate, isCommand, isStep, makeFakeSandboxes } from "./worktreeForksTestkit.ts";
import type { Checkout } from "./worktreeForkShip.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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

const commit = (repo: string, file: string, text: string) => {
  NodeFS.writeFileSync(NodePath.join(repo, file), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", `write ${file}`);
  return git(repo, "rev-parse", "HEAD");
};

/** Runs a sandbox step on this machine, reading the archive it was uploaded with. */
const runLocally = (argv: ReadonlyArray<string>, uploaded: ReadonlyMap<string, string>) => {
  const local = argv.map((arg) => uploaded.get(arg) ?? arg);
  try {
    NodeChildProcess.execFileSync(local[0]!, local.slice(1), { stdio: "pipe" });
    return 0;
  } catch (error) {
    return (error as { status?: number }).status ?? 1;
  }
};

/**
 * An upstream on "GitHub" (an insteadOf rewrite to a local repo), a host checkout of it with an
 * ignored ship path, and the directory a copy's checkout lives in.
 */
const setup = () => {
  const upstream = tempDir("upstream");
  git(upstream, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(upstream, ".gitignore"), ".env\n");
  const first = commit(upstream, "a.txt", "one\n");
  const root = NodePath.join(tempDir("host"), "widgets");
  git(NodePath.dirname(root), "clone", "-q", upstream, root);
  git(root, "remote", "set-url", "origin", "git@github.com:acme/widgets.git");
  git(root, "config", `url.${upstream}.insteadOf`, "git@github.com:acme/widgets.git");
  NodeFS.writeFileSync(NodePath.join(root, ".env"), "TOKEN=1\n");
  const workDir = NodePath.join(tempDir("work"), "widgets");
  const repository: ForkRepository = {
    repository: "acme/widgets",
    workDir,
    prepare: ["make prepare"],
    services: [],
    ship: [".env"],
  };
  const host: WorktreeForksHost = {
    platforms: [
      {
        kind: "modal",
        tokenId: "ak",
        tokenSecret: "as",
        imageId: "im-template",
        app: "t3-worktree-forks",
        environment: undefined,
      },
    ],
    sizes: new Map([
      ["default", { cpu: 8, memoryMiB: 16384, cpuRequest: 2, memoryRequestMiB: 8192 }],
    ]),
    defaultSize: "default",
    maxConcurrent: 8,
    e2bRoom: 95,
    localFirst: null,
    maxJobMs: 120 * 60_000,
    maxCopyBackBytes: 100 * 1024 * 1024,
    baseRefreshMs: 10 * 60_000,
    repositories: new Map([[repository.repository, repository]]),
    bunShim: null,
  };
  const checkout: Checkout = {
    root,
    cwd: root,
    repository,
    head: git(root, "rev-parse", "HEAD"),
    branch: "main",
  };
  const fake = makeFakeSandboxes();
  fake.onExec(isStep("t3-build"), { run: runLocally });
  fake.onExec(isStep("t3-clean"), { run: runLocally });
  return { upstream, first, workDir, host, checkout, fake };
};

const serverEnvironment = { HOME: "/home/me", PATH: "/usr/bin", API_KEY: "k" };

const layer = () =>
  Layer.mergeAll(ProcessRunner.layer, GitVcsDriver.layer).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), tempDir("t3home"))),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, "/home/me")),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, serverEnvironment)),
  );

const creates = (fake: ReturnType<typeof makeFakeSandboxes>) =>
  fake.calls.filter((call) => call.op === "create");

/** `runner`, except that the next `git fetch` after `hold()` waits until that hold opens. */
const holdingFetch = (runner: ProcessRunner.ProcessRunner["Service"]) => {
  let next: ReturnType<typeof gate<void>> | null = null;
  return {
    runner: ProcessRunner.ProcessRunner.of({
      run: (input) => {
        const held = input.args[0] === "fetch" ? next : null;
        if (held === null) return runner.run(input);
        next = null;
        held.reach();
        return Effect.promise(() => held.value).pipe(Effect.andThen(runner.run(input)));
      },
    }),
    hold: () => (next = gate<void>()),
  };
};

it("picks the newest usable base of the current key, and refreshes at most once per interval", () => {
  const record: ForkBaseRecord = {
    repository: "acme/widgets",
    key: "k",
    bases: [
      { imageId: "im-new", sha: "b", builtAt: 13 * DAY },
      { imageId: "im-old", sha: "a", builtAt: 0 },
    ],
    checkedAt: 13 * DAY,
    failure: null,
  };
  expect(pickBase(record, "k", 13 * DAY + HOUR)?.imageId).toBe("im-new");
  expect(pickBase({ ...record, bases: record.bases.slice(1) }, "k", 13 * DAY)).toBeNull();
  expect(pickBase(record, "other", 13 * DAY)).toBeNull();
  expect(pickBase(null, "k", 0)).toBeNull();

  expect(refreshDue(record, "k", 13 * DAY + HOUR - 1, HOUR)).toBe(false);
  expect(refreshDue(record, "k", 13 * DAY + HOUR, HOUR)).toBe(true);
  expect(refreshDue({ ...record, checkedAt: null }, "k", 0, HOUR)).toBe(true);
  expect(refreshDue(record, "other", 20 * DAY, HOUR)).toBe(false);

  const newest = record.bases[0]!;
  expect(rebuildDue(newest, "b", 13 * DAY + HOUR)).toBe(false);
  expect(rebuildDue(newest, "c", 13 * DAY + HOUR)).toBe(true);
  expect(rebuildDue(newest, "b", 20 * DAY)).toBe(true);

  const failed = { ...record, failure: { key: "k", at: 0, message: "no" } };
  expect(backingOff(failed, "k", HOUR - 1, HOUR)).toBe(true);
  expect(backingOff(failed, "k", HOUR, HOUR)).toBe(false);
  expect(backingOff(failed, "other", 0, HOUR)).toBe(false);
  const minutes = 60_000;
  for (const [attempts, wait] of [
    [1, 10 * minutes],
    [2, 20 * minutes],
    [3, 40 * minutes],
    [9, DAY],
  ] as const) {
    const failedInARow = { ...record, failure: { key: "k", at: 0, message: "no", attempts } };
    expect(backingOff(failedInARow, "k", wait - 1, 10 * minutes)).toBe(true);
    expect(backingOff(failedInARow, "k", wait, 10 * minutes)).toBe(false);
  }
});

it("keeps the two newest bases of the current key and drops every other image", () => {
  const record: ForkBaseRecord = {
    repository: "acme/widgets",
    key: "k",
    bases: [
      { imageId: "im-2", sha: "b", builtAt: 2 },
      { imageId: "im-1", sha: "a", builtAt: 1 },
    ],
    checkedAt: 2,
    failure: { key: "k", at: 2, message: "an earlier failure" },
  };
  const built = { imageId: "im-3", sha: "c", builtAt: 3 };
  expect(afterBuild(record, "acme/widgets", "k", built, [])).toEqual({
    record: {
      repository: "acme/widgets",
      key: "k",
      bases: [built, record.bases[0]],
      checkedAt: 3,
      failure: null,
    },
    drop: ["im-1"],
  });
  expect(afterBuild(record, "acme/widgets", "new-key", built, [])).toEqual({
    record: expect.objectContaining({ key: "new-key", bases: [built] }),
    drop: ["im-2", "im-1"],
  });
});

it("drops one base of the current key and its backoff, and has nothing to write for any other record", () => {
  const record: ForkBaseRecord = {
    repository: "acme/widgets",
    key: "k",
    bases: [
      { imageId: "im-2", sha: "b", builtAt: 2 },
      { imageId: "im-1", sha: "a", builtAt: 1 },
    ],
    checkedAt: 2,
    failure: { key: "k", at: 2, message: "an earlier failure" },
    sourceRoot: "/src/widgets",
    lastUsedAt: 2,
  };
  expect(withoutBase(record, "k", "im-2")).toEqual({
    ...record,
    bases: [record.bases[1]],
    failure: null,
  });
  expect(withoutBase(record, "k", "im-gone")).toBeNull();
  expect(withoutBase(record, "other", "im-2")).toBeNull();
  expect(withoutBase(null, "k", "im-2")).toBeNull();
});

it.effect(
  "the first copy starts one build that later callers join; it prepares with the server's environment and the ship paths and keeps none",
  () =>
    Effect.gen(function* () {
      const { upstream, workDir, host, checkout, fake } = setup();
      const shipPathDuringPrepare: Array<boolean> = [];
      fake.onExec(isCommand("make prepare"), {
        run: () => {
          shipPathDuringPrepare.push(NodeFS.existsSync(NodePath.join(workDir, ".env")));
          return 0;
        },
      });
      const held = fake.hold("saveDisk");
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());

      expect((yield* bases.current(checkout, false).pipe(Effect.flip)).reason).toBe("building");
      expect((yield* bases.current(checkout, false).pipe(Effect.flip)).reason).toBe("building");
      const waiter = yield* bases.current(checkout, true).pipe(Effect.forkChild);
      yield* Effect.promise(() => held.reached);
      held.open();
      const base = yield* Fiber.join(waiter);

      expect(base.sha).toBe(git(upstream, "rev-parse", "HEAD"));
      expect(creates(fake)).toEqual([
        expect.objectContaining({
          imageId: "im-template",
          cpu: 8,
          tags: { purpose: "t3-worktree-fork", host: "host-1", job: "base-modal-acme__widgets" },
        }),
      ]);
      expect(git(workDir, "rev-parse", "HEAD")).toBe(base.sha);
      expect(git(workDir, "remote", "get-url", "origin")).toBe(
        "https://github.com/acme/widgets.git",
      );
      expect(shipPathDuringPrepare).toEqual([true]);
      expect(NodeFS.existsSync(NodePath.join(workDir, ".env"))).toBe(false);
      const prepare = fake.calls.find((call) => call.argv?.[2] === "make prepare");
      expect(prepare).toMatchObject({
        workdir: workDir,
        env: { API_KEY: "k", HOME: "/home/user", USER: "root" },
      });
      expect(
        fake.calls.map((call) =>
          call.op === "exec"
            ? call.argv?.[0] === "bash"
              ? call.argv[2]
              : call.argv?.[3]
            : call.op,
        ),
      ).toEqual([
        "create",
        "upload",
        "t3-build",
        "make prepare",
        "t3-clean",
        "saveDisk",
        "terminate",
      ]);
      expect(fake.running().size).toBe(0);
      expect(yield* bases.current(checkout, false)).toEqual(base);
      expect(creates(fake)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

const shippedEnvDuringPrepare = (
  fake: ReturnType<typeof makeFakeSandboxes>,
  workDir: string,
  seen: Array<string | null>,
) =>
  fake.onExec(isCommand("make prepare"), {
    run: () => {
      const path = NodePath.join(workDir, ".env");
      seen.push(NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : null);
      return 0;
    },
  });

const linkedWorktree = ({ checkout }: ReturnType<typeof setup>) => {
  const linked = NodePath.join(tempDir("linked"), "feature");
  git(checkout.root, "worktree", "add", "-q", "-b", "feature", linked);
  return { ...checkout, root: linked, cwd: linked, branch: "feature" } satisfies Checkout;
};

const clone = ({ upstream, checkout }: ReturnType<typeof setup>, dir = tempDir("scratchpad")) => {
  const root = NodePath.join(dir, "copy");
  git(dir, "clone", "-q", upstream, root);
  return { ...checkout, root, cwd: root };
};

it("a scratchpad cannot displace a live checkout or become the source of a failed first build", () => {
  const main = "/Users/andrew/code/widgets";
  for (const scratch of [
    "/private/tmp/claude-501/scratchpad/copy",
    "/tmp/copy",
    "/var/tmp/copy",
    "/private/var/tmp/copy",
  ]) {
    expect(sourceAfterBuild(main, scratch, "built")).toBe(main);
    expect(sourceAfterBuild(undefined, scratch, "failed")).toBeUndefined();
  }
  expect(sourceAfterBuild(undefined, "/tmp2/widgets", "failed")).toBe("/tmp2/widgets");
});

it.effect("a build from a linked worktree ships the ignored files only the main checkout has", () =>
  Effect.gen(function* () {
    const fixture = setup();
    const { host, workDir, fake } = fixture;
    const seen: Array<string | null> = [];
    shippedEnvDuringPrepare(fake, workDir, seen);
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());

    yield* bases.current(linkedWorktree(fixture), true);

    expect(seen).toEqual(["TOKEN=1\n"]);
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("a linked worktree's own copy of a ship file wins over the main checkout's", () =>
  Effect.gen(function* () {
    const fixture = setup();
    const { host, workDir, fake, upstream, checkout } = fixture;
    const linked = linkedWorktree(fixture);
    NodeFS.writeFileSync(NodePath.join(linked.root, ".env"), "TOKEN=linked\n");
    const seen: Array<string | null> = [];
    shippedEnvDuringPrepare(fake, workDir, seen);
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());

    yield* bases.current(checkout, true);
    commit(upstream, "b.txt", "two\n");
    yield* TestClock.adjust("10 minutes");
    yield* bases.current(linked, false);
    yield* bases.idle;

    expect(seen).toEqual(["TOKEN=1\n", "TOKEN=linked\n"]);
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "a scratchpad without .env refreshes and replaces a lost image from the saved checkout",
  () =>
    Effect.gen(function* () {
      const fixture = setup();
      const { upstream, host, workDir, checkout, fake } = fixture;
      const scratch = clone(fixture);
      fake.onExec(isCommand("make prepare"), {
        run: () => (NodeFS.existsSync(NodePath.join(workDir, ".env")) ? 0 : 1),
      });
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const first = yield* bases.current(checkout, true);
      const moved = commit(upstream, "b.txt", "two\n");
      yield* TestClock.adjust("10 minutes");
      expect(yield* bases.current(scratch, false)).toEqual(first);
      yield* bases.idle;

      const { stateDir } = yield* ServerConfig;
      const refreshed = readRecord(stateDir);
      expect(refreshed).toMatchObject({ sourceRoot: checkout.root, failure: null });
      expect(refreshed.bases[0]?.sha).toBe(moved);

      yield* bases.invalidate(scratch, refreshed.bases[0]!.imageId);
      yield* bases.idle;
      const rebuilt = readRecord(stateDir);
      expect(rebuilt).toMatchObject({ sourceRoot: checkout.root, failure: null });
      expect(rebuilt.bases[0]?.sha).toBe(moved);
      expect(rebuilt.bases[0]?.imageId).not.toBe(refreshed.bases[0]!.imageId);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("a failed retry and a fetch-only retry from another clone keep the saved checkout", () =>
  Effect.gen(function* () {
    const fixture = setup();
    const { host, checkout, fake } = fixture;
    const scratch = clone(fixture);
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    yield* bases.current(checkout, true);
    git(checkout.root, "config", "remote.origin.uploadpack", "false");
    git(scratch.root, "config", "remote.origin.uploadpack", "false");
    yield* TestClock.adjust("10 minutes");
    yield* bases.current(checkout, false);
    yield* bases.idle;
    yield* TestClock.adjust("10 minutes");
    yield* bases.current(scratch, false);
    yield* bases.idle;
    const { stateDir } = yield* ServerConfig;
    expect(readRecord(stateDir)).toMatchObject({
      sourceRoot: checkout.root,
      failure: { attempts: 2 },
    });

    git(scratch.root, "config", "--unset", "remote.origin.uploadpack");
    yield* TestClock.adjust("20 minutes");
    yield* bases.current(scratch, false);
    yield* bases.idle;
    expect(readRecord(stateDir)).toMatchObject({ sourceRoot: checkout.root, failure: null });
    expect(creates(fake)).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("a caller that stops waiting leaves the build running", () =>
  Effect.gen(function* () {
    const { host, checkout, fake } = setup();
    const held = fake.hold("saveDisk");
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    const waiter = yield* bases.current(checkout, true).pipe(Effect.forkChild);
    yield* Effect.promise(() => held.reached);
    yield* Fiber.interrupt(waiter);
    held.open();
    yield* bases.idle;
    expect((yield* bases.current(checkout, false)).imageId).toMatch(/^im-/);
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("refreshes in the background once origin moves, on top of the previous base", () =>
  Effect.gen(function* () {
    const { upstream, workDir, host, checkout, fake } = setup();
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    const first = yield* bases.current(checkout, true);

    const moved = commit(upstream, "b.txt", "two\n");
    yield* TestClock.adjust("10 minutes");
    expect(yield* bases.current(checkout, false)).toEqual(first);
    yield* bases.idle;
    const second = yield* bases.current(checkout, false);
    expect(second.sha).toBe(moved);
    expect(creates(fake).map((call) => call.imageId)).toEqual(["im-template", first.imageId]);
    expect(git(workDir, "rev-parse", "HEAD")).toBe(moved);

    commit(upstream, "c.txt", "three\n");
    yield* TestClock.adjust("1 hour");
    yield* bases.current(checkout, false);
    yield* bases.idle;
    expect(fake.calls).toContainEqual({ op: "deleteImage", imageId: first.imageId });
    expect(fake.images.has(second.imageId)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("with origin unchanged it only checks again, until the base is a week old", () =>
  Effect.gen(function* () {
    const { host, checkout, fake } = setup();
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    const first = yield* bases.current(checkout, true);
    yield* TestClock.adjust("1 hour");
    yield* bases.current(checkout, false);
    yield* bases.idle;
    expect(creates(fake)).toHaveLength(1);

    yield* TestClock.adjust("7 days");
    yield* bases.current(checkout, false);
    yield* bases.idle;
    const renewed = yield* bases.current(checkout, false);
    expect(creates(fake)).toHaveLength(2);
    expect(renewed.sha).toBe(first.sha);
    expect(renewed.imageId).not.toBe(first.imageId);
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "a failed build waits ten minutes, twice as long after each failure in a row, and a success resets the wait",
  () =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake } = setup();
      fake.onExec(isCommand("make prepare"), { exitCode: 1, stdout: "prepare broke" });
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      expect((yield* bases.current(checkout, true).pipe(Effect.flip)).reason).toBe("failed");
      expect(fake.running().size).toBe(0);
      expect((yield* bases.current(checkout, false).pipe(Effect.flip)).reason).toBe("failed");
      expect(creates(fake)).toHaveLength(1);
      yield* TestClock.adjust("10 minutes");
      expect((yield* bases.current(checkout, false).pipe(Effect.flip)).reason).toBe("building");
      yield* bases.idle;
      expect(creates(fake)).toHaveLength(2);

      yield* TestClock.adjust("10 minutes");
      expect((yield* bases.current(checkout, false).pipe(Effect.flip)).reason).toBe("failed");
      yield* TestClock.adjust("10 minutes");
      fake.onExec(isCommand("make prepare"), { exitCode: 0 });
      yield* bases.current(checkout, true);
      expect(creates(fake)).toHaveLength(3);

      commit(upstream, "b.txt", "two\n");
      fake.onExec(isCommand("make prepare"), { exitCode: 1 });
      yield* TestClock.adjust("10 minutes");
      yield* bases.current(checkout, false);
      yield* bases.idle;
      // The refresh on the base, then from the platform image, each time.
      expect(creates(fake)).toHaveLength(5);
      yield* TestClock.adjust("10 minutes");
      yield* bases.current(checkout, false);
      yield* bases.idle;
      expect(creates(fake)).toHaveLength(7);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "a failed refresh keeps the previous base in use and is tried again ten minutes later",
  () =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake } = setup();
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const first = yield* bases.current(checkout, true);

      commit(upstream, "b.txt", "two\n");
      fake.onExec(isCommand("make prepare"), { exitCode: 1, stdout: "prepare broke" });
      yield* TestClock.adjust("1 hour");
      expect(yield* bases.current(checkout, false)).toEqual(first);
      yield* bases.idle;
      expect(yield* bases.current(checkout, false)).toEqual(first);
      yield* bases.idle;
      // The failed refresh on the old base, then its one retry from the platform image.
      expect(creates(fake)).toHaveLength(3);

      yield* TestClock.adjust("10 minutes");
      expect(yield* bases.current(checkout, false)).toEqual(first);
      yield* bases.idle;
      expect(creates(fake)).toHaveLength(5);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "two platforms keep their own bases: a build on one never drops the other's, and a record from before platforms had their own is the platform's whose key it holds",
  () =>
    Effect.gen(function* () {
      const { first, host, checkout, fake } = setup();
      const e2b: E2bPlatform = {
        kind: "e2b",
        apiKey: "e2b-key",
        templateId: "tpl",
        resizable: null,
      };
      const { stateDir } = yield* ServerConfig;
      const records = NodePath.join(stateDir, "worktree-forks");
      NodeFS.mkdirSync(records, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(records, "acme__widgets.json"),
        JSON.stringify({
          repository: "acme/widgets",
          key: baseKey(e2b, checkout.repository),
          bases: [{ imageId: "e2b-old", sha: first, builtAt: 0 }],
          checkedAt: 0,
          failure: null,
        }),
      );
      const e2bFake = makeFakeSandboxes({ directoryImages: false });
      const modalBases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const e2bBases = yield* makeBases(host, e2b, e2bFake.port, "host-1", new Set());

      expect((yield* e2bBases.current(checkout, false)).imageId).toBe("e2b-old");
      const built = yield* modalBases.current(checkout, true);

      expect(yield* modalBases.kept).toEqual(new Set([built.imageId]));
      expect(yield* e2bBases.kept).toEqual(new Set(["e2b-old"]));
      expect(creates(e2bFake)).toEqual([]);
      expect([...fake.calls, ...e2bFake.calls].filter((call) => call.op === "deleteImage")).toEqual(
        [],
      );
      expect(
        NodeFS.readdirSync(records)
          .filter((name) => name.endsWith(".json"))
          .sort(),
      ).toEqual(["acme__widgets.e2b.json", "acme__widgets.json", "acme__widgets.modal.json"]);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

/** What each base build's uploaded bundle asks the image to already hold: the `^sha` prerequisites. */
const bundlePrerequisites = (fake: ReturnType<typeof makeFakeSandboxes>) => {
  const seen: Array<Array<string>> = [];
  fake.onExec(isStep("t3-build"), {
    run: (argv, uploaded) => {
      const out = tempDir("bundle");
      NodeChildProcess.execFileSync("tar", ["-xf", uploaded.get("/tmp/t3-base.tar")!, "-C", out]);
      const header = NodeFS.readFileSync(NodePath.join(out, "base.bundle"), "latin1");
      seen.push(
        header
          .split("\n")
          .filter((line) => line.startsWith("-"))
          .map((line) => line.slice(1, 41)),
      );
      return runLocally(argv, uploaded);
    },
  });
  return seen;
};

const readRecord = (stateDir: string) =>
  JSON.parse(
    NodeFS.readFileSync(
      NodePath.join(stateDir, "worktree-forks", "acme__widgets.modal.json"),
      "utf8",
    ),
  ) as ForkBaseRecord;

it.effect.each(["deleted", "temporary"] as const)(
  "a live checkout replaces a %s source and clears its backoff before the next sweep",
  (kind) =>
    Effect.gen(function* () {
      const fixture = setup();
      const { upstream, host, checkout, fake } = fixture;
      const { stateDir } = yield* ServerConfig;
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const first = yield* bases.current(checkout, true);
      const record = readRecord(stateDir);
      const failure = { key: record.key, at: 0, message: "missing .env", attempts: 10 };
      NodeFS.writeFileSync(
        NodePath.join(stateDir, "worktree-forks", "acme__widgets.modal.json"),
        JSON.stringify({ ...record, failure }),
      );
      yield* TestClock.adjust("5 minutes");
      expect(yield* bases.current(checkout, false)).toEqual(first);
      expect(readRecord(stateDir).failure).toEqual(failure);

      const parent = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.mkdtempSync(
            NodePath.join(kind === "deleted" ? NodeOS.tmpdir() : NodeOS.homedir(), ".t3wf-"),
          ),
        ),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const replacement = clone(fixture, NodeFS.realpathSync(parent));
      if (kind === "deleted") NodeFS.rmSync(checkout.root, { recursive: true });
      expect(yield* bases.current(replacement, false)).toEqual(first);
      expect(readRecord(stateDir)).toMatchObject({ sourceRoot: replacement.root, failure: null });

      const moved = commit(upstream, "b.txt", "two\n");
      yield* TestClock.adjust("5 minutes");
      yield* bases.refreshActive;
      yield* bases.idle;
      expect(readRecord(stateDir).bases[0]?.sha).toBe(moved);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

/** Fails the next `count` runs of the repository's prepare command, then lets it pass. */
const failPrepare = (fake: ReturnType<typeof makeFakeSandboxes>, count: number) => {
  let remaining = count;
  fake.onExec(isCommand("make prepare"), {
    run: () => (remaining-- > 0 ? 1 : 0),
  });
};

it.effect.each(["create", "checkout", "prepare"] as const)(
  "a refresh that fails at %s on its old base rebuilds once from the platform image",
  (step) =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake, workDir } = setup();
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const first = yield* bases.current(checkout, true);

      const moved = commit(upstream, "b.txt", "two\n");
      const prerequisites = bundlePrerequisites(fake);
      if (step === "create")
        fake.failNext("create", new Error("sandbox files for 'abc' not found"));
      else if (step === "checkout") NodeFS.rmSync(workDir, { recursive: true });
      else failPrepare(fake, 1);
      yield* TestClock.adjust("1 hour");
      expect(yield* bases.current(checkout, false)).toEqual(first);
      yield* bases.idle;

      expect(creates(fake).map((call) => call.imageId)).toEqual([
        "im-template",
        first.imageId,
        "im-template",
      ]);
      expect(prerequisites).toEqual(step === "create" ? [[]] : [[first.sha], []]);
      const rebuilt = yield* bases.current(checkout, false);
      expect(rebuilt.sha).toBe(moved);
      expect(rebuilt.imageId).not.toBe(first.imageId);
      const { stateDir } = yield* ServerConfig;
      expect(readRecord(stateDir)).toMatchObject({ bases: [rebuilt], failure: null });
      expect(fake.calls).toContainEqual({ op: "deleteImage", imageId: first.imageId });
      expect(fake.running().size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("a failed fetch backs off without retrying from the platform image", () =>
  Effect.gen(function* () {
    const { host, checkout, fake } = setup();
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    const first = yield* bases.current(checkout, true);
    const attempts = NodePath.join(checkout.root, "fetches");
    git(checkout.root, "config", "remote.origin.uploadpack", `echo fetch >> '${attempts}'; false`);

    yield* TestClock.adjust("1 hour");
    yield* bases.current(checkout, false);
    yield* bases.idle;

    expect(yield* bases.current(checkout, false)).toEqual(first);
    yield* bases.idle;
    expect(NodeFS.readFileSync(attempts, "utf8")).toBe("fetch\n");
    expect(creates(fake)).toHaveLength(1);
    const { stateDir } = yield* ServerConfig;
    const record = readRecord(stateDir);
    expect(record.failure).toMatchObject({ key: record.key });
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("a build that started from the platform image does not retry when prepare fails", () =>
  Effect.gen(function* () {
    const { host, checkout, fake } = setup();
    failPrepare(fake, 1);
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());

    expect((yield* bases.current(checkout, true).pipe(Effect.flip)).reason).toBe("failed");

    expect(creates(fake).map((call) => call.imageId)).toEqual(["im-template"]);
    const { stateDir } = yield* ServerConfig;
    expect(readRecord(stateDir).sourceRoot).toBeUndefined();
    expect(readRecord(stateDir).failure).toMatchObject({
      key: baseKey(host.platforms[0], checkout.repository),
    });
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "when the rebuild from the platform image also fails, the failure is recorded and backs off",
  () =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake } = setup();
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const first = yield* bases.current(checkout, true);

      commit(upstream, "b.txt", "two\n");
      failPrepare(fake, 2);
      yield* TestClock.adjust("1 hour");
      yield* bases.current(checkout, false);
      yield* bases.idle;

      expect(creates(fake).map((call) => call.imageId)).toEqual([
        "im-template",
        first.imageId,
        "im-template",
      ]);
      const { stateDir } = yield* ServerConfig;
      const record = readRecord(stateDir);
      expect(record.bases).toEqual([first]);
      expect(record.failure).toMatchObject({ key: record.key });

      expect(yield* bases.current(checkout, false)).toEqual(first);
      yield* bases.idle;
      expect(creates(fake)).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "a refresh that fails on its newest base builds on the one before it, before the platform image",
  () =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake } = setup();
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const first = yield* bases.current(checkout, true);
      commit(upstream, "b.txt", "two\n");
      yield* TestClock.adjust("10 minutes");
      yield* bases.current(checkout, false);
      yield* bases.idle;
      const second = yield* bases.current(checkout, false);

      const moved = commit(upstream, "c.txt", "three\n");
      const prerequisites = bundlePrerequisites(fake);
      failPrepare(fake, 1);
      yield* TestClock.adjust("10 minutes");
      yield* bases.current(checkout, false);
      yield* bases.idle;

      expect(creates(fake).map((call) => call.imageId)).toEqual([
        "im-template",
        first.imageId,
        second.imageId,
        first.imageId,
      ]);
      expect(prerequisites).toEqual([[second.sha], [first.sha]]);
      const third = yield* bases.current(checkout, false);
      expect(third.sha).toBe(moved);
      const { stateDir } = yield* ServerConfig;
      expect(readRecord(stateDir).bases).toEqual([third, first]);
      expect(fake.calls).toContainEqual({ op: "deleteImage", imageId: second.imageId });
      expect(fake.running().size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "a refresh refused for want of room waits for the next one instead of building elsewhere",
  () =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake } = setup();
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const first = yield* bases.current(checkout, true);
      commit(upstream, "b.txt", "two\n");
      fake.failNext("create", new SandboxesBusy({ cause: new Error("429") }));
      yield* TestClock.adjust("10 minutes");
      expect(yield* bases.current(checkout, false)).toEqual(first);
      yield* bases.idle;

      expect(creates(fake).map((call) => call.imageId)).toEqual(["im-template", first.imageId]);
      const { stateDir } = yield* ServerConfig;
      const record = readRecord(stateDir);
      expect(record).toMatchObject({ bases: [first], failure: { key: record.key } });
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "an active repository's base keeps up with origin without a copy asking, from the main checkout once the worktree that used it is gone",
  () =>
    Effect.gen(function* () {
      const fixture = setup();
      const { upstream, host, checkout, fake } = fixture;
      const fetches = holdingFetch(yield* ProcessRunner.ProcessRunner);
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set()).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, fetches.runner),
      );
      const linked = linkedWorktree(fixture);
      const first = yield* bases.current(linked, true);
      git(checkout.root, "worktree", "remove", "--force", linked.root);

      yield* TestClock.adjust("10 minutes");
      const fetch = fetches.hold();
      yield* bases.refreshActive;
      yield* Effect.promise(() => fetch.reached);
      yield* TestClock.adjust("5 seconds");
      fetch.open();
      yield* bases.idle;
      expect(creates(fake)).toHaveLength(1);
      const { stateDir } = yield* ServerConfig;
      expect(readRecord(stateDir)).toMatchObject({ checkedAt: 10 * 60_000, failure: null });

      const moved = commit(upstream, "b.txt", "two\n");
      yield* TestClock.adjust("595 seconds");
      yield* bases.refreshActive;
      yield* bases.idle;
      expect(creates(fake).map((call) => call.imageId)).toEqual(["im-template", first.imageId]);
      expect((yield* bases.current(checkout, false)).sha).toBe(moved);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "a repository whose record predates the sweep is kept current by it once a copy uses it",
  () =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake } = setup();
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      yield* bases.current(checkout, true);
      const { stateDir } = yield* ServerConfig;
      NodeFS.writeFileSync(
        NodePath.join(stateDir, "worktree-forks", "acme__widgets.modal.json"),
        JSON.stringify({ ...readRecord(stateDir), sourceRoot: undefined, lastUsedAt: undefined }),
      );
      yield* TestClock.adjust("5 minutes");
      yield* bases.current(checkout, false);

      const restarted = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const moved = commit(upstream, "b.txt", "two\n");
      yield* TestClock.adjust("10 minutes");
      yield* restarted.refreshActive;
      yield* restarted.idle;
      expect(creates(fake)).toHaveLength(2);
      expect((yield* restarted.current(checkout, false)).sha).toBe(moved);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("a copy's use just before a restart keeps a quiet repository active", () =>
  Effect.gen(function* () {
    const { upstream, host, checkout, fake } = setup();
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    yield* bases.current(checkout, true);
    yield* TestClock.adjust(3 * DAY - 10 * 60_000);
    yield* bases.refreshActive;
    yield* bases.idle;
    yield* TestClock.adjust("5 minutes");
    yield* bases.current(checkout, false);

    const restarted = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    const moved = commit(upstream, "b.txt", "two\n");
    yield* TestClock.adjust("10 minutes");
    yield* restarted.refreshActive;
    yield* restarted.idle;
    expect(creates(fake)).toHaveLength(2);
    expect((yield* restarted.current(checkout, false)).sha).toBe(moved);
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("a repository no copy used for three days is left alone, across a restart too", () =>
  Effect.gen(function* () {
    const { upstream, host, checkout, fake } = setup();
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    yield* bases.current(checkout, true);
    yield* TestClock.adjust("2 days");
    yield* bases.current(checkout, false);
    yield* bases.idle;

    const restarted = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    commit(upstream, "b.txt", "two\n");
    yield* TestClock.adjust("2 days");
    yield* restarted.refreshActive;
    yield* restarted.idle;
    expect(creates(fake)).toHaveLength(2);

    commit(upstream, "c.txt", "three\n");
    yield* TestClock.adjust("3 days");
    yield* restarted.refreshActive;
    yield* restarted.idle;
    expect(creates(fake)).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("a repository whose checkout is gone from this host is left alone", () =>
  Effect.gen(function* () {
    const { upstream, host, checkout, fake } = setup();
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    yield* bases.current(checkout, true);
    commit(upstream, "b.txt", "two\n");
    NodeFS.rmSync(checkout.root, { recursive: true });

    yield* TestClock.adjust("10 minutes");
    yield* bases.refreshActive;
    yield* bases.idle;

    expect(creates(fake)).toHaveLength(1);
    const { stateDir } = yield* ServerConfig;
    expect(readRecord(stateDir).failure).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "a base whose snapshot is gone is dropped at once: copies use the one before it while it is rebuilt",
  () =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake } = setup();
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      const first = yield* bases.current(checkout, true);
      const moved = commit(upstream, "b.txt", "two\n");
      yield* TestClock.adjust("10 minutes");
      yield* bases.current(checkout, false);
      yield* bases.idle;
      const broken = yield* bases.current(checkout, false);
      expect(broken.sha).toBe(moved);

      const held = fake.hold("create");
      const deleted = fake.next("deleteImage");
      yield* bases.invalidate(checkout, broken.imageId);
      expect(yield* bases.current(checkout, false)).toEqual(first);
      expect(yield* Effect.promise(() => deleted)).toEqual({
        op: "deleteImage",
        imageId: broken.imageId,
      });
      yield* Effect.promise(() => held.reached);
      held.open();
      yield* bases.idle;

      const rebuilt = yield* bases.current(checkout, false);
      expect(rebuilt.sha).toBe(moved);
      expect(creates(fake).map((call) => call.imageId)).toEqual([
        "im-template",
        first.imageId,
        first.imageId,
      ]);
      yield* bases.invalidate(checkout, broken.imageId);
      yield* bases.idle;
      expect(creates(fake)).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "a base dropped while a refresh of a quiet origin fetches is rebuilt, not kept by that refresh",
  () =>
    Effect.gen(function* () {
      const { upstream, host, checkout, fake } = setup();
      const fetches = holdingFetch(yield* ProcessRunner.ProcessRunner);
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set()).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, fetches.runner),
      );
      const first = yield* bases.current(checkout, true);
      const moved = commit(upstream, "b.txt", "two\n");
      yield* TestClock.adjust("10 minutes");
      yield* bases.current(checkout, false);
      yield* bases.idle;
      const broken = yield* bases.current(checkout, false);

      const fetch = fetches.hold();
      yield* TestClock.adjust("10 minutes");
      yield* bases.current(checkout, false);
      yield* Effect.promise(() => fetch.reached);
      yield* bases.invalidate(checkout, broken.imageId);
      fetch.open();
      yield* bases.idle;

      const rebuilt = yield* bases.current(checkout, false);
      expect(rebuilt.sha).toBe(moved);
      expect(rebuilt.imageId).not.toBe(broken.imageId);
      expect(creates(fake).map((call) => call.imageId)).toEqual([
        "im-template",
        first.imageId,
        first.imageId,
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect(
  "dropping the last base rebuilds it from the platform image at once, though origin is quiet and a failure was backing off",
  () =>
    Effect.gen(function* () {
      const { first, host, checkout, fake } = setup();
      const { stateDir } = yield* ServerConfig;
      const key = baseKey(host.platforms[0], checkout.repository);
      NodeFS.mkdirSync(NodePath.join(stateDir, "worktree-forks"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(stateDir, "worktree-forks", "acme__widgets.modal.json"),
        JSON.stringify({
          repository: "acme/widgets",
          key,
          bases: [{ imageId: "im-gone", sha: first, builtAt: 0 }],
          checkedAt: 0,
          failure: { key, at: 0, message: "an earlier failure" },
        }),
      );
      const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
      expect((yield* bases.current(checkout, false)).imageId).toBe("im-gone");

      yield* bases.invalidate(checkout, "im-gone");
      expect((yield* bases.current(checkout, false).pipe(Effect.flip)).reason).toBe("building");
      yield* bases.idle;

      const rebuilt = yield* bases.current(checkout, false);
      expect(rebuilt.sha).toBe(first);
      expect(creates(fake).map((call) => call.imageId)).toEqual(["im-template"]);
      expect(fake.calls).toContainEqual({ op: "deleteImage", imageId: "im-gone" });
      expect(readRecord(stateDir)).toMatchObject({ bases: [rebuilt], failure: null });
    }).pipe(Effect.scoped, Effect.provide(layer())),
);

it.effect("packs what its fetches left in the checkout once a base is built", () => {
  const spans: Array<string> = [];
  const packed = Deferred.makeUnsafe<void>();
  const tracer = Tracer.make({
    span(options) {
      spans.push(options.name);
      const span = new Tracer.NativeSpan(options);
      if (options.name === "GitVcsDriver.repackFetchedObjects" && options.kind === "internal") {
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          Deferred.doneUnsafe(packed, Effect.void);
        };
      }
      return span;
    },
  });
  return Effect.gen(function* () {
    const { host, checkout, fake } = setup();
    const { root } = checkout;
    const packs = () => Number(/^packs: (\d+)$/m.exec(git(root, "count-objects", "-v"))?.[1]);
    for (let index = 0; index < 51; index++) {
      git(root, "commit", "-q", "--allow-empty", "-m", `pack ${index}`);
      git(root, "repack", "-d", "-q");
    }
    expect(packs()).toBeGreaterThan(50);
    const bases = yield* makeBases(host, host.platforms[0], fake.port, "host-1", new Set());
    yield* bases.current(checkout, true);
    expect(spans).toContain("GitVcsDriver.scheduleFetchedObjectsRepack");
    yield* Deferred.await(packed);
    expect(packs()).toBeLessThan(5);
    git(root, "fsck", "--strict");
  }).pipe(Effect.withTracer(tracer), Effect.scoped, Effect.provide(layer()));
});
