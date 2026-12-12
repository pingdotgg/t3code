import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { PluginDispatchReadiness } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../../processRunner.ts";
import { makePairClose } from "./pairClose.ts";

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);
const slug = "feedback-nov23";
const reason = `MR 373 merged as one; "parts" $(exit 23)`;
const cleanup = "CLEANUP: delete your heartbeat cron c08d242c with CronDelete, do not re-arm";

interface Reply {
  readonly stdout: string;
  readonly stderr?: string;
  readonly code?: number;
}

const closeReply = (state: "closing" | "closed", next: ReadonlyArray<string> | null): Reply => ({
  stdout: JSON.stringify({
    v: 1,
    type: "pair-close",
    ok: true,
    record: {
      initiative: slug,
      state,
      roles: { supervisor: { session_id: "sup-session", incarnation: 238, pid: 7 } },
    },
    next,
  }),
});

const refusal = (code: string, message: string): Reply => ({
  stdout: JSON.stringify({ v: 1, type: "pair-error", ok: false, code, msg: message }),
  stderr: `dp: ${message}\nERROR_CODE=${code}\n`,
  code: 21,
});

const readiness = (version: string): PluginDispatchReadiness => ({
  checkedAt: "2026-11-30T15:00:00.000Z",
  dp: { status: "ok", path: "/bin/dp", version, minimumVersion: "0.81.0", detail: null },
  tmux: { available: true, version: null, reason: null },
  claude: { found: true, version: null },
  messaging: { usable: true, reason: null },
  steering: { available: false, reason: null },
});

const setup = Effect.fn("PairCloseTest.setup")(function* (
  replies: ReadonlyArray<Reply>,
  version = "0.83.0",
  beforeRun?: Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-pair-close-" }));
  const bin = `${dir}/bin`;
  yield* fs.makeDirectory(bin);
  yield* fs.copyFile(`${import.meta.dirname}/fixtures/fake-dp.sh`, `${bin}/dp`);
  yield* fs.chmod(`${bin}/dp`, 0o755);
  yield* fs.writeFileString(`${dir}/next`, "1\n");
  for (const [index, reply] of replies.entries()) {
    const prefix = `${dir}/${index + 1}`;
    yield* fs.writeFileString(`${prefix}.out`, reply.stdout);
    if (reply.stderr !== undefined) yield* fs.writeFileString(`${prefix}.err`, reply.stderr);
    if (reply.code !== undefined) yield* fs.writeFileString(`${prefix}.code`, `${reply.code}\n`);
  }
  const { close } = yield* makePairClose({
    readiness: { current: Effect.succeed(readiness(version)), changes: Stream.empty },
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, dir),
    Effect.provideService(HostProcess.Environment, {
      PATH: `${bin}:/usr/bin:/bin`,
      FAKE_DP_DIR: dir,
    }),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (request) => Effect.andThen(beforeRun ?? Effect.void, runner.run(request)),
    }),
  );
  const calls = Effect.gen(function* () {
    return (yield* fs.exists(`${dir}/calls.log`))
      ? (yield* fs.readFileString(`${dir}/calls.log`)).split("\n").filter((line) => line !== "")
      : [];
  });
  return { close, calls };
});

it.layer(services)("pair close", (it) => {
  it.effect("closes a finished pair as the rucode operator with dp's own confirmation", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup([closeReply("closed", [])]);
      expect(yield* close({ slug, abandon: false })).toEqual({ slug, state: "closed" });
      expect(yield* calls).toEqual([
        `pair\tclose\t${slug}\t--operator=rucode\t--confirm=pair close ${slug}\t--json`,
      ]);
    }),
  );

  it.effect.each([{ next: [cleanup] }, { next: [] }, { next: null }] as const)(
    "reports closing with cleanup instructions $next and only calls pair close",
    ({ next }) =>
      Effect.gen(function* () {
        const { close, calls } = yield* setup([closeReply("closing", next)]);
        expect(yield* close({ slug, abandon: true, reason })).toEqual({ slug, state: "closing" });
        expect(yield* calls).toEqual([
          [
            "pair",
            "close",
            slug,
            "--abandon",
            `--reason=${reason}`,
            "--operator=rucode",
            `--confirm=pair close --abandon ${slug}`,
            "--json",
          ].join("\t"),
        ]);
      }),
  );

  it.effect("holds the close claim until dp answers and releases it for a later close", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const { close, calls } = yield* setup(
        [closeReply("closing", [cleanup]), closeReply("closed", [])],
        "0.83.0",
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      );
      const input = { slug, abandon: false };
      const first = yield* Effect.forkChild(close(input));
      yield* Effect.raceFirst(Deferred.await(started), Fiber.join(first));
      expect((yield* Effect.flip(close(input))).reason).toBe("close-in-progress");
      yield* Deferred.succeed(finish, undefined);
      expect(yield* Fiber.join(first)).toEqual({ slug, state: "closing" });
      expect(yield* close(input)).toEqual({ slug, state: "closed" });
      expect(yield* calls).toEqual(
        Array(2).fill(
          `pair\tclose\t${slug}\t--operator=rucode\t--confirm=pair close ${slug}\t--json`,
        ),
      );
    }),
  );

  it.effect.each([
    {
      code: "pair_incomplete",
      message: `pair ${slug} is not complete: parts not merged: a=pending`,
      expected: {
        reason: "pair-incomplete",
        detail: `pair ${slug} is not complete: parts not merged: a=pending`,
      },
    },
    {
      code: "actor_unbound",
      message: "operator rucode refused: CLAUDECODE is set in the environment",
      expected: {
        reason: "pair-close-refused",
        detail: "operator rucode refused: CLAUDECODE is set in the environment",
      },
    },
    {
      code: "pair_refused",
      message: `pair ${slug} is already closed`,
      expected: { reason: "pair-close-refused", detail: `pair ${slug} is already closed` },
    },
    {
      code: "pair_not_found",
      message: `no pair record for ${slug}`,
      expected: { reason: "run-not-found" },
    },
  ])("maps dp's $code refusal", ({ code, message, expected }) =>
    Effect.gen(function* () {
      const { close } = yield* setup([refusal(code, message)]);
      expect(yield* Effect.flip(close({ slug, abandon: false }))).toMatchObject(expected);
    }),
  );

  it.effect("refuses before calling a dispatch older than the operator close", () =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup([], "0.81.0");
      expect(yield* Effect.flip(close({ slug, abandon: false }))).toMatchObject({
        reason: "dp-incompatible",
      });
      expect(yield* calls).toEqual([]);
    }),
  );

  it.effect.each([
    { name: "no reason", input: { slug, abandon: true } },
    { name: "a 501-character reason", input: { slug, abandon: true, reason: "x".repeat(501) } },
  ])("refuses an abandon with $name before calling dp", ({ input }) =>
    Effect.gen(function* () {
      const { close, calls } = yield* setup([]);
      expect(yield* Effect.flip(close(input))).toMatchObject({ reason: "message-refused" });
      expect(yield* calls).toEqual([]);
    }),
  );
});
