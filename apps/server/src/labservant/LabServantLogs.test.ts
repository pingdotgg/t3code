import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type LabServantError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { layerRuntime, makeCheckouts } from "./LabServant.testkit.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantLogs from "./LabServantLogs.ts";

const LOG = "storage/logs/laravel.log";

/** Logs over a temp source checkout, with LabServant's folders configured. */
const withLogs = <A, E>(
  body: (input: {
    readonly logs: LabServantLogs.LabServantLogs["Service"];
    readonly sourcePath: string;
    readonly write: (
      file: string,
      text: string,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly append: (
      file: string,
      text: string,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const checkouts = yield* makeCheckouts();
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.join(checkouts.sourcePath, "storage/logs"), {
      recursive: true,
    });
    const write = (file: string, text: string) =>
      fileSystem.writeFileString(path.join(checkouts.sourcePath, file), text);
    const append = (file: string, text: string) =>
      fileSystem.writeFileString(path.join(checkouts.sourcePath, file), text, { flag: "a" });
    return yield* Effect.gen(function* () {
      yield* (yield* LabServantCore.LabServantCore).activate({
        enabled: true,
        sourcePath: checkouts.sourcePath,
        root: checkouts.root,
        prefs: DEFAULT_SERVER_SETTINGS.labservant,
      });
      const logs = yield* LabServantLogs.LabServantLogs;
      return yield* body({ logs, sourcePath: checkouts.sourcePath, write, append });
    }).pipe(
      Effect.provide(
        LabServantLogs.layer.pipe(
          Layer.provideMerge(
            layerRuntime({ home: checkouts.home, exec: LabServantExec.makeFake().layer }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const refusalReason = <A>(effect: Effect.Effect<A, LabServantError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (error._tag === "LabServantRefusal" ? error.reason : error._tag)),
  );

const entry = (second: number, level = "INFO", message = `entry ${second}`) =>
  `[2026-10-08 11:00:${String(second).padStart(2, "0")}] local.${level}: ${message}\n`;

describe("log parsing", () => {
  it("parses Laravel and legacy entries with their stack traces", () => {
    const entries = LabServantLogs.parseLog(
      [
        `[2026-10-08 11:00:00] local.ERROR: Something broke {"exception":"[object] (Exception(code: 0): Something broke at /app/x.php:1)"}`,
        "[stacktrace]",
        "#0 /app/y.php(2): x()",
        "[2026-10-08 11:00:01] local.INFO: Done",
        "ERROR - 2026-10-08 11:00:02 --> Legacy failure",
      ].join("\n"),
    );
    expect(entries.map((e) => [e.level, e.message])).toEqual([
      ["ERROR", "Something broke"],
      ["INFO", "Done"],
      ["ERROR", "Legacy failure"],
    ]);
    expect(entries[0]!.details).toContain("#0 /app/y.php(2)");
    expect(entries[0]!.details.startsWith(`{"exception"`)).toBe(true);
  });

  it("counts offsets in bytes, also after multi-byte characters", () => {
    const text = `${entry(0, "INFO", "café ☕")}${entry(1)}`;
    const [, second] = LabServantLogs.parseLog(text, 10);
    expect(second!.offset).toBe(10 + Buffer.byteLength(entry(0, "INFO", "café ☕")));
  });
});

describe("LabServantLogs", () => {
  it.effect("only reads files in the log folders, never through symlinks", () =>
    withLogs(({ logs, sourcePath, write }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* write(LOG, entry(0));
        yield* fileSystem.symlink(
          path.join(sourcePath, ".env"),
          path.join(sourcePath, "storage/logs/env.log"),
        );

        const read = yield* logs.read("source", { file: LOG });
        expect(read.entries.map((e) => e.message)).toEqual(["entry 0"]);
        expect((yield* logs.list("source")).map((file) => file.path)).toEqual([LOG]);

        expect(yield* refusalReason(logs.read("source", { file: "../.env" }))).toBe(
          "invalid-input",
        );
        expect(yield* refusalReason(logs.read("source", { file: "storage/logs/../../.env" }))).toBe(
          "invalid-input",
        );
        expect(yield* refusalReason(logs.read("source", { file: "storage/logs/env.log" }))).toBe(
          "redirected-path",
        );
        expect(yield* refusalReason(logs.clear("source", "storage/logs/env.log"))).toBe(
          "redirected-path",
        );
        expect(yield* fileSystem.readFileString(path.join(sourcePath, ".env"))).toContain(
          "DB_HOST",
        );
      }),
    ),
  );

  it.effect("clears a log in place", () =>
    withLogs(({ logs, write }) =>
      Effect.gen(function* () {
        yield* write(LOG, entry(0) + entry(1));
        yield* logs.clear("source", LOG);
        const read = yield* logs.read("source", { file: LOG });
        expect(read.size).toBe(0);
        expect(read.entries).toEqual([]);
      }),
    ),
  );

  it.effect("pages back through at most 200 entries at a time, errors only on request", () =>
    withLogs(({ logs, write }) =>
      Effect.gen(function* () {
        const lines = Array.from({ length: 250 }, (_, index) =>
          entry(index % 60, index % 10 === 0 ? "ERROR" : "INFO", `entry ${index}`),
        );
        yield* write(LOG, lines.join(""));

        const newest = yield* logs.read("source", { file: LOG });
        expect(newest.entries).toHaveLength(200);
        expect(newest.entries[0]!.message).toBe("entry 249");
        expect(newest.truncated).toBe(true);
        const older = yield* logs.read("source", { file: LOG, before: newest.from });
        expect(older.entries.map((e) => e.message).at(-1)).toBe("entry 0");
        expect(older.entries).toHaveLength(50);
        expect(older.truncated).toBe(false);

        const errors = yield* logs.read("source", { file: LOG, errorsOnly: true });
        expect(errors.entries).toHaveLength(25);
        expect(errors.entries.every((e) => e.level === "ERROR")).toBe(true);
      }),
    ),
  );

  it.effect("follows appended entries from the cursor, waiting for unfinished lines", () =>
    withLogs(({ logs, append, write }) =>
      Effect.gen(function* () {
        yield* write(LOG, entry(0) + entry(1));
        const first = yield* logs.read("source", { file: LOG });
        expect(first.cursor).toMatchObject({ file: LOG, offset: first.size, size: first.size });
        expect(first.cursor.identity).toEqual(expect.any(String));

        yield* append(LOG, entry(2, "ERROR"));
        const next = yield* logs.read("source", { file: LOG, after: first.cursor });
        expect(next.rotated).toBe(false);
        expect(next.from).toBe(first.size);
        expect(next.entries.map((e) => e.message)).toEqual(["entry 2"]);

        // Laravel is still writing this line.
        yield* append(LOG, "[2026-10-08 11:00:03] local.INFO: half");
        const partial = yield* logs.read("source", { file: LOG, after: next.cursor });
        expect(partial.entries).toEqual([]);
        expect(partial.cursor.offset).toBe(next.cursor.offset);

        yield* append(LOG, " written\n");
        const done = yield* logs.read("source", { file: LOG, after: partial.cursor });
        expect(done.entries.map((e) => e.message)).toEqual(["half written"]);
        expect(done.cursor.offset).toBe(done.size);
      }),
    ),
  );

  it.effect("restarts from the tail when the log is truncated", () =>
    withLogs(({ logs, write }) =>
      Effect.gen(function* () {
        yield* write(LOG, entry(0) + entry(1) + entry(2));
        const first = yield* logs.read("source", { file: LOG });

        yield* write(LOG, entry(9));
        const next = yield* logs.read("source", { file: LOG, after: first.cursor });
        expect(next.rotated).toBe(true);
        expect(next.entries.map((e) => e.message)).toEqual(["entry 9"]);
        expect(next.cursor.size).toBe(next.size);
      }),
    ),
  );

  it.effect("restarts from the tail when the log is replaced by a larger file", () =>
    withLogs(({ logs, sourcePath, write }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* write(LOG, entry(0));
        const first = yield* logs.read("source", { file: LOG });

        // Log rotation: a new file takes the name; it is longer than the old one and
        // has a line break exactly where the old cursor points.
        const replacement = path.join(sourcePath, "storage/logs/next.tmp");
        yield* fileSystem.writeFileString(replacement, entry(5) + entry(6));
        yield* fileSystem.rename(replacement, path.join(sourcePath, LOG));
        const next = yield* logs.read("source", { file: LOG, after: first.cursor });
        expect(next.rotated).toBe(true);
        expect(next.entries.map((e) => e.message)).toEqual(["entry 6", "entry 5"]);
      }),
    ),
  );

  it.effect("counts errors logged in the last hour", () =>
    withLogs(({ logs, sourcePath, write }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-08T12:00:00"));
        yield* write(
          LOG,
          [
            "[2026-10-08 10:30:00] local.ERROR: Too old\n",
            '[2026-10-08 11:30:00] local.ERROR: Recent failure {"exception":"x"}\n',
            "[2026-10-08 11:45:00] local.INFO: Fine\n",
          ].join(""),
        );
        const errors = yield* logs.recentErrors(sourcePath);
        assert.deepStrictEqual(errors, {
          count: 1,
          last: "2026-10-08 11:30:00",
          message: "Recent failure",
        });
      }),
    ),
  );
});
