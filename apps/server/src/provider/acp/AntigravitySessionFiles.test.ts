// @effect-diagnostics nodeBuiltinImport:off -- fixtures write a native session database.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "./AntigravitySessionFiles.ts";

import { autoApproved, CHILD, makeProfile, ROOT } from "./AntigravityChildWork.testkit.ts";
import { readAntigravityChildWork } from "./AntigravityChildWork.ts";
import {
  clearAntigravitySessionAuthFiles,
  migrateLegacyAntigravitySession,
  prepareAntigravitySessionAppDataDir,
} from "./AntigravitySessionSlots.ts";
import { readAntigravitySessionSlotId } from "./AntigravityProfilePaths.ts";

vi.mock("node:fs/promises", { spy: true });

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

it.layer(NodeServices.layer)("Antigravity session slots", (it) => {
  const prepareProfile = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const geminiHome = yield* fs.makeTempDirectoryScoped();
    const acpDirectory = path.join(geminiHome, "antigravity-acp");
    yield* fs.makeDirectory(acpDirectory);
    return {
      fs,
      path,
      geminiHome,
      acpDirectory,
      prepare: (
        platform: NodeJS.Platform,
        kind: "session" | "disposable",
        clearSummaryState = false,
      ) =>
        prepareAntigravitySessionAppDataDir({
          profile: {
            platform,
            geminiHome,
            acpDirectory,
            browserCommand: "unused",
            tokenPath: path.join(acpDirectory, "acp_token.json"),
          },
          kind,
          slotId: SESSION_ID,
          clearSummaryState,
        }),
    };
  });

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "shares POSIX profile links and clears stale summaries on resume",
    () =>
      Effect.gen(function* () {
        const { fs, path, acpDirectory, geminiHome, prepare } = yield* prepareProfile;
        const token = path.join(acpDirectory, "acp_token.json");
        const mcp = path.join(geminiHome, "cli-tokens.json");
        const plugins = path.join(geminiHome, "plugins");
        yield* fs.writeFileString(token, "before");
        yield* fs.symlink(mcp, path.join(acpDirectory, "mcp_oauth_tokens.json"));
        yield* fs.makeDirectory(plugins);
        yield* fs.symlink(plugins, path.join(acpDirectory, "plugin_data"));
        const { directory } = yield* prepare("linux", "session");
        yield* fs.writeFileString(path.join(directory, "acp_token.json"), "refreshed");
        yield* fs.writeFileString(path.join(directory, "mcp_oauth_tokens.json"), "{}");
        expect(yield* fs.readFileString(token)).toBe("refreshed");
        expect(yield* fs.readFileString(mcp)).toBe("{}");
        expect(yield* fs.realPath(path.join(directory, "plugin_data"))).toBe(
          yield* fs.realPath(plugins),
        );

        const installId = path.join(directory, "installation_id");
        yield* fs.writeFileString(installId, "local-id");
        yield* fs.makeDirectory(path.join(directory, "cache"));
        const summaries = [
          "jetbox_summaries_proto.pb",
          "conversation_summaries.db",
          "conversation_summaries.db-wal",
          "conversation_summaries.db-shm",
          "conversation_summaries.db-journal",
          "cache/conversation_metadata.json",
        ];
        for (const name of summaries)
          yield* fs.writeFileString(path.join(directory, name), "stale");
        yield* prepare("linux", "session", true);
        for (const name of summaries)
          expect(yield* fs.exists(path.join(directory, name))).toBe(false);
        expect(yield* fs.readFileString(installId)).toBe("local-id");
      }),
  );

  it.effect("shares Windows token updates and revokes surviving hard links on logout", () =>
    Effect.gen(function* () {
      const { fs, path, acpDirectory, geminiHome, prepare } = yield* prepareProfile;
      const tokenName = "antigravity-oauth-token";
      const token = path.join(acpDirectory, tokenName);
      yield* fs.writeFileString(token, "original");
      const session = yield* prepare("win32", "session");
      const disposable = yield* prepare("win32", "disposable");
      const mcp = "mcp_oauth_tokens.json";
      yield* fs.writeFileString(path.join(session.directory, mcp), '{"server":"fresh"}');
      expect(yield* fs.readFileString(path.join(acpDirectory, mcp))).toBe('{"server":"fresh"}');
      const retired = path.join(geminiHome, "disposable.old-previous", "runtime", SESSION_ID);
      yield* fs.makeDirectory(path.dirname(retired), { recursive: true });
      yield* fs.rename(disposable.directory, retired);
      yield* prepare("win32", "disposable");
      yield* fs.writeFileString(token, "refreshed");
      yield* fs.remove(token);
      const slots = [session.directory, disposable.directory, retired];
      for (const dir of slots)
        expect(yield* fs.readFileString(path.join(dir, tokenName))).toBe("refreshed");
      yield* clearAntigravitySessionAuthFiles(geminiHome);
      for (const dir of slots) expect(yield* fs.exists(path.join(dir, tokenName))).toBe(false);
      expect(yield* fs.exists(path.join(session.directory, mcp))).toBe(true);
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "shares a Windows cross-volume token through a symlink",
    () =>
      Effect.gen(function* () {
        const { fs, path, acpDirectory, prepare } = yield* prepareProfile;
        const token = path.join(acpDirectory, "acp_token.json");
        yield* fs.writeFileString(token, "original");
        vi.mocked(NodeFSP.link).mockRejectedValueOnce(
          Object.assign(new Error("cross-device link"), { code: "EXDEV" }),
        );
        const slot = yield* prepare("win32", "disposable");
        yield* fs.writeFileString(path.join(slot.directory, "acp_token.json"), "refreshed");
        expect(yield* fs.readFileString(token)).toBe("refreshed");
      }),
  );

  it.effect("migrates a legacy WAL and both kinds of child history once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { profile, logUri } = yield* makeProfile({ steps: () => [] });
      const legacy = path.join(profile, "antigravity-acp");
      const dbPath = path.join(legacy, "conversations", ROOT + ".db");
      const scratch = path.join(yield* fs.makeTempDirectoryScoped(), "writer.db");
      yield* fs.copyFile(dbPath, scratch);
      const walTime = Date.parse("2025-05-02T12:00:00Z");
      yield* Effect.promise(async () => {
        const db = new NodeSqlite.DatabaseSync(scratch);
        try {
          db.exec("PRAGMA journal_mode=WAL");
          for (const row of autoApproved(logUri)) {
            db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
              ...row,
            );
          }
          // Copy the committed WAL before closing the writer checkpoints it.
          await NodeFSP.copyFile(scratch, dbPath);
          await NodeFSP.copyFile(scratch + "-wal", dbPath + "-wal");
        } finally {
          db.close();
        }
        await NodeFSP.utimes(dbPath, 1, 1);
        await NodeFSP.utimes(dbPath + "-wal", walTime / 1_000, walTime / 1_000);
      });
      const manifests = path.join(legacy, "brain", ROOT, ".system_generated", "subagents");
      const swarmDir = path.join(legacy, "brain", ROOT, ".system_generated", "swarm");
      const detached = path.join("brain", "detached-child", "history");
      const swarmWorker = path.join("brain", "swarm-worker", "history");
      yield* fs.makeDirectory(manifests, { recursive: true });
      yield* fs.writeFileString(path.join(manifests, "detached-child.json"), "{}");
      yield* fs.makeDirectory(swarmDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(swarmDir, "members.json"),
        JSON.stringify({ members: { worker: { conversation_id: "swarm-worker" } } }),
      );
      yield* fs.makeDirectory(path.dirname(path.join(legacy, detached)), { recursive: true });
      yield* fs.writeFileString(path.join(legacy, detached), "detached transcript");
      yield* fs.makeDirectory(path.dirname(path.join(legacy, swarmWorker)), { recursive: true });
      yield* fs.writeFileString(path.join(legacy, swarmWorker), "swarm transcript");
      const migrate = migrateLegacyAntigravitySession({
        profileDirectory: profile,
        sessionId: ROOT,
        slotId: SESSION_ID,
      });
      // Block publication after the copy. The original and WAL must survive a failed migration.
      const indexEntry = path.join(profile, "session-slots", ROOT);
      yield* fs.makeDirectory(indexEntry, { recursive: true });
      yield* Effect.flip(migrate);
      expect(yield* fs.exists(dbPath + "-wal")).toBe(true);
      expect(yield* fs.exists(path.join(profile, "sessions", SESSION_ID))).toBe(false);
      yield* fs.remove(indexEntry, { recursive: true });
      expect(yield* migrate).toBe(true);
      expect(yield* migrate).toBe(false);
      const root = yield* fs.realPath(profile);
      expect(yield* Effect.promise(() => readAntigravitySessionSlotId(root, ROOT))).toBe(
        SESSION_ID,
      );
      const slot = path.join(profile, "sessions", SESSION_ID);
      const migrated = yield* Effect.promise(() =>
        NodeFSP.stat(path.join(slot, "conversations", ROOT + ".db")),
      );
      expect(migrated.mtimeMs).toBe(walTime);
      expect(yield* fs.readFileString(path.join(slot, detached))).toBe("detached transcript");
      expect(yield* fs.readFileString(path.join(slot, swarmWorker))).toBe("swarm transcript");
      expect(yield* fs.exists(dbPath + "-wal")).toBe(false);
      const [child] = yield* readAntigravityChildWork({
        profileDirectory: profile,
        rootSessionId: ROOT,
        nativeTaskId: ROOT + ":1",
        launch: { title: null, prompt: "Readme check" },
        siblings: [],
      });
      expect(child?.conversationId).toBe(CHILD);
      expect(child?.steps?.at(-1)?.text).toBe("marker 4242 found");
    }),
  );
});
