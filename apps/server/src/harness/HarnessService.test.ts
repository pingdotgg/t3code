// @effect-diagnostics nodeBuiltinImport:off -- the test drives a real git checkout synchronously.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type HarnessSession,
  type HarnessSessionId,
  type ManagedPolicyDocument,
  type OrchestrationV2ThreadShell,
  type Project,
  type TaskFolderError,
  ProjectId,
  ReviewClaimId,
  T3_PROJECT_FILE_NAME,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import {
  layerNoTaskFolders,
  layerRealGit,
} from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckoutRemovalHooks from "../workspace/CheckoutRemovalHooks.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "../workspace/LayoutCommandApprovalWrites.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as HarnessScreen from "./HarnessScreen.ts";
import * as HarnessService from "./HarnessService.ts";

const projectId = ProjectId.make("project-harness");

const gitIn =
  (cwd: string) =>
  (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
      { encoding: "utf8" },
    ).trim();

/**
 * A harness that answers every verb the way the contract says and logs each call with the
 * variables T3 Code set. `session run` stays until it is stopped; with `FAKE_HARNESS_HOLD` it
 * waits for a `ready` file in the session folder first, and a `quit` file ends it on its own.
 * `FAKE_HARNESS_FAIL` names a verb to fail the way a real harness does.
 */
const FAKE_HARNESS = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const out = process.env.T3CODE_OUTPUT_PATH;
const args = process.argv.slice(2);
const named = (k) => k.startsWith("T3CODE_") || k === "DISPLAY" || k === "WAYLAND_DISPLAY";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => named(k)));
const log = (what) => fs.appendFileSync(process.env.FAKE_HARNESS_LOG ?? path.join(out, "calls.jsonl"), JSON.stringify({ args: what, env, cwd: process.cwd(), script: __filename }) + "\\n");
log(args);
const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const emit = (value, code = 0) => { say(value); process.exit(code); };
const verb = args[0] === "session" ? "session " + args[1] : args[0];
const session = process.env.T3CODE_SESSION_PATH;
if (process.env.FAKE_HARNESS_FAIL === verb) {
  process.stderr.write("progress line\\n");
  emit({ ok: false, error: "fake " + verb + " failure" }, 1);
}
switch (verb) {
  case "doctor":
    emit([
      { id: "server", state: "present", detail: "installed" },
      { id: "lua", state: "missing", detail: "not installed", fix: "harness/gw setup" },
    ], 1);
  case "setup":
  case "prepare":
    emit({ ok: true, actions: [] });
  case "session run": {
    process.on("SIGTERM", () => { log(["<stopped>"]); process.exit(0); });
    process.stderr.write("cargo: compiling\\n");
    say({ phase: "Building the client" });
    let ready = false;
    setInterval(() => {
      if (!ready && (!process.env.FAKE_HARNESS_HOLD || fs.existsSync(path.join(session, "ready")))) {
        ready = true;
        say({ ready: true });
      }
      if (fs.existsSync(path.join(session, "quit"))) process.exit(0);
    }, 10);
    break;
  }
  case "mark": {
    const info = session ? JSON.parse(fs.readFileSync(path.join(session, "session.json"), "utf8")) : null;
    if (info === null || !info.recorded || info.recordingStartedAt === null) emit({ ok: false, error: "the session is not recorded" }, 1);
    fs.appendFileSync(path.join(session, "marks.jsonl"), JSON.stringify({ note: args[args.length - 1], atMs: 1200 }) + "\\n");
    emit({ ok: true, note: args[args.length - 1], atMs: 1200 });
  }
  case "packet":
    emit({ ok: true, packet: path.join(out, "packet", "packet.json"), verdict: "pass" });
  default:
    emit({ ok: false, error: "bad usage" }, 2);
}
`;

interface Fixture {
  readonly root: string;
  readonly checkouts: ReadonlyArray<string>;
}

const makeCheckout = Effect.fn("test.makeCheckout")(function* (
  directory: string,
  declared = "harness/gw",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.join(directory, "harness"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(directory, T3_PROJECT_FILE_NAME),
    JSON.stringify({ harness: declared }),
  );
  const executable = path.join(directory, "harness", "gw");
  yield* fileSystem.writeFileString(executable, FAKE_HARNESS);
  yield* fileSystem.chmod(executable, 0o755);
  return directory;
});

const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-harness-" });
  const project = yield* makeCheckout(path.join(root, "project"));
  const first = yield* makeCheckout(path.join(root, "worktree-a"));
  const second = yield* makeCheckout(path.join(root, "worktree-b"));
  return { root: project, checkouts: [first, second] } satisfies Fixture;
});

interface HarnessTestOptions {
  readonly policy?: ManagedPolicyDocument;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: ProcessRunner.ProcessRunner["Service"]["run"];
  readonly thread?: () => OrchestrationV2ThreadShell | null;
  readonly screenSetup?: Effect.Effect<void>;
  /** Completes when the fake screen should die under a session. */
  readonly screenFailed?: Effect.Effect<string>;
  /** Every screen opened, and the session ids of those closed again. */
  readonly screens?: { readonly opened: Array<string | null>; readonly closed: Array<string> };
}

const SCREEN_ENV = {
  DISPLAY: "/run/fake/x11/X0",
  WAYLAND_DISPLAY: "/run/fake/run/wayland-1",
  T3CODE_SCREEN_SIZE: "1280x720",
  T3CODE_SCREENSHOT: "/run/fake/screenshot",
};
const RECORDING_STARTED_AT = 1796102191.5;

/** The desktop T3 Code would start, without one: the service's side of it is what is tested. */
const fakeScreen = (options: HarnessTestOptions) =>
  Layer.succeed(HarnessScreen.HarnessScreen, {
    doctor: Effect.succeed([{ id: "t3-desktop", state: "present" }]),
    setup: options.screenSetup ?? Effect.void,
    open: (input) =>
      Effect.acquireRelease(
        Effect.sync(() => options.screens?.opened.push(input.streamPath)),
        () => Effect.sync(() => options.screens?.closed.push(input.sessionId)),
      ).pipe(
        Effect.as({
          env: SCREEN_ENV,
          streamSocket: input.streamPath === null ? null : "/run/fake/run/stream.sock",
          streamReady: Effect.void,
          record: Effect.succeed(RECORDING_STARTED_AT),
          failed: options.screenFailed ?? Effect.never,
          lastScreenshotAt: Effect.succeedNone,
        }),
      ),
  });

const harnessLayer = (projectRoot: string, options: HarnessTestOptions = {}) =>
  HarnessService.layer.pipe(
    Layer.provideMerge(CheckoutRemovalHooks.layer),
    Layer.provideMerge(LayoutCommandApprovalWrites.layer),
    Layer.provide(LayoutCommandApprovals.layer),
    Layer.provide(ManagedPolicy.layerTest(options.policy)),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: (id) =>
          Effect.succeed(
            id === projectId
              ? Option.some({ workspaceRoot: projectRoot } as ProjectStore.ProjectRow)
              : Option.none(),
          ),
      }),
    ),
    Layer.provide(
      options.run === undefined
        ? ProcessRunner.layer
        : Layer.succeed(ProcessRunner.ProcessRunner, { run: options.run }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () => Effect.sync(() => options.thread?.() ?? null),
      }),
    ),
    Layer.provideMerge(Layer.mock(ThreadWorktreeRestore)({})),
    Layer.provide(fakeScreen(options)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-harness-state-" })),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, { PATH: process.env.PATH, ...options.env }),
    ),
    Layer.provideMerge(NodeCrypto.layer),
  );

/** Runs `body` against a fresh service, as the client RPC sees it, and closes it after. */
const withHarness = <A, E>(
  body: (input: {
    readonly fixture: Fixture;
    readonly harness: HarnessService.HarnessService["Service"];
    readonly approve: (declared: string | null) => Effect.Effect<void, TaskFolderError>;
    readonly calls: (
      checkout: string,
    ) => Effect.Effect<ReadonlyArray<Call>, PlatformError.PlatformError>;
  }) => Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
    | ServerConfig.ServerConfig
    | SqlClient.SqlClient
    | ThreadWorktreeRestore
    | CheckoutRemovalHooks.CheckoutRemovalHooks
  >,
  options?: HarnessTestOptions,
) =>
  Effect.gen(function* () {
    const made = yield* fixture;
    return yield* Effect.gen(function* () {
      const harness = yield* HarnessService.HarnessService;
      const writes = yield* LayoutCommandApprovalWrites.LayoutCommandApprovalWrites;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const calls = (checkout: string) =>
        Effect.gen(function* () {
          const outputs = path.join(stateDir, "harness", "output");
          const found: Array<Call> = [];
          for (const folder of yield* fileSystem.readDirectory(outputs)) {
            const log = path.join(outputs, folder, "calls.jsonl");
            if (!(yield* fileSystem.exists(log))) continue;
            for (const line of (yield* fileSystem.readFileString(log)).trim().split("\n")) {
              const call = JSON.parse(line) as Call;
              if (call.env.T3CODE_WORKTREE_PATH === checkout) found.push(call);
            }
          }
          return found;
        });
      return yield* body({
        fixture: made,
        harness,
        approve: (declared) => writes.set({ projectId, kind: "harness", command: declared }),
        calls,
      });
    }).pipe(Effect.provide(harnessLayer(made.root, options)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

interface Call {
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly script: string;
}

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined;

type Harness = HarnessService.HarnessService["Service"];

/** The session once `done` holds; a start answers before its game is up. */
const until = (
  harness: Harness,
  sessionId: HarnessSessionId,
  done: (session: HarnessSession) => boolean,
) =>
  harness.changes.pipe(
    Stream.map((snapshot) => snapshot.sessions.find((session) => session.id === sessionId)),
    Stream.filter((session): session is HarnessSession => session !== undefined && done(session)),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const play = (harness: Harness, input: Parameters<Harness["start"]>[0]) =>
  harness
    .start(input)
    .pipe(
      Effect.flatMap((started) =>
        until(harness, started.id, (now) => now.phase === "running" || now.endedAt !== null),
      ),
    );

const sessionFolder = Effect.fn("test.sessionFolder")(function* (session: HarnessSession) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const outputs = path.join(stateDir, "harness", "output");
  for (const folder of yield* fileSystem.readDirectory(outputs)) {
    const candidate = path.join(outputs, folder, "sessions", session.id);
    if (yield* fileSystem.exists(candidate)) return candidate;
  }
  return yield* Effect.die(`no folder for session ${session.id}`);
});

describe("HarnessService", () => {
  it.effect(
    "runs nothing until a person approved the declared path, and asks again when it changes",
    () =>
      withHarness(({ fixture: { root }, harness, approve }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const refused = yield* harness
            .doctor({ projectId, projectCommands: "permitted" })
            .pipe(Effect.exit);
          expect(failureOf(refused)).toMatchObject({ reason: "not-approved" });
          expect((yield* harness.describe({ projectId })).blocked).toBe("not-approved");

          yield* approve("harness/gw");
          const doctor = yield* harness.doctor({ projectId, projectCommands: "permitted" });
          // `doctor` exits 1 when something is missing; its rows still count, after T3 Code's own.
          expect(doctor.ready).toBe(false);
          expect(doctor.rows.map((row) => [row.id, row.state, row.fix ?? null])).toEqual([
            ["t3-desktop", "present", null],
            ["server", "present", null],
            ["lua", "missing", "harness/gw setup"],
          ]);

          yield* fileSystem.writeFileString(
            path.join(root, T3_PROJECT_FILE_NAME),
            JSON.stringify({ harness: "harness/other" }),
          );
          const changed = yield* harness
            .doctor({ projectId, projectCommands: "permitted" })
            .pipe(Effect.exit);
          expect(failureOf(changed)).toMatchObject({ reason: "not-approved" });
          expect(yield* harness.describe({ projectId })).toMatchObject({
            declared: "harness/other",
            approved: false,
            blocked: "not-approved",
          });
        }),
      ),
  );

  it.effect(
    "refuses an agent below Full access, a path outside the checkout, and a policy that turns project commands off",
    () =>
      Effect.gen(function* () {
        yield* withHarness(({ harness, approve, fixture: { root } }) =>
          Effect.gen(function* () {
            yield* approve("harness/gw");
            const agent = yield* harness
              .doctor({ projectId, projectCommands: "agent-below-full-access" })
              .pipe(Effect.exit);
            expect(failureOf(agent)).toMatchObject({ reason: "not-permitted" });

            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* fileSystem.writeFileString(
              path.join(root, T3_PROJECT_FILE_NAME),
              JSON.stringify({ harness: "../outside/gw" }),
            );
            yield* approve("../outside/gw");
            const outside = yield* harness
              .doctor({ projectId, projectCommands: "permitted" })
              .pipe(Effect.exit);
            expect(failureOf(outside)).toMatchObject({ reason: "not-found" });
          }),
        );
        yield* withHarness(
          ({ harness, approve }) =>
            Effect.gen(function* () {
              yield* approve("harness/gw");
              const off = yield* harness
                .doctor({ projectId, projectCommands: "permitted" })
                .pipe(Effect.exit);
              expect(failureOf(off)).toMatchObject({ reason: "policy" });
              expect((yield* harness.describe({ projectId })).blocked).toBe("policy");
            }),
          {
            policy: {
              schemaVersion: 1,
              organization: "Example Corp",
              limits: { worktreeLayoutCommands: false },
            },
          },
        );
      }),
  );

  it.effect(
    "plays a new checkout when all 100 old slot assignments still have folders on disk",
    () =>
      withHarness(({ fixture: { root }, harness, approve }) =>
        Effect.gen(function* () {
          yield* approve("harness/gw");
          const sql = yield* SqlClient.SqlClient;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const rows = Arr.makeBy(100, (slot) => ({
            worktree_path: path.join(root, `idle-${slot}`),
            project_id: projectId,
            slot,
            assigned_at: "2026-01-01T00:00:00.000Z",
          }));
          for (const row of rows) yield* fileSystem.makeDirectory(row.worktree_path);
          yield* sql`INSERT INTO harness_checkouts ${sql.insert(rows)}`;

          const session = yield* play(harness, {
            projectId,
            by: "person",
            projectCommands: "permitted",
          });
          expect(session.phase).toBe("running");
        }),
      ),
  );

  it.effect("restores only the thread's own cleaned checkout before playing its branch", () => {
    let thread: OrchestrationV2ThreadShell | null = null;
    return withHarness(
      ({ fixture: { root, checkouts }, harness, approve }) =>
        Effect.gen(function* () {
          yield* approve("harness/gw");
          const fs = yield* FileSystem.FileSystem;
          const git = gitIn(root);
          git("init", "-q");
          git("commit", "-q", "--allow-empty", "-m", "base");
          const path = yield* Path.Path;
          const worktreePath = path.join(checkouts[0]!, "feature");
          git("worktree", "add", "-q", "-b", "feature", worktreePath);
          gitIn(worktreePath)("commit", "-q", "--allow-empty", "-m", "feature");
          git("worktree", "remove", worktreePath);
          const input = {
            projectId,
            threadId: ThreadId.make("restore"),
            worktreePath,
            by: "person",
            projectCommands: "permitted",
          } as const;
          thread = {
            id: input.threadId,
            projectId,
            worktreePath: checkouts[1]!,
            branch: "feature",
          } as OrchestrationV2ThreadShell;
          expect(failureOf(yield* Effect.exit(harness.start(input)))?.reason).toBe("unavailable");
          expect(yield* fs.exists(worktreePath)).toBe(false);
          thread = { ...thread, worktreePath, branch: "deleted" };
          const missing = failureOf(yield* Effect.exit(harness.start(input)));
          expect(missing?.detail).toContain("Could not find branch 'deleted'");
          expect(yield* fs.exists(worktreePath)).toBe(false);
          expect(yield* harness.activeCheckouts).toEqual([]);
          thread = { ...thread, branch: "feature" };
          const verifyPlay = Effect.gen(function* () {
            const session = yield* play(harness, input);
            expect(session.phase).toBe("running");
            expect(session.slot).toBe(0);
            expect(gitIn(worktreePath)("rev-parse", "HEAD")).toBe(git("rev-parse", "feature"));
            yield* harness.stop({ sessionId: session.id });
          });
          yield* verifyPlay;
          git("worktree", "remove", worktreePath);
          yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
          yield* verifyPlay;
        }).pipe(
          Effect.provide(
            layerThreadWorktreeRestore.pipe(
              Layer.provide(
                Layer.mergeAll(
                  layerRealGit,
                  layerNoTaskFolders,
                  ServerSettings.layerTest({ worktreesDirectory: root + "/.." }),
                  Layer.mock(ProjectService.ProjectService)({
                    getById: () => Effect.succeedSome({ workspaceRoot: root } as Project),
                  }),
                ),
              ),
            ),
          ),
        ),
      { thread: () => thread },
    );
  });

  it.effect("refuses a new checkout only while 100 checkouts are using the harness", () =>
    Effect.gen(function* () {
      const runner = yield* ProcessRunner.make().pipe(Effect.provide(NodeServices.layer));
      const full = yield* Deferred.make<void>();
      const slots = new Map<string | undefined, string | undefined>();
      yield* withHarness(
        ({ fixture: { root }, harness, approve }) =>
          Effect.gen(function* () {
            yield* approve("harness/gw");
            const path = yield* Path.Path;
            const input = { projectId, projectCommands: "permitted" } as const;
            const checkouts = Arr.makeBy(100, (index) => path.join(root, `worktree-${index}`));
            const packets = yield* Effect.forEach(checkouts, (worktreePath) =>
              harness.packet({ ...input, worktreePath }).pipe(Effect.forkScoped),
            );
            yield* Deferred.await(full);
            expect(new Set(yield* harness.activeCheckouts)).toEqual(new Set(checkouts));
            expect(new Set(slots.values())).toEqual(new Set(Arr.makeBy(100, String)));

            const start = harness.start({ ...input, by: "person" });
            expect(failureOf(yield* Effect.exit(start))?.reason).toBe("slots-exhausted");
            yield* Fiber.interrupt(packets[0]);
            expect(yield* harness.activeCheckouts).not.toContain(checkouts[0]);
            expect(String((yield* start).slot)).toBe(slots.get(checkouts[0]));
          }),
        {
          run: Effect.fnUntraced(function* (input) {
            if (input.args[0] !== "packet") return yield* runner.run(input);
            slots.set(input.cwd, input.env?.T3CODE_SLOT);
            if (slots.size === 100) yield* Deferred.succeed(full, undefined);
            return yield* Effect.never;
          }),
        },
      );
    }),
  );

  it.effect("holds the project folder's slot until background setup finishes", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      yield* withHarness(
        ({ fixture: { checkouts }, harness, approve }) =>
          Effect.gen(function* () {
            yield* approve("harness/gw");
            const input = { projectId, projectCommands: "permitted" } as const;
            yield* harness.setup(input);
            yield* harness.doctor(input);
            const start = (worktreePath: string) =>
              harness.start({ ...input, worktreePath, by: "agent" });
            expect((yield* start(checkouts[0]!)).slot).toBe(1);
            yield* Deferred.succeed(ready, undefined);
            const settled = yield* harness.changes.pipe(
              Stream.filter((snapshot) => snapshot.setups[0]?.phase !== "running"),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
            expect(settled.setups[0]?.phase).toBe("succeeded");
            expect((yield* start(checkouts[1]!)).slot).toBe(0);
          }),
        { screenSetup: Deferred.await(ready) },
      );
    }),
  );

  it.effect(
    "gives each live checkout of a project its own slot, cache shared, output its own",
    () =>
      withHarness(({ fixture: { root, checkouts }, harness, approve, calls }) =>
        Effect.gen(function* () {
          yield* approve("harness/gw");
          const [first, second] = checkouts as [string, string];
          const start = (worktreePath: string) =>
            play(harness, { projectId, worktreePath, by: "agent", projectCommands: "permitted" });
          const a = yield* start(first);
          const b = yield* start(second);
          expect([a.slot, b.slot]).toEqual([0, 1]);
          expect(yield* harness.activeCheckouts).toEqual([first, second]);
          const [runA] = yield* calls(first);
          const [runB] = yield* calls(second);
          expect(runA!.cwd).toBe(first);
          expect(runA!.env).toMatchObject({
            T3CODE_PROJECT_ROOT: root,
            T3CODE_WORKTREE_PATH: first,
            T3CODE_SLOT: "0",
            T3CODE_SESSION_PATH: yield* sessionFolder(a),
            ...SCREEN_ENV,
          });
          expect(runA!.env.T3CODE_CACHE_PATH).toBe(runB!.env.T3CODE_CACHE_PATH);
          expect(runA!.env.T3CODE_OUTPUT_PATH).not.toBe(runB!.env.T3CODE_OUTPUT_PATH);

          yield* harness.stop({ sessionId: a.id });
          yield* harness.packet({ projectId, worktreePath: second, projectCommands: "permitted" });
          expect((yield* calls(second)).at(-1)!.env.T3CODE_SLOT).toBe(String(b.slot));
          expect(yield* harness.activeCheckouts).toEqual([second]);
          const c = yield* start(root);
          expect(c.slot).toBe(a.slot);
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const recording = path.join(yield* sessionFolder(a), "recording.mkv");
          yield* fileSystem.writeFileString(recording, "raw video");
          const remove = yield* CheckoutRemovalHooks.beforeRemoveFrom;
          yield* remove(first);
          expect(yield* fileSystem.exists(recording)).toBe(false);
          expect(yield* fileSystem.exists(runB!.env.T3CODE_OUTPUT_PATH!)).toBe(true);
          yield* remove(second);
          expect((yield* harness.snapshot).sessions.map((session) => session.id)).toEqual([c.id]);
          expect(yield* fileSystem.exists(runA!.env.T3CODE_OUTPUT_PATH!)).toBe(false);
          expect((yield* start(first)).slot).toBe(b.slot);
        }),
      ),
  );

  it.effect(
    "runs the game on T3 Code's desktop, takes marks only on a recording, and stops it",
    () => {
      const screens = { opened: [] as Array<string | null>, closed: [] as Array<string> };
      return withHarness(
        ({ fixture: { checkouts }, harness, approve, calls }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* approve("harness/gw");
            const [checkout] = checkouts as [string];
            const person = yield* play(harness, {
              projectId,
              worktreePath: checkout,
              by: "person",
              net: "direct",
              projectCommands: "permitted",
            });
            expect(person).toMatchObject({
              phase: "running",
              by: "person",
              net: "direct",
              outbound: true,
              streamed: true,
              viewable: true,
              recorded: false,
              recording: null,
            });
            expect(person.progress).toBeUndefined();
            expect(screens.opened).toEqual([`/api/harness/stream/${person.id}/`]);
            expect((yield* calls(checkout)).map((call) => call.args.join(" "))).toEqual([
              "session run --by person --net direct",
            ]);

            const twice = yield* harness
              .start({
                projectId,
                worktreePath: checkout,
                by: "person",
                projectCommands: "permitted",
              })
              .pipe(Effect.exit);
            expect(failureOf(twice)).toMatchObject({ reason: "session-running" });

            const unrecorded = yield* harness
              .mark({ sessionId: person.id, note: "flicker" })
              .pipe(Effect.exit);
            expect(failureOf(unrecorded)?.detail).toContain("the session is not recorded");

            const stopped = yield* harness.stop({ sessionId: person.id });
            expect(stopped).toMatchObject({ phase: "stopped", viewable: false, error: null });
            expect(stopped.endedAt).not.toBeNull();
            expect(screens.closed).toEqual([person.id]);
            // The run was told to stop and did, before its desktop went.
            expect((yield* calls(checkout)).at(-1)!.args).toEqual(["<stopped>"]);

            const agent = yield* play(harness, {
              projectId,
              worktreePath: checkout,
              by: "agent",
              projectCommands: "permitted",
            });
            const folder = yield* sessionFolder(agent);
            expect(agent).toMatchObject({
              net: "isolated",
              outbound: false,
              streamed: false,
              viewable: false,
              recorded: true,
              recording: path.join(folder, "recording.mkv"),
            });
            expect(screens.opened.at(-1)).toBeNull();
            const readFile = Effect.map(
              fileSystem.readFileString(path.join(folder, "session.json")),
              (text) => JSON.parse(text) as Record<string, unknown>,
            );
            expect(yield* readFile).toMatchObject({
              id: agent.id,
              by: "agent",
              net: "isolated",
              claim: null,
              recorded: true,
              recording: "recording.mkv",
              recordingStartedAt: RECORDING_STARTED_AT,
              endedAt: null,
            });
            const marked = yield* harness.mark({
              sessionId: agent.id,
              note: "-starts with a dash",
              lastSeconds: 10,
            });
            expect(marked.markCount).toBe(1);
            const markCall = (yield* calls(checkout)).at(-1)!;
            expect(markCall.args).toEqual(["mark", "--last", "10", "--", "-starts with a dash"]);
            expect(markCall.env).toMatchObject({ T3CODE_SESSION_PATH: folder, ...SCREEN_ENV });
            expect(Option.getOrThrow(yield* harness.commandEnv(agent.id))).toMatchObject({
              T3CODE_SESSION_PATH: folder,
              ...SCREEN_ENV,
            });

            // An agent marks with the harness's own command too; looking at the session counts it.
            yield* fileSystem.writeFileString(
              path.join(folder, "marks.jsonl"),
              '{"note":"a"}\n{"note":"b"}\n{"note":"c"}\n',
            );
            yield* harness.touch(agent.id);
            expect((yield* harness.snapshot).sessions[0]!.markCount).toBe(3);

            const final = yield* harness.stop({ sessionId: agent.id });
            expect(final).toMatchObject({ phase: "stopped", markCount: 3 });
            expect(yield* readFile).toMatchObject({ recorded: true, error: null });
            expect((yield* readFile).endedAt).toBe(final.endedAt);
            expect((yield* harness.snapshot).sessions.map((session) => session.phase)).toEqual([
              "stopped",
            ]);
            expect(Option.isNone(yield* harness.commandEnv(agent.id))).toBe(true);
          }),
        { screens },
      );
    },
  );

  it.effect(
    "shows what a starting session is doing, and lets a viewer in only once the game is up",
    () =>
      withHarness(
        ({ fixture: { root }, harness, approve, calls }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* approve("harness/gw");
            const git = gitIn(root);
            git("init", "-q");
            git("commit", "-q", "--allow-empty", "-m", "c");
            const input = {
              projectId,
              worktreePath: root,
              claim: { id: ReviewClaimId.make("trade-in-world"), head: git("rev-parse", "HEAD") },
              by: "person",
              projectCommands: "permitted",
            } as const;
            const wrongRevision = yield* harness
              .start({ ...input, claim: { ...input.claim, head: "b".repeat(40) } })
              .pipe(Effect.exit);
            expect(failureOf(wrongRevision)?.reason).toBe("wrong-revision");

            const started = yield* harness.start(input);
            expect(started).toMatchObject({ phase: "starting", claimId: "trade-in-world" });
            const building = yield* until(
              harness,
              started.id,
              (session) => session.progress === "Building the client",
            );
            expect(building).toMatchObject({
              phase: "starting",
              progress: "Building the client",
              viewable: false,
            });
            expect((yield* calls(root))[0]!.args.join(" ")).toBe(
              "session run --by person --net direct --claim trade-in-world",
            );
            const early = yield* harness
              .viewer({ sessionId: started.id, invalidated: Effect.never })
              .pipe(Effect.exit);
            expect(failureOf(early)).toMatchObject({ reason: "not-streamed" });

            yield* fileSystem.writeFileString(
              path.join(yield* sessionFolder(started), "ready"),
              "",
            );
            const session = yield* until(harness, started.id, (now) => now.phase === "running");
            expect(session).toMatchObject({ viewable: true });
            expect(session.progress).toBeUndefined();
            const viewer = yield* harness.viewer({
              sessionId: session.id,
              invalidated: Effect.never,
            });
            const [, , , , sessionId, token] = viewer.path.split("/");
            expect(sessionId).toBe(session.id);
            expect(
              Option.getOrThrow(yield* harness.streamTarget(session.id, token!)),
            ).toMatchObject({
              socketPath: "/run/fake/run/stream.sock",
              basePath: `/api/harness/stream/${session.id}/`,
            });
            expect(Option.isNone(yield* harness.streamTarget(session.id, "f".repeat(64)))).toBe(
              true,
            );

            yield* harness.stop({ sessionId: session.id });
            expect(Option.isNone(yield* harness.streamTarget(session.id, token!))).toBe(true);
            const ended = yield* harness
              .viewer({ sessionId: session.id, invalidated: Effect.never })
              .pipe(Effect.exit);
            expect(failureOf(ended)).toMatchObject({ reason: "not-streamed" });
          }),
        { env: { FAKE_HARNESS_HOLD: "1" } },
      ),
  );

  it.effect(
    "plays every checkout with the project folder's harness, and a checkout's own only when that declares none",
    () =>
      withHarness(({ fixture: { root, checkouts }, harness, approve, calls }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* approve("harness/gw");
          const [checkout, other] = checkouts as [string, string];
          const session = yield* play(harness, {
            projectId,
            worktreePath: checkout,
            by: "agent",
            projectCommands: "permitted",
          });
          yield* harness.stop({ sessionId: session.id });
          yield* harness.packet({
            projectId,
            worktreePath: checkout,
            projectCommands: "permitted",
          });
          const made = yield* calls(checkout);
          expect(made.map((call) => call.args[0])).toEqual(["session", "<stopped>", "packet"]);
          for (const call of made) {
            expect(call.script).toBe(path.join(root, "harness", "gw"));
            expect(call.cwd).toBe(checkout);
            expect(call.env.T3CODE_WORKTREE_PATH).toBe(checkout);
          }

          yield* fileSystem.remove(path.join(root, T3_PROJECT_FILE_NAME));
          yield* play(harness, {
            projectId,
            worktreePath: other,
            by: "agent",
            projectCommands: "permitted",
          });
          expect((yield* calls(other))[0]!.script).toBe(path.join(other, "harness", "gw"));
        }),
      ),
  );

  it.effect(
    "uses the project's own cache folder when one is set, and T3 Code's after a reset",
    () =>
      withHarness(({ fixture: { root, checkouts }, harness, approve, calls }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* approve("harness/gw");
          const [checkout] = checkouts as [string];
          const own = path.join(root, "..", "existing-cache");
          yield* fileSystem.makeDirectory(own);
          const relative = yield* harness
            .setCachePath({ projectId, cachePath: "relative/cache" })
            .pipe(Effect.exit);
          expect(failureOf(relative)).toMatchObject({ reason: "invalid-cache-path" });
          const set = yield* harness.setCachePath({ projectId, cachePath: own });
          expect(set.cachePath).toBe(own);
          yield* harness.doctor({ projectId, projectCommands: "permitted" });
          expect((yield* calls(root)).at(-1)!.env.T3CODE_CACHE_PATH).toBe(own);

          const reset = yield* harness.setCachePath({ projectId, cachePath: null });
          expect(reset.cachePath).toBeNull();
          yield* play(harness, {
            projectId,
            worktreePath: checkout,
            by: "agent",
            projectCommands: "permitted",
          });
          expect((yield* calls(checkout)).at(-1)!.env.T3CODE_CACHE_PATH).toBe(
            reset.defaultCachePath,
          );
        }),
      ),
  );

  it.effect(
    "records a failed run with the harness's own reason, closes its desktop, and a retry starts again",
    () => {
      const screens = { opened: [] as Array<string | null>, closed: [] as Array<string> };
      return withHarness(
        ({ fixture: { checkouts }, harness, approve }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* approve("harness/gw");
            const [checkout] = checkouts as [string];
            const input = {
              projectId,
              worktreePath: checkout,
              by: "agent",
              projectCommands: "permitted",
            } as const;
            const failed = yield* play(harness, input);
            expect(failed).toMatchObject({ phase: "failed", recorded: false, viewable: false });
            expect(failed.error).toBe(
              "The harness's session run failed (exit 1): fake session run failure",
            );
            expect(screens.closed).toEqual([failed.id]);
            const folder = yield* sessionFolder(failed);
            expect(
              JSON.parse(yield* fileSystem.readFileString(path.join(folder, "session.json"))),
            ).toMatchObject({ recorded: false, recording: null, error: failed.error });
            // Both of its streams are kept for whoever reads why.
            const log = yield* fileSystem.readFileString(path.join(folder, "run.log"));
            expect(log).toContain("progress line");
            expect(log).toContain("fake session run failure");

            expect((yield* play(harness, input)).id).not.toBe(failed.id);
            expect((yield* harness.snapshot).sessions).toHaveLength(1);
            const other = yield* play(harness, { ...input, worktreePath: checkouts[1]! });
            expect(other.slot).toBe(failed.slot);
          }),
        { env: { FAKE_HARNESS_FAIL: "session run" }, screens },
      );
    },
  );

  it.effect("ends the session when its game quits, and fails it when its desktop dies", () =>
    Effect.gen(function* () {
      yield* withHarness(({ fixture: { checkouts }, harness, approve }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* approve("harness/gw");
          const session = yield* play(harness, {
            projectId,
            worktreePath: checkouts[0]!,
            by: "agent",
            projectCommands: "permitted",
          });
          yield* fileSystem.writeFileString(path.join(yield* sessionFolder(session), "quit"), "");
          const ended = yield* until(harness, session.id, (now) => now.endedAt !== null);
          expect(ended).toMatchObject({
            phase: "stopped",
            error: "The session ended on its own.",
            recorded: true,
          });
        }),
      );
      const screenFailed = yield* Deferred.make<string>();
      yield* withHarness(
        ({ fixture: { checkouts }, harness, approve, calls }) =>
          Effect.gen(function* () {
            yield* approve("harness/gw");
            const session = yield* play(harness, {
              projectId,
              worktreePath: checkouts[0]!,
              by: "person",
              projectCommands: "permitted",
            });
            yield* Deferred.succeed(screenFailed, "the recorder exited; see recorder.log");
            const ended = yield* until(harness, session.id, (now) => now.endedAt !== null);
            expect(ended.phase).toBe("failed");
            expect(ended.error).toContain("the recorder exited; see recorder.log");
            expect((yield* calls(checkouts[0]!)).at(-1)!.args).toEqual(["<stopped>"]);
          }),
        { screenFailed: Deferred.await(screenFailed) },
      );
    }),
  );

  it.effect("stops a session nobody watches, and keeps one that is being watched", () =>
    withHarness(({ fixture: { checkouts }, harness, approve }) =>
      Effect.gen(function* () {
        yield* approve("harness/gw");
        const [first, second] = checkouts as [string, string];
        const start = (worktreePath: string) =>
          play(harness, { projectId, worktreePath, by: "person", projectCommands: "permitted" });
        const watched = yield* start(first);
        const left = yield* start(second);
        const viewer = yield* harness.viewer({ sessionId: watched.id, invalidated: Effect.never });
        const target = Option.getOrThrow(
          yield* harness.streamTarget(watched.id, viewer.path.split("/")[5]!),
        );
        const connection = yield* target.watching(Effect.never).pipe(Effect.forkChild);

        yield* TestClock.adjust("11 minutes");
        const ended = yield* until(harness, left.id, (now) => now.endedAt !== null);
        expect(ended).toMatchObject({
          phase: "stopped",
          error: "Stopped because nobody was watching it.",
        });
        expect((yield* harness.snapshot).sessions.find((s) => s.id === watched.id)!.phase).toBe(
          "running",
        );

        // The time it has to be picked up again is counted from when the viewer left.
        yield* Fiber.interrupt(connection);
        yield* TestClock.adjust("9 minutes");
        expect((yield* harness.snapshot).sessions.find((s) => s.id === watched.id)!.phase).toBe(
          "running",
        );
        yield* TestClock.adjust("2 minutes");
        yield* until(harness, watched.id, (now) => now.endedAt !== null);
      }),
    ),
  );

  it.effect("stops the sessions it started when the server shuts down", () => {
    const screens = { opened: [] as Array<string | null>, closed: [] as Array<string> };
    return Effect.gen(function* () {
      const made = yield* fixture;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const log = path.join(made.root, "calls.jsonl");
      const [checkout] = made.checkouts as [string];
      yield* Effect.gen(function* () {
        const harness = yield* HarnessService.HarnessService;
        const writes = yield* LayoutCommandApprovalWrites.LayoutCommandApprovalWrites;
        yield* writes.set({ projectId, kind: "harness", command: "harness/gw" });
        yield* play(harness, {
          projectId,
          worktreePath: checkout,
          by: "agent",
          projectCommands: "permitted",
        });
      }).pipe(Effect.provide(harnessLayer(made.root, { env: { FAKE_HARNESS_LOG: log }, screens })));
      // The layer is closed by now: the run was told to stop, and its desktop is gone.
      const calls = (yield* fileSystem.readFileString(log))
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as Call).args.join(" "));
      expect(calls).toEqual(["session run --by agent --net isolated", "<stopped>"]);
      expect(screens.closed).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  });

  it("reads the last JSON line of a verb that prints progress on stdout first", () => {
    expect(Option.getOrUndefined(HarnessService.parseVerbJson('{"ok":true}'))).toEqual({
      ok: true,
    });
    expect(
      Option.getOrUndefined(
        HarnessService.parseVerbJson('/tmp/packet/packet.json\n{"verdict":"pass"}\n'),
      ),
    ).toEqual({ verdict: "pass" });
    expect(Option.isNone(HarnessService.parseVerbJson("not json"))).toBe(true);
  });

  it("reads a run's JSON lines and leaves the rest of its output as log", () => {
    const read = (line: string) => Option.getOrNull(HarnessService.parseRunLine(line));
    expect(read('{"phase": "Building the client"}')).toEqual({ phase: "Building the client" });
    expect(read('{"ready": true, "extra": 1}')).toEqual({ ready: true });
    expect(read('{"error": "src/main.rs:3: expected `;`"}')).toEqual({
      error: "src/main.rs:3: expected `;`",
    });
    expect(read("   Compiling city17 v0.1.0")).toBeNull();
    expect(read("[1, 2]")).toBeNull();
  });
});
