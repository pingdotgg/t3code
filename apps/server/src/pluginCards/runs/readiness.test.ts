import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import { makeDispatchReadiness } from "./readiness.ts";

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);
const fakeDp = `${import.meta.dirname}/fixtures/fake-dp.sh`;
const catalogCall = "catalog\t--json\n";
const capsCall = "tab\tcaps\t--json\n";
const bothCalls = catalogCall + capsCall;
const ready = { available: true, reason: null };
const caps = {
  type: "tab-caps",
  v: 1,
  available: true,
  reason: "ok",
  tmux_version: "3.8",
  claude_found: true,
  claude_version: "2.1.332",
  messaging: { usable: true, reason: "probe_passed" },
};

const fixture = Effect.fn("ReadinessTest.fixture")(function* (install = true) {
  yield* TestClock.setTime(0);
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-readiness-" });
  const path = `${dir}/dp`;
  if (install) {
    yield* fs.copyFile(fakeDp, path);
    yield* fs.chmod(path, 0o755);
  }
  const script = Effect.fn("ReadinessTest.script")(function* (
    ...outputs: ReadonlyArray<string | { stdout: string; stderr: string; code: number }>
  ) {
    for (const [index, output] of outputs.entries()) {
      const file = `${dir}/${index + 1}`;
      yield* fs.writeFileString(`${file}.out`, typeof output === "string" ? output : output.stdout);
      if (typeof output !== "string") {
        yield* fs.writeFileString(`${file}.err`, output.stderr);
        yield* fs.writeFileString(`${file}.code`, String(output.code));
      }
    }
    yield* fs.writeFileString(`${dir}/next`, "1\n");
  });
  const make = (ttl: Duration.Input = "10 minutes") =>
    makeDispatchReadiness({ ttl }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, dir),
      Effect.provideService(HostProcess.Environment, {
        PATH: install ? `${dir}:/usr/bin:/bin` : dir,
        FAKE_DP_DIR: dir,
      }),
    );
  const calls = fs
    .exists(`${dir}/calls.log`)
    .pipe(
      Effect.flatMap((exists) =>
        exists ? fs.readFileString(`${dir}/calls.log`) : Effect.succeed(""),
      ),
    );
  return { path, make, script, calls };
});

const gateCatalog = Effect.fn("ReadinessTest.gateCatalog")(function* (skip = 0) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const started = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  let catalogCalls = 0;
  return {
    runner: ProcessRunner.ProcessRunner.of({
      run: (input) => {
        if (input.args[0] !== "catalog" || ++catalogCalls <= skip) return runner.run(input);
        return Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(released)),
          Effect.andThen(runner.run(input)),
        );
      },
    }),
    started: Deferred.await(started),
    release: Deferred.succeed(released, undefined),
  };
});

it.layer(services)("dispatch readiness", (it) => {
  it.effect("reports a missing dp and skips both probes", () =>
    Effect.gen(function* () {
      const f = yield* fixture(false);
      const readiness = yield* f.make();
      expect(yield* readiness.current).toEqual({
        checkedAt: "1970-01-01T00:00:00.000Z",
        dp: {
          status: "missing",
          path: null,
          version: null,
          minimumVersion: "0.81.0",
          detail: null,
        },
        tmux: { available: false, version: null, reason: null },
        claude: { found: false, version: null },
        messaging: { usable: false, reason: null },
        steering: { available: false, reason: "dp-missing" },
      });
      expect(yield* f.calls).toBe("");
    }),
  );

  it.effect("caches readiness separately for each environment", () =>
    Effect.gen(function* () {
      const installed = yield* fixture();
      const missing = yield* fixture(false);
      const installedReadiness = yield* installed.make();
      const missingReadiness = yield* missing.make();

      expect((yield* installedReadiness.current).dp).toMatchObject({
        status: "ok",
        path: installed.path,
      });
      expect((yield* missingReadiness.current).dp).toMatchObject({ status: "missing", path: null });
      expect((yield* installedReadiness.current).steering).toEqual(ready);
      expect(yield* installed.calls).toBe(bothCalls);
      expect(yield* missing.calls).toBe("");
    }),
  );

  it.effect("accepts the minimum catalog version and reports the capabilities from dp", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const readiness = yield* f.make();
      expect(yield* readiness.current).toEqual({
        checkedAt: "1970-01-01T00:00:00.000Z",
        dp: {
          status: "ok",
          path: f.path,
          version: "0.81.0",
          minimumVersion: "0.81.0",
          detail: null,
        },
        tmux: { available: true, version: "3.8", reason: "ok" },
        claude: { found: true, version: "2.1.332" },
        messaging: { usable: false, reason: "probe_not_passed" },
        steering: ready,
      });
      expect(yield* f.calls).toBe(bothCalls);
    }),
  );

  it.effect.each([
    ["an unversioned catalog", '{"version":"0.81.1"}', "0.81.1"],
    ["a v1 catalog", '{"type":"catalog","v":1,"version":"0.81.1"}', "0.81.1"],
    ["a new major version", '{"version":"1.0.0"}', "1.0.0"],
    ["a build version", '{"version":"v0.81.1-dev.1+build.2"}', "v0.81.1-dev.1+build.2"],
  ] as const)(
    "accepts a newer version from %s and reports usable messaging",
    ([, output, version]) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.script(output, JSON.stringify(caps));
        const readiness = yield* f.make();
        const value = yield* readiness.current;
        expect(value.dp).toEqual({
          status: "ok",
          path: f.path,
          version,
          minimumVersion: "0.81.0",
          detail: null,
        });
        expect(value.messaging).toEqual({ usable: true, reason: "probe_passed" });
        expect(value.steering).toEqual(ready);
        expect(yield* f.calls).toBe(bothCalls);
      }),
  );

  it.effect.each([
    ["a version below minimum", '{"version":"0.80.9"}', "0.80.9"],
    ["zero", '{"version":"0.0.0"}', "0.0.0"],
    ["a negative patch version", '{"version":"0.81.-1"}', null],
    ["an empty reply", "", null],
    ["a missing version", '{"nouns":[]}', null],
    ["an empty version", '{"version":""}', null],
    ["a non-string version", '{"version":81}', null],
    ["a malformed version with a supported prefix", '{"version":"0.81.0broken"}', null],
    ["a version with an empty prerelease identifier", '{"version":"0.81.0-dev..1"}', null],
    ["a version with an empty build identifier", '{"version":"0.81.0+build."}', null],
    ["a wrong catalog envelope type", '{"type":"pair-status","v":1,"version":"0.81.0"}', null],
    ["a wrong catalog envelope version", '{"type":"catalog","v":2,"version":"0.81.0"}', null],
    ["a partial catalog envelope", '{"type":"catalog","version":"0.81.0"}', null],
    [
      "a catalog exit failure",
      { stdout: '{"version":"0.81.0"}', stderr: "catalog failed\n", code: 2 },
      null,
    ],
  ] as const)("rejects %s and skips the caps probe", ([, output, version]) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.script(output);
      const readiness = yield* f.make();
      const value = yield* readiness.current;
      expect(value.dp).toMatchObject({
        status: "incompatible",
        path: f.path,
        version,
        minimumVersion: "0.81.0",
      });
      expect(value.steering).toEqual({ available: false, reason: "dp-incompatible" });
      expect(yield* f.calls).toBe(catalogCall);
    }),
  );

  it.effect.each([
    ["tmux is unavailable with Claude installed", false, true, "terminal-unavailable"],
    ["both tmux and Claude are unavailable", false, false, "terminal-unavailable"],
    ["Claude is missing with tmux installed", true, false, "tool-missing"],
  ] as const)("disables steering when %s", ([, available, found, reason]) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.script(
        '{"version":"0.81.0"}',
        JSON.stringify({
          ...caps,
          available,
          reason: available ? "ok" : "tmux_missing",
          tmux_version: available ? "3.8" : "",
          claude_found: found,
          claude_version: found ? "2.1.332" : "",
        }),
      );
      const readiness = yield* f.make();
      const value = yield* readiness.current;
      expect(value.dp.status).toBe("ok");
      expect(value.tmux).toEqual({
        available,
        version: available ? "3.8" : null,
        reason: available ? "ok" : "tmux_missing",
      });
      expect(value.claude).toEqual({ found, version: found ? "2.1.332" : null });
      expect(value.steering).toEqual({ available: false, reason });
      expect(yield* f.calls).toBe(bothCalls);
    }),
  );

  it.effect.each([
    ["the wrong type", JSON.stringify({ ...caps, type: "catalog" })],
    ["the wrong envelope version", JSON.stringify({ ...caps, v: 2 })],
    ["no envelope version", JSON.stringify({ ...caps, v: undefined })],
    ["malformed JSON", "{"],
    ["a non-boolean availability", JSON.stringify({ ...caps, available: "false" })],
    ["a missing Claude flag", JSON.stringify({ ...caps, claude_found: undefined })],
    ["a malformed messaging section", JSON.stringify({ ...caps, messaging: { usable: "yes" } })],
  ] as const)("rejects caps with %s", ([, output]) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.script('{"version":"0.81.0"}', output);
      const readiness = yield* f.make();
      const value = yield* readiness.current;
      expect(value.dp).toMatchObject({ status: "incompatible", version: "0.81.0" });
      expect(value.steering).toEqual({ available: false, reason: "dp-incompatible" });
      expect(yield* f.calls).toBe(bothCalls);
    }),
  );

  it.effect("reports a caps process failure without claiming the terminal is ready", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.script('{"version":"0.81.0"}', {
        stdout: JSON.stringify(caps),
        stderr: "caps failed\n",
        code: 2,
      });
      const readiness = yield* f.make();
      const value = yield* readiness.current;
      expect(value.dp).toMatchObject({
        status: "failed",
        version: "0.81.0",
        detail: "caps failed",
      });
      expect(value.tmux).toEqual({ available: false, version: null, reason: null });
      expect(value.steering).toEqual({ available: false, reason: "terminal-unavailable" });
      expect(yield* f.calls).toBe(bothCalls);
    }),
  );

  it.effect.each([
    ["the exact boundary", "1 millis"],
    ["one millisecond past the boundary", "2 millis"],
  ] as const)("caches until just before the TTL and recomputes at %s", ([, advance]) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.script('{"version":"0.81.0"}', JSON.stringify(caps), '{"version":"0.81.1"}');
      const readiness = yield* f.make();
      expect((yield* readiness.current).dp.version).toBe("0.81.0");
      yield* TestClock.adjust("599999 millis");
      expect((yield* readiness.current).checkedAt).toBe("1970-01-01T00:00:00.000Z");
      expect(yield* f.calls).toBe(bothCalls);
      yield* TestClock.adjust(advance);
      expect((yield* readiness.current).dp.version).toBe("0.81.1");
      expect(yield* f.calls).toBe(bothCalls.repeat(2));
    }),
  );

  it.effect.each([0, -1] as const)("recomputes at the same instant with TTL %s", (ttl) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const readiness = yield* f.make(ttl);
      yield* readiness.current;
      yield* readiness.current;
      expect(yield* f.calls).toBe(bothCalls.repeat(2));
    }),
  );

  it.effect("refreshes a fresh cache and resets its lifetime", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.script('{"version":"0.80.9"}', '{"version":"0.81.0"}', JSON.stringify(caps));
      const readiness = yield* f.make();
      expect((yield* readiness.current).dp.status).toBe("incompatible");
      yield* TestClock.adjust("1 minute");
      expect((yield* readiness.current).dp.status).toBe("incompatible");
      expect(yield* f.calls).toBe(catalogCall);
      const refreshed = yield* readiness.refresh;
      expect(refreshed.checkedAt).toBe("1970-01-01T00:01:00.000Z");
      expect(refreshed.steering).toEqual(ready);
      yield* TestClock.adjust("9 minutes");
      expect((yield* readiness.current).checkedAt).toBe("1970-01-01T00:01:00.000Z");
      expect((yield* readiness.current).dp.status).toBe("ok");
      expect(yield* f.calls).toBe(catalogCall + bothCalls);
    }),
  );

  it.effect("shares a pending recompute across concurrent current and refresh calls", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const gate = yield* gateCatalog();
      const readiness = yield* f
        .make()
        .pipe(Effect.provideService(ProcessRunner.ProcessRunner, gate.runner));
      const first = yield* readiness.current.pipe(Effect.forkChild({ startImmediately: true }));
      yield* gate.started;
      const second = yield* readiness.current.pipe(Effect.forkChild({ startImmediately: true }));
      const forced = yield* readiness.refresh.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("10 minutes");
      yield* gate.release;

      for (const fiber of [first, second, forced]) {
        const value = yield* Fiber.join(fiber);
        expect(value.steering).toEqual(ready);
        expect(value.checkedAt).toBe("1970-01-01T00:10:00.000Z");
      }
      expect((yield* readiness.current).checkedAt).toBe("1970-01-01T00:10:00.000Z");
      expect(yield* f.calls).toBe(bothCalls);
    }),
  );

  it.effect("serves a fresh cache during refresh and joins the refresh after expiry", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.script('{"version":"0.81.0"}', JSON.stringify(caps), '{"version":"0.81.1"}');
      const gate = yield* gateCatalog(1);
      const readiness = yield* f
        .make()
        .pipe(Effect.provideService(ProcessRunner.ProcessRunner, gate.runner));
      expect((yield* readiness.current).dp.version).toBe("0.81.0");
      const forced = yield* readiness.refresh.pipe(Effect.forkChild({ startImmediately: true }));
      yield* gate.started;

      const fresh = yield* readiness.current.pipe(Effect.forkChild({ startImmediately: true }));
      expect(fresh.pollUnsafe()?._tag).toBe("Success");
      expect((yield* Fiber.join(fresh)).dp.version).toBe("0.81.0");
      expect(yield* f.calls).toBe(bothCalls);

      yield* TestClock.adjust("10 minutes");
      const expired = yield* readiness.current.pipe(Effect.forkChild({ startImmediately: true }));
      const another = yield* readiness.refresh.pipe(Effect.forkChild({ startImmediately: true }));
      expect(expired.pollUnsafe()).toBeUndefined();
      yield* gate.release;
      for (const fiber of [forced, expired, another]) {
        expect((yield* Fiber.join(fiber)).dp.version).toBe("0.81.1");
      }
      expect(yield* f.calls).toBe(bothCalls.repeat(2));
    }),
  );

  it.effect("releases waiting callers when an in-flight probe is interrupted", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const gate = yield* gateCatalog();
      const readiness = yield* f
        .make()
        .pipe(Effect.provideService(ProcessRunner.ProcessRunner, gate.runner));
      const first = yield* readiness.current.pipe(Effect.forkChild({ startImmediately: true }));
      yield* gate.started;
      const waiter = yield* readiness.current.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(first);
      expect(Exit.hasInterrupts(yield* Fiber.await(waiter))).toBe(true);
      yield* gate.release;
      expect((yield* readiness.current).steering).toEqual(ready);
      expect(yield* f.calls).toBe(bothCalls);
    }),
  );

  it.effect("emits when capabilities or the check time change and skips an identical result", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.script(
        '{"version":"0.81.0"}',
        JSON.stringify(caps),
        '{"version":"0.81.0"}',
        JSON.stringify(caps),
        '{"version":"0.81.0"}',
        JSON.stringify({ ...caps, messaging: { usable: false, reason: "probe_not_passed" } }),
      );
      const readiness = yield* f.make();
      yield* readiness.current;
      const pull = yield* Stream.toPull(readiness.changes);
      const first = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      yield* readiness.refresh;
      expect(first.pollUnsafe()).toBeUndefined();
      yield* readiness.refresh;
      expect(yield* Fiber.join(first)).toEqual([undefined]);
      const second = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 millis");
      yield* readiness.refresh;
      expect(yield* Fiber.join(second)).toEqual([undefined]);
      expect(yield* f.calls).toBe(bothCalls.repeat(4));
    }),
  );
});
