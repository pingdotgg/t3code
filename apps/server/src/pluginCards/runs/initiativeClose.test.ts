import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { PluginDispatchReadiness, PluginInitiativeCloseInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import { makeInitiativeClose } from "./initiativeClose.ts";
import { makePairClose } from "./pairClose.ts";

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);
const slug = "release-cleanup";
const note = "Shipped in MR 412";
const checkout = "/work/release";
const closedAt = "2026-11-30T12:00:00.000Z";

const showCall = `initiative\tshow\t${slug}\t--json`;
const statusCall = `pair\tstatus\t${slug}\t--json`;
const pairCloseCall = [
  "pair",
  "close",
  slug,
  "--abandon",
  `--reason=${note}`,
  "--operator=rucode",
  `--confirm=pair close --abandon ${slug}`,
  "--json",
].join("\t");

const input = (fields: Partial<PluginInitiativeCloseInput> = {}): PluginInitiativeCloseInput => ({
  slug,
  outcome: "unverified",
  note,
  dir: null,
  ...fields,
});

const readiness: PluginDispatchReadiness = {
  checkedAt: closedAt,
  dp: { status: "ok", path: "/bin/dp", version: "0.83.0", minimumVersion: "0.81.0", detail: null },
  tmux: { available: true, version: null, reason: null },
  claude: { found: true, version: null },
  messaging: { usable: true, reason: null },
  steering: { available: false, reason: null },
};

const setup = Effect.fn("InitiativeCloseTest.setup")(function* (
  options: {
    /** FAKE_DP_* variables choosing the fake dp's replies. */
    readonly dp?: Readonly<Record<string, string>>;
    readonly pairRecordDir?: string;
    readonly liveCwd?: string;
    readonly beforeRun?: (input: ProcessRunner.ProcessRunInput) => Effect.Effect<void>;
    /** A call for which this returns true times out instead of reaching dp. */
    readonly timeOutOn?: (input: ProcessRunner.ProcessRunInput) => boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-close-" }));
  const home = `${dir}/home`;
  const bin = `${dir}/bin`;
  const root = `${dir}/initiatives`;
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(bin);
  yield* fs.makeDirectory(root);
  yield* fs.copyFile(`${import.meta.dirname}/fixtures/fake-dp.sh`, `${bin}/dp`);
  yield* fs.chmod(`${bin}/dp`, 0o755);
  if (options.pairRecordDir !== undefined) {
    yield* fs.makeDirectory(`${root}/.pairs/${slug}`, { recursive: true });
    yield* fs.writeFileString(
      `${root}/.pairs/${slug}/record.json`,
      JSON.stringify({ dir: options.pairRecordDir }),
    );
  }
  if (options.liveCwd !== undefined) {
    yield* fs.makeDirectory(`${root}/.live`);
    yield* fs.writeFileString(
      `${root}/.live/${slug}.json`,
      JSON.stringify({
        slug,
        orchestratorCwd: options.liveCwd,
        closed: false,
        totalWave: 1,
        totalRunning: 0,
        totalSettled: 0,
        totalCostUsd: 0,
        reportedCostUsd: 0,
        started: "2026-11-01T00:00:00Z",
        touched: "2026-11-29T00:00:00Z",
        liveUntil: "2026-12-01T00:00:00Z",
      }),
    );
  }
  yield* TestClock.setTime(Date.parse(closedAt));
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {
        PATH: `${bin}:/usr/bin:/bin`,
        FAKE_DP_DIR: dir,
        DISPATCH_INITIATIVES_ROOT: root,
        FAKE_DP_PAIR: "none",
        FAKE_DP_PAIR_CLOSE: "closed",
        FAKE_DP_CLOSE: "success",
        ...options.dp,
      }),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (request) =>
          (options.beforeRun?.(request) ?? Effect.void).pipe(
            Effect.andThen(
              options.timeOutOn?.(request) === true
                ? Effect.fail(
                    new ProcessRunner.ProcessTimeoutError({
                      command: request.command,
                      argumentCount: request.args.length,
                      timeoutMs: 120_000,
                    }),
                  )
                : runner.run(request),
            ),
          ),
      }),
    );
  const pairClose = yield* provide(
    makePairClose({ readiness: { current: Effect.succeed(readiness), changes: Stream.empty } }),
  );
  const { close } = yield* provide(makeInitiativeClose({ pairClose }));
  const calls = Effect.gen(function* () {
    return (yield* fs.exists(`${dir}/calls.log`))
      ? (yield* fs.readFileString(`${dir}/calls.log`)).split("\n").filter((line) => line !== "")
      : [];
  });
  return { close, calls };
});

it.layer(services)("initiative close", (it) => {
  it.effect.each(["verified", "unverified", "dropped"] as const)(
    "closes a %s initiative with no pair and returns the outcome and close time",
    (outcome) =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup();
        expect(yield* close(input({ outcome }))).toEqual({
          slug,
          outcome,
          closedAt,
          pair: "none",
        });
        expect(yield* calls).toEqual([
          showCall,
          statusCall,
          `initiative\tclose\t${slug}\t--${outcome}=${note}`,
        ]);
      }),
  );

  it.effect("treats dp's pair_not_found as no pair", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup({ dp: { FAKE_DP_PAIR: "not_found" } });
      expect((yield* close(input())).pair).toBe("none");
      expect(yield* calls).toEqual([
        showCall,
        statusCall,
        `initiative\tclose\t${slug}\t--unverified=${note}`,
      ]);
    }),
  );

  it.effect.each(["running", "degraded", "maintenance"])(
    "abandons a %s pair with the note only after dp accepted the initiative close",
    (state) =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup({
          dp: { FAKE_DP_PAIR: state },
          pairRecordDir: checkout,
        });
        expect(yield* close(input({ dir: checkout }))).toEqual({
          slug,
          outcome: "unverified",
          closedAt,
          pair: "closed",
        });
        expect(yield* calls).toEqual([
          showCall,
          statusCall,
          `initiative\tclose\t${slug}\t--unverified=${note}\t--dir=${checkout}`,
          pairCloseCall,
        ]);
      }),
  );

  it.effect.each(["consult_missing", "design_sweep_open"])(
    "leaves an open pair alone when dp refuses the close with %s",
    (refusal) =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup({
          dp: { FAKE_DP_PAIR: "running", FAKE_DP_CLOSE: refusal },
        });
        yield* Effect.flip(close(input()));
        expect(yield* calls).toEqual([
          showCall,
          statusCall,
          `initiative\tclose\t${slug}\t--unverified=${note}`,
        ]);
      }),
  );

  it.effect(
    "tells the person a design sweep refusal changed nothing and cannot be accepted here",
    () =>
      Effect.gen(function* () {
        const { close } = yield* setup({
          dp: { FAKE_DP_PAIR: "running", FAKE_DP_CLOSE: "design_sweep_open" },
        });
        const error = yield* Effect.flip(close(input()));
        expect(error.reason).toBe("close-refused");
        expect(error.detail).toContain(`design sweep for ${slug} is still open`);
        expect(error.detail).toContain("Nothing was changed");
        expect(error.detail).toContain("--accept-design");
      }),
  );

  it.effect("reports the close, not an error, when the pair cannot be abandoned afterwards", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup({
        dp: { FAKE_DP_PAIR: "running", FAKE_DP_PAIR_CLOSE: "refused" },
      });
      expect(yield* close(input())).toEqual({
        slug,
        outcome: "unverified",
        closedAt,
        pair: "open",
      });
      expect(yield* calls).toEqual([
        showCall,
        statusCall,
        `initiative\tclose\t${slug}\t--unverified=${note}`,
        pairCloseCall,
      ]);
    }),
  );

  it.effect(
    "refuses a note over 500 characters before changing anything while a pair is open",
    () =>
      Effect.gen(function* () {
        const longNote = "x".repeat(501);
        const { close, calls } = yield* setup({ dp: { FAKE_DP_PAIR: "running" } });
        const error = yield* Effect.flip(close(input({ note: longNote })));
        expect(error.reason).toBe("close-refused");
        expect(error.detail).toContain("500");
        expect(error.detail).toContain("501");
        expect(yield* calls).toEqual([showCall, statusCall]);
      }),
  );

  it.effect("accepts a note of exactly 500 characters while a pair is open", () =>
    Effect.gen(function* () {
      const edge = "x".repeat(500);
      const { close, calls } = yield* setup({ dp: { FAKE_DP_PAIR: "running" } });
      expect((yield* close(input({ note: edge }))).pair).toBe("closed");
      expect((yield* calls).at(-2)).toBe(`initiative\tclose\t${slug}\t--unverified=${edge}`);
    }),
  );

  it.effect("passes the full note to dp when no pair needs it as a reason", () =>
    Effect.gen(function* () {
      const longNote = "y".repeat(700);
      const { close, calls } = yield* setup();
      expect((yield* close(input({ note: longNote }))).pair).toBe("none");
      expect((yield* calls).at(-1)).toBe(`initiative\tclose\t${slug}\t--unverified=${longNote}`);
    }),
  );

  it.effect.each(["--help", "-x", "a/b", "a b", ".hidden", ""])(
    "refuses the slug %j without running dp",
    (badSlug) =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup();
        expect(yield* Effect.flip(close(input({ slug: badSlug })))).toMatchObject({
          reason: "close-refused",
        });
        expect(yield* calls).toEqual([]);
      }),
  );

  it.effect(
    "marks a dp timeout during the close as an unknown outcome and leaves the pair alone",
    () =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup({
          dp: { FAKE_DP_PAIR: "running" },
          timeOutOn: ({ args }) => args[0] === "initiative" && args[1] === "close",
        });
        expect(yield* Effect.flip(close(input()))).toMatchObject({
          reason: "close-outcome-unknown",
        });
        expect(yield* calls).toEqual([showCall, statusCall]);
      }),
  );

  it.effect("keeps a timeout of a read-only dp call a plain failure", () =>
    Effect.gen(function* () {
      const { close } = yield* setup({
        timeOutOn: ({ args }) => args[0] === "initiative" && args[1] === "show",
      });
      expect(yield* Effect.flip(close(input()))).toMatchObject({ reason: "dp-failed" });
    }),
  );

  it.effect.each(["closing", "closed"] as const)(
    "leaves a %s pair alone and reports its state",
    (state) =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup({ dp: { FAKE_DP_PAIR: state } });
        expect((yield* close(input())).pair).toBe(state);
        expect(yield* calls).toEqual([
          showCall,
          statusCall,
          `initiative\tclose\t${slug}\t--unverified=${note}`,
        ]);
      }),
  );

  it.effect("stops before the initiative close when the pair status cannot be read", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup({ dp: { FAKE_DP_PAIR: "haunted" } });
      expect(yield* Effect.flip(close(input()))).toMatchObject({ reason: "dp-incompatible" });
      expect(yield* calls).toEqual([showCall, statusCall]);
    }),
  );

  it.effect("returns consult-missing with dp's message when no consult covers the checkout", () =>
    Effect.gen(function* () {
      const { close } = yield* setup({ dp: { FAKE_DP_CLOSE: "consult_missing" } });
      expect(yield* Effect.flip(close(input({ outcome: "verified" })))).toMatchObject({
        reason: "consult-missing",
        detail: "dp: no consult covers HEAD of the checkout; run a consult or pass --consult-skip",
      });
    }),
  );

  it.effect("returns close-refused with dp's message for any other refusal", () =>
    Effect.gen(function* () {
      const { close } = yield* setup({ dp: { FAKE_DP_CLOSE: "design_sweep_open" } });
      const error = yield* Effect.flip(close(input()));
      expect(error.reason).toBe("close-refused");
      expect(error.detail).toContain(`dp: design sweep for ${slug} is still open`);
    }),
  );

  it.effect.each(["reviewed by hand", "reviewed  by hand, twice over"])(
    "passes the review-skip reason %j as --consult-skip",
    (reason) =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup();
        yield* close(input({ outcome: "verified", consultSkipReason: reason }));
        expect((yield* calls).at(-1)).toBe(
          `initiative\tclose\t${slug}\t--verified=${note}\t--consult-skip=${reason}`,
        );
      }),
  );

  it.effect("never adds --consult-skip when no review-skip reason is given", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup({ pairRecordDir: checkout });
      yield* close(input({ outcome: "verified", dir: checkout }));
      expect((yield* calls).at(-1)).toBe(
        `initiative\tclose\t${slug}\t--verified=${note}\t--dir=${checkout}`,
      );
      expect((yield* calls).join("\n")).not.toContain("--consult-skip");
    }),
  );

  it.effect.each(["by hand", "  by   hand  "])(
    "refuses the two-word review-skip reason %j without running dp",
    (reason) =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup();
        const error = yield* Effect.flip(
          close(input({ outcome: "verified", consultSkipReason: reason })),
        );
        expect(error).toMatchObject({ reason: "close-refused" });
        expect(error.detail).toContain("3 words");
        expect(yield* calls).toEqual([]);
      }),
  );

  it.effect("refuses an initiative dp reports closed without closing it again", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup({ dp: { FAKE_DP_INITIATIVE: "closed" } });
      expect(yield* Effect.flip(close(input()))).toMatchObject({ reason: "initiative-closed" });
      expect(yield* calls).toEqual([showCall]);
    }),
  );

  it.effect("maps an initiative dp does not know to run-not-found", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup({ dp: { FAKE_DP_INITIATIVE: "missing" } });
      expect(yield* Effect.flip(close(input()))).toMatchObject({ reason: "run-not-found" });
      expect(yield* calls).toEqual([showCall]);
    }),
  );

  it.effect.each([
    { name: "another checkout", record: checkout, dir: "/work/other" },
    { name: "no checkout where the server has one", record: checkout, dir: null },
    { name: "a checkout where the server has none", record: undefined, dir: checkout },
  ])("refuses a close that names $name without running dp", ({ record, dir }) =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup(record === undefined ? {} : { pairRecordDir: record });
      expect(yield* Effect.flip(close(input({ dir })))).toMatchObject({
        reason: "close-target-changed",
      });
      expect(yield* calls).toEqual([]);
    }),
  );

  it.effect("resolves the checkout from the live registry before the pair record", () =>
    Effect.gen(function* () {
      const orchestrator = "/work/orchestrator";
      const { close, calls } = yield* setup({ liveCwd: orchestrator, pairRecordDir: checkout });
      expect(yield* Effect.flip(close(input({ dir: checkout })))).toMatchObject({
        reason: "close-target-changed",
      });
      expect(yield* calls).toEqual([]);
      yield* close(input({ dir: orchestrator }));
      expect((yield* calls).at(-1)).toBe(
        `initiative\tclose\t${slug}\t--unverified=${note}\t--dir=${orchestrator}`,
      );
    }),
  );

  it.effect("passes a note that begins with a dash as one argument", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup();
      const dashed = "--force was never wanted";
      yield* close(input({ outcome: "dropped", note: dashed }));
      expect((yield* calls).at(-1)).toBe(`initiative\tclose\t${slug}\t--dropped=${dashed}`);
    }),
  );

  it.effect("refuses a concurrent close of the same initiative and closes it once", () =>
    Effect.gen(function* () {
      const atClose = yield* Deferred.make<void>();
      const finishClose = yield* Deferred.make<void>();
      const { close, calls } = yield* setup({
        beforeRun: ({ args }) =>
          args[0] === "initiative" && args[1] === "close"
            ? Deferred.succeed(atClose, undefined).pipe(Effect.andThen(Deferred.await(finishClose)))
            : Effect.void,
      });
      const first = yield* Effect.forkChild(close(input()));
      yield* Effect.raceFirst(Deferred.await(atClose), Fiber.join(first));
      expect(yield* Effect.flip(close(input({ outcome: "dropped" })))).toMatchObject({
        reason: "close-in-progress",
      });
      yield* Deferred.succeed(finishClose, undefined);
      expect((yield* Fiber.join(first)).outcome).toBe("unverified");
      expect(yield* calls).toEqual([
        showCall,
        statusCall,
        `initiative\tclose\t${slug}\t--unverified=${note}`,
      ]);
      // The claim is released once the first close settles.
      expect((yield* close(input())).outcome).toBe("unverified");
    }),
  );
});
