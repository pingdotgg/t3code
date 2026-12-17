// oxlint-disable effecttsgo/node-builtin-import -- fixtures inspect links and timestamps.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  antigravitySessionBelongsToOtherWorkspace,
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "./AntigravitySessionFiles.ts";
import {
  ANTIGRAVITY_RUNTIME_SLOTS_DIR,
  clearAntigravityRuntimeSlotAuthFiles,
  createAntigravitySlotPathNormalizer,
  prepareAntigravityRuntimeSlot,
  removeAntigravityRuntimeSlot,
  resolveCanonicalAntigravitySlotPath,
  resolveCanonicalAntigravitySlotPathUnderProvidersRoot,
  retireAntigravityRuntimeSlots,
} from "./AntigravitySessionSlots.ts";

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

it.layer(NodeServices.layer)("Antigravity runtime slots", (it) => {
  it.effect.skipIf(!symlinksSupported)(
    "shares conversations, brain, and auth while keeping summary stores private and cleanup link-safe",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-slot-" });
        const canonical = path.join(profileDirectory, "antigravity-acp");
        yield* fs.makeDirectory(path.join(canonical, "conversations"), { recursive: true });
        yield* fs.makeDirectory(path.join(canonical, "brain", SESSION_ID), { recursive: true });
        yield* fs.makeDirectory(path.join(canonical, "tmp"), { recursive: true });
        yield* fs.writeFileString(path.join(canonical, "conversations", `${SESSION_ID}.db`), "db");
        yield* fs.writeFileString(
          path.join(canonical, "brain", SESSION_ID, "transcript.jsonl"),
          "line\n",
        );
        yield* fs.writeFileString(path.join(canonical, "antigravity-oauth-token"), "token-v1");
        yield* fs.writeFileString(path.join(canonical, "settings.json"), '{"auth":{}}\n');
        yield* fs.writeFileString(path.join(canonical, "conversation_summaries.db"), "summary");
        yield* fs.writeFileString(path.join(canonical, "conversation_summaries.db-wal"), "wal");
        yield* fs.writeFileString(path.join(canonical, "jetbox_summaries_proto.pb"), "proto");

        const slot = yield* prepareAntigravityRuntimeSlot({
          profileDirectory,
          slotId: "slot-a",
          platform: "darwin",
        });
        expect(slot.appDataDir).toBe(path.join(ANTIGRAVITY_RUNTIME_SLOTS_DIR, "slot-a"));

        // Private summary-store files and tmp stay out of the slot.
        expect(yield* fs.exists(path.join(slot.slotDir, "conversation_summaries.db"))).toBe(false);
        expect(yield* fs.exists(path.join(slot.slotDir, "conversation_summaries.db-wal"))).toBe(
          false,
        );
        expect(yield* fs.exists(path.join(slot.slotDir, "jetbox_summaries_proto.pb"))).toBe(false);
        expect(yield* fs.exists(path.join(slot.slotDir, "tmp"))).toBe(false);

        // Writes through linked dirs and auth files land in canonical antigravity-acp/.
        yield* fs.writeFileString(path.join(slot.slotDir, "conversations", "new.db"), "fresh");
        yield* fs.writeFileString(path.join(slot.slotDir, "antigravity-oauth-token"), "token-v2");
        yield* fs.writeFileString(path.join(slot.slotDir, "conversation_summaries.db"), "private");
        expect(yield* fs.readFileString(path.join(canonical, "conversations", "new.db"))).toBe(
          "fresh",
        );
        expect(yield* fs.readFileString(path.join(canonical, "antigravity-oauth-token"))).toBe(
          "token-v2",
        );
        expect(yield* fs.readFileString(path.join(canonical, "conversation_summaries.db"))).toBe(
          "summary",
        );

        // Atomic-rename OAuth refresh and newly created root state promote back on slot exit.
        yield* fs.writeFileString(path.join(slot.slotDir, "installation_id"), "inst-1");
        yield* Effect.promise(async () => {
          await NodeFSP.utimes(
            path.join(canonical, "antigravity-oauth-token"),
            1_767_225_600,
            1_767_225_600,
          );
          const refreshedTmp = path.join(slot.slotDir, ".oauth.tmp");
          await NodeFSP.writeFile(refreshedTmp, "token-v3-renamed");
          await NodeFSP.utimes(refreshedTmp, 1_767_225_610, 1_767_225_610);
          await NodeFSP.rename(refreshedTmp, path.join(slot.slotDir, "antigravity-oauth-token"));
        });

        // Removing the slot detaches links, promotes newer state, and keeps canonical data intact.
        yield* removeAntigravityRuntimeSlot(slot.slotDir, slot.canonicalDir);
        expect(yield* fs.exists(slot.slotDir)).toBe(false);
        expect(yield* fs.readFileString(path.join(canonical, "installation_id"))).toBe("inst-1");
        expect(yield* fs.readFileString(path.join(canonical, "antigravity-oauth-token"))).toBe(
          "token-v3-renamed",
        );
        expect(
          yield* fs.readFileString(path.join(canonical, "conversations", `${SESSION_ID}.db`)),
        ).toBe("db");
        expect(
          yield* fs.readFileString(path.join(canonical, "brain", SESSION_ID, "transcript.jsonl")),
        ).toBe("line\n");

        // Startup retirement safely sweeps orphaned slots and never resurrects a logged-out token.
        const orphan = yield* prepareAntigravityRuntimeSlot({
          profileDirectory,
          slotId: "slot-orphan",
          platform: "darwin",
        });
        yield* Effect.promise(async () => {
          const orphanToken = path.join(orphan.slotDir, "antigravity-oauth-token");
          await NodeFSP.unlink(orphanToken);
          await NodeFSP.writeFile(orphanToken, "stale-logged-out-token");
        });
        yield* fs.remove(path.join(canonical, "antigravity-oauth-token"));
        const removeRetired = yield* retireAntigravityRuntimeSlots(profileDirectory);
        expect(yield* fs.exists(orphan.slotDir)).toBe(false);
        yield* removeRetired;
        expect(yield* fs.exists(path.join(canonical, "antigravity-oauth-token"))).toBe(false);
        expect(
          yield* fs.readFileString(path.join(canonical, "conversations", `${SESSION_ID}.db`)),
        ).toBe("db");
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
  );

  it.effect(
    "uses junctions, hard links with EXDEV fallback, and revokes slot hard links on logout for win32",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-win-slot-" });
        const canonical = path.join(profileDirectory, "antigravity-acp");
        yield* fs.makeDirectory(path.join(canonical, "mcp"), { recursive: true });
        yield* fs.writeFileString(path.join(canonical, "antigravity-oauth-token"), "oauth-token");
        yield* fs.writeFileString(path.join(canonical, "mcp", "mcp_oauth_tokens.json"), "mcp");
        yield* fs.writeFileString(path.join(canonical, "conversation_summaries.db"), "summary");

        const hostIsWindows = HostProcess.Platform.defaultValue() === "win32";
        const calls: Array<{
          readonly op: "link" | "symlink";
          readonly name: string;
          readonly type?: string | undefined;
        }> = [];
        const slot = yield* prepareAntigravityRuntimeSlot({
          profileDirectory,
          slotId: "slot-win",
          platform: "win32",
          fsOps: {
            link: async (existingPath, newPath) => {
              calls.push({ op: "link", name: path.basename(newPath) });
              await NodeFSP.link(existingPath, newPath);
            },
            symlink: async (target, linkPath, type) => {
              calls.push({ op: "symlink", name: path.basename(linkPath), type: type ?? undefined });
              if (type === "junction" && hostIsWindows) {
                await NodeFSP.symlink(target, linkPath, "junction");
              } else if (symlinksSupported) {
                await NodeFSP.symlink(target, linkPath);
              }
            },
          },
        });
        expect(calls).toContainEqual({ op: "symlink", name: "conversations", type: "junction" });
        expect(calls).toContainEqual({ op: "link", name: "antigravity-oauth-token" });
        expect(calls.some((call) => call.name.startsWith("conversation_summaries"))).toBe(false);

        // EXDEV falls back to a file symlink rather than copying credentials.
        const fallbackCalls: Array<{ readonly op: string; readonly type?: string | undefined }> =
          [];
        yield* prepareAntigravityRuntimeSlot({
          profileDirectory,
          slotId: "slot-exdev",
          platform: "win32",
          fsOps: {
            link: async () => {
              throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
            },
            symlink: async (target, linkPath, type) => {
              fallbackCalls.push({ op: path.basename(linkPath), type: type ?? undefined });
              if (type === "junction" && hostIsWindows) {
                await NodeFSP.symlink(target, linkPath, "junction");
              } else if (symlinksSupported) {
                await NodeFSP.symlink(target, linkPath);
              }
            },
          },
        });
        expect(fallbackCalls).toContainEqual({ op: "antigravity-oauth-token", type: "file" });

        // Logout unlinks hard-linked OAuth tokens across active and retired slots.
        const retiredSlot = path.join(
          profileDirectory,
          `${ANTIGRAVITY_RUNTIME_SLOTS_DIR}.old-prev`,
          "runtime",
          "slot-retired",
        );
        yield* fs.makeDirectory(retiredSlot, { recursive: true });
        yield* Effect.promise(() =>
          NodeFSP.link(
            path.join(canonical, "antigravity-oauth-token"),
            path.join(retiredSlot, "antigravity-oauth-token"),
          ),
        );
        yield* fs.remove(path.join(canonical, "antigravity-oauth-token"));

        yield* clearAntigravityRuntimeSlotAuthFiles(profileDirectory);
        expect(yield* fs.exists(path.join(slot.slotDir, "antigravity-oauth-token"))).toBe(false);
        expect(yield* fs.exists(path.join(retiredSlot, "antigravity-oauth-token"))).toBe(false);
        expect(yield* fs.readFileString(path.join(canonical, "mcp", "mcp_oauth_tokens.json"))).toBe(
          "mcp",
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect(
    "canonicalizes runtime-slot paths across chunks, URIs, and platforms while leaving private entries untouched",
    () =>
      Effect.sync(() => {
        const slotId = "11111111-1111-4111-8111-111111111111";
        const normalizer = createAntigravitySlotPathNormalizer([
          "/Users/Alice Smith/profile",
          "/Users/alice@corp/profile",
          "/Users/用户/profile",
          "C:\\Users\\Alice Smith\\profile",
        ]);

        expect(
          normalizer.rewriteText(
            [
              `![a](/Users/Alice Smith/profile/runtime-slots/${slotId}/brain/conv/shot.png)`,
              `**/Users/Alice Smith/profile/runtime-slots/${slotId}/brain/conv/shot.png**`,
              `file:///Users/Alice%20Smith/profile/runtime-slots/${slotId}/brain/conv/shot.png`,
              `file:///Users/alice@corp/profile/runtime-slots/${slotId}/brain/conv/shot.png`,
              `file:///Users/%E7%94%A8%E6%88%B7/profile/runtime-slots/${slotId}/brain/conv/shot.png`,
              `C:\\Users\\Alice Smith\\profile\\runtime-slots\\${slotId}\\brain\\conv\\shot.png`,
              `file:///C:/Users/Alice Smith/profile/runtime-slots/${slotId}/brain/conv/shot.png`,
              `file:///c:/Users/Alice%20Smith/profile/runtime-slots/${slotId}/brain/conv/shot.png`,
              `/Users/Alice Smith/profile/runtime-slots/${slotId}/conversation_summaries.db`,
              `/Users/Alice Smith/profile/runtime-slots/${slotId}/TMP/scratch.png`,
              `{/Users/Alice Smith/profile/runtime-slots/${slotId}/tmp}`,
              `/Users/Alice Smith/profile/runtime-slots/${slotId}/../secret.png`,
              `/other/Users/Alice Smith/profile/runtime-slots/${slotId}/brain/conv/shot.png`,
            ].join("\n"),
          ),
        ).toBe(
          [
            "![a](/Users/Alice Smith/profile/antigravity-acp/brain/conv/shot.png)",
            "**/Users/Alice Smith/profile/antigravity-acp/brain/conv/shot.png**",
            "file:///Users/Alice%20Smith/profile/antigravity-acp/brain/conv/shot.png",
            "file:///Users/alice@corp/profile/antigravity-acp/brain/conv/shot.png",
            "file:///Users/%E7%94%A8%E6%88%B7/profile/antigravity-acp/brain/conv/shot.png",
            "C:\\Users\\Alice Smith\\profile\\antigravity-acp\\brain\\conv\\shot.png",
            "file:///C:/Users/Alice Smith/profile/antigravity-acp/brain/conv/shot.png",
            "file:///c:/Users/Alice%20Smith/profile/antigravity-acp/brain/conv/shot.png",
            `/Users/Alice Smith/profile/runtime-slots/${slotId}/conversation_summaries.db`,
            `/Users/Alice Smith/profile/runtime-slots/${slotId}/TMP/scratch.png`,
            `{/Users/Alice Smith/profile/runtime-slots/${slotId}/tmp}`,
            `/Users/Alice Smith/profile/runtime-slots/${slotId}/../secret.png`,
            `/other/Users/Alice Smith/profile/runtime-slots/${slotId}/brain/conv/shot.png`,
          ].join("\n"),
        );

        // Streamed text chunks split mid-slot path, mid-private entry, and across flush boundaries.
        const rewriter = normalizer.createSessionUpdateRewriter();
        const chunks = [
          "Saved ![img](/Users/Alice Smith/profile/runtime-slo",
          `ts/${slotId}/br`,
          "ain/conv/shot.png) and ",
          `/Users/Alice Smith/profile/runtime-slots/${slotId}/t`,
          "mp/keep.txt plus ",
          `/Users/Alice Smith/profile/runtime-slots/${slotId}/tmp.`,
          "png end.",
        ];
        const emitText = (updates: ReadonlyArray<ReturnType<typeof rewriter.transform>[number]>) =>
          updates
            .map((entry) =>
              entry.update.sessionUpdate === "agent_message_chunk" &&
              entry.update.content.type === "text"
                ? entry.update.content.text
                : "",
            )
            .join("");
        const emitted = emitText([
          ...chunks.flatMap((text) =>
            rewriter.transform({
              sessionId: SESSION_ID,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
              },
            }),
          ),
          ...[rewriter.flush()].filter((entry) => entry !== undefined),
        ]);
        expect(emitted).toBe(
          `Saved ![img](/Users/Alice Smith/profile/antigravity-acp/brain/conv/shot.png) and /Users/Alice Smith/profile/runtime-slots/${slotId}/tmp/keep.txt plus /Users/Alice Smith/profile/antigravity-acp/tmp.png end.`,
        );
        // A new turn starting at offset 0 after flush() still has a clean start boundary.
        const afterFlush = emitText([
          ...rewriter.transform({
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `/Users/Alice Smith/profile/runtime-slots/${slotId}/brain/conv/next.png`,
              },
            },
          }),
          ...[rewriter.flush()].filter((entry) => entry !== undefined),
        ]);
        expect(afterFlush).toBe("/Users/Alice Smith/profile/antigravity-acp/brain/conv/next.png");

        expect(
          resolveCanonicalAntigravitySlotPath(
            `/Users/Alice Smith/profile/runtime-slots/${slotId}/brain/conv/transcript.jsonl`,
            ["/Users/Alice Smith/profile"],
          ),
        ).toBe("/Users/Alice Smith/profile/antigravity-acp/brain/conv/transcript.jsonl");
        expect(
          resolveCanonicalAntigravitySlotPath(
            `/Users/Alice Smith/profile/runtime-slots/${slotId}/brain/../secret`,
            ["/Users/Alice Smith/profile"],
          ),
        ).toBeUndefined();
        expect(
          resolveCanonicalAntigravitySlotPathUnderProvidersRoot(
            `/state/providers/antigravity/p1/runtime-slots/${slotId}/brain/conv/shot.png`,
            ["/state/providers/antigravity"],
          ),
        ).toBe("/state/providers/antigravity/p1/antigravity-acp/brain/conv/shot.png");
        expect(
          resolveCanonicalAntigravitySlotPathUnderProvidersRoot(
            `/state/providers/antigravity/p1/runtime-slots/${slotId}/TMP/shot.png`,
            ["/state/providers/antigravity"],
          ),
        ).toBeUndefined();
      }),
  );
});
