import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import {
  importAntigravityMessageAttachments,
  importAntigravitySessionState,
} from "../provider/acp/AntigravitySessionImport.ts";
import { discoverAntigravityTranscripts } from "./AntigravitySessionDiscovery.ts";
import {
  parseAntigravityTranscriptRecords,
  readAntigravityPlanArtifacts,
} from "./AntigravityTranscriptParser.ts";

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);

// Minimal protobuf encoder for TrajectoryMetadata { repeated string workspace_uris = 7; string session_id = 6; }
function encodeProtoStringField(fieldNumber: number, value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  const tag = (fieldNumber << 3) | 2;
  const header: Array<number> = [];
  let n = tag;
  while (n >= 0x80) {
    header.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  header.push(n);
  let len = bytes.length;
  while (len >= 0x80) {
    header.push((len & 0x7f) | 0x80);
    len >>>= 7;
  }
  header.push(len);
  const out = new Uint8Array(header.length + bytes.length);
  out.set(header, 0);
  out.set(bytes, header.length);
  return out;
}

function concatBytes(...chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

it("parses rich Antigravity transcript records including thinking, tools, compactions, errors, and caps", () => {
  const fallbackTimestamp = "2026-08-24T12:00:00.000Z";
  const parsed = parseAntigravityTranscriptRecords({
    fallbackTimestamp,
    maxMessages: 200,
    records: [
      {
        type: "USER_INPUT",
        created_at: "2026-08-24T11:00:00.000Z",
        content: "<system>ignored</system>\n<USER_REQUEST>\nFix the parser bug\n</USER_REQUEST>",
        media: [{ mime_type: "image/png", uri: "file:///tmp/screenshot.png" }],
      },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-08-24T11:00:05.000Z",
        model: "gemini-4-neon-xhigh",
        thinking: "Inspecting the failing command first.",
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: "pnpm test", toolSummary: "Run unit tests" },
          },
          {
            name: "edit_file",
            args: { Path: "src/parser.ts", Target: "old", Replacement: "new" },
          },
          {
            name: "grep_search",
            args: { Query: "parseRecord" },
          },
          {
            name: "search_web",
            args: { query: "effect schema decode" },
          },
          {
            name: "read_file",
            args: { Path: "src/parser.ts" },
          },
        ],
      },
      {
        type: "GENERIC",
        created_at: "2026-08-24T11:00:06.000Z",
        status: "DONE",
        exit_code: 1,
        content: "Created At: 2026-08-24\nCompleted At: 2026-08-24\n1 test failed",
      },
      {
        type: "GENERIC",
        created_at: "2026-08-24T11:00:07.000Z",
        status: "DONE",
        content: "Updated src/parser.ts",
      },
      {
        type: "GENERIC",
        created_at: "2026-08-24T11:00:08.000Z",
        status: "DONE",
        content: "src/parser.ts:12",
      },
      {
        type: "GENERIC",
        created_at: "2026-08-24T11:00:09.000Z",
        status: "DONE",
        content: "Result snippet",
      },
      {
        type: "GENERIC",
        created_at: "2026-08-24T11:00:10.000Z",
        status: "DONE",
        content: "export function parseRecord() {}",
      },
      {
        type: "CHECKPOINT",
        created_at: "2026-08-24T11:00:12.000Z",
        content: "Compacted earlier context",
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
      },
      {
        type: "ERROR_MESSAGE",
        created_at: "2026-08-24T11:00:13.000Z",
        error: "Rate limit hit temporarily",
        error_code: "429",
      },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-08-24T11:00:15.000Z",
        model: "gemini-4-neon-xhigh",
        content: "Fixed the parser bug and verified tests pass.",
      },
    ],
  });

  expect(parsed).not.toBeNull();
  expect(parsed).not.toBe("empty");
  if (parsed === null || parsed === "empty") return;

  expect(parsed.model).toBe("gemini-4-neon-xhigh");
  expect(parsed.derivedTitle).toBe("Fix the parser bug");
  expect(parsed.messages).toEqual([
    { role: "user", text: "Fix the parser bug", createdAt: "2026-08-24T11:00:00.000Z" },
    {
      role: "assistant",
      text: "Fixed the parser bug and verified tests pass.",
      createdAt: "2026-08-24T11:00:15.000Z",
    },
  ]);

  expect(
    parsed.historyItems.map((item) => (item.kind === "message" ? item.message.role : item.kind)),
  ).toEqual([
    "user",
    "reasoning",
    "command_execution",
    "file_change",
    "file_search",
    "web_search",
    "dynamic_tool",
    "compaction",
    "error",
    "assistant",
  ]);

  const userItem = parsed.historyItems[0];
  expect(userItem?.kind === "message" && userItem.mediaRefs).toEqual([
    { mimeType: "image/png", uri: "file:///tmp/screenshot.png" },
  ]);

  const cmdItem = parsed.historyItems[2];
  expect(cmdItem).toMatchObject({
    kind: "command_execution",
    input: "pnpm test",
    description: "Run unit tests",
    output: "1 test failed",
    exitCode: 1,
    status: "failed",
  });

  const fileItem = parsed.historyItems[3];
  expect(fileItem).toMatchObject({
    kind: "file_change",
    fileName: "src/parser.ts",
    operation: "edit",
    oldStr: "old",
    newStr: "new",
    status: "completed",
  });

  const compactionItem = parsed.historyItems[7];
  expect(compactionItem).toMatchObject({
    kind: "compaction",
    summary: "Compacted earlier context",
    beforeTokenCount: 1500,
    afterTokenCount: 200,
  });

  const errorItem = parsed.historyItems[8];
  expect(errorItem).toMatchObject({
    kind: "error",
    message: "Rate limit hit temporarily",
    code: "429",
  });
});

it.effect(
  "discovers Antigravity sessions across CLI summary DB, config/projects mapping, orphan trajectory blobs, and subagent links",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-discovery-" });
      const root = yield* fs.realPath(tmp);
      const geminiHome = path.join(root, ".gemini");
      const workspaceA = path.join(root, "repo-alpha");
      const workspaceB = path.join(root, "repo-beta");
      yield* fs.makeDirectory(workspaceA, { recursive: true });
      yield* fs.makeDirectory(workspaceB, { recursive: true });

      const writeFile = (target: string, body: string, mtimeMs: number) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(target), { recursive: true });
          yield* fs.writeFileString(target, body);
          yield* fs.utimes(target, mtimeMs / 1000, mtimeMs / 1000);
        });

      const writeTranscript = (store: string, id: string, prompt: string, mtimeMs: number) =>
        writeFile(
          path.join(
            geminiHome,
            store,
            "brain",
            id,
            ".system_generated",
            "logs",
            "transcript_full.jsonl",
          ),
          `${JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>${prompt}</USER_REQUEST>`, created_at: "2026-08-24T11:00:00.000Z" })}\n`,
          mtimeMs,
        );

      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      const projId = "11111111-1111-4111-8111-111111111111";
      const projectMappedId = "22222222-2222-4222-8222-222222222222";
      const childSubagentId = "33333333-3333-4333-8333-333333333333";
      const cliSummaryId = "44444444-4444-4444-8444-444444444444";
      const orphanBlobId = "55555555-5555-4555-8555-555555555555";

      // 1. Project JSON mapping projectId -> workspaceA
      yield* writeFile(
        path.join(geminiHome, "config", "projects", `${projId}.json`),
        JSON.stringify({
          id: projId,
          name: "Repo Alpha",
          projectResources: {
            resources: [{ gitFolder: { folderUri: NodeURL.pathToFileURL(workspaceA).href } }],
          },
        }),
        nowMs,
      );

      // 2. App store summary DB with empty workspace_uris (resolved via project_id) + conversation_parents
      const appStore = path.join(geminiHome, "antigravity");
      yield* fs.makeDirectory(appStore, { recursive: true });
      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(path.join(appStore, "conversation_summaries.db"));
        try {
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, parent_conversation_id TEXT)",
          );
          db.exec(
            "CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL)",
          );
          db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
            projectMappedId,
            "Project Mapped Chat",
            "",
            projId,
            "",
          );
          db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
            childSubagentId,
            "Child Worker",
            JSON.stringify([NodeURL.pathToFileURL(workspaceA).href]),
            projId,
            projectMappedId,
          );
          db.prepare("INSERT INTO conversation_parents VALUES (?, ?)").run(
            childSubagentId,
            projectMappedId,
          );
        } finally {
          db.close();
        }
      });

      // 3. Modern antigravity-cli store using conversation_summaries.db (NO history.jsonl!)
      const cliStore = path.join(geminiHome, "antigravity-cli");
      yield* fs.makeDirectory(cliStore, { recursive: true });
      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(path.join(cliStore, "conversation_summaries.db"));
        try {
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, parent_conversation_id TEXT)",
          );
          db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
            cliSummaryId,
            "Renamed CLI Thread",
            JSON.stringify([NodeURL.pathToFileURL(workspaceB).href]),
            "",
            "",
          );
        } finally {
          db.close();
        }
      });

      // 4. Orphan session in brain/ + conversations/<id>.db without any summary DB row
      const orphanDbDir = path.join(appStore, "conversations");
      yield* fs.makeDirectory(orphanDbDir, { recursive: true });
      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(path.join(orphanDbDir, `${orphanBlobId}.db`));
        try {
          db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
          const blob = concatBytes(
            encodeProtoStringField(6, orphanBlobId),
            encodeProtoStringField(7, NodeURL.pathToFileURL(workspaceB).href),
          );
          db.prepare("INSERT INTO trajectory_metadata_blob VALUES (?, ?)").run("main", blob);
        } finally {
          db.close();
        }
      });

      yield* writeTranscript("antigravity", projectMappedId, "Mapped prompt", nowMs - 1_000);
      yield* writeTranscript("antigravity", childSubagentId, "Subagent prompt", nowMs - 900);
      yield* writeTranscript("antigravity-cli", cliSummaryId, "CLI prompt", nowMs - 800);
      yield* writeTranscript("antigravity", orphanBlobId, "Orphan prompt", nowMs - 700);

      const discovered = yield* discoverAntigravityTranscripts(
        geminiHome,
        ProviderInstanceId.make("antigravity"),
        1_000,
      );

      expect(discovered.truncated).toBe(false);
      const byId = new Map(discovered.transcripts.map((t) => [t.sessionId, t]));
      expect(Array.from(byId.keys()).toSorted()).toEqual([
        projectMappedId,
        cliSummaryId,
        orphanBlobId,
      ]);

      expect(byId.get(projectMappedId)).toMatchObject({
        cwd: workspaceA,
        title: "Project Mapped Chat",
        childConversationIds: [childSubagentId],
      });
      expect(byId.get(cliSummaryId)).toMatchObject({
        cwd: workspaceB,
        title: "Renamed CLI Thread",
      });
      expect(byId.get(orphanBlobId)).toMatchObject({
        cwd: workspaceB,
      });
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "copies WAL-mode parent and subagent DBs, annotations, plan artifacts, and attachments without overwriting existing state",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-state-" });
      const root = yield* fs.realPath(tmp);
      const storeDir = path.join(root, ".gemini", "antigravity");
      const stateDir = path.join(root, "t3-state");
      const attachmentsDir = path.join(stateDir, "attachments");
      yield* fs.makeDirectory(stateDir, { recursive: true });

      const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const transcriptPath = path.join(
        storeDir,
        "brain",
        parentId,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      );
      yield* fs.makeDirectory(path.dirname(transcriptPath), { recursive: true });
      yield* fs.writeFileString(transcriptPath, "{}\n");

      // User uploaded attachment + user-facing plan artifact
      const uploadPath = path.join(storeDir, "brain", parentId, ".user_uploaded", "diagram.png");
      yield* fs.makeDirectory(path.dirname(uploadPath), { recursive: true });
      yield* fs.writeFile(
        uploadPath,
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );

      const planPath = path.join(storeDir, "brain", parentId, "implementation_plan.md");
      yield* fs.writeFileString(planPath, "# Implementation Plan\n\nStep 1: Ship it.\n");
      yield* fs.writeFileString(
        `${planPath}.metadata.json`,
        JSON.stringify({
          summary: "Native Import Plan",
          updatedAt: "2026-08-24T11:30:00.000Z",
          userFacing: true,
        }),
      );

      // Annotation file
      const annotationPath = path.join(storeDir, "annotations", `${parentId}.pbtxt`);
      yield* fs.makeDirectory(path.dirname(annotationPath), { recursive: true });
      yield* fs.writeFileString(annotationPath, 'title: "Saved"\n');

      // Live WAL-mode SQLite DBs for parent & child
      const openWalDb = (id: string, value: string) =>
        Effect.gen(function* () {
          const convDir = path.join(storeDir, "conversations");
          yield* fs.makeDirectory(convDir, { recursive: true });
          const dbPath = path.join(convDir, `${id}.db`);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const db = new NodeSqlite.DatabaseSync(dbPath);
              db.exec("PRAGMA journal_mode = WAL");
              db.exec("CREATE TABLE items (val TEXT NOT NULL)");
              db.prepare("INSERT INTO items VALUES (?)").run(value);
              return db;
            }),
            (db) => Effect.sync(() => db.close()),
          );
          return dbPath;
        });

      yield* openWalDb(parentId, "parent-live-wal");
      yield* openWalDb(childId, "child-live-wal");
      const childBrainFile = path.join(storeDir, "brain", childId, "notes.txt");
      yield* fs.makeDirectory(path.dirname(childBrainFile), { recursive: true });
      yield* fs.writeFileString(childBrainFile, "child brain note");

      // Test attachments import (including rejecting outside-store file)
      const outsidePath = path.join(root, "secret.png");
      yield* fs.writeFile(outsidePath, new Uint8Array([1, 2, 3, 4]));
      const attachments = yield* importAntigravityMessageAttachments({
        attachmentsDir,
        threadId: `import:antigravity:${parentId}`,
        conversationId: parentId,
        sourceFilePath: transcriptPath,
        messageIndex: 0,
        media: [
          { mimeType: "image/png", uri: NodeURL.pathToFileURL(uploadPath).href },
          { mimeType: "image/png", uri: NodeURL.pathToFileURL(outsidePath).href },
        ],
      });
      expect(attachments).toHaveLength(1);
      expect(attachments[0]).toMatchObject({
        type: "image",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 8,
      });

      // Test plan artifacts reader
      const plans = yield* readAntigravityPlanArtifacts({
        conversationId: parentId,
        sourceFilePath: transcriptPath,
        fallbackTimestamp: "2026-08-24T12:00:00.000Z",
      });
      expect(plans).toHaveLength(1);
      expect(plans[0]).toMatchObject({
        kind: "proposed_plan",
        planSlug: "implementation_plan",
        title: "Native Import Plan",
        markdown: "# Implementation Plan\n\nStep 1: Ship it.",
      });

      // Test WAL-safe state copy (parent + child + annotation)
      const providerInstanceId = ProviderInstanceId.make("antigravity");
      const firstOutcome = yield* importAntigravitySessionState({
        stateDir,
        providerInstanceId,
        conversationId: parentId,
        sourceFilePath: transcriptPath,
        childConversationIds: [childId],
      });
      expect(firstOutcome).toEqual({ status: "copied", copiedChildrenCount: 1 });

      const dirs = yield* resolveAntigravityInstanceDirectories(stateDir, providerInstanceId);
      const readDbValue = (id: string) =>
        Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(
            path.join(dirs.profile, "antigravity-acp", "conversations", `${id}.db`),
            { readOnly: true },
          );
          try {
            return db.prepare("SELECT val FROM items").get() as { val: string };
          } finally {
            db.close();
          }
        });
      expect(yield* readDbValue(parentId)).toEqual({ val: "parent-live-wal" });
      expect(yield* readDbValue(childId)).toEqual({ val: "child-live-wal" });
      expect(
        yield* fs.readFileString(
          path.join(dirs.profile, "antigravity-acp", "annotations", `${parentId}.pbtxt`),
        ),
      ).toBe('title: "Saved"\n');
      expect(
        yield* fs.readFileString(
          path.join(dirs.profile, "antigravity-acp", "brain", childId, "notes.txt"),
        ),
      ).toBe("child brain note");

      // Second import must not overwrite destination state
      const secondOutcome = yield* importAntigravitySessionState({
        stateDir,
        providerInstanceId,
        conversationId: parentId,
        sourceFilePath: transcriptPath,
        childConversationIds: [childId],
      });
      expect(secondOutcome).toEqual({ status: "existing", copiedChildrenCount: 0 });
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
