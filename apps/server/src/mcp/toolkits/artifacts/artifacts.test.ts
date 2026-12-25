import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ArtifactId } from "@t3tools/contracts/artifacts";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { threadHtmlRenderAttachmentIds } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import ArtifactsMigration from "../../../persistence/T4Migrations/003_Artifacts.ts";
import ArtifactSharesMigration from "../../../persistence/T4Migrations/004_ArtifactShares.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ArtifactStore from "../../../t4/artifacts/ArtifactStore.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import * as ArtifactsHandlers from "./handlers.ts";
import { ArtifactsToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread-a");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-test"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "test",
  thread: { threadId, providerSessionId: "session", providerInstanceId },
  client: undefined,
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "artifacts-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "artifacts-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const layerFor = (runtimeMode: OrchestrationV2ThreadShell["runtimeMode"], worktreePath: string) =>
  McpHttpServer.toolkitRegistration(ArtifactsToolkit, ArtifactsHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(ToolFailures.layer),
    Layer.provideMerge(
      Layer.succeed(
        ThreadManagement.ThreadManagementService,
        ThreadManagement.ThreadManagementService.of({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId: ProjectId.make("project-a"),
              worktreePath,
              deletedAt: null,
              archivedAt: null,
              activeRunId: RunId.make("run"),
              providerInstanceId,
              pendingBackgroundTasks: [],
              runtimeMode,
              interactionMode: "default",
              linkOrigin: null,
            } as unknown as OrchestrationV2ThreadShell),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(
        ProjectService.ProjectService,
        ProjectService.ProjectService.of({
          getById: () => Effect.succeedNone,
        } as unknown as ProjectService.ProjectService["Service"]),
      ),
    ),
    Layer.provideMerge(ArtifactStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t4-artifact-tools-" })),
    Layer.provideMerge(
      Layer.effectDiscard(ArtifactsMigration.pipe(Effect.andThen(ArtifactSharesMigration))),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const call = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const result = yield* mcp
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    const [first] = result.content;
    if (first?.type !== "text") throw new Error("Expected a text tool result.");
    return { isError: result.isError === true, text: first.text, output: result.structuredContent };
  });

const makeFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t4-artifact-tools-" }));
});

it.layer(NodeServices.layer)("artifact tools", (it) => {
  it.effect("publish, a user's edit, and the agent's next revision fit together", () =>
    Effect.gen(function* () {
      const folder = yield* makeFolder;
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(folder, "brief.md");
        yield* fs.writeFileString(file, "Draft");
        const published = yield* call("t4_artifact_publish", { path: file, title: "Brief" });
        expect(published.isError).toBe(false);

        // What every chat client draws as a card, whichever provider reported the call.
        const item = {
          toolName: "mcp__t3-code__t4_artifact_publish",
          output: [{ type: "text", text: published.text }],
        };
        const card = htmlRenderFromToolItem(item);
        // Deleting the chat leaves these files, and a guest of the chat cannot fetch them.
        expect(threadHtmlRenderAttachmentIds(threadId, [item])).toEqual([]);
        expect(card?.artifact).toMatchObject({ title: "Brief", version: 1, fileName: "brief.md" });
        const artifactId = ArtifactId.make(card!.artifact!.artifactId);

        const store = yield* ArtifactStore.ArtifactStore;
        const type = (baseAttachmentId: string, content: string) =>
          store.save({ artifactId, baseAttachmentId, editId: "typing", content });
        const edited = yield* type(card!.artifact!.attachmentId, "Draft, my way");
        yield* fs.writeFileString(file, "Draft two");
        const refused = yield* call("t4_artifact_publish", { path: file, title: "Brief" });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain("The user edited this artifact");
        expect(
          htmlRenderFromToolItem({ toolName: "t4_artifact_publish", output: refused.text }),
        ).toBeUndefined();

        const read = JSON.parse((yield* call("t4_artifact_read", { artifactId })).text);
        expect(read.file).toMatchObject({ version: 2, text: "Draft, my way" });
        expect(read.artifacts[0].lastEditedBy).toBe("user");

        // The user types on while the agent works from what it read.
        yield* type(edited.latest.attachmentId, "Draft, my way, really");
        yield* fs.writeFileString(file, "Draft two, their way");
        const revise = (baseVersion: number) =>
          call("t4_artifact_publish", { path: file, title: "Brief", baseVersion });
        expect((yield* revise(read.file.version)).text).toContain("baseVersion 3");
        expect((yield* revise(3)).isError).toBe(false);
        const { versions } = yield* store.get(artifactId);
        expect(versions.map(({ author }) => author)).toEqual(["agent", "user", "user", "agent"]);
        expect(yield* store.readText(versions[2]!)).toBe("Draft, my way");
      }).pipe(Effect.provide(layerFor("full-access", folder)));
    }),
  );

  it.effect("a thread that asks before reading can publish its own files and nothing else", () =>
    Effect.gen(function* () {
      const folder = yield* makeFolder;
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outside = path.join(yield* fs.makeTempDirectoryScoped(), "private.md");
        yield* fs.writeFileString(outside, "private");
        yield* fs.writeFileString(path.join(folder, "own.md"), "own");

        const refused = yield* call("t4_artifact_publish", { path: outside, title: "Private" });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain("its own project folder");
        const own = yield* call("t4_artifact_publish", {
          path: path.join(folder, "own.md"),
          title: "Own",
        });
        expect(own.isError).toBe(false);
        const typed = yield* call("t4_artifact_publish", {
          content: "<h1>Hi</h1>",
          fileName: "hi.html",
          title: "Hi",
        });
        expect(typed.isError).toBe(false);
        const both = yield* call("t4_artifact_publish", { title: "Neither" });
        expect(both.text).toContain("exactly one of path or content");
      }).pipe(Effect.provide(layerFor("approval-required", folder)));
    }),
  );
});
