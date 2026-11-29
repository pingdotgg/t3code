import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import { makeInitiativeDrop } from "./initiativeDrop.ts";

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);
const slug = "release-cleanup";
const input = { slug, reason: `Superseded by "rework's plan" $(exit 23)` };
const droppedAt = "2026-11-28T20:00:00.000Z";
const showCall = "initiative\tshow\trelease-cleanup\t--json\n";
const closeCall = `initiative\tclose\trelease-cleanup\t--dropped\t${input.reason}\n`;
const pairCall = "pair\tstatus\trelease-cleanup\t--json\n";

interface Reply {
  readonly stdout: string;
  readonly stderr?: string;
  readonly code?: number;
}

const initiative = (closed: boolean, initiativeSlug = slug): Reply => ({
  stdout: JSON.stringify({
    initiative: { slug: initiativeSlug, title: "Release cleanup", repos: null },
    parts: null,
    waves: null,
    closed,
  }),
});

const pairStatus = (pairs: unknown): Reply => ({
  stdout: JSON.stringify({ v: 1, type: "pair-status", pairs }),
});

const closed = { stdout: "Initiative closed.\n" };
const noPair = pairStatus(null);

const setup = Effect.fn("InitiativeDropTest.setup")(function* (
  replies: ReadonlyArray<Reply>,
  options: {
    readonly missing?: boolean;
    readonly beforeRun?: (input: ProcessRunner.ProcessRunInput) => Effect.Effect<void>;
    readonly afterRun?: (input: ProcessRunner.ProcessRunInput) => Effect.Effect<void>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-drop-" }));
  const home = `${dir}/home`;
  const bin = `${dir}/bin`;
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(bin);
  if (!options.missing) {
    yield* fs.copyFile(`${import.meta.dirname}/fixtures/fake-dp.sh`, `${bin}/dp`);
    yield* fs.chmod(`${bin}/dp`, 0o755);
  }
  yield* fs.writeFileString(`${dir}/next`, "1\n");
  for (const [index, reply] of replies.entries()) {
    const prefix = `${dir}/${index + 1}`;
    yield* fs.writeFileString(`${prefix}.out`, reply.stdout);
    if (reply.stderr !== undefined) yield* fs.writeFileString(`${prefix}.err`, reply.stderr);
    if (reply.code !== undefined) yield* fs.writeFileString(`${prefix}.code`, `${reply.code}\n`);
  }
  yield* TestClock.setTime(Date.parse(droppedAt));
  const { drop } = yield* makeInitiativeDrop.pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {
      PATH: options.missing ? bin : `${bin}:/usr/bin:/bin`,
      FAKE_DP_DIR: dir,
    }),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (request) =>
        (options.beforeRun?.(request) ?? Effect.void).pipe(
          Effect.andThen(runner.run(request)),
          Effect.tap(() => options.afterRun?.(request) ?? Effect.void),
        ),
    }),
  );
  const calls = Effect.gen(function* () {
    return (yield* fs.exists(`${dir}/calls.log`))
      ? yield* fs.readFileString(`${dir}/calls.log`)
      : "";
  });
  return { drop, calls, home };
});

it.layer(services)("initiative drop", (it) => {
  it.effect(
    "passes the quoted reason in one argument, closes once and returns the close time",
    () =>
      Effect.gen(function* () {
        const invocations: Array<ProcessRunner.ProcessRunInput> = [];
        const { drop, calls, home } = yield* setup([initiative(false), closed, noPair], {
          beforeRun: (request) =>
            Effect.sync(() => invocations.push(request)).pipe(
              Effect.andThen(
                request.args[0] === "pair"
                  ? TestClock.setTime(Date.parse(droppedAt) + 1000)
                  : Effect.void,
              ),
            ),
          afterRun: ({ args }) =>
            args[1] === "close" ? TestClock.setTime(Date.parse(droppedAt)) : Effect.void,
        });
        yield* TestClock.setTime(Date.parse(droppedAt) - 1000);

        expect(yield* drop(input)).toEqual({ slug, droppedAt, pairOpen: false });
        expect(yield* calls).toBe(showCall + closeCall + pairCall);
        expect(
          invocations.map(({ args, cwd, timeout }) => [args, cwd, Duration.toMillis(timeout!)]),
        ).toEqual([
          [["initiative", "show", slug, "--json"], home, 15_000],
          [["initiative", "close", slug, "--dropped", input.reason], home, 60_000],
          [["pair", "status", slug, "--json"], home, 15_000],
        ]);
      }),
  );

  it.effect.each(["x", "x".repeat(500)])("accepts a reason of length %s", (reason) =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([initiative(false), closed, pairStatus([])]);
      expect(yield* drop({ slug, reason })).toEqual({ slug, droppedAt, pairOpen: false });
      expect(yield* calls).toBe(
        showCall + `initiative\tclose\trelease-cleanup\t--dropped\t${reason}\n` + pairCall,
      );
    }),
  );

  it.effect.each([
    { name: "empty", reason: "" },
    { name: "blank", reason: "  \t" },
    { name: "501 characters", reason: "x".repeat(501) },
  ])("refuses a reason of $name before calling dp", ({ reason }) =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([initiative(false), closed, noPair]);
      expect(yield* Effect.flip(drop({ slug, reason }))).toMatchObject({
        reason: "message-refused",
      });
      expect(yield* calls).toBe("");
    }),
  );

  it.effect("refuses an initiative dp reports closed and releases the claim", () =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([initiative(true), initiative(true)]);
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "initiative-closed" });
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "initiative-closed" });
      expect(yield* calls).toBe(showCall + showCall);
    }),
  );

  it.effect("checks dp again after a successful drop and refuses a later duplicate", () =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([initiative(false), closed, noPair, initiative(true)]);
      expect(yield* drop(input)).toEqual({ slug, droppedAt, pairOpen: false });
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "initiative-closed" });
      expect(yield* calls).toBe(showCall + closeCall + pairCall + showCall);
    }),
  );

  it.effect("reports dp-missing when neither PATH nor the home fallback has dp", () =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([], { missing: true });
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "dp-missing" });
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "dp-missing" });
      expect(yield* calls).toBe("");
    }),
  );

  it.effect("maps a show not_found to run-not-found and skips the write", () =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([
        { stdout: "", stderr: "dp: initiative does not exist\nERROR_CODE=not_found\n", code: 2 },
      ]);
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "run-not-found" });
      expect(yield* calls).toBe(showCall);
    }),
  );

  it.effect("preserves an unsuccessful show's message and skips the write", () =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([
        { stdout: initiative(false).stdout, stderr: "dp: cannot read initiative\n", code: 1 },
      ]);
      expect(yield* Effect.flip(drop(input))).toMatchObject({
        reason: "dp-failed",
        detail: "dp: cannot read initiative",
      });
      expect(yield* calls).toBe(showCall);
    }),
  );

  it.effect.each([
    { name: "empty output", stdout: "" },
    { name: "malformed JSON", stdout: "{" },
    { name: "a null reply", stdout: "null" },
    { name: "an array", stdout: "[]" },
    { name: "a primitive", stdout: '"release-cleanup"' },
    {
      name: "a bare slug in place of the initiative",
      stdout: '{"initiative":"release-cleanup","closed":false}',
    },
    {
      name: "a missing closed field",
      stdout: '{"initiative":{"slug":"release-cleanup"}}',
    },
    {
      name: "a closed field that is not a boolean",
      stdout: '{"initiative":{"slug":"release-cleanup"},"closed":null}',
    },
    {
      name: "a missing slug",
      stdout: '{"initiative":{},"closed":false}',
    },
    { name: "a different slug", stdout: initiative(false, "other").stdout },
    { name: "an empty slug", stdout: initiative(false, "").stdout },
    { name: "a numeric slug", stdout: '{"initiative":{"slug":1},"closed":false}' },
  ])("refuses to close after reading $name from initiative show", ({ stdout }) =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([{ stdout }, initiative(false), closed, noPair]);
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "dp-failed" });
      expect(yield* calls).toBe(showCall);
      expect(yield* drop(input)).toEqual({ slug, droppedAt, pairOpen: false });
      expect(yield* calls).toBe(showCall + showCall + closeCall + pairCall);
    }),
  );

  it.effect("maps a close exit 2 with not_found to dp-failed and permits a retry", () =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([
        initiative(false),
        {
          stdout: "",
          stderr: "\nERROR_CODE=usage\ndp: initiative disappeared\nERROR_CODE=not_found\n",
          code: 2,
        },
        initiative(false),
        closed,
        noPair,
      ]);
      expect(yield* Effect.flip(drop(input))).toMatchObject({
        reason: "dp-failed",
        detail: "dp: initiative disappeared",
      });
      expect(yield* calls).toBe(showCall + closeCall);
      expect(yield* drop(input)).toEqual({ slug, droppedAt, pairOpen: false });
      expect(yield* calls).toBe(showCall + closeCall + showCall + closeCall + pairCall);
    }),
  );

  it.effect.each(["show", "close"])("rejects concurrent drops during %s and closes once", (verb) =>
    Effect.gen(function* () {
      const atCommand = yield* Deferred.make<void>();
      const finishCommand = yield* Deferred.make<void>();
      const { drop, calls } = yield* setup([initiative(false), closed, noPair], {
        beforeRun: ({ args }) =>
          args[1] === verb
            ? Deferred.succeed(atCommand, undefined).pipe(
                Effect.flatMap((first) => (first ? Deferred.await(finishCommand) : Effect.void)),
              )
            : Effect.void,
      });
      const first = yield* Effect.forkChild(drop(input));
      yield* Effect.raceFirst(Deferred.await(atCommand), Fiber.join(first));
      expect(yield* Effect.flip(drop({ slug, reason: "Another reason" }))).toMatchObject({
        reason: "drop-in-progress",
      });
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "drop-in-progress" });
      yield* Deferred.succeed(finishCommand, undefined);
      expect(yield* Fiber.join(first)).toEqual({ slug, droppedAt, pairOpen: false });
      expect(yield* calls).toBe(showCall + closeCall + pairCall);
    }),
  );

  it.effect("allows another slug while the first drop is reading pair status", () =>
    Effect.gen(function* () {
      const atPair = yield* Deferred.make<void>();
      const finishPair = yield* Deferred.make<void>();
      const otherSlug = "other";
      const { drop, calls } = yield* setup(
        [initiative(false), closed, initiative(false, otherSlug), closed, noPair, noPair],
        {
          beforeRun: ({ args }) =>
            args[0] === "pair" && args[2] === slug
              ? Deferred.succeed(atPair, undefined).pipe(
                  Effect.flatMap((first) => (first ? Deferred.await(finishPair) : Effect.void)),
                )
              : Effect.void,
        },
      );
      const first = yield* Effect.forkChild(drop(input));
      yield* Effect.raceFirst(Deferred.await(atPair), Fiber.join(first));
      expect(yield* Effect.flip(drop(input))).toMatchObject({ reason: "drop-in-progress" });
      expect(yield* drop({ slug: otherSlug, reason: "Later" })).toEqual({
        slug: otherSlug,
        droppedAt,
        pairOpen: false,
      });
      yield* Deferred.succeed(finishPair, undefined);
      expect(yield* Fiber.join(first)).toEqual({ slug, droppedAt, pairOpen: false });
      expect(yield* calls).toBe(
        showCall +
          closeCall +
          "initiative\tshow\tother\t--json\n" +
          "initiative\tclose\tother\t--dropped\tLater\n" +
          "pair\tstatus\tother\t--json\n" +
          pairCall,
      );
    }),
  );

  it.effect("releases the claim when the first drop is interrupted before its write", () =>
    Effect.gen(function* () {
      const atFirstClose = yield* Deferred.make<void>();
      const { drop, calls } = yield* setup([initiative(false), initiative(false), closed, noPair], {
        beforeRun: ({ args }) =>
          args[1] === "close"
            ? Deferred.succeed(atFirstClose, undefined).pipe(
                Effect.flatMap((first) => (first ? Effect.never : Effect.void)),
              )
            : Effect.void,
      });
      const first = yield* Effect.forkChild(drop(input));
      yield* Effect.raceFirst(Deferred.await(atFirstClose), Fiber.join(first));
      yield* Fiber.interrupt(first);
      expect(yield* drop(input)).toEqual({ slug, droppedAt, pairOpen: false });
      expect(yield* calls).toBe(showCall + showCall + closeCall + pairCall);
    }),
  );

  it.effect.each([
    { state: "running", pairOpen: true },
    { state: "degraded", pairOpen: true },
    { state: "maintenance", pairOpen: true },
    { state: "closing", pairOpen: true },
    { state: "closed", pairOpen: false },
  ])("reports pairOpen $pairOpen for a $state pair", ({ state, pairOpen }) =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([
        initiative(false),
        closed,
        pairStatus([{ initiative: slug, state, admission: "closed" }]),
      ]);
      expect(yield* drop(input)).toEqual({ slug, droppedAt, pairOpen });
      expect(yield* calls).toBe(showCall + closeCall + pairCall);
    }),
  );

  it.effect.each([
    { targetState: "running", otherState: "closed", pairOpen: true },
    { targetState: "closed", otherState: "running", pairOpen: false },
  ])("selects the target pair in state $targetState", ({ targetState, otherState, pairOpen }) =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([
        initiative(false),
        closed,
        pairStatus([
          { initiative: "other", state: otherState },
          { initiative: slug, state: targetState },
        ]),
      ]);
      expect(yield* drop(input)).toEqual({ slug, droppedAt, pairOpen });
      expect(yield* calls).toBe(showCall + closeCall + pairCall);
    }),
  );

  it.effect.each([
    {
      name: "a command error",
      reply: { stdout: noPair.stdout, stderr: "dp: cannot read pairs\n", code: 2 },
    },
    {
      name: "a pair_not_found exit",
      reply: { stdout: "", stderr: "dp: no pair record\nERROR_CODE=pair_not_found\n", code: 2 },
    },
    { name: "malformed JSON", reply: { stdout: "{" } },
    {
      name: "an incompatible envelope",
      reply: { stdout: '{"v":2,"type":"pair-status","pairs":[]}' },
    },
    {
      name: "the wrong envelope type",
      reply: { stdout: '{"v":1,"type":"pair-digest","pairs":[]}' },
    },
    { name: "a missing pair list", reply: { stdout: '{"v":1,"type":"pair-status"}' } },
    { name: "a malformed record", reply: pairStatus([{ initiative: slug, state: "unknown" }]) },
    { name: "an unrelated record", reply: pairStatus([{ initiative: "other", state: "closed" }]) },
  ])("warns when the post-close pair read returns $name", ({ reply }) =>
    Effect.gen(function* () {
      const { drop, calls } = yield* setup([initiative(false), closed, reply]);
      expect(yield* drop(input)).toEqual({ slug, droppedAt, pairOpen: true });
      expect(yield* calls).toBe(showCall + closeCall + pairCall);
    }),
  );
});
