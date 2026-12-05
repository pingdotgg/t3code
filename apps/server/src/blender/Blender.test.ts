import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BlenderRequestError,
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type BlenderJob,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type BlenderStatus,
  type ServerSettings as ServerSettingsSchema,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Queue from "effect/Queue";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Blender from "./Blender.ts";
import { blendFixture } from "./blendFixture.ts";

const BLENDER_LTS = "Blender 5.2.3 LTS\n\tbuild date: 2026-10-22\n";
const THREAD = ThreadId.make("thread-blender");
const OTHER_THREAD = ThreadId.make("thread-other");

const exited = (code: number, stdout = "") => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

interface FakeJob {
  readonly spec: {
    readonly resultPath: string;
    readonly outputDir: string;
    readonly outputs: ReadonlyArray<string>;
    readonly mode: "scene" | "inspect" | "script";
    readonly codePath?: string;
    readonly savePath?: string;
    readonly blankPath?: string;
  };
  readonly scene: string;
  readonly timeout: unknown;
  readonly onStdoutChunk: ((chunk: Uint8Array) => void) | undefined;
}

type FakeRun = (
  job: FakeJob,
) => Effect.Effect<ReturnType<typeof exited>, never, FileSystem.FileSystem | Path.Path>;

function glbFixture() {
  const data = Buffer.alloc(16);
  data.write("glTF");
  data.writeUInt32LE(2, 4);
  data.writeUInt32LE(data.length, 8);
  return data;
}

/** Does what the job script does when it succeeds. */
const succeed: FakeRun = Effect.fn(function* (job) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rendering = job.spec.outputs.includes("render");
  yield* fs
    .writeFile(
      path.join(job.spec.outputDir, rendering ? "render.png" : "preview-1.glb"),
      rendering ? Buffer.from("89504e470d0a1a0a", "hex") : glbFixture(),
    )
    .pipe(Effect.orDie);
  yield* fs
    .writeFileString(
      job.spec.resultPath,
      JSON.stringify({
        ok: true,
        scene: { objectCount: 3, renderEngine: "CYCLES" },
        ...(rendering ? {} : { previewRevision: 1 }),
      }),
    )
    .pipe(Effect.orDie);
  return exited(0);
});

/** A script run: code containing `raise` fails; otherwise it saves `savePath` and a preview. */
const runScript: FakeRun = Effect.fn(function* (job) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const code = yield* fs.readFileString(job.spec.codePath ?? "").pipe(Effect.orDie);
  if (code.includes("raise")) {
    yield* fs
      .writeFileString(
        job.spec.resultPath,
        JSON.stringify({ ok: false, message: "ValueError: no", log: "before the error\n" }),
      )
      .pipe(Effect.orDie);
    return exited(23);
  }
  if (job.spec.savePath !== undefined) {
    yield* fs.writeFileString(job.spec.savePath, `edited by ${code}`).pipe(Effect.orDie);
  }
  yield* fs
    .writeFile(path.join(job.spec.outputDir, "preview-1.glb"), glbFixture())
    .pipe(Effect.orDie);
  yield* fs
    .writeFileString(
      job.spec.resultPath,
      JSON.stringify({ ok: true, previewRevision: 1, log: "printed\n" }),
    )
    .pipe(Effect.orDie);
  return exited(0);
});

/** A Blender service over a temp workspace whose Blender processes `run` fakes. */
const startBlender = Effect.fn(function* (input: {
  readonly run?: FakeRun;
  readonly blender?: Partial<ServerSettingsSchema["blender"]>;
  readonly version?: string;
  readonly limits?: Partial<Blender.BlenderLimits>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blender-" });
  const workspace = path.join(root, "workspace");
  yield* fs.makeDirectory(path.join(workspace, "scenes"), { recursive: true });
  yield* fs.writeFile(path.join(workspace, "scenes", "shelf.blend"), blendFixture());
  yield* fs.writeFileString(path.join(root, "outside.blend"), "outside the workspace");
  yield* fs.makeDirectory(path.join(root, "bin"));
  yield* fs.writeFileString(path.join(root, "bin", "blender"), "#!/bin/sh\n");
  yield* fs.chmod(path.join(root, "bin", "blender"), 0o755);
  const probes: string[] = [];
  const jobs: FakeJob[] = [];
  const stops = yield* Queue.unbounded<Blender.BlenderThreadStop>();
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runner = ProcessRunner.ProcessRunner.of({
    run: (run) => {
      if (run.args[0] === "--version") {
        probes.push(run.command);
        return Effect.succeed(exited(0, input.version ?? BLENDER_LTS));
      }
      return Effect.gen(function* () {
        const job: FakeJob = {
          spec: JSON.parse(yield* fs.readFileString(run.args.at(-1) ?? "")),
          scene: run.args[run.args.indexOf("--disable-autoexec") + 1] ?? "",
          timeout: run.timeout,
          onStdoutChunk: run.onStdoutChunk,
        };
        jobs.push(job);
        return yield* (input.run ?? succeed)(job);
      }).pipe(Effect.orDie, Effect.provide(services));
    },
  });
  const context = yield* Layer.build(
    Blender.layerWith({
      threads: {
        workspaceRoot: (threadId) =>
          Effect.succeed(threadId === THREAD || threadId === OTHER_THREAD ? workspace : null),
        stops: Stream.fromQueue(stops),
      },
      rootDir: path.join(root, "state"),
      ...(input.limits === undefined ? {} : { limits: input.limits }),
    }).pipe(
      Layer.provideMerge(ServerSettings.layerTest({ blender: input.blender ?? { enabled: true } })),
      Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, runner)),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, path.join(root, "home"))),
      Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: path.join(root, "bin") })),
    ),
  );
  return {
    blender: Context.get(context, Blender.Blender),
    settings: Context.get(context, ServerSettings.ServerSettingsService),
    probes,
    jobs,
    stops,
    root,
    workspace,
  };
});

const scene = { threadId: THREAD, path: "scenes/shelf.blend" };

const awaitJob = (blender: Blender.Blender["Service"], id: BlenderJob["id"]) =>
  blender.streamThreadJobs(THREAD).pipe(
    Stream.flatMap((event) =>
      event._tag === "Snapshot"
        ? Stream.fromIterable(event.jobs)
        : event._tag === "Updated"
          ? Stream.make(event.job)
          : Stream.empty,
    ),
    Stream.filter((job) => job.id === id && job.status !== "queued" && job.status !== "running"),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

/** A run that waits for its gate, so a case can act while Blender is still working. */
const gatedRun = Effect.fn(function* () {
  const started = yield* Queue.unbounded<FakeJob>();
  const gate = yield* Deferred.make<void>();
  const interrupted: FakeJob[] = [];
  const run: FakeRun = (job) =>
    Queue.offer(started, job).pipe(
      Effect.andThen(Deferred.await(gate)),
      Effect.andThen(succeed(job)),
      Effect.onInterrupt(() => Effect.sync(() => interrupted.push(job))),
    );
  return { run, started, gate, interrupted };
});

/** The event a thread's run emits when it ends with `status`. */
const runUpdated = (status: OrchestrationV2Run["status"]): OrchestrationV2DomainEvent => {
  const at = DateTime.makeUnsafe("2026-12-05T12:00:00.000Z");
  const provider = ProviderInstanceId.make("codex");
  return {
    type: "run.updated",
    id: EventId.make(`event:blender:${status}`),
    threadId: THREAD,
    runId: RunId.make("run:blender"),
    occurredAt: at,
    payload: {
      id: RunId.make("run:blender"),
      threadId: THREAD,
      ordinal: 1,
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "gpt-6.1" },
      providerThreadId: null,
      userMessageId: MessageId.make("message:blender"),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      queuePosition: null,
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
    },
  };
};

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("Blender.status", () => {
  it.effect("does not start Blender while the integration is off, which is the default", () =>
    live(
      Effect.gen(function* () {
        const { blender, probes, jobs, root } = yield* startBlender({ blender: {} });
        assert.deepStrictEqual(yield* blender.status(), {
          _tag: "Disabled",
          executablePath: `${root}/bin/blender`,
        });
        const opened = yield* Effect.flip(blender.openScene(scene));
        const rendered = yield* Effect.flip(blender.renderScene(scene));
        assert.instanceOf(opened, BlenderRequestError);
        assert.strictEqual(opened._tag === "BlenderRequestError" && opened.reason, "disabled");
        assert.strictEqual(rendered._tag === "BlenderRequestError" && rendered.reason, "disabled");
        assert.deepStrictEqual([probes.length, jobs.length], [0, 0]);
      }),
    ),
  );

  it.effect("detects Blender on PATH, keeps its LTS label and probes again only on refresh", () =>
    live(
      Effect.gen(function* () {
        const { blender, probes, root } = yield* startBlender({});
        const expected: BlenderStatus = {
          _tag: "Available",
          executablePath: `${root}/bin/blender`,
          source: "path",
          version: "5.2.3 LTS",
        };
        assert.deepStrictEqual(yield* blender.status(), expected);
        assert.deepStrictEqual(yield* blender.status(), expected);
        assert.strictEqual(probes.length, 1);
        assert.deepStrictEqual(yield* blender.status({ refresh: true }), expected);
        assert.strictEqual(probes.length, 2);
      }),
    ),
  );

  it.effect("keeps showing the last probed version after Blender is turned off", () =>
    live(
      Effect.gen(function* () {
        const { blender, settings, probes, root } = yield* startBlender({});
        yield* blender.status();
        yield* settings.updateSettings({ blender: { enabled: false } });
        assert.deepStrictEqual(yield* blender.status({ refresh: true }), {
          _tag: "Disabled",
          executablePath: `${root}/bin/blender`,
          version: "5.2.3 LTS",
        });
        assert.strictEqual(probes.length, 1);
      }),
    ),
  );

  it.effect("reports a missing override without falling back to PATH", () =>
    live(
      Effect.gen(function* () {
        const { blender, probes } = yield* startBlender({
          blender: { enabled: true, executablePath: "/nowhere/blender" },
        });
        assert.deepStrictEqual(yield* blender.status(), { _tag: "NotFound", source: "override" });
        assert.strictEqual(probes.length, 0);
      }),
    ),
  );

  it.effect("names a release older than 4.2 unsupported and a strange answer a failed probe", () =>
    live(
      Effect.gen(function* () {
        const old = yield* startBlender({ version: "Blender 4.1.1\n" });
        const status = yield* old.blender.status();
        assert.strictEqual(status._tag, "Unsupported");
        assert.strictEqual(status._tag === "Unsupported" && status.minimumVersion, "4.2");
        const odd = yield* startBlender({ version: "not blender\n" });
        const failed = yield* odd.blender.status();
        assert.strictEqual(failed._tag === "ProbeFailed" && failed.reason, "unrecognized-output");
      }),
    ),
  );
});

describe("Blender scenes", () => {
  it.effect(
    "reads a scene's size and saved thumbnail without Blender, inside its workspace only",
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { blender, probes, jobs } = yield* startBlender({ blender: {} });
          const file = yield* blender.readSceneFile(scene);
          assert.deepStrictEqual(file, { bytes: blendFixture().length, thumbnail: true });
          const png = yield* fs.readFile(yield* blender.thumbnailFile(scene));
          assert.strictEqual(Buffer.from(png.subarray(0, 8)).toString("hex"), "89504e470d0a1a0a");

          const outside = yield* Effect.flip(
            blender.readSceneFile({ threadId: THREAD, path: "../outside.blend" }),
          );
          assert.strictEqual(outside.reason, "path-not-allowed");
          const unknown = yield* Effect.flip(
            blender.readSceneFile({ threadId: ThreadId.make("thread-unknown"), path: scene.path }),
          );
          assert.strictEqual(unknown.reason, "thread-not-found");
          assert.deepStrictEqual([probes.length, jobs.length], [0, 0]);
        }),
      ),
  );

  it.effect("exports a preview once per file version and replaces a superseded export", () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const gated = yield* gatedRun();
        const { blender, jobs, workspace } = yield* startBlender({ run: gated.run });
        const first = yield* blender.openScene(scene);
        yield* Queue.take(gated.started);
        assert.strictEqual((yield* blender.openScene(scene)).id, first.id);

        yield* fs.writeFileString(path.join(workspace, "scenes", "shelf.blend"), "a newer save");
        const second = yield* blender.openScene(scene);
        assert.notStrictEqual(second.id, first.id);
        const replaced = yield* awaitJob(blender, first.id);
        assert.strictEqual(replaced.status, "cancelled");
        assert.strictEqual(replaced.cancelledBy, "replaced");
        assert.strictEqual(gated.interrupted.length, 1);

        yield* Queue.take(gated.started);
        yield* Deferred.succeed(gated.gate, undefined);
        const done = yield* awaitJob(blender, second.id);
        assert.strictEqual(done.status, "succeeded");
        assert.deepStrictEqual(done.result, {
          preview: { bytes: 16, current: true, revision: 1 },
          scene: { objectCount: 3, renderEngine: "CYCLES" },
        });
        // Blender opens the workspace file in place, so its `//` relative paths resolve.
        assert.strictEqual(jobs[1]?.scene, path.join(workspace, "scenes", "shelf.blend"));
        const glb = yield* blender.outputFile({
          threadId: THREAD,
          jobId: second.id,
          output: "preview",
        });
        assert.strictEqual(
          Buffer.from(yield* fs.readFile(glb))
            .subarray(0, 4)
            .toString(),
          "glTF",
        );
        const foreign = yield* Effect.flip(
          blender.outputFile({ threadId: OTHER_THREAD, jobId: second.id, output: "preview" }),
        );
        assert.strictEqual(foreign.reason, "job-not-found");
      }),
    ),
  );
  it.effect("never starts a queued job after Blender is turned off", () =>
    live(
      Effect.gen(function* () {
        const gated = yield* gatedRun();
        const { blender, settings, jobs } = yield* startBlender({
          run: gated.run,
          limits: { runningJobs: 1 },
        });
        const preview = yield* blender.openScene(scene);
        yield* Queue.take(gated.started);
        const render = yield* blender.renderScene(scene);
        yield* settings.updateSettings({ blender: { enabled: false } });
        yield* Deferred.succeed(gated.gate, undefined);
        assert.strictEqual((yield* awaitJob(blender, preview.id)).status, "succeeded");
        const refused = yield* awaitJob(blender, render.id);
        assert.strictEqual(refused.status, "failed");
        assert.strictEqual(refused.failure?.reason, "unavailable");
        assert.strictEqual(jobs.length, 1);
      }),
    ),
  );
});

describe("Blender camera renders", () => {
  it.effect("renders on request within five minutes and reports progress", () =>
    live(
      Effect.gen(function* () {
        const gated = yield* gatedRun();
        const { blender } = yield* startBlender({ run: gated.run });
        const queued = yield* blender.renderScene(scene);
        assert.deepStrictEqual(queued.outputs, ["render"]);
        const job = yield* Queue.take(gated.started);
        assert.strictEqual(job.timeout, "300 seconds");
        // A second request while it runs joins the same render.
        assert.strictEqual((yield* blender.renderScene(scene)).id, queued.id);

        const progressed = yield* Effect.forkChild(
          blender.streamThreadJobs(THREAD).pipe(
            Stream.filter((event) => event._tag === "Updated" && event.job.progress === 0.62),
            Stream.runHead,
          ),
          { startImmediately: true },
        );
        job.onStdoutChunk?.(Buffer.from("noise\nT3_BLENDER_PROGRESS 62 100\nT3_BLEN"));
        assert.isTrue(Option.isSome(yield* Fiber.join(progressed)));

        yield* Deferred.succeed(gated.gate, undefined);
        const done = yield* awaitJob(blender, queued.id);
        assert.strictEqual(done.status, "succeeded");
        assert.deepStrictEqual(done.result?.render, { bytes: 8 });
        yield* blender.outputFile({ threadId: THREAD, jobId: queued.id, output: "render" });
      }),
    ),
  );

  it.effect("cancels a running render and stops its Blender process", () =>
    live(
      Effect.gen(function* () {
        const gated = yield* gatedRun();
        const { blender } = yield* startBlender({ run: gated.run });
        const queued = yield* blender.renderScene(scene);
        yield* Queue.take(gated.started);
        const cancelled = yield* blender.cancelJob({ threadId: THREAD, jobId: queued.id });
        assert.strictEqual(cancelled.status, "cancelled");
        assert.strictEqual(cancelled.cancelledBy, "request");
        assert.strictEqual(gated.interrupted.length, 1);
        const outputMissing = yield* Effect.flip(
          blender.outputFile({ threadId: THREAD, jobId: queued.id, output: "render" }),
        );
        assert.strictEqual(outputMissing.reason, "job-not-found");
      }),
    ),
  );

  it.effect("fails with no-camera when the scene has no active camera", () =>
    live(
      Effect.gen(function* () {
        const { blender } = yield* startBlender({
          run: Effect.fn(function* (job) {
            const fs = yield* FileSystem.FileSystem;
            yield* fs
              .writeFileString(
                job.spec.resultPath,
                JSON.stringify({ ok: false, reason: "no-camera", message: "No camera." }),
              )
              .pipe(Effect.orDie);
            return exited(0);
          }),
        });
        const queued = yield* blender.renderScene(scene);
        const done = yield* awaitJob(blender, queued.id);
        assert.strictEqual(done.status, "failed");
        assert.strictEqual(done.failure?.reason, "no-camera");
      }),
    ),
  );

  it.effect("ends a deleted thread's jobs", () =>
    live(
      Effect.gen(function* () {
        const gated = yield* gatedRun();
        const { blender, stops } = yield* startBlender({ run: gated.run });
        const queued = yield* blender.renderScene(scene);
        yield* Queue.take(gated.started);
        yield* Queue.offer(stops, { threadId: THREAD, forget: false });
        const done = yield* awaitJob(blender, queued.id);
        assert.strictEqual(done.cancelledBy, "thread-stopped");
      }),
    ),
  );
});

describe("Blender agent jobs", () => {
  const shelf = (workspace: string) => `${workspace}/scenes/shelf.blend`;

  it.effect("saves an edit only when its code succeeds, from a private copy of the scene", () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { blender, jobs, workspace } = yield* startBlender({ run: runScript });
        const original = yield* fs.readFileString(shelf(workspace));

        const failed = yield* blender.runScript({
          threadId: THREAD,
          input: scene.path,
          code: { inline: "raise ValueError('no')" },
          saveAs: scene.path,
          outputs: ["preview"],
        });
        const failure = yield* blender.jobDetail(
          { threadId: THREAD, jobId: failed.id },
          { wait: true },
        );
        assert.strictEqual(failure.job.status, "failed");
        assert.strictEqual(failure.job.failure?.message, "ValueError: no");
        assert.strictEqual(failure.log, "before the error\n");
        assert.strictEqual(yield* fs.readFileString(shelf(workspace)), original);
        // Blender opened a copy beside the scene, so a save in agent code cannot reach it.
        assert.notStrictEqual(jobs[0]?.scene, shelf(workspace));
        assert.strictEqual(jobs[0]?.scene.startsWith(`${workspace}/scenes/.shelf.t3-`), true);

        const edited = yield* blender.runScript({
          threadId: THREAD,
          input: scene.path,
          code: { inline: "add a lamp" },
          saveAs: scene.path,
          outputs: ["preview"],
        });
        const done = yield* blender.jobDetail(
          { threadId: THREAD, jobId: edited.id },
          { wait: true },
        );
        assert.strictEqual(done.job.status, "succeeded");
        assert.strictEqual(done.saved, scene.path);
        assert.strictEqual(done.log, "printed\n");
        assert.strictEqual(yield* fs.readFileString(shelf(workspace)), "edited by add a lamp");
        assert.deepStrictEqual((yield* fs.readDirectory(`${workspace}/scenes`)).toSorted(), [
          "shelf.blend",
        ]);
        // The open viewer shows the edit's preview instead of exporting the saved file again.
        assert.strictEqual((yield* blender.openScene(scene)).id, edited.id);
        assert.strictEqual(jobs.length, 2);
      }),
    ),
  );

  it.effect("starts a scene that does not exist yet from a blank one", () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { blender, jobs, workspace } = yield* startBlender({ run: runScript });
        const created = yield* blender.runScript({
          threadId: THREAD,
          input: "scenes/new.blend",
          code: { inline: "add a cube" },
          saveAs: "scenes/new.blend",
          outputs: ["preview"],
        });
        const done = yield* blender.jobDetail(
          { threadId: THREAD, jobId: created.id },
          { wait: true },
        );
        assert.strictEqual(done.job.status, "succeeded");
        assert.strictEqual(jobs[0]?.spec.blankPath !== undefined, true);
        assert.strictEqual(
          yield* fs.readFileString(`${workspace}/scenes/new.blend`),
          "edited by add a cube",
        );
        const escaping = yield* Effect.flip(
          blender.runScript({
            threadId: THREAD,
            code: { inline: "x" },
            saveAs: "../outside.blend",
            outputs: [],
          }),
        );
        assert.strictEqual(
          escaping._tag === "BlenderRequestError" && escaping.reason,
          "path-not-allowed",
        );
      }),
    ),
  );

  it.effect("refuses a second script saving a scene another script is still saving", () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const started = yield* Queue.unbounded<FakeJob>();
        const gate = yield* Deferred.make<void>();
        const { blender, workspace } = yield* startBlender({
          run: (job) =>
            Queue.offer(started, job).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.andThen(runScript(job)),
            ),
        });
        const edit = (code: string) =>
          blender.runScript({
            threadId: THREAD,
            input: scene.path,
            code: { inline: code },
            saveAs: scene.path,
            outputs: [],
          });
        const lamp = yield* edit("add a lamp");
        yield* Queue.take(started);
        const refused = yield* Effect.flip(edit("move a board"));
        assert.strictEqual(
          refused._tag === "BlenderRequestError" && refused.reason,
          "too-many-jobs",
        );
        assert.include(refused.message, lamp.id);

        yield* Deferred.succeed(gate, undefined);
        yield* blender.jobDetail({ threadId: THREAD, jobId: lamp.id }, { wait: true });
        const board = yield* edit("move a board");
        const saved = yield* blender.jobDetail(
          { threadId: THREAD, jobId: board.id },
          { wait: true },
        );
        assert.strictEqual(saved.job.status, "succeeded");
        assert.strictEqual(yield* fs.readFileString(shelf(workspace)), "edited by move a board");
      }),
    ),
  );

  it.effect("shows a script's published previews live and withdraws them when it fails", () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const opened = yield* Deferred.make<FakeJob>();
        const gate = yield* Deferred.make<void>();
        const { blender } = yield* startBlender({
          run: (job) =>
            job.spec.mode === "scene"
              ? succeed(job)
              : Effect.gen(function* () {
                  yield* fs
                    .writeFile(path.join(job.spec.outputDir, "preview-1.glb"), glbFixture())
                    .pipe(Effect.orDie);
                  yield* Deferred.succeed(opened, job);
                  yield* Deferred.await(gate);
                  return exited(23);
                }),
        });
        const exported = yield* blender.openScene(scene);
        yield* awaitJob(blender, exported.id);
        const edit = yield* blender.runScript({
          threadId: THREAD,
          input: scene.path,
          code: { inline: "animate" },
          saveAs: scene.path,
          outputs: ["preview"],
        });
        const live = yield* Effect.forkChild(
          blender.streamThreadJobs(THREAD).pipe(
            Stream.filter(
              (event) =>
                event._tag === "Updated" &&
                event.job.id === edit.id &&
                event.job.result?.preview?.current === true,
            ),
            Stream.runHead,
          ),
          { startImmediately: true },
        );
        const job = yield* Deferred.await(opened);
        job.onStdoutChunk?.(Buffer.from("T3_BLENDER_PREVIEW 1\n"));
        assert.isTrue(Option.isSome(yield* Fiber.join(live)));

        // A viewer already connected must hear the edit's preview withdrawn, then the fallback.
        const connected = yield* Effect.forkChild(
          blender.streamThreadJobs(THREAD).pipe(
            Stream.flatMap((event) =>
              event._tag === "Updated" ? Stream.make(event.job) : Stream.empty,
            ),
            Stream.takeUntil(
              (each) => each.id === exported.id && each.result?.preview?.current === true,
            ),
            Stream.runCollect,
          ),
          { startImmediately: true },
        );
        yield* Deferred.succeed(gate, undefined);
        const failed = yield* blender.jobDetail(
          { threadId: THREAD, jobId: edit.id },
          { wait: true },
        );
        assert.strictEqual(failed.job.status, "failed");
        const heard = yield* Fiber.join(connected);
        const lastEdit = heard.filter((each) => each.id === edit.id).at(-1);
        assert.strictEqual(lastEdit?.result?.preview?.current, false);
        const shown = yield* blender.streamThreadJobs(THREAD).pipe(Stream.runHead);
        const current =
          Option.isSome(shown) && shown.value._tag === "Snapshot"
            ? shown.value.jobs
                .filter((each) => each.result?.preview?.current)
                .map((each) => each.id)
            : [];
        assert.deepStrictEqual(current, [exported.id]);
      }),
    ),
  );

  it.effect("inspects a scene in place without writing to the workspace", () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const inspection: Blender.SceneInspection = {
          objectCount: 1,
          renderEngine: "CYCLES",
          activeCamera: null,
          objects: [{ name: "Shelf", type: "MESH", dimensions: [1, 0.3, 2], selected: true }],
        };
        const { blender, jobs, workspace } = yield* startBlender({
          run: Effect.fn(function* (job) {
            const files = yield* FileSystem.FileSystem;
            yield* files
              .writeFileString(job.spec.resultPath, JSON.stringify({ ok: true, inspection }))
              .pipe(Effect.orDie);
            return exited(0);
          }),
        });
        assert.deepStrictEqual(yield* blender.inspect(scene), inspection);
        assert.strictEqual(jobs[0]?.spec.mode, "inspect");
        assert.strictEqual(jobs[0]?.scene, shelf(workspace));
        assert.deepStrictEqual(yield* fs.readDirectory(`${workspace}/scenes`), ["shelf.blend"]);
      }),
    ),
  );

  it.effect(
    "a Stop of the thread's run ends the agent's jobs and leaves the viewer's export running",
    () =>
      live(
        Effect.gen(function* () {
          const gated = yield* gatedRun();
          const { blender, stops } = yield* startBlender({ run: gated.run });
          assert.isFalse(blender.hasOpenedScene(THREAD));
          const exported = yield* blender.openScene(scene);
          assert.isTrue(blender.hasOpenedScene(THREAD));
          yield* Queue.take(gated.started);
          const rendering = yield* blender.runScene({ ...scene, outputs: ["render"] });
          yield* Queue.take(gated.started);
          assert.isNull(Blender.threadStopFromEvent(runUpdated("completed")));
          const stop = Blender.threadStopFromEvent(runUpdated("interrupted"));
          assert.isNotNull(stop);
          if (stop !== null) yield* Queue.offer(stops, stop);
          assert.strictEqual(
            (yield* awaitJob(blender, rendering.id)).cancelledBy,
            "thread-stopped",
          );
          assert.isTrue(blender.hasOpenedScene(THREAD));
          yield* Deferred.succeed(gated.gate, undefined);
          assert.strictEqual((yield* awaitJob(blender, exported.id)).status, "succeeded");
        }),
      ),
  );
});
