import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import { readInitiativeState } from "../dispatch/initiativeState.ts";
import { type DispatchLiveSource, makeDispatchLiveSource } from "./dispatchLiveSource.ts";

const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-21T12:00:00Z"));
const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + offsetMs));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const THREAD_ORCHESTRATOR = ThreadId.make("thread-orchestrator");
const THREAD_RUN = ThreadId.make("thread-run");
const THREAD_DIR = ThreadId.make("thread-dir");
const ALIVE_PID = 4242;
const OTHER_PID = 5151;

const registryEntry = (slug: string, overrides: Record<string, unknown> = {}) => ({
  slug,
  closed: false,
  totalWave: 3,
  totalRunning: 2,
  totalSettled: 5,
  totalCostUsd: 4,
  reportedCostUsd: 6,
  started: "2026-11-21T10:00:00Z",
  touched: "2026-11-21T11:00:00Z",
  liveUntil: at(HOUR),
  ...overrides,
});

const initiativeShow = (slug: string, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    initiative: { slug, title: `Title of ${slug}`, repos: null },
    parts: [{ id: "core", title: "Core", repo: "acme/app", zone: null, wave: 1, status: "merged" }],
    waves: [{ number: 1, opened: true, closed: false, parts: ["core"] }],
    closed: false,
    ...overrides,
  });

const decisionRecord = (id: string, state: string, initiative?: string) => ({
  schema: "decision/1",
  id,
  kind: "batch-approval",
  part: "core",
  wave: 1,
  phase: "",
  question: `Approve ${id}?`,
  options: [{ key: "go", label: "Go", command: "" }],
  default: "go",
  defaultReason: "",
  raisedAt: "2026-11-21T10:00:00Z",
  applyAfter: "0001-01-01T00:00:00Z",
  state,
  choice: "",
  chosenBy: "",
  resolvedAt: "",
  ...(initiative === undefined ? {} : { initiative }),
});

const feedRow = (row: Record<string, unknown>) =>
  `${JSON.stringify({ schema: "dp-run/1", ...row })}\n`;
const openedRow = (run: string, pid: number, part = "core") =>
  feedRow({
    ts: at(-HOUR),
    event: "run-opened",
    run,
    dir: "/work/run",
    part,
    wave: 1,
    spec: ".claude/plans/core.md",
    pid,
    phases: 2,
    initiative: "alpha",
  });
const settledRow = (run: string, pid: number, outcome: string) =>
  feedRow({
    ts: at(-60_000),
    event: "run-settled",
    run,
    dir: "/work/run",
    part: "core",
    wave: 1,
    pid,
    outcome,
  });

const processOutput = (stdout: string, code: number): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

interface Fixture {
  readonly root: string;
  readonly initiativesRoot: string;
  readonly runFeed: string;
  readonly procRoot: string;
  /** `dp initiative show` stdout per slug; a missing slug exits 1. */
  readonly shows: Map<string, string>;
  readonly dpCalls: Array<string>;
  /** `dp wave live --json` stdout per worktree; a missing one exits 1. */
  readonly waveLives: Map<string, string>;
  readonly waveCalls: Array<string>;
  readonly pidThreads: Map<number, ThreadId>;
  /** Chats working in a directory, which on its own proves nothing. */
  readonly dirThreads: Map<string, ReadonlyArray<ThreadId>>;
}

/** Real files under a temp root; a fake `dp` on PATH, a fake runner and a fake thread index. */
const withSource = <A, E, R>(
  body: (fixture: Fixture, source: DispatchLiveSource) => Effect.Effect<A, E, R>,
  options: { readonly dpInstalled?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* TestClock.setTime(NOW);
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dispatch-live-source-" });
    const bin = path.join(root, "bin");
    const fixture: Fixture = {
      root,
      initiativesRoot: path.join(root, "initiatives"),
      runFeed: path.join(root, "state", "runs.jsonl"),
      procRoot: path.join(root, "proc"),
      shows: new Map(),
      dpCalls: [],
      waveLives: new Map(),
      waveCalls: [],
      pidThreads: new Map(),
      dirThreads: new Map(),
    };
    for (const dir of [
      bin,
      path.join(fixture.initiativesRoot, ".live"),
      path.dirname(fixture.runFeed),
      fixture.procRoot,
    ]) {
      yield* fs.makeDirectory(dir, { recursive: true });
    }
    yield* fs.writeFileString(path.join(bin, "dp"), "", { mode: 0o755 });

    const runner: ProcessRunner.ProcessRunner["Service"] = {
      run: (input) => {
        if (input.args[0] === "wave") {
          const cwd = input.cwd ?? "";
          assert.deepStrictEqual(input.args, ["wave", "live", "--dir", cwd, "--json"]);
          fixture.waveCalls.push(cwd);
          const live = fixture.waveLives.get(cwd);
          return Effect.succeed(processOutput(live ?? "", live === undefined ? 1 : 0));
        }
        const slug = input.args[2] ?? "";
        assert.deepStrictEqual(input.args, ["initiative", "show", slug, "--json"]);
        fixture.dpCalls.push(slug);
        const show = fixture.shows.get(slug);
        return Effect.succeed(processOutput(show ?? "", show === undefined ? 1 : 0));
      },
    };
    const index = PluginThreadIndex.of({
      threadForClaudeSession: (session) =>
        Effect.succeed(session === "orchestrator-session" ? THREAD_ORCHESTRATOR : null),
      threadsForDir: (dir) => Effect.succeed(fixture.dirThreads.get(dir) ?? []),
      threadForPid: (pid) => Effect.succeed(fixture.pidThreads.get(pid) ?? null),
      claudeTranscript: () => Effect.succeed(null),
      decisionLookup: Effect.succeed({
        checkouts: [],
        threadForClaudeSession: () => Effect.succeed(null),
        threadsForDir: () => Effect.succeed([]),
      }),
      decisionMappingChanges: Stream.empty,
      checkouts: Effect.succeed([]),
    });

    return yield* Effect.gen(function* () {
      const source = yield* makeDispatchLiveSource({
        initiativesRoot: fixture.initiativesRoot,
        runFeedPath: fixture.runFeed,
        procRoot: fixture.procRoot,
      });
      return yield* body(fixture, source);
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(PluginThreadIndex, index),
      Effect.provideService(HostProcess.Environment, {
        PATH: options.dpInstalled === false ? "" : bin,
      }),
    );
  });

const writeRegistry = (fixture: Fixture, name: string, contents: unknown) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(
      path.join(fixture.initiativesRoot, ".live", name),
      typeof contents === "string" ? contents : JSON.stringify(contents),
    );
  });

const writeLedger = (fixture: Fixture, slug: string, contents: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.join(fixture.initiativesRoot, slug), { recursive: true });
    yield* fs.writeFileString(path.join(fixture.initiativesRoot, slug, "ledger.jsonl"), contents);
  });

const ledgerLine = (row: Record<string, unknown>) => `${JSON.stringify(row)}\n`;
const createdLine = (slug: string, at: string = "2026-11-01T09:00:00Z") =>
  ledgerLine({ type: "initiative-created", at, slug, title: `Ledger title of ${slug}` });
const closedLine = (at: string, fields: Record<string, unknown>) =>
  ledgerLine({ type: "initiative-closed", at, ...fields });

const writePairRecord = (fixture: Fixture, slug: string, record: unknown) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(fixture.initiativesRoot, ".pairs", slug);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, "record.json"), JSON.stringify(record));
  });

/** Swaps the initiatives root for a plain file, so listing it fails with something other than NotFound. */
const breakRoot = (fixture: Fixture) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(fixture.initiativesRoot, { recursive: true });
    yield* fs.writeFileString(fixture.initiativesRoot, "not a directory");
  });

const markAlive = (fixture: Fixture, pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.join(fixture.procRoot, String(pid)));
  });

const waveChild = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  kind: "phase-executor",
  phase: id,
  attempt: 1,
  state: "running",
  costUsd: null,
  stale: false,
  disposition: "",
  engine: "codex",
  model: "gpt-6.2",
  sessionId: `session-${id}`,
  started: "2026-11-21T11:00:00Z",
  alive: true,
  ...overrides,
});

const waveLivePart = (
  part: string,
  initiative: string,
  children: ReadonlyArray<Record<string, unknown>>,
) => ({
  runId: `run-${part}`,
  runStartedAt: "2026-11-21T11:00:00Z",
  alive: true,
  part,
  wave: 1,
  dir: `/work/${part}`,
  initiative,
  complete: false,
  children,
  gate: null,
  phases: [],
});

const waveLiveOutput = (...parts: ReadonlyArray<ReturnType<typeof waveLivePart>>) =>
  JSON.stringify({ schema: "mc/1", parts });

/** A part worktree whose `.claude/work` holds a wave-run file, so dp is worth asking about it. */
const makeWorktree = (fixture: Fixture, name: string, withWaveFile = true) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktree = path.join(fixture.root, "worktrees", name);
    const work = path.join(worktree, ".claude", "work");
    yield* fs.makeDirectory(work, { recursive: true });
    if (withWaveFile) yield* fs.writeFileString(path.join(work, "wave-run-1.json"), "{}");
    return worktree;
  });

const seatRecord = (state: string, roles: Record<string, unknown>, ceiling?: number) => ({
  state,
  roles,
  ...(ceiling === undefined ? {} : { spend_ceiling_usd: ceiling }),
});

const liveEntry = (slug: string, worktrees: ReadonlyArray<string>, overrides = {}) =>
  registryEntry(slug, { repos: [{ root: "/repo", worktrees }], ...overrides });

const DRIVER_AND_SUPERVISOR = {
  driver: { session_id: "driver-session", model: "opus", incarnation: 2 },
  supervisor: { session_id: "supervisor-session", model: "sonnet", incarnation: 1 },
};

it.layer(NodeServices.layer)("dispatch live source", (it) => {
  it.effect("reports open initiatives only, skipping an unreadable registry file", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(
          fixture,
          "alpha.json",
          registryEntry("alpha", { orchestratorSession: "orchestrator-session" }),
        );
        yield* writeRegistry(fixture, "beta.json", registryEntry("beta", { closed: true }));
        yield* writeRegistry(fixture, "broken.json", "{");
        yield* writeRegistry(
          fixture,
          "delta.json",
          registryEntry("delta", { orchestratorPid: OTHER_PID }),
        );
        yield* writeRegistry(fixture, "gamma.json", registryEntry("gamma"));
        fixture.shows.set("alpha", initiativeShow("alpha"));
        fixture.shows.set("delta", initiativeShow("delta"));
        fixture.shows.set("gamma", initiativeShow("gamma", { closed: true }));
        fixture.pidThreads.set(OTHER_PID, THREAD_RUN);

        const { initiatives } = yield* source.snapshot;
        assert.deepStrictEqual(
          initiatives.map(({ slug, title, orchestratorThreadId }) => ({
            slug,
            title,
            orchestratorThreadId,
          })),
          [
            { slug: "alpha", title: "Title of alpha", orchestratorThreadId: THREAD_ORCHESTRATOR },
            { slug: "delta", title: "Title of delta", orchestratorThreadId: THREAD_RUN },
          ],
        );
      }),
    ),
  );

  it.effect.each([
    { name: "dp exits non-zero", dpInstalled: true, totalWave: 3 },
    { name: "dp is missing", dpInstalled: false, totalWave: 3 },
    { name: "dp returns invalid JSON", dpInstalled: true, totalWave: 3, show: "{" },
    { name: "dp is missing and the registry has no waves", dpInstalled: false, totalWave: 0 },
  ])("still reports the initiative when $name", ({ dpInstalled, show, totalWave }) =>
    withSource(
      (fixture, source) =>
        Effect.gen(function* () {
          yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha", { totalWave }));
          if (show !== undefined) fixture.shows.set("alpha", show);
          const [initiative] = (yield* source.snapshot).initiatives;
          assert.strictEqual(initiative?.title, null);
          assert.deepStrictEqual(initiative?.parts, []);
          assert.deepStrictEqual(initiative?.wave, {
            current: totalWave,
            total: totalWave,
            partsSettled: 0,
            partsTotal: 0,
          });
        }),
      { dpInstalled },
    ),
  );

  it.effect("reads each latest gate and recorded MR from the ledger", () =>
    withSource((fixture) =>
      Effect.gen(function* () {
        fixture.shows.set(
          "alpha",
          initiativeShow("alpha", {
            progress: [
              {
                part: "part-b",
                lastEventAt: at(0),
                gate: { passed: false, at: null, record: null },
              },
              {
                part: "part-a",
                lastEventAt: at(-HOUR),
                gate: { passed: true, at: at(-2 * HOUR), record: "/work/part-a/gate.json" },
              },
              { part: "part-c", lastEventAt: null, gate: null },
              { part: "part-d" },
              { part: "part-e", gate: { passed: true } },
            ],
            deliveries: [
              { part_id: "part-b", mr: "!24" },
              { part_id: "part-a", mr: "!18" },
              { part_id: "part-b", mr: "!26" },
            ],
          }),
        );

        const state = yield* readInitiativeState("alpha");
        assert.deepStrictEqual(state?.progress, [
          { part: "part-b", lastEventAt: at(0), gate: { passed: false, at: null, record: null } },
          {
            part: "part-a",
            lastEventAt: at(-HOUR),
            gate: { passed: true, at: at(-2 * HOUR), record: "/work/part-a/gate.json" },
          },
          { part: "part-c", lastEventAt: null, gate: null },
          { part: "part-d", lastEventAt: null, gate: null },
          { part: "part-e", lastEventAt: null, gate: { passed: true, at: null, record: null } },
        ]);
        assert.deepStrictEqual(state?.deliveries, [
          { part: "part-b", mr: "!24" },
          { part: "part-a", mr: "!18" },
          { part: "part-b", mr: "!26" },
        ]);
      }),
    ),
  );

  it.effect.each([
    { name: "omitted", lists: {} },
    { name: "null", lists: { progress: null, deliveries: null } },
    { name: "empty", lists: { progress: [], deliveries: [] } },
  ])("reads $name ledger lists as empty arrays", ({ lists }) =>
    withSource((fixture) =>
      Effect.gen(function* () {
        fixture.shows.set("alpha", initiativeShow("alpha", lists));
        const state = yield* readInitiativeState("alpha");
        assert.deepStrictEqual(state?.progress, []);
        assert.deepStrictEqual(state?.deliveries, []);
      }),
    ),
  );

  it.effect("reads each ledger list independently of the other", () =>
    withSource((fixture) =>
      Effect.gen(function* () {
        fixture.shows.set(
          "alpha",
          initiativeShow("alpha", {
            progress: null,
            deliveries: [{ part_id: "part-a", mr: "!18" }],
          }),
        );
        fixture.shows.set(
          "beta",
          initiativeShow("beta", {
            progress: [{ part: "part-b", lastEventAt: at(0), gate: null }],
          }),
        );
        const alpha = yield* readInitiativeState("alpha");
        const beta = yield* readInitiativeState("beta");
        assert.deepStrictEqual(alpha?.progress, []);
        assert.deepStrictEqual(alpha?.deliveries, [{ part: "part-a", mr: "!18" }]);
        assert.deepStrictEqual(beta?.progress, [
          { part: "part-b", lastEventAt: at(0), gate: null },
        ]);
        assert.deepStrictEqual(beta?.deliveries, []);
      }),
    ),
  );

  it.effect.each([
    { list: "progress", row: { part: "part-a", gate: { passed: "false" } } },
    { list: "deliveries", row: { part: "part-a", mr: "!18" } },
  ])("treats a malformed $list row as an unreadable ledger", ({ list, row }) =>
    withSource((fixture) =>
      Effect.gen(function* () {
        fixture.shows.set("alpha", initiativeShow("alpha", { [list]: [row] }));
        assert.strictEqual(yield* readInitiativeState("alpha"), null);
      }),
    ),
  );

  it.effect("runs dp again only after the initiative's ledger changes", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha"));
        yield* writeLedger(fixture, "alpha", "{}\n");
        fixture.shows.set("alpha", initiativeShow("alpha"));

        yield* source.snapshot;
        yield* source.snapshot;
        assert.deepStrictEqual(fixture.dpCalls, ["alpha"]);

        fixture.shows.set(
          "alpha",
          initiativeShow("alpha", { initiative: { slug: "alpha", title: "Renamed", repos: null } }),
        );
        yield* writeLedger(fixture, "alpha", "{}\n{}\n");
        const [initiative] = (yield* source.snapshot).initiatives;
        assert.deepStrictEqual(fixture.dpCalls, ["alpha", "alpha"]);
        assert.strictEqual(initiative?.title, "Renamed");
      }),
    ),
  );

  it.effect("counts open decisions of the initiative across its checkouts", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = path.join(fixture.root, "repo");
        const worktree = path.join(fixture.root, "repo-worktree");
        const orchestratorCwd = path.join(fixture.root, "orchestrator");
        const unrelated = path.join(fixture.root, "unrelated");
        const write = (checkout: string, record: ReturnType<typeof decisionRecord>) =>
          Effect.gen(function* () {
            const dir = path.join(checkout, ".claude", "work", "decisions");
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(path.join(dir, `${record.id}.json`), JSON.stringify(record));
          });
        yield* write(repoRoot, decisionRecord("mine", "open", "alpha"));
        yield* write(repoRoot, decisionRecord("untagged", "open"));
        yield* write(repoRoot, decisionRecord("theirs", "open", "beta"));
        yield* write(repoRoot, decisionRecord("answered", "answered", "alpha"));
        yield* write(worktree, decisionRecord("in-worktree", "open", "alpha"));
        yield* write(orchestratorCwd, decisionRecord("at-orchestrator", "open"));
        yield* write(unrelated, decisionRecord("elsewhere", "open", "alpha"));
        yield* writeRegistry(
          fixture,
          "alpha.json",
          registryEntry("alpha", {
            orchestratorCwd,
            repos: [{ root: repoRoot, worktrees: [worktree] }],
          }),
        );

        const [initiative] = (yield* source.snapshot).initiatives;
        assert.strictEqual(initiative?.openDecisions, 2);
      }),
    ),
  );

  it.effect("reads only appended run feed rows and keeps a run's chat after its pid exits", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const first = openedRow("r-1", ALIVE_PID);
        const dead = openedRow("r-2", OTHER_PID);
        yield* fs.writeFileString(fixture.runFeed, first + dead);
        yield* markAlive(fixture, ALIVE_PID);
        fixture.pidThreads.set(ALIVE_PID, THREAD_RUN);

        const before = (yield* source.snapshot).children;
        assert.deepStrictEqual(
          before.map(({ id, state, threadId, part }) => ({ id, state, threadId, part })),
          [
            { id: "r-1:4242", state: "running", threadId: THREAD_RUN, part: "core" },
            { id: "r-2:5151", state: "aborted", threadId: null, part: "core" },
          ],
        );

        // Same length, same file: a reader that went back to the start would see "corx".
        const rewrittenFirst = openedRow("r-1", ALIVE_PID, "corx");
        yield* fs.writeFileString(
          fixture.runFeed,
          rewrittenFirst + dead + settledRow("r-1", ALIVE_PID, "passed"),
        );
        yield* fs.remove(path.join(fixture.procRoot, String(ALIVE_PID)), { recursive: true });
        fixture.pidThreads.delete(ALIVE_PID);

        const after = (yield* source.snapshot).children;
        assert.deepStrictEqual(
          after.map(({ id, state, threadId, part }) => ({ id, state, threadId, part })),
          [
            { id: "r-1:4242", state: "settled", threadId: THREAD_RUN, part: "core" },
            { id: "r-2:5151", state: "aborted", threadId: null, part: "core" },
          ],
        );
      }),
    ),
  );

  it.effect(
    "gives a run whose process names no chat to no chat, even the only chat in its directory",
    () =>
      withSource((fixture, source) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(fixture.runFeed, openedRow("r-1", ALIVE_PID));
          yield* markAlive(fixture, ALIVE_PID);
          fixture.dirThreads.set("/work/run", [THREAD_DIR]);

          const children = (yield* source.snapshot).children;
          assert.deepStrictEqual(
            children.map(({ id, state, threadId }) => ({ id, state, threadId })),
            [{ id: "r-1:4242", state: "running", threadId: null }],
          );
        }),
      ),
  );

  it.effect("treats an unsettled run as running when there is no process directory", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(fixture.procRoot, { recursive: true });
        yield* fs.writeFileString(fixture.runFeed, openedRow("r-1", OTHER_PID));
        const { children } = yield* source.snapshot;
        assert.deepStrictEqual(
          children.map((child) => child.state),
          ["running"],
        );
      }),
    ),
  );

  it.effect.each([
    { name: "a parent directory", slug: "../../elsewhere" },
    { name: "a path separator", slug: "alpha/beta" },
    { name: "a leading dash", slug: "-rf" },
    { name: "a leading dot", slug: ".hidden" },
    { name: "more than 128 characters", slug: "a".repeat(129) },
  ])("skips a registry entry whose slug has $name", ({ slug }) =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha"));
        yield* writeRegistry(fixture, "bad.json", registryEntry(slug));
        fixture.shows.set("alpha", initiativeShow("alpha"));
        fixture.shows.set(slug, initiativeShow(slug));

        const { initiatives } = yield* source.snapshot;
        assert.deepStrictEqual(
          initiatives.map((initiative) => initiative.slug),
          ["alpha"],
        );
        assert.deepStrictEqual(fixture.dpCalls, ["alpha"]);
      }),
    ),
  );

  it.effect("retries a failed dp read after a backoff even when the ledger is unchanged", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha"));
        yield* writeLedger(fixture, "alpha", "{}\n");

        const first = (yield* source.snapshot).initiatives[0];
        assert.strictEqual(first?.title, null);

        fixture.shows.set("alpha", initiativeShow("alpha"));
        const early = (yield* source.snapshot).initiatives[0];
        assert.strictEqual(early?.title, null);
        assert.deepStrictEqual(fixture.dpCalls, ["alpha"]);

        yield* TestClock.adjust("60 seconds");
        const later = (yield* source.snapshot).initiatives[0];
        assert.strictEqual(later?.title, "Title of alpha");
        assert.deepStrictEqual(fixture.dpCalls, ["alpha", "alpha"]);

        yield* TestClock.adjust("10 minutes");
        yield* source.snapshot;
        assert.deepStrictEqual(fixture.dpCalls, ["alpha", "alpha"]);
      }),
    ),
  );

  it.effect("re-checks liveness on a timer while a run is recorded as running", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(fixture.runFeed, openedRow("r-1", ALIVE_PID));
        yield* markAlive(fixture, ALIVE_PID);
        const states = (snapshot: Effect.Success<typeof source.snapshot>) =>
          snapshot.children.map((child) => child.state);
        assert.deepStrictEqual(states(yield* source.snapshot), ["running"]);

        const signal = yield* Effect.forkChild(Stream.runHead(source.changes));
        yield* Effect.yieldNow;
        yield* fs.remove(path.join(fixture.procRoot, String(ALIVE_PID)), { recursive: true });

        yield* TestClock.adjust("29 seconds");
        assert.isUndefined(signal.pollUnsafe());
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(signal);
        assert.deepStrictEqual(states(yield* source.snapshot), ["aborted"]);
      }),
    ),
  );

  it.effect("does not wake on a timer once nothing is running", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha", { totalRunning: 0 }));
        fixture.shows.set("alpha", initiativeShow("alpha"));
        yield* source.snapshot;
        const signal = yield* Effect.forkChild(Stream.runHead(source.changes));
        yield* Effect.yieldNow;
        yield* TestClock.adjust("10 minutes");
        assert.isUndefined(signal.pollUnsafe());
      }),
    ),
  );

  it.effect("re-checks on a timer while only the registry counts runs as running", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha"));
        fixture.shows.set("alpha", initiativeShow("alpha"));
        assert.strictEqual((yield* source.snapshot).initiatives[0]?.running, 2);
        const signal = yield* Effect.forkChild(Stream.runHead(source.changes));
        yield* Effect.yieldNow;
        yield* TestClock.adjust("29 seconds");
        assert.isUndefined(signal.pollUnsafe());
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(signal);
      }),
    ),
  );
  it.effect(
    "lists an open initiative that has a ledger but no live entry, skipping dot directories",
    () =>
      withSource((fixture, source) =>
        Effect.gen(function* () {
          yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha"));
          fixture.shows.set("alpha", initiativeShow("alpha"));
          yield* writeLedger(
            fixture,
            "solo",
            createdLine("solo") +
              ledgerLine({ type: "gate-pass", at: at(-3 * HOUR), part: "core" }),
          );
          fixture.shows.set("solo", initiativeShow("solo"));
          yield* writeLedger(fixture, ".archive", createdLine(".archive"));
          fixture.shows.set(".archive", initiativeShow(".archive"));

          const { initiatives } = yield* source.snapshot;
          assert.deepStrictEqual(
            initiatives.map(({ slug, title, lastLedgerEventAt, running }) => ({
              slug,
              title,
              lastLedgerEventAt,
              running,
            })),
            [
              { slug: "alpha", title: "Title of alpha", lastLedgerEventAt: null, running: 2 },
              {
                slug: "solo",
                title: "Title of solo",
                lastLedgerEventAt: at(-3 * HOUR),
                running: 0,
              },
            ],
          );
          assert.deepStrictEqual(fixture.dpCalls.toSorted(), ["alpha", "solo"]);
        }),
      ),
  );

  it.effect("reports a ledger-only initiative even when a ledger line is malformed", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeLedger(
          fixture,
          "solo",
          createdLine("solo") + '{"type":"nod",\n' + ledgerLine({ type: "nod", at: at(-HOUR) }),
        );

        const [initiative] = (yield* source.snapshot).initiatives;
        assert.deepStrictEqual(
          [initiative?.slug, initiative?.title, initiative?.lastLedgerEventAt],
          ["solo", "Ledger title of solo", at(-HOUR)],
        );
      }),
    ),
  );

  it.effect("lists closures from the last 90 days from the ledger alone, without running dp", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const repoRoot = "/work/verified-repo";
        yield* writeRegistry(
          fixture,
          "verified.json",
          registryEntry("verified", {
            repos: [{ root: repoRoot, worktrees: ["/work/verified-wt"] }],
          }),
        );
        yield* writeLedger(
          fixture,
          "verified",
          createdLine("verified") +
            closedLine(at(-10 * DAY), { outcome: "completed", verified: "gate passed on main" }),
        );
        yield* writeLedger(
          fixture,
          "unverified",
          createdLine("unverified") +
            closedLine(at(-2 * DAY), { outcome: "completed", unverified: "released, unused" }),
        );
        yield* writeLedger(
          fixture,
          "dropped",
          createdLine("dropped") +
            closedLine(at(-DAY), { outcome: "dropped", reason: "superseded" }),
        );
        yield* writeLedger(
          fixture,
          "twice",
          createdLine("twice") +
            closedLine(at(-5 * DAY), { outcome: "dropped", reason: "first close" }) +
            "not json\n" +
            closedLine(at(-4 * DAY), { outcome: "completed", verified: "second close" }),
        );
        yield* writeLedger(
          fixture,
          "edge",
          createdLine("edge") + closedLine(at(-90 * DAY), { outcome: "dropped", reason: "edge" }),
        );
        yield* writeLedger(
          fixture,
          "old",
          createdLine("old") +
            closedLine(at(-90 * DAY - 1000), { outcome: "dropped", reason: "too old" }),
        );
        yield* writeLedger(
          fixture,
          "untimed",
          createdLine("untimed") + ledgerLine({ type: "initiative-closed", outcome: "completed" }),
        );

        const snapshot = yield* source.snapshot;
        assert.deepStrictEqual(snapshot.initiatives, []);
        assert.deepStrictEqual(fixture.dpCalls, []);
        assert.deepStrictEqual(snapshot.closedInitiatives, [
          {
            slug: "dropped",
            title: "Ledger title of dropped",
            outcome: "dropped",
            closedAt: at(-DAY),
            note: "superseded",
            repoRoots: [],
          },
          {
            slug: "edge",
            title: "Ledger title of edge",
            outcome: "dropped",
            closedAt: at(-90 * DAY),
            note: "edge",
            repoRoots: [],
          },
          {
            slug: "twice",
            title: "Ledger title of twice",
            outcome: "verified",
            closedAt: at(-4 * DAY),
            note: "second close",
            repoRoots: [],
          },
          {
            slug: "unverified",
            title: "Ledger title of unverified",
            outcome: "unverified",
            closedAt: at(-2 * DAY),
            note: "released, unused",
            repoRoots: [],
          },
          {
            slug: "verified",
            title: "Ledger title of verified",
            outcome: "verified",
            closedAt: at(-10 * DAY),
            note: "gate passed on main",
            repoRoots: [repoRoot, "/work/verified-wt"],
          },
        ]);
      }),
    ),
  );

  it.effect(
    "reports the pair record's dir as the checkout of an initiative with no live entry",
    () =>
      withSource((fixture, source) =>
        Effect.gen(function* () {
          yield* writeLedger(fixture, "solo", createdLine("solo"));
          yield* writePairRecord(fixture, "solo", { dir: "/work/pair", state: "running" });
          yield* writeRegistry(
            fixture,
            "alpha.json",
            registryEntry("alpha", { orchestratorCwd: "/work/orchestrator" }),
          );
          yield* writePairRecord(fixture, "alpha", { dir: "/work/alpha-pair" });

          const { initiatives } = yield* source.snapshot;
          assert.deepStrictEqual(
            initiatives.map(({ slug, checkout, repoRoots }) => ({ slug, checkout, repoRoots })),
            [
              { slug: "alpha", checkout: "/work/orchestrator", repoRoots: ["/work/orchestrator"] },
              { slug: "solo", checkout: "/work/pair", repoRoots: ["/work/pair"] },
            ],
          );
        }),
      ),
  );

  it.effect("runs dp for a ledger-only initiative only when its ledger changes", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeLedger(fixture, "solo", createdLine("solo"));
        fixture.shows.set("solo", initiativeShow("solo"));

        yield* source.snapshot;
        yield* TestClock.adjust("10 minutes");
        yield* source.snapshot;
        assert.deepStrictEqual(fixture.dpCalls, ["solo"]);

        yield* fs.writeFileString(
          path.join(fixture.initiativesRoot, "solo", "ledger.jsonl"),
          ledgerLine({ type: "nod", at: at(0) }),
          { flag: "a" },
        );
        const [initiative] = (yield* source.snapshot).initiatives;
        assert.deepStrictEqual(fixture.dpCalls, ["solo", "solo"]);
        assert.strictEqual(initiative?.lastLedgerEventAt, at(0));
      }),
    ),
  );

  it.effect("keeps the last initiatives and read time through a failed read, then recovers", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const seed = Effect.gen(function* () {
          yield* fs.makeDirectory(path.join(fixture.initiativesRoot, ".live"), { recursive: true });
          yield* writeLedger(fixture, "solo", createdLine("solo"));
          yield* writeLedger(
            fixture,
            "gone",
            createdLine("gone") + closedLine(at(-DAY), { outcome: "dropped", reason: "moot" }),
          );
        });
        yield* seed;

        const healthy = yield* source.snapshot;
        assert.strictEqual(healthy.readAt, at(0));
        assert.isNull(healthy.readFailure);
        assert.deepStrictEqual(
          healthy.initiatives.map((initiative) => initiative.slug),
          ["solo"],
        );

        yield* breakRoot(fixture);
        yield* TestClock.adjust("1 minute");
        const failed = yield* source.snapshot;
        assert.deepStrictEqual(failed.initiatives, healthy.initiatives);
        assert.deepStrictEqual(failed.closedInitiatives, healthy.closedInitiatives);
        assert.strictEqual(failed.readAt, at(0));
        assert.strictEqual(failed.readFailure?.at, at(60_000));
        assert.isAbove(failed.readFailure?.detail.length ?? 0, 0);

        yield* TestClock.adjust("1 minute");
        const stillFailed = yield* source.snapshot;
        assert.strictEqual(stillFailed.readAt, at(0));
        assert.strictEqual(stillFailed.readFailure?.at, at(120_000));

        yield* fs.remove(fixture.initiativesRoot);
        yield* seed;
        yield* TestClock.adjust("1 minute");
        const recovered = yield* source.snapshot;
        assert.strictEqual(recovered.readAt, at(180_000));
        assert.isNull(recovered.readFailure);
        assert.deepStrictEqual(
          recovered.initiatives.map((initiative) => initiative.slug),
          ["solo"],
        );
      }),
    ),
  );

  it.effect("reports no read time and no initiatives when the very first read fails", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* breakRoot(fixture);
        const snapshot = yield* source.snapshot;
        assert.isUndefined(snapshot.readAt);
        assert.strictEqual(snapshot.readFailure?.at, at(0));
        assert.deepStrictEqual([snapshot.initiatives, snapshot.closedInitiatives], [[], []]);
      }),
    ),
  );

  it.effect("treats a missing initiatives root as a successful read of nothing", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(fixture.initiativesRoot, { recursive: true });
        const snapshot = yield* source.snapshot;
        assert.strictEqual(snapshot.readAt, at(0));
        assert.isNull(snapshot.readFailure);
        assert.deepStrictEqual([snapshot.initiatives, snapshot.closedInitiatives], [[], []]);
      }),
    ),
  );

  it.effect("re-checks on a timer while the last read failed", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* breakRoot(fixture);
        assert.isNotNull((yield* source.snapshot).readFailure);
        const signal = yield* Effect.forkChild(Stream.runHead(source.changes));
        yield* Effect.yieldNow;
        yield* TestClock.adjust("29 seconds");
        assert.isUndefined(signal.pollUnsafe());
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(signal);
      }),
    ),
  );
  it.effect("signals a change when an open initiative's pair record is rewritten", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(fixture, "alpha.json", liveEntry("alpha", []));
        yield* writePairRecord(fixture, "alpha", seatRecord("running", DRIVER_AND_SUPERVISOR, 600));
        fixture.shows.set("alpha", initiativeShow("alpha"));
        yield* source.snapshot;
        const signal = yield* Effect.forkChild(Stream.runHead(source.changes));
        const realTime = (ms: number) =>
          Effect.promise(
            // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the OS delivers a file-watch event on its own schedule; nothing in-process marks its arrival.
            () => new Promise<void>((resolve) => setTimeout(resolve, ms)),
          );
        yield* realTime(100);

        yield* writePairRecord(fixture, "alpha", seatRecord("running", DRIVER_AND_SUPERVISOR, 900));
        for (let attempt = 0; attempt < 50 && signal.pollUnsafe() === undefined; attempt += 1) {
          yield* realTime(20);
          yield* TestClock.adjust("250 millis");
        }
        yield* Fiber.join(signal);
      }),
    ),
  );

  it.effect("lists the running agents of a running initiative and keeps its running count", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const live = yield* makeWorktree(fixture, "ui");
        const quiet = yield* makeWorktree(fixture, "docs", false);
        yield* writeRegistry(fixture, "alpha.json", liveEntry("alpha", [live, quiet]));
        yield* writePairRecord(fixture, "alpha", seatRecord("running", DRIVER_AND_SUPERVISOR, 600));
        fixture.shows.set("alpha", initiativeShow("alpha"));
        fixture.waveLives.set(
          live,
          waveLiveOutput(
            waveLivePart("ui", "alpha", [
              waveChild("2"),
              waveChild("1", { kind: "review-thread", engine: "claude", model: "opus" }),
              waveChild("3", { state: "settled" }),
              waveChild("4", { alive: false }),
            ]),
            waveLivePart("api", "beta", [waveChild("1")]),
          ),
        );

        const [initiative] = (yield* source.snapshot).initiatives;
        assert.deepStrictEqual(initiative?.agents, {
          running: [
            { engine: "claude", model: "opus", role: "driver", part: null },
            { engine: "claude", model: "sonnet", role: "supervisor", part: null },
            { engine: "claude", model: "opus", role: "reviewer", part: "ui" },
            { engine: "codex", model: "gpt-6.2", role: "executor", part: "ui" },
          ],
          soFar: null,
        });
        assert.deepStrictEqual(fixture.waveCalls, [live]);
        assert.strictEqual(initiative?.running, 2);
        assert.strictEqual(initiative?.settled.total, 7);
        assert.deepStrictEqual(initiative?.spend, { usd: 6, state: "estimated", ceilingUsd: 600 });
      }),
    ),
  );

  it.effect.each([
    { name: "has no running work", overrides: { totalRunning: 0 } },
    { name: "has a running count that has expired", overrides: { liveUntil: at(-1) } },
    { name: "has no live entry", overrides: null },
  ])("runs no dp wave command for an initiative that $name", ({ overrides }) =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const live = yield* makeWorktree(fixture, "ui");
        if (overrides === null) {
          yield* writeLedger(fixture, "alpha", createdLine("alpha"));
        } else {
          yield* writeRegistry(fixture, "alpha.json", liveEntry("alpha", [live], overrides));
        }
        yield* writePairRecord(
          fixture,
          "alpha",
          seatRecord("running", {
            driver: { session_id: "driver-session", model: "opus", incarnation: 3 },
            supervisor: { session_id: "", model: "sonnet", incarnation: 1 },
          }),
        );
        fixture.shows.set("alpha", initiativeShow("alpha"));
        fixture.waveLives.set(live, waveLiveOutput(waveLivePart("ui", "alpha", [waveChild("1")])));

        const [initiative] = (yield* source.snapshot).initiatives;
        assert.deepStrictEqual(initiative?.agents, {
          running: [{ engine: "claude", model: "opus", role: "driver", part: null }],
          soFar: null,
        });
        assert.deepStrictEqual(fixture.waveCalls, []);
      }),
    ),
  );

  it.effect.each([
    { name: "a closed pair", record: seatRecord("closed", DRIVER_AND_SUPERVISOR) },
    { name: "no pair record", record: null },
  ])("lists no seat for $name", ({ record }) =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha", { totalRunning: 0 }));
        if (record !== null) yield* writePairRecord(fixture, "alpha", record);
        fixture.shows.set("alpha", initiativeShow("alpha"));
        const [initiative] = (yield* source.snapshot).initiatives;
        assert.deepStrictEqual(initiative?.agents, { running: [], soFar: null });
      }),
    ),
  );

  it.effect.each([
    { name: "sets one", record: seatRecord("running", {}, 600), ceilingUsd: 600 },
    { name: "omits one", record: seatRecord("running", {}), ceilingUsd: null },
    { name: "sets zero", record: seatRecord("running", {}, 0), ceilingUsd: null },
    { name: "is missing", record: null, ceilingUsd: null },
  ])("sends the spend ceiling when the pair record $name", ({ record, ceilingUsd }) =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        yield* writeRegistry(fixture, "alpha.json", registryEntry("alpha"));
        if (record !== null) yield* writePairRecord(fixture, "alpha", record);
        fixture.shows.set("alpha", initiativeShow("alpha"));
        const [initiative] = (yield* source.snapshot).initiatives;
        assert.deepStrictEqual(initiative?.spend, { usd: 6, state: "estimated", ceilingUsd });
      }),
    ),
  );

  it.effect("asks dp about a worktree again only after its wave-run files change", () =>
    withSource((fixture, source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const live = yield* makeWorktree(fixture, "ui");
        yield* writeRegistry(fixture, "alpha.json", liveEntry("alpha", [live]));
        fixture.shows.set("alpha", initiativeShow("alpha"));
        fixture.waveLives.set(live, waveLiveOutput(waveLivePart("ui", "alpha", [waveChild("1")])));

        const first = (yield* source.snapshot).initiatives[0]?.agents;
        const second = (yield* source.snapshot).initiatives[0]?.agents;
        assert.deepStrictEqual(fixture.waveCalls, [live]);
        assert.deepStrictEqual(second, first);
        assert.strictEqual(first?.running.length, 1);

        fixture.waveLives.set(live, waveLiveOutput(waveLivePart("ui", "alpha", [])));
        yield* fs.writeFileString(path.join(live, ".claude", "work", "wave-run-1.json"), "{ }\n");
        const third = (yield* source.snapshot).initiatives[0]?.agents;
        assert.deepStrictEqual(fixture.waveCalls, [live, live]);
        assert.deepStrictEqual(third?.running, []);
      }),
    ),
  );
});
