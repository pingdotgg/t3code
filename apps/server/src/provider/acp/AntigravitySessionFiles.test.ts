import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import { linkAntigravitySharedStore } from "../antigravityAuthSupport.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import {
  antigravitySessionBelongsToOtherWorkspace,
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
}) {
  return proto(
    ...input.workspaceUris.map((uri) => protoField(1, proto(protoField(1, uri)))),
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

  it.effect.skipIf(!symlinksSupported)(
    "reads managed session files across linked shared-store accounts while rejecting untrusted symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-managed-shared-" });
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-checkout-" });
        const other = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-other-" });
        const sharedStoreDirectory = path.join(root, "providers", "antigravity-shared");
        const profileA = path.join(root, "providers", "antigravity", "account-a");
        const profileB = path.join(root, "providers", "antigravity", "account-b");
        yield* linkAntigravitySharedStore({ profileDirectory: profileA, sharedStoreDirectory });
        yield* linkAntigravitySharedStore({ profileDirectory: profileB, sharedStoreDirectory });

        const dbPath = path.join(sharedStoreDirectory, "conversations", `${SESSION_ID}.db`);
        writeNativeSessionDb(
          dbPath,
          encodeTrajectoryMetadata({
            sessionId: SESSION_ID,
            workspaceUris: [NodeURL.pathToFileURL(checkout).href],
          }),
        );

        // Account B resolves Account A's conversation through the managed shared-store link.
        const profileBRoot = yield* Effect.promise(() => antigravityProfileRoot(profileB));
        expect(profileBRoot).toBeDefined();
        const resolved = yield* Effect.promise(() =>
          antigravityManagedPath(
            profileBRoot!,
            ["antigravity-acp", "conversations", `${SESSION_ID}.db`],
            "file",
          ),
        );
        expect(resolved?.path).toBe(yield* fs.realPath(dbPath));
        expect(
          yield* antigravitySessionBelongsToOtherWorkspace({
            profileDirectory: profileB,
            sessionId: SESSION_ID,
            cwd: checkout,
          }),
        ).toBe(false);
        expect(
          yield* antigravitySessionBelongsToOtherWorkspace({
            profileDirectory: profileB,
            sessionId: SESSION_ID,
            cwd: other,
          }),
        ).toBe(true);

        // A symlink inside the shared store is still rejected.
        const outsideFile = path.join(root, "outside.db");
        yield* fs.writeFileString(outsideFile, "untrusted");
        const linkedDb = path.join(sharedStoreDirectory, "conversations", "linked.db");
        yield* fs.symlink(outsideFile, linkedDb);
        expect(
          yield* Effect.promise(() =>
            antigravityManagedPath(
              profileBRoot!,
              ["antigravity-acp", "conversations", "linked.db"],
              "file",
            ),
          ),
        ).toBeUndefined();

        // A profile linking `conversations` to an arbitrary foreign directory is rejected.
        const rogueProfile = path.join(root, "providers", "antigravity", "rogue");
        const foreignDir = path.join(root, "foreign-conversations");
        yield* fs.makeDirectory(path.join(rogueProfile, "antigravity-acp"), { recursive: true });
        yield* fs.makeDirectory(foreignDir, { recursive: true });
        yield* fs.writeFileString(path.join(foreignDir, "foreign.db"), "evil");
        yield* fs.symlink(foreignDir, path.join(rogueProfile, "antigravity-acp", "conversations"));
        const rogueRoot = yield* Effect.promise(() => antigravityProfileRoot(rogueProfile));
        expect(
          yield* Effect.promise(() =>
            antigravityManagedPath(
              rogueRoot!,
              ["antigravity-acp", "conversations", "foreign.db"],
              "file",
            ),
          ),
        ).toBeUndefined();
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
