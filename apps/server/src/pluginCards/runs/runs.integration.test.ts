import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { PluginLiveState, type PluginRunMessage, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as PluginCards from "../core/PluginCards.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import * as ThreadCommands from "../core/threadCommands.ts";

const SLUG = "alpha-refactor";
const OTHER_SLUG = "beta-cleanup";
const DRIVER_SESSION = "00000000-0000-4000-8000-000000000002";
const SUPERVISOR_SESSION = "00000000-0000-4000-8000-000000000003";
const PREVIOUS_SUPERVISOR_SESSION = "00000000-0000-4000-8000-000000000008";
const OTHER_SUPERVISOR_SESSION = "00000000-0000-4000-8000-000000000011";
const DRIVER_THREAD = ThreadId.make("driver-thread");
const SUPERVISOR_THREAD = ThreadId.make("supervisor-thread");
const PREVIOUS_SUPERVISOR_THREAD = ThreadId.make("previous-supervisor-thread");
const OTHER_SUPERVISOR_THREAD = ThreadId.make("other-supervisor-thread");

const threadsBySession = new Map([
  [DRIVER_SESSION, DRIVER_THREAD],
  [SUPERVISOR_SESSION, SUPERVISOR_THREAD],
  [PREVIOUS_SUPERVISOR_SESSION, PREVIOUS_SUPERVISOR_THREAD],
  [OTHER_SUPERVISOR_SESSION, OTHER_SUPERVISOR_THREAD],
]);

interface Reply {
  readonly out: string;
  readonly code?: number;
}

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);
type Services = Layer.Success<typeof services>;

const index = Layer.succeed(
  PluginThreadIndex,
  PluginThreadIndex.of({
    threadForClaudeSession: (sessionId) => Effect.succeed(threadsBySession.get(sessionId) ?? null),
    threadsForDir: () => Effect.succeed([]),
    threadForPid: () => Effect.succeed(null),
    claudeTranscript: () => Effect.succeed(null),
    decisionLookup: Effect.succeed({
      checkouts: [],
      threadForClaudeSession: () => Effect.succeed(null),
    }),
    decisionMappingChanges: Stream.empty,
    checkouts: Effect.succeed([]),
  }),
);

const threadCommands = Layer.succeed(ThreadCommands.ThreadCommands, {
  list: () => Effect.succeed([]),
  revision: () => Effect.succeed(null),
  follow: () => Effect.succeed({ existing: [], completed: Stream.empty }),
});

// Writes are routed to their own fake dp directory, so their scripted replies are not consumed by
// the reads the runs view makes at the same time.
const ROUTING_DP = `#!/bin/sh
case "$1 $2" in
  "initiative show" | "initiative close") FAKE_DP_DIR="$FAKE_DP_DIR/writes" ;;
esac
export FAKE_DP_DIR
exec "$(dirname "$0")/fake-dp.sh" "$@"
`;

const setup = Effect.fn("RunsIntegrationTest.setup")(function* (
  options: {
    readonly dp?: "local-bin" | "missing";
    readonly writes?: ReadonlyArray<Reply>;
    readonly message?: PluginRunMessage["status"];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-runs-integration-" }),
  );
  const home = path.join(root, "home");
  const localBin = path.join(home, ".local", "bin");
  const fakeDir = path.join(root, "fake");
  const writesDir = path.join(fakeDir, "writes");
  const initiativesRoot = path.join(root, "initiatives");
  const stateDir = path.join(root, "state");
  for (const dir of [localBin, writesDir, path.join(initiativesRoot, ".pairs", SLUG), stateDir]) {
    yield* fs.makeDirectory(dir, { recursive: true });
  }
  if (options.dp !== "missing") {
    for (const name of ["fake-dp.sh", "pair-status.json"]) {
      yield* fs.copyFile(
        path.join(import.meta.dirname, "fixtures", name),
        path.join(localBin, name),
      );
    }
    yield* fs.chmod(path.join(localBin, "fake-dp.sh"), 0o755);
    yield* fs.writeFileString(path.join(localBin, "dp"), ROUTING_DP, { mode: 0o755 });
  }
  yield* fs.writeFileString(path.join(writesDir, "next"), "1\n");
  for (const [position, reply] of (options.writes ?? []).entries()) {
    yield* fs.writeFileString(path.join(writesDir, `${position + 1}.out`), reply.out);
    yield* fs.writeFileString(path.join(writesDir, `${position + 1}.code`), `${reply.code ?? 0}\n`);
  }

  if (options.message !== undefined) {
    const at = DateTime.formatIso(yield* DateTime.now);
    const message = {
      id: "earlier",
      slug: SLUG,
      to: "supervisor",
      text: "Status?",
      sentText: "Status?",
      filePath: null,
      attachmentCount: 0,
      status: options.message,
      reason: null,
      detail: null,
      targetSessionId: null,
      attempts: 0,
      createdAt: at,
      updatedAt: at,
      deliveredAt: null,
      clientRequestId: "request-1",
      epoch: 1,
    } as const;
    const dir = path.join(stateDir, "dispatch-runs");
    yield* fs.makeDirectory(dir);
    yield* fs.writeFileString(
      path.join(dir, "steering.json"),
      JSON.stringify({ v: 1, messages: [message] }),
    );
  }

  const cards = yield* PluginCards.make({
    cardSources: [],
    liveSources: [],
    decisionSource: null,
    runs: { stateDir, initiativesRoot },
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    // No dp on PATH: the only one is the installer's ~/.local/bin/dp.
    Effect.provideService(HostProcess.Environment, {
      PATH: "/usr/bin:/bin",
      FAKE_DP_DIR: fakeDir,
      DISPATCH_INITIATIVES_ROOT: initiativesRoot,
    }),
    Effect.provide(
      Layer.mergeAll(
        threadCommands,
        index,
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      ),
    ),
  );

  const callsIn = (dir: string) =>
    fs.readFileString(path.join(dir, "calls.log")).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((log) =>
        log
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => line.split("\t")),
      ),
    );

  const editPairStatus = Effect.fn("RunsIntegrationTest.editPairStatus")(function* (
    edit: (record: Record<string, unknown>) => Record<string, unknown>,
  ) {
    const file = path.join(localBin, "pair-status.json");
    const status = JSON.parse(yield* fs.readFileString(file)) as {
      readonly pairs: ReadonlyArray<Record<string, unknown>>;
    };
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        ...status,
        pairs: status.pairs.map((record) => (record.initiative === SLUG ? edit(record) : record)),
      }),
    );
    // dp rewrites the record on every state change; the runs view watches for exactly that.
    yield* fs.writeFileString(
      path.join(initiativesRoot, ".pairs", SLUG, "record.json"),
      JSON.stringify({ initiative: SLUG }),
    );
  });

  return {
    cards,
    home,
    fakeDp: path.join(localBin, "fake-dp.sh"),
    fakeDir,
    stateDir,
    editPairStatus,
    reads: callsIn(fakeDir),
    writes: callsIn(writesDir),
    liveState: (accept: (state: PluginLiveState) => boolean) =>
      cards.subscribeLive.pipe(
        Stream.filter(accept),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
  };
});

const runIn = (state: PluginLiveState, slug = SLUG) => state.runs?.find((run) => run.slug === slug);

// Filesystem watch events and dp subprocess results reach the live state through a debounce.
const live = <E>(name: string, body: () => Effect.Effect<void, E, Scope.Scope | Services>) =>
  it.live(name, () => body().pipe(Effect.provide(services)));

const encodeLiveState = Schema.encodeEffect(PluginLiveState);
const decodeLiveState = Schema.decodeEffect(PluginLiveState);

describe("dispatch runs through PluginCards", () => {
  live("publishes each run with its roles, and finds dp in ~/.local/bin", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const state = yield* h.liveState(() => true);
      const decoded = yield* decodeLiveState(yield* encodeLiveState(state));

      // The fixture's closed pairs closed more than a day ago, so only the running ones show.
      expect(decoded.runs?.map((run) => [run.slug, run.state])).toEqual([
        [SLUG, "running"],
        [OTHER_SLUG, "running"],
      ]);
      const run = runIn(decoded);
      expect(run?.roles.driver).toMatchObject({
        role: "driver",
        sessionId: DRIVER_SESSION,
        threadId: DRIVER_THREAD,
        incarnation: 1,
        incarnations: 1,
        threadIds: [DRIVER_THREAD],
      });
      expect(run?.roles.supervisor).toMatchObject({
        role: "supervisor",
        sessionId: SUPERVISOR_SESSION,
        threadId: SUPERVISOR_THREAD,
        incarnation: 196,
        incarnations: 6,
        threadIds: [SUPERVISOR_THREAD, PREVIOUS_SUPERVISOR_THREAD],
      });
      expect(decoded.dispatch?.dp).toEqual({
        status: "ok",
        path: `${h.home}/.local/bin/dp`,
        version: "0.81.0",
        minimumVersion: "0.81.0",
        detail: null,
      });
      expect(decoded.dispatch?.steering).toEqual({ available: false, reason: null });
    }),
  );

  live("refuses supervisor and driver messages and retries with steering unavailable", () =>
    Effect.gen(function* () {
      const h = yield* setup({ message: "queued" });
      const state = yield* h.liveState(() => true);
      expect(runIn(state)?.messages).toMatchObject([
        {
          id: "earlier",
          status: "failed",
          reason: "refused",
          detail: "Terminal steering was retired. Open the pair's sessions to message them.",
        },
      ]);
      for (const to of ["supervisor", "driver"] as const) {
        const error = yield* Effect.flip(
          h.cards.sendRunMessage({ slug: SLUG, to, text: "Pause", clientRequestId: "request-1" }),
        );
        expect([error.reason, error.detail]).toEqual(["steering-unavailable", undefined]);
      }
      const error = yield* Effect.flip(
        h.cards.retryRunMessage({ slug: SLUG, messageId: "earlier" }),
      );
      expect([error.reason, error.detail]).toEqual(["steering-unavailable", undefined]);
      expect(yield* h.liveState(() => true)).toEqual(state);
      expect([...(yield* h.reads), ...(yield* h.writes)]).not.toEqual(
        expect.arrayContaining([expect.arrayContaining(["tab", "send"])]),
      );
    }),
  );

  live("refuses a message with steering-unavailable while dp is missing", () =>
    Effect.gen(function* () {
      const h = yield* setup({ dp: "missing" });
      const state = yield* h.liveState(() => true);
      expect(state.runs).toEqual([]);
      expect(state.dispatch?.dp.status).toBe("missing");

      const error = yield* h.cards
        .sendRunMessage({ slug: SLUG, to: "supervisor", text: "Hello", clientRequestId: "r" })
        .pipe(Effect.flip);
      expect([error.reason, error.detail]).toEqual(["steering-unavailable", undefined]);
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(`${h.stateDir}/dispatch-runs/steering.json`)).toBe(false);
    }),
  );

  live("drops an initiative through dp initiative close", () =>
    Effect.gen(function* () {
      const reason = "Superseded by the r2 plan";
      const h = yield* setup({
        writes: [
          {
            out: JSON.stringify({
              initiative: { slug: SLUG, title: "Release cleanup", repos: null },
              parts: null,
              waves: null,
              closed: false,
            }),
          },
          { out: "" },
        ],
      });
      const result = yield* h.cards.dropInitiative({ slug: SLUG, reason });
      expect([result.slug, result.pairOpen]).toEqual([SLUG, true]);
      expect(yield* h.writes).toEqual([
        ["initiative", "show", SLUG, "--json"],
        ["initiative", "close", SLUG, "--dropped", reason],
      ]);
    }),
  );

  live("announces a pair turning degraded once, and reports no run as needing a person", () =>
    Effect.gen(function* () {
      const h = yield* setup({ message: "failed" });
      const attention = yield* Queue.unbounded<{ slug: string; kind: string; threadId: unknown }>();
      yield* h.cards.runAttention.pipe(
        Stream.runForEach(({ slug, kind, threadId }) =>
          Queue.offer(attention, { slug, kind, threadId }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      const first = yield* h.liveState(() => true);
      expect(first.runs?.map((run) => run.needsPersonCount)).toEqual([0, 0]);
      expect(first.waitingThreadIds).toEqual([]);

      // Live states that change nothing about attention must not announce it again.
      yield* h.cards.cancelRunMessage({ slug: SLUG, messageId: "earlier" });
      yield* h.liveState((state) => runIn(state)?.messages[0]?.status === "cancelled");
      yield* h.editPairStatus((record) => ({
        ...record,
        state: "degraded",
        state_reason: "supervisor_gone",
      }));

      expect(yield* Queue.take(attention)).toEqual({
        slug: SLUG,
        kind: "degraded",
        threadId: SUPERVISOR_THREAD,
      });
      const degraded = yield* h.liveState((state) => runIn(state)?.state === "degraded");
      expect(runIn(degraded)?.flags).toEqual([
        { kind: "other", raw: "pair-degraded-supervisor_gone" },
      ]);
      expect(yield* Queue.size(attention)).toBe(0);
    }),
  );

  live("flags a pair whose last heartbeat is more than twice its cadence old", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      // The capture's running pair last beat at 20:10:22.956909499Z with a 30 minute cadence; the
      // other has not beat at all.
      const state = yield* h.liveState(() => true);

      expect(runIn(state)?.flags).toEqual([{ kind: "heartbeat-late", raw: "heartbeat-late" }]);
      expect(runIn(state, OTHER_SLUG)?.flags).toEqual([]);
    }),
  );

  live("reads pair state through pair status only, never pair digest", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.liveState(() => true);
      yield* h.editPairStatus((record) => ({
        ...record,
        state: "degraded",
        state_reason: "supervisor_gone",
      }));
      yield* h.liveState((state) => runIn(state)?.state === "degraded");

      const reads = yield* h.reads;
      const pairVerbs = reads.filter(([noun]) => noun === "pair").map(([, verb]) => verb);
      expect(pairVerbs.length).toBeGreaterThanOrEqual(2);
      expect(new Set(pairVerbs)).toEqual(new Set(["status"]));
    }),
  );

  live("fails loudly when the fake dp is asked for pair digest", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const runner = yield* ProcessRunner.ProcessRunner;
      const output = yield* runner.run({
        command: h.fakeDp,
        args: ["pair", "digest", SLUG, "--json"],
        env: { PATH: "/usr/bin:/bin", FAKE_DP_DIR: h.fakeDir },
      });
      expect(output.code).not.toBe(0);
      expect(output.stderr).toContain("pair digest");
      expect(output.stdout).toBe("");
    }),
  );
});
