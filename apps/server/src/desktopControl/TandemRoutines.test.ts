import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopActResult } from "@t3tools/contracts/desktopControl";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../config.ts";
import { TandemRoutinesToolkit } from "../mcp/toolkits/desktop/routineTools.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as DesktopControl from "./DesktopControl.ts";
import * as TandemRoutines from "./TandemRoutines.ts";

const caller = { threadId: ThreadId.make("thread-1") };

const setup = (options: { readonly enabled?: boolean } = {}) => {
  const acted: Array<string> = [];
  const commands: Array<ReadonlyArray<string>> = [];
  const next: { results?: DesktopActResult["results"] } = {};
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- only `snapshot` and `act` are this service's dependencies
  const desktop = Layer.mock(DesktopControl.DesktopControl)({
    snapshot: () =>
      Effect.succeed({
        display: 1,
        data: Buffer.from("jpeg").toString("base64"),
        width: 1568,
        height: 980,
      }),
    act: (input) =>
      Effect.sync(() => {
        acted.push(input.commands);
        return {
          results:
            next.results ??
            input.commands.split("\n").map((line) => ({ line, status: "done" as const })),
        };
      }),
  });
  const processes = Layer.effect(
    ProcessRunner.ProcessRunner,
    Effect.map(FileSystem.FileSystem, (fs) => ({
      run: (input: ProcessRunner.ProcessRunInput) =>
        Effect.gen(function* () {
          commands.push([input.command, ...input.args]);
          yield* fs.writeFileString(input.args.at(-1)!, "movie").pipe(Effect.orDie);
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
    })),
  );
  const services = Layer.mergeAll(
    desktop,
    processes,
    ServerSettingsService.layerTest({ tandemRoutinesEnabled: options.enabled ?? true }),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-tandem-routines-test-" }),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => crypto.getRandomValues(new Uint8Array(size))),
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const layer = TandemRoutines.layer.pipe(Layer.provideMerge(services));
  return { acted, commands, next, layer };
};

const steps = 'open "Safari"\nwait 1';

describe("TandemRoutines", () => {
  it.effect("saves, updates, lists and removes routines that survive a reload", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const routines = yield* TandemRoutines.TandemRoutines;
      const broken = yield* routines
        .save({ action: "create", name: "broken", steps: "wait 1\nfrobnicate" }, caller)
        .pipe(Effect.flip);
      expect(broken.message).toContain("Step line 2");
      expect(broken.message).toContain("tandem_save_routine");

      const create = { action: "create", name: "open-safari", steps, idempotencyKey: "a" } as const;
      const made = yield* routines.save(create, caller);
      expect(yield* routines.save(create, caller)).toEqual(made);
      expect(made.routine).toMatchObject({ title: "open-safari", revision: 1 });
      const taken = yield* routines
        .save({ action: "create", name: "open-safari", steps }, caller)
        .pipe(Effect.flip);
      expect(taken).toMatchObject({ reason: "exists", currentRevision: 1 });

      const updated = yield* routines.save(
        { action: "update", name: made.routine.id, title: "Safari", expectedRevision: 1 },
        caller,
      );
      expect(updated.routine).toMatchObject({ title: "Safari", steps, revision: 2 });
      const stale = yield* routines
        .save({ action: "remove", name: "open-safari", expectedRevision: 1 }, caller)
        .pipe(Effect.flip);
      expect(stale).toMatchObject({ reason: "conflict", currentRevision: 2 });
      expect(stale.message).toContain("revision 2");

      yield* routines.save({ action: "create", name: "another", steps }, caller);
      expect(yield* routines.list({ limit: 1 })).toMatchObject({ total: 2, truncated: true });
      // A second instance reads the same file.
      const reloaded = yield* TandemRoutines.TandemRoutines.pipe(
        Effect.flatMap((fresh) => fresh.list({ query: "safari" })),
        Effect.provide(Layer.fresh(TandemRoutines.layer)),
      );
      expect(reloaded).toMatchObject({ total: 1, truncated: false });
      expect(reloaded.routines[0]).toEqual(updated.routine);

      yield* routines.save({ action: "remove", name: "open-safari" }, caller);
      expect((yield* routines.list({})).routines.map((r) => r.name)).toEqual(["another"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("runs a routine once per key and names the step that failed", () => {
    const { acted, next, layer } = setup();
    return Effect.gen(function* () {
      const routines = yield* TandemRoutines.TandemRoutines;
      yield* routines.save({ action: "create", name: "safari", steps }, caller);
      const input = { name: "safari", idempotencyKey: "run-1" };
      const first = yield* routines.run(input, caller);
      expect(first).toEqual({ routineName: "safari", revision: 1, stepsRun: 2 });
      expect(yield* routines.run(input, caller)).toEqual(first);
      expect(acted).toEqual([steps]);

      next.results = [
        { line: 'open "Safari"', status: "done" },
        { line: "wait 1", status: "failed", detail: "No such app." },
      ];
      const failed = yield* routines.run({ name: "safari" }, caller).pipe(Effect.flip);
      expect(failed.message).toContain("No such app. 1 steps ran");
      const missing = yield* routines.run({ name: "nope" }, caller).pipe(Effect.flip);
      expect(missing.message).toContain("tandem_list_routines");
    }).pipe(Effect.provide(layer));
  });

  it.effect("captures to files and drops the oldest past the cap", () => {
    const { commands, layer } = setup();
    return Effect.gen(function* () {
      const routines = yield* TandemRoutines.TandemRoutines;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const dir = path.join(stateDir, "tandem-captures");
      yield* fs.makeDirectory(dir, { recursive: true });
      for (let index = 0; index < TandemRoutines.CAPTURE_MAX_FILES; index++) {
        yield* fs.writeFileString(
          path.join(dir, `1969-${String(index).padStart(3, "0")}.jpg`),
          "x",
        );
      }
      const input = { label: "Datto Error!", idempotencyKey: "shot" };
      const shot = yield* routines.capture(input, caller);
      expect(shot).toMatchObject({ mimeType: "image/jpeg", sizeBytes: 4, width: 1568 });
      expect(shot.filePath.endsWith("-datto-error.jpg")).toBe(true);
      expect(yield* fs.readFileString(shot.filePath)).toBe("jpeg");
      expect(yield* routines.capture(input, caller)).toEqual(shot);
      const left = yield* fs.readDirectory(dir);
      expect(left).toHaveLength(TandemRoutines.CAPTURE_MAX_FILES);
      expect(left).not.toContain("1969-000.jpg");

      const clip = yield* routines.capture({ mode: "clip", seconds: 3 }, caller);
      expect(clip).toMatchObject({ mimeType: "video/quicktime", durationSeconds: 3 });
      expect(commands).toEqual([
        ["/usr/sbin/screencapture", "-x", "-v", "-V", "3", "-D", "2", clip.filePath],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses every call while the setting is off", () => {
    const { acted, layer } = setup({ enabled: false });
    return Effect.gen(function* () {
      const routines = yield* TandemRoutines.TandemRoutines;
      const refused = yield* Effect.all([
        routines.list({}).pipe(Effect.flip),
        routines.save({ action: "create", name: "x", steps }, caller).pipe(Effect.flip),
        routines.run({ name: "x" }, caller).pipe(Effect.flip),
        routines.capture({}, caller).pipe(Effect.flip),
      ]);
      expect(refused.map((error) => error.message)).toEqual(
        Array(4).fill(expect.stringContaining("Settings → Tandem")),
      );
      expect(acted).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it("describes every input and output field in the schemas agents get", () => {
    const missing: Array<string> = [];
    const walk = (schema: any, at: string) => {
      if (schema === null || typeof schema !== "object") return;
      for (const [name, property] of Object.entries<any>(schema.properties ?? {})) {
        const described =
          property.description ?? property.anyOf?.find((branch: any) => branch.description);
        if (!described) missing.push(`${at}.${name}`);
        walk(property, `${at}.${name}`);
      }
      for (const branch of [schema.items, ...(schema.anyOf ?? []), ...(schema.allOf ?? [])]) {
        walk(branch, at);
      }
      for (const definition of Object.values(schema.$defs ?? {})) walk(definition, at);
    };
    for (const tool of Object.values(TandemRoutinesToolkit.tools)) {
      walk(Tool.getJsonSchema(tool), `${tool.name}(in)`);
      const output = Tool.getJsonSchemaFromSchema(tool.successSchema) as any;
      expect(output.type ?? output.$ref).toBeDefined();
      walk(output, `${tool.name}(out)`);
      expect(tool.description!.length).toBeLessThan(1500);
    }
    expect(missing).toEqual([]);
  });
});
