import { assert, describe, expect, it } from "@effect/vitest";
import { LabServantCommandError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { layerRuntime } from "./LabServant.testkit.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantStore from "./LabServantStore.ts";

const tempHome = FileSystem.FileSystem.pipe(
  Effect.flatMap((fileSystem) =>
    fileSystem.makeTempDirectoryScoped({ prefix: "t3-labservant-jobs-" }),
  ),
);

/** Jobs and the store over a fresh state folder; `fake` scripts the commands. */
const withJobs = <A, E>(
  use: (services: {
    readonly jobs: LabServantJobs.LabServantJobs["Service"];
    readonly store: LabServantStore.LabServantStore["Service"];
    readonly exec: LabServantExec.LabServantExec["Service"];
  }) => Effect.Effect<
    A,
    E,
    LabServantJobs.LabServantJobs | LabServantStore.LabServantStore | LabServantExec.LabServantExec
  >,
  fake: LabServantExec.FakeExec = LabServantExec.makeFake(),
  setup?: (state: LabServantStore.LabServantState) => void,
) =>
  Effect.gen(function* () {
    const home = yield* tempHome;
    const path = yield* Path.Path;
    const stateDir = path.join(home, "userdata");
    if (setup !== undefined) {
      const fileSystem = yield* FileSystem.FileSystem;
      const state: LabServantStore.LabServantState = { version: 4, environments: [], jobs: [] };
      setup(state);
      yield* fileSystem.makeDirectory(path.join(stateDir, "labservant"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(stateDir, "labservant", "state.json"),
        JSON.stringify(state),
      );
    }
    return yield* Effect.gen(function* () {
      const store = yield* LabServantStore.LabServantStore;
      yield* store.acquire;
      return yield* use({
        jobs: yield* LabServantJobs.LabServantJobs,
        store,
        exec: yield* LabServantExec.LabServantExec,
      });
    }).pipe(Effect.provide(layerRuntime({ home, exec: fake.layer })), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const statusOf = (store: LabServantStore.LabServantStore["Service"], jobId: string) =>
  store.read.pipe(Effect.map((state) => state.jobs.find((job) => job.id === jobId)));

describe("LabServantJobs", () => {
  it.effect("jobs for one target run one at a time while different targets run in parallel", () =>
    withJobs(({ jobs }) =>
      Effect.gen(function* () {
        const log: string[] = [];
        const gate = yield* Deferred.make<void>();
        const a1 = yield* jobs.enqueue("a", { kind: "x", title: "a1" }, () =>
          Effect.sync(() => log.push("start a1")).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.andThen(Effect.sync(() => log.push("end a1"))),
          ),
        );
        const busy = yield* jobs
          .enqueue("a", { kind: "x", title: "a2" }, () => Effect.void)
          .pipe(Effect.flip);
        expect(busy.reason).toBe("busy");
        const b1 = yield* jobs.enqueue("b", { kind: "x", title: "b1" }, () =>
          Effect.sync(() => log.push("end b1")),
        );
        expect((yield* jobs.wait(b1.id, "1 minute")).status).toBe("done");
        yield* Deferred.succeed(gate, undefined);
        expect((yield* jobs.wait(a1.id, "1 minute")).status).toBe("done");
        expect(log.indexOf("end b1")).toBeLessThan(log.indexOf("end a1"));
      }),
    ),
  );

  it.effect("named locks limit concurrency across targets", () =>
    withJobs(({ jobs }) =>
      Effect.gen(function* () {
        let active = 0;
        let peak = 0;
        const hold = (name: string, limit: number, ms: number) =>
          jobs.lock(
            name,
            limit,
            Effect.sync(() => {
              active++;
              peak = Math.max(peak, active);
            }).pipe(
              Effect.andThen(Effect.sleep(`${ms} millis`)),
              Effect.ensuring(Effect.sync(() => active--)),
            ),
          );
        for (const id of ["a", "b", "c"])
          yield* jobs.enqueue(id, { kind: "x", title: id }, () => hold("database-copy", 2, 20));
        for (let round = 0; round < 3; round++) yield* TestClock.adjust("20 millis");
        yield* jobs.awaitIdle;
        expect(peak).toBe(2);

        // A caller arriving while a slot is handed over must still wait.
        peak = 0;
        const all = yield* Effect.all(
          [hold("single", 1, 5), hold("single", 1, 5), hold("single", 1, 5), hold("single", 1, 5)],
          {
            concurrency: "unbounded",
          },
        ).pipe(Effect.forkChild);
        for (let round = 0; round < 4; round++) yield* TestClock.adjust("5 millis");
        yield* Fiber.join(all);
        expect(peak).toBe(1);
      }),
    ),
  );

  it.effect(
    "stopping an interruptible job kills its command, and setup jobs stop between steps",
    () => {
      const killed: string[] = [];
      const fake = LabServantExec.makeFake({
        run: {
          sleep: () =>
            Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => killed.push("sleep")))),
        },
      });
      return withJobs(
        ({ jobs, store, exec }) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            const test = yield* jobs.enqueue(
              "a",
              { kind: "test", title: "tests", interruptible: true },
              (ctx) =>
                ctx
                  .step("sleep", () =>
                    Deferred.succeed(started, undefined).pipe(
                      Effect.andThen(exec.run(["sleep", "30"], { cwd: "/" })),
                    ),
                  )
                  .pipe(Effect.asVoid),
            );
            yield* Deferred.await(started);
            yield* jobs.stop(test.id);
            const setupSteps: string[] = [];
            const setup: { id?: string } = {};
            const created = yield* jobs.enqueue(
              "b",
              { kind: "create", title: "setup", cancellable: true },
              (ctx) =>
                Effect.gen(function* () {
                  yield* ctx.step("one", () =>
                    jobs
                      .stop(setup.id ?? ctx.jobId)
                      .pipe(Effect.andThen(Effect.sync(() => setupSteps.push("one")))),
                  );
                  yield* ctx.step("two", () => Effect.sync(() => setupSteps.push("two")));
                }),
            );
            setup.id = created.id;
            yield* jobs.awaitIdle;
            expect((yield* statusOf(store, test.id))?.status).toBe("cancelled");
            expect(killed).toEqual(["sleep"]);
            const stopped = yield* statusOf(store, created.id);
            expect(stopped?.status).toBe("cancelled");
            expect(stopped?.error).toBe(new LabServantJobs.LabServantJobStopped().message);
            expect(setupSteps).toEqual(["one"]);
            expect((yield* jobs.stop(test.id).pipe(Effect.flip)).reason).toBe("cannot-stop");
          }),
        fake,
      );
    },
  );

  it.effect(
    "optional steps record failures without failing the job; output is redacted and live",
    () =>
      withJobs(({ jobs, store, exec }) =>
        Effect.gen(function* () {
          exec.redactor.add(["hunter22-secret"]);
          const printed = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const job = yield* jobs.enqueue("a", { kind: "x", title: "x" }, (ctx) =>
            Effect.gen(function* () {
              yield* ctx.step("print", (step) =>
                step
                  .output("token hunter22-secret here\n")
                  .pipe(
                    Effect.andThen(Deferred.succeed(printed, undefined)),
                    Effect.andThen(Deferred.await(release)),
                  ),
              );
              yield* ctx.step(
                "may fail",
                () =>
                  Effect.fail(
                    new LabServantCommandError({
                      command: "pint",
                      exitCode: 1,
                      signal: null,
                      output: "not important",
                    }),
                  ),
                { optional: true },
              );
              yield* ctx.summary("All good");
            }),
          );
          yield* Deferred.await(printed);
          const live = yield* jobs.output(job.id, 0).pipe(Stream.runCollect, Effect.forkChild);
          yield* TestClock.adjust("100 millis");
          yield* Deferred.succeed(release, undefined);
          yield* jobs.awaitIdle;
          const events = yield* Fiber.join(live);
          const text = events.map((event) => event.text).join("");
          expect(text).toContain("[redacted]");
          expect(text).not.toContain("hunter22-secret");
          const done = yield* statusOf(store, job.id);
          expect(done?.status).toBe("done");
          expect(done?.summary).toBe("All good");
          expect(done?.steps[1]?.status).toBe("failed");
          expect(done?.steps[1]?.output).toContain("not important");
          expect(done?.steps[0]?.output).toContain("[redacted]");
        }),
      ),
  );

  it.effect(
    "completed setup steps are skipped when setup resumes, and each completion is saved",
    () =>
      withJobs(
        ({ jobs, store }) =>
          Effect.gen(function* () {
            const ran: string[] = [];
            const job = yield* jobs.enqueue("env", { kind: "create", title: "resume" }, (ctx) =>
              Effect.gen(function* () {
                yield* ctx.step("Copy database", () => Effect.sync(() => ran.push("copy")), {
                  setupKey: "copy",
                });
                yield* ctx.step("Migrate", () => Effect.sync(() => ran.push("migrate")), {
                  setupKey: "migrate",
                });
              }),
            );
            yield* jobs.wait(job.id, "1 minute");
            expect(ran).toEqual(["migrate"]);
            const env = (yield* store.read).environments[0];
            expect(env?.setup?.completed).toEqual(["copy", "migrate"]);
          }),
        LabServantExec.makeFake(),
        (state) => {
          state.environments.push({
            id: "env",
            name: "labservant.oslo",
            status: "creating",
            setup: { completed: ["copy"] },
          } as LabServantStore.StoredEnvironment);
        },
      ),
  );

  it.effect("always steps run after a stop and cannot be cut short", () =>
    withJobs(({ jobs, store }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const cleaned: string[] = [];
        const job = yield* jobs.enqueue(
          "a",
          { kind: "test-commit", title: "commit", interruptible: true },
          (ctx) =>
            ctx
              .step("Run tests", () =>
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
              )
              .pipe(
                Effect.ensuring(
                  ctx
                    .step(
                      "Return to master",
                      () =>
                        Effect.sleep("1 second").pipe(
                          Effect.andThen(Effect.sync(() => cleaned.push("master"))),
                        ),
                      { always: true },
                    )
                    .pipe(Effect.ignore),
                ),
                Effect.asVoid,
              ),
        );
        yield* Deferred.await(started);
        yield* jobs.stop(job.id);
        yield* TestClock.adjust("1 second");
        yield* jobs.awaitIdle;
        const stopped = yield* statusOf(store, job.id);
        expect(cleaned).toEqual(["master"]);
        expect(stopped?.status).toBe("cancelled");
        expect(stopped?.steps.map((step) => [step.message, step.status])).toEqual([
          ["Run tests", "failed"],
          ["Return to master", "done"],
        ]);
      }),
    ),
  );

  it.effect("a job cut off by shutdown is failed, never resumed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* tempHome;
      const stateDir = path.join(home, "userdata");
      const layer = layerRuntime({ home, exec: LabServantExec.makeFake().layer });
      const started = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const store = yield* LabServantStore.LabServantStore;
        const jobs = yield* LabServantJobs.LabServantJobs;
        yield* store.acquire;
        yield* store.update({ environments: ["env"] }, (state) => {
          state.environments.push({
            id: "env",
            name: "labservant.oslo",
            status: "ready",
          } as LabServantStore.StoredEnvironment);
        });
        yield* jobs.enqueue("env", { kind: "switch-client", title: "switch" }, (ctx) =>
          ctx
            .step("Copy", () =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            )
            .pipe(Effect.asVoid),
        );
        yield* Deferred.await(started);
      }).pipe(Effect.provide(layer), Effect.scoped);
      const state = JSON.parse(
        yield* fileSystem.readFileString(path.join(stateDir, "labservant", "state.json")),
      ) as LabServantStore.LabServantState;
      assert.strictEqual(state.jobs[0]?.status, "failed");
      assert.strictEqual(state.jobs[0]?.error, LabServantStore.INTERRUPTED_JOB_ERROR);
      // A client switch stopped part-way leaves its environment failed.
      assert.strictEqual(state.environments[0]?.status, "failed");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
