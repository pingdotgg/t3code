import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts/git";
import { countWaitForTurn } from "@t3tools/shared/landingMetrics";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as RepoCapTuner from "./RepoCapTuner.ts";
import * as RepoCapTuning from "./RepoCapTuning.ts";

const MINUTE = 60_000;
const KEYS = ["github.com/example/repo", "example/repo"];
const noon = (date: string) => DateTime.makeUnsafe(`${date}T12:00:00.000Z`).epochMilliseconds;

const landingRecord = (date: string, waitForTurnMinutes: number) =>
  JSON.stringify({
    schema: 1,
    startedAt: `${date}T09:00:00.000Z`,
    status: "landed",
    durationMs: 20 * MINUTE,
    phases: { waitForTurn: waitForTurnMinutes * MINUTE },
  });

const makeFixture = Effect.fn("RepoCapTunerTest.makeFixture")(function* (
  records: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-repo-cap-tuner-" });
  const commonDir = path.join(baseDir, "repo.git");
  yield* fileSystem.makeDirectory(path.join(commonDir, "t3-landing"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(commonDir, "t3-landing", "landings.jsonl"),
    `${records.join("\n")}\n`,
  );
  const stateDir = path.join(baseDir, "home");
  const gitCalls = { count: 0, unavailable: false, beforeRead: Effect.void };
  // Each call builds a new service over the same state directory, as a server restart does.
  const start = Effect.fn("RepoCapTunerTest.start")(function* () {
    const context = yield* Layer.build(
      RepoCapTuner.layer.pipe(
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: ({ operation, cwd }) =>
              Effect.gen(function* () {
                gitCalls.count += 1;
                yield* gitCalls.beforeRead;
                if (gitCalls.unavailable) {
                  return yield* new GitCommandError({
                    operation,
                    cwd,
                    command: "git",
                    detail: "unavailable",
                  });
                }
                return {
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout: `${commonDir}\n`,
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
              }),
          }),
        ),
        Layer.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
      ),
    );
    return Context.get(context, RepoCapTuner.RepoCapTuner);
  });
  return { start, gitCalls, stateDir };
});

it.layer(NodeServices.layer)("RepoCapTuner", (it) => {
  it.effect("publishes every alias when the first landing read fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture([landingRecord("2026-11-20", 45)]);
        const tuner = yield* fixture.start();
        yield* TestClock.setTime(noon("2026-11-21"));
        fixture.gitCalls.unavailable = true;
        yield* tuner.stepIfDue({
          targetKeys: KEYS,
          workspaceRoot: "/work/repo",
          peerDays: [],
          peerDecisions: [],
          fleetFreeCheckSlots: 4,
        });
        assert.deepEqual((yield* tuner.published).unavailableLandingWaitRepos, KEYS);
        fixture.gitCalls.unavailable = false;
        const recovered = yield* tuner.published;
        for (const key of KEYS) assert.equal(recovered.landingWaitForTurnByRepo[key]?.count, 1);
      }),
    ),
  );

  it.effect("retries a failed landing read after the original caller was interrupted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture([landingRecord("2026-11-20", 45)]);
        const tuner = yield* fixture.start();
        yield* TestClock.setTime(noon("2026-11-21"));
        const started = yield* Deferred.make<void>();
        fixture.gitCalls.beforeRead = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
        );
        const input = {
          targetKeys: KEYS,
          workspaceRoot: "/work/repo",
          peerDays: [],
          peerDecisions: [],
          fleetFreeCheckSlots: 4,
        };
        const first = yield* tuner.stepIfDue(input).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(first);
        fixture.gitCalls.beforeRead = Effect.void;
        fixture.gitCalls.unavailable = true;
        assert.equal(yield* tuner.stepIfDue(input), 4);
        fixture.gitCalls.unavailable = false;
        assert.equal(yield* tuner.stepIfDue(input), 3);
        assert.equal(fixture.gitCalls.count, 3);
      }),
    ),
  );

  it.effect("keeps yesterday undecided until local landing records are readable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture([landingRecord("2026-11-20", 45)]);
        const tuner = yield* fixture.start();
        const input = {
          targetKeys: KEYS,
          workspaceRoot: "/work/repo",
          peerDays: [],
          peerDecisions: [],
          fleetFreeCheckSlots: 4,
        };
        yield* TestClock.setTime(noon("2026-11-20"));
        yield* tuner.stepIfDue(input);
        yield* TestClock.setTime(noon("2026-11-21"));
        fixture.gitCalls.unavailable = true;
        const fastPeer = { date: "2026-11-20", ...countWaitForTurn([MINUTE]) };
        assert.equal(yield* tuner.stepIfDue({ ...input, peerDays: [fastPeer] }), 4);
        const partial = yield* tuner.published;
        assert.deepEqual(partial.unavailableLandingWaitRepos, KEYS);
        assert.isUndefined(partial.landingWaitForTurnByRepo[KEYS[0]!]);
        assert.equal(partial.repoCapDecisionByRepo[KEYS[0]!]?.decidedDate, "2026-11-19");
        fixture.gitCalls.unavailable = false;
        assert.equal(yield* tuner.stepIfDue(input), 3);
        assert.equal((yield* tuner.published).landingWaitForTurnByRepo[KEYS[0]!]?.count, 1);
      }),
    ),
  );

  it.effect("replays a week of landings with daily decisions kept across a restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // [day, local waitForTurn p50 minutes, fewest free check slots sampled that day]
        const week: ReadonlyArray<readonly [string, number, number]> = [
          ["2026-11-20", 4, 3], // decided on the 21st: fast with room, 4 -> 5
          ["2026-11-21", 6, 2], // 5 -> 6
          ["2026-11-22", 8, 1], // fast but no spare slots: stays 6
          ["2026-11-23", 45, 4], // slow: 6 -> 5
          ["2026-11-24", 50, 0], // 5 -> 4
          ["2026-11-25", 35, 6], // 4 -> 3
          ["2026-11-26", 40, 6], // already at the floor: stays 3
        ];
        const fixture = yield* makeFixture(
          week.map(([date, waitMinutes]) => landingRecord(date, waitMinutes)),
        );
        let tuner = yield* fixture.start();
        const caps: Array<number> = [];
        for (const [date, , slots] of [...week, ["2026-11-27", 0, 0] as const]) {
          if (date === "2026-11-24") tuner = yield* fixture.start();
          yield* TestClock.setTime(noon(date));
          // Several admissions a day: each steps if due, then samples the fleet's free slots.
          for (let admission = 0; admission < 3; admission += 1) {
            yield* tuner.stepIfDue({
              targetKeys: KEYS,
              workspaceRoot: "/work/repo",
              // A late report for an older day must not count toward yesterday.
              peerDays: [{ date: "2026-11-01", ...countWaitForTurn(Array(50).fill(90 * MINUTE)) }],
              peerDecisions: [],
              fleetFreeCheckSlots: slots + admission,
            });
          }
          caps.push(yield* tuner.capFor(KEYS));
        }

        assert.deepStrictEqual(caps, [4, 5, 6, 6, 5, 4, 3, 3]);
        for (const cap of caps) {
          assert.isAtLeast(cap, RepoCapTuning.REPO_CAP_MIN);
          assert.isAtMost(cap, RepoCapTuning.REPO_CAP_MAX);
        }
        // Landing records are read once per repository a day, the restart included.
        assert.strictEqual(fixture.gitCalls.count, 8);
        assert.deepStrictEqual(yield* tuner.published, {
          repoImplementationCapByRepo: { [KEYS[0]!]: 3, [KEYS[1]!]: 3 },
          repoCapDecisionByRepo: {
            [KEYS[0]!]: { cap: 3, decidedDate: "2026-11-26" },
            [KEYS[1]!]: { cap: 3, decidedDate: "2026-11-26" },
          },
          landingWaitForTurnByRepo: {
            [KEYS[0]!]: { date: "2026-11-26", ...countWaitForTurn([40 * MINUTE]) },
            [KEYS[1]!]: { date: "2026-11-26", ...countWaitForTurn([40 * MINUTE]) },
          },
        });
      }),
    ),
  );

  it.effect("weights linked machines' reports for yesterday into the fleet p50", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture([landingRecord("2026-11-20", 45)]);
        const tuner = yield* fixture.start();
        yield* TestClock.setTime(noon("2026-11-20"));
        yield* tuner.stepIfDue({
          targetKeys: KEYS,
          workspaceRoot: "/work/repo",
          peerDays: [],
          peerDecisions: [],
          fleetFreeCheckSlots: 4,
        });
        yield* TestClock.setTime(noon("2026-11-21"));
        const cap = yield* tuner.stepIfDue({
          targetKeys: KEYS,
          workspaceRoot: "/work/repo",
          peerDays: [{ date: "2026-11-20", ...countWaitForTurn(Array(9).fill(2 * MINUTE)) }],
          peerDecisions: [],
          fleetFreeCheckSlots: 4,
        });
        assert.strictEqual(cap, 5);
      }),
    ),
  );

  it.effect(
    "catches up to a linked machine's newer decision, then steps only the day after it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeFixture([landingRecord("2026-11-23", 45)]);
          const tuner = yield* fixture.start();
          yield* TestClock.setTime(noon("2026-11-24"));
          const step = (peerDecisions: ReadonlyArray<RepoCapTuning.RepoCapDecision>) =>
            tuner.stepIfDue({
              targetKeys: KEYS,
              workspaceRoot: "/work/repo",
              peerDays: [],
              peerDecisions,
              fleetFreeCheckSlots: 0,
            });
          // The VPS already decided the 23rd at 5; this machine adopts it rather than stepping the 23rd again.
          assert.strictEqual(yield* step([{ cap: 5, decidedDate: "2026-11-23" }]), 5);
          assert.strictEqual(fixture.gitCalls.count, 0);
          // A machine still at an older decision cannot pull it back up.
          assert.strictEqual(yield* step([{ cap: 8, decidedDate: "2026-11-20" }]), 5);
          assert.deepStrictEqual((yield* tuner.published).repoCapDecisionByRepo[KEYS[1]!], {
            cap: 5,
            decidedDate: "2026-11-23",
          });
        }),
      ),
  );

  it.effect("lets T3CODE_REPO_IMPLEMENTATION_CAP win over the tuned cap", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture([landingRecord("2026-11-20", 45)]);
        const tuner = yield* fixture.start().pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { [RepoCapTuning.REPO_IMPLEMENTATION_CAP_ENV]: "6" },
              }),
            ),
          ),
        );
        yield* TestClock.setTime(noon("2026-11-21"));
        const stepped = yield* tuner.stepIfDue({
          targetKeys: KEYS,
          workspaceRoot: "/work/repo",
          peerDays: [],
          peerDecisions: [],
          fleetFreeCheckSlots: 0,
        });
        assert.strictEqual(stepped, 6);
        assert.strictEqual(yield* tuner.capFor(KEYS), 6);
        assert.deepStrictEqual((yield* tuner.published).repoImplementationCapByRepo, {
          [KEYS[0]!]: 6,
          [KEYS[1]!]: 6,
        });
        // The tuning itself still moved, and applies once the override is gone.
        const restarted = yield* fixture.start();
        assert.strictEqual(yield* restarted.capFor(KEYS), 3);
      }),
    ),
  );

  it.effect("starts over from an unreadable state file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* makeFixture([]);
        const config = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), fixture.stateDir)),
        );
        yield* fileSystem.writeFileString(
          path.join(config.stateDir, "repo-cap-tuning.json"),
          "{not json",
        );
        const tuner = yield* fixture.start();
        assert.strictEqual(yield* tuner.capFor(KEYS), RepoCapTuning.REPO_CAP_INITIAL);
      }),
    ),
  );
});
