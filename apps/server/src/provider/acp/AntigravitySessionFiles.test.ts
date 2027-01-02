import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  antigravitySessionBelongsToOtherWorkspace,
  readAntigravitySessionAgent,
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "./AntigravitySessionFiles.ts";

const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  return [...bytes, value];
};
const protoField = (number: number, value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const proto = (...parts: number[][]) => Uint8Array.from(parts.flat());

function encodeTrajectoryMetadata(input: {
  readonly sessionId?: string;
  readonly workspaceUris: ReadonlyArray<string>;
  readonly agentName?: string;
}) {
  return proto(
    ...input.workspaceUris.map((uri) => protoField(1, proto(protoField(1, uri)))),
    ...(input.agentName === undefined
      ? []
      : [protoField(4, proto(protoField(1, input.agentName)))]),
    ...(input.sessionId === undefined ? [] : [protoField(6, input.sessionId)]),
    ...input.workspaceUris.map((uri) => protoField(7, uri)),
  );
}

function writeNativeSessionDb(dbPath: string, blob?: Uint8Array) {
  const database = new NodeSqlite.DatabaseSync(dbPath);
  try {
    database.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
    if (blob !== undefined) {
      database
        .prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)")
        .run("main", blob);
    }
  } finally {
    database.close();
  }
}

const makeNativeSessionFixture = Effect.fn("makeNativeSessionFixture")(function* (input: {
  readonly sessionId?: string;
  readonly workspacePaths: ReadonlyArray<string>;
  readonly metadataSessionId?: string;
  readonly agentName?: string;
  readonly corruptBlob?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-session-files-" });
  const profileDirectory = path.join(root, "profile");
  const acpDirectory = path.join(profileDirectory, "antigravity-acp");
  const conversations = path.join(acpDirectory, "conversations");
  const annotations = path.join(acpDirectory, "annotations");
  const sessionId = input.sessionId ?? SESSION_ID;
  const brain = path.join(acpDirectory, "brain", sessionId);
  const base = path.join(conversations, sessionId);
  const annotationFile = path.join(annotations, `${sessionId}.pbtxt`);

  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.makeDirectory(annotations, { recursive: true });
  yield* fs.makeDirectory(brain, { recursive: true });

  const blob = input.corruptBlob
    ? Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : encodeTrajectoryMetadata({
        sessionId: input.metadataSessionId ?? sessionId,
        workspaceUris: input.workspacePaths.map((entry) => NodeURL.pathToFileURL(entry).href),
        ...(input.agentName === undefined ? {} : { agentName: input.agentName }),
      });
  writeNativeSessionDb(`${base}.db`, blob);
  yield* fs.writeFileString(`${base}.db-wal`, "wal");
  yield* fs.writeFileString(`${base}.db-shm`, "shm");
  yield* fs.writeFileString(path.join(brain, "output.txt"), "artifact");
  yield* fs.writeFileString(annotationFile, "annotation");

  return { root, profileDirectory, base, brain, annotationFile, sessionId };
});

it.layer(NodeServices.layer)("removeAntigravitySessionFiles", (it) => {
  it.effect(
    "removes Antigravity 1.5+ session files without a .meta sidecar when the DB matches cwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" });
        const realCwd = yield* fs.realPath(cwd);
        const fixture = yield* makeNativeSessionFixture({
          workspacePaths: [realCwd, cwd],
        });

        yield* removeAntigravitySessionFiles({
          profileDirectory: fixture.profileDirectory,
          sessionId: fixture.sessionId,
          cwd,
        });

        expect(yield* fs.exists(`${fixture.base}.db`)).toBe(false);
        expect(yield* fs.exists(`${fixture.base}.db-wal`)).toBe(false);
        expect(yield* fs.exists(`${fixture.base}.db-shm`)).toBe(false);
        expect(yield* fs.exists(fixture.brain)).toBe(false);
        expect(yield* fs.exists(fixture.annotationFile)).toBe(false);
        expect(yield* fs.exists(path.dirname(fixture.base))).toBe(true);
      }),
  );

  it.effect("keeps a 1.5+ session DB whose metadata belongs to a different workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-project-" });
      const helperCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-helper-" });
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [projectCwd],
      });

      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: fixture.sessionId,
        cwd: helperCwd,
      });

      expect(yield* fs.exists(`${fixture.base}.db`)).toBe(true);
      expect(yield* fs.exists(fixture.brain)).toBe(true);
      expect(yield* fs.exists(fixture.annotationFile)).toBe(true);
    }),
  );

  it.effect("keeps a 1.5+ session DB that also includes an additional workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const helperCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-helper-" });
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-attachments-" });
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [helperCwd, attachmentsDir],
      });

      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: fixture.sessionId,
        cwd: helperCwd,
      });

      expect(yield* fs.exists(`${fixture.base}.db`)).toBe(true);
      expect(yield* fs.exists(fixture.brain)).toBe(true);
      expect(yield* fs.exists(fixture.annotationFile)).toBe(true);
    }),
  );
});

it.layer(NodeServices.layer)("antigravitySessionBelongsToOtherWorkspace", (it) => {
  it.effect("is true only when cwd is none of the session's recorded workspaces", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-checkout-" });
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-worktree-" });
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-attachments-" });
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [checkout, attachmentsDir],
      });
      const belongsElsewhere = (cwd: string) =>
        antigravitySessionBelongsToOtherWorkspace({
          profileDirectory: fixture.profileDirectory,
          sessionId: fixture.sessionId,
          cwd,
        });

      expect(yield* belongsElsewhere(checkout)).toBe(false);
      expect(yield* belongsElsewhere(worktree)).toBe(true);
    }),
  );
});

it.layer(NodeServices.layer)("readAntigravitySessionAgent", (it) => {
  it.effect("decodes custom agent names, default sessions, corrupt DBs, and missing sessions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-agent-" });

      const captainFixture = yield* makeNativeSessionFixture({
        workspacePaths: [cwd],
        agentName: "t3-code-captain",
      });
      expect(
        yield* readAntigravitySessionAgent({
          profileDirectory: captainFixture.profileDirectory,
          sessionId: captainFixture.sessionId,
        }),
      ).toEqual({ status: "found", agentName: "t3-code-captain" });

      const defaultFixture = yield* makeNativeSessionFixture({
        workspacePaths: [cwd],
      });
      expect(
        yield* readAntigravitySessionAgent({
          profileDirectory: defaultFixture.profileDirectory,
          sessionId: defaultFixture.sessionId,
        }),
      ).toEqual({ status: "found", agentName: null });

      const corruptFixture = yield* makeNativeSessionFixture({
        workspacePaths: [cwd],
        corruptBlob: true,
      });
      expect(
        yield* readAntigravitySessionAgent({
          profileDirectory: corruptFixture.profileDirectory,
          sessionId: corruptFixture.sessionId,
        }),
      ).toEqual({ status: "unreadable" });

      expect(
        yield* readAntigravitySessionAgent({
          profileDirectory: defaultFixture.profileDirectory,
          sessionId: "11111111-1111-4111-8111-111111111111",
        }),
      ).toEqual({ status: "missing" });

      const legacyId = "22222222-2222-4222-8222-222222222222";
      yield* fs.writeFileString(
        path.join(
          defaultFixture.profileDirectory,
          "antigravity-acp",
          "conversations",
          `${legacyId}.meta`,
        ),
        JSON.stringify({ cwd }),
      );
      expect(
        yield* readAntigravitySessionAgent({
          profileDirectory: defaultFixture.profileDirectory,
          sessionId: legacyId,
        }),
      ).toEqual({ status: "found", agentName: null });
    }),
  );

  it.effect("retries transient SQLite locks and returns unreadable when a lock persists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-agent-lock-" });
      const profileDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-agy-agent-lock-profile-",
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const dbPath = path.join(conversations, `${SESSION_ID}.db`);
      writeNativeSessionDb(
        dbPath,
        encodeTrajectoryMetadata({
          sessionId: SESSION_ID,
          workspaceUris: [NodeURL.pathToFileURL(cwd).href],
          agentName: "t3-code-captain",
        }),
      );

      const acquireExclusiveLock = (pathToDb: string) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const writer = new NodeSqlite.DatabaseSync(pathToDb);
            writer.exec("BEGIN EXCLUSIVE");
            let released = false;
            return {
              release: () => {
                if (released) return;
                released = true;
                writer.exec("COMMIT");
                writer.close();
              },
              rollback: () => {
                if (released) return;
                released = true;
                writer.exec("ROLLBACK");
                writer.close();
              },
            };
          }),
          (lock) => Effect.sync(lock.rollback),
        );

      const awaitPendingRetrySleep = TestClock.testClockWith((clock) =>
        Effect.promise(() =>
          expect.poll(() => clock.stateUnsafe().sleeps.length).toBeGreaterThan(0),
        ),
      );

      // Transient lock: first attempt hits SQLITE_BUSY and schedules a retry sleep; releasing
      // the lock before advancing TestClock confirms the retry recovers the recorded agent.
      const transientResult = yield* Effect.scoped(
        Effect.gen(function* () {
          const lock = yield* acquireExclusiveLock(dbPath);
          const fiber = yield* Effect.forkChild(
            readAntigravitySessionAgent({
              profileDirectory,
              sessionId: SESSION_ID,
            }),
          );
          yield* awaitPendingRetrySleep;
          lock.release();
          yield* TestClock.adjust("50 millis");
          return yield* Fiber.join(fiber);
        }),
      );
      expect(transientResult).toEqual({ status: "found", agentName: "t3-code-captain" });

      // Persistent lock: bounded retries exhaust and return unreadable rather than hanging.
      const persistentResult = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* acquireExclusiveLock(dbPath);
          const fiber = yield* Effect.forkChild(
            readAntigravitySessionAgent({
              profileDirectory,
              sessionId: SESSION_ID,
            }),
          );
          for (let retry = 0; retry < 4; retry += 1) {
            yield* awaitPendingRetrySleep;
            yield* TestClock.adjust("50 millis");
          }
          return yield* Fiber.join(fiber);
        }),
      );
      expect(persistentResult).toEqual({ status: "unreadable" });
    }),
  );
});

it.layer(NodeServices.layer)("retireAntigravityRuntimeTempDirs", (it) => {
  it.effect("moves leftovers aside at once and deletes them, plus older retirees, later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped();
      const runtimeTemp = path.join(parent, "abc123");
      const orphan = path.join(runtimeTemp, "run-orphan", "_MEI123");
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
      yield* fs.makeDirectory(path.join(parent, "abc123.old-unfinished", "runtime"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(parent, "other-instance"));

      const removeRetired = yield* retireAntigravityRuntimeTempDirs(runtimeTemp);
      expect(yield* fs.exists(runtimeTemp)).toBe(false);
      const retired = (yield* fs.readDirectory(parent)).filter((entry) =>
        entry.startsWith("abc123.old-"),
      );
      expect(retired).toHaveLength(2);

      yield* removeRetired;
      expect((yield* fs.readDirectory(parent)).toSorted()).toEqual(["other-instance"]);
    }),
  );
});
