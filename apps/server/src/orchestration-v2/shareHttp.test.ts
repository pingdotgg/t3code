import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { ServerConfig } from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ShareHttp from "./shareHttp.ts";
import * as ShareSendService from "./ShareSendService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

class ShareTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.share) {}

const now = DateTime.makeUnsafe("2026-12-03T00:00:00.000Z");

const existingThread = Schema.decodeSync(OrchestrationV2AppThread)({
  id: "thread-existing",
  projectId: "project-main",
  title: "Fix SSE reconnect",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: "thread-existing", parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const existingProjection = Schema.decodeSync(OrchestrationV2ThreadProjection)({
  thread: existingThread,
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: now,
});

function makeAuthMiddleware(scopes: ReadonlyArray<AuthEnvironmentScope>) {
  return Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    Effect.provideService(effect, EnvironmentAuthenticatedPrincipal, {
      sessionId: AuthSessionId.make("share-test-session"),
      subject: "share-test",
      method: "bearer-access-token",
      scopes: new Set<AuthEnvironmentScope>(scopes),
    }),
  );
}

function makeTestHarness(options?: {
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly archived?: boolean;
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "cue-share-http-" });
    const sentToThreadCalls: Array<Record<string, unknown>> = [];
    const launchedThreadCalls: Array<Record<string, unknown>> = [];

    const mockThread = options?.archived ? { ...existingThread, archivedAt: now } : existingThread;
    const mockProjection = { ...existingProjection, thread: mockThread };

    const serviceLayer = ShareSendService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerConfig, { attachmentsDir } as never),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: (id) =>
              Effect.succeed(
                id === ProjectId.make("project-main")
                  ? Option.some({
                      id,
                      title: "Cue",
                      workspaceRoot: "/tmp/cue",
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: now,
                      updatedAt: now,
                      deletedAt: null,
                    } as never)
                  : Option.none(),
              ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              {
                instanceId: ProviderInstanceId.make("codex"),
                enabled: true,
                models: [{ slug: "gpt-5.4" }],
              } as never,
            ]),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadProjection: (threadId) =>
              threadId === existingThread.id
                ? Effect.succeed(mockProjection)
                : Effect.fail(new Error("not found") as never),
            sendToThread: (input) => {
              sentToThreadCalls.push(input as unknown as Record<string, unknown>);
              return Effect.succeed({
                dispatch: { sequence: 1, storedEvents: [] },
                projection: { runs: [], messages: [], turnItems: [] },
                message: { id: input.messageId, runId: RunId.make("run-1") },
                run: { id: RunId.make("run-1"), status: "running" },
                turnItem: null,
                delivery: "started",
              } as never);
            },
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) => {
              launchedThreadCalls.push(input as unknown as Record<string, unknown>);
              return Effect.succeed({
                threadId: input.threadId ?? ThreadId.make("thread-launched"),
                projection: existingProjection,
                resumed: false,
              });
            },
          }),
        ),
      ),
    );

    const apiLayer = HttpApiBuilder.layer(ShareTestApi).pipe(
      Layer.provide(ShareHttp.layer),
      Layer.provide(serviceLayer),
      Layer.provide(makeAuthMiddleware(options?.scopes ?? ["orchestration:operate"])),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layer),
      Layer.provide(NodeServices.layer),
    );

    const { handler } = HttpRouter.toWebHandler(apiLayer);
    return { handler, attachmentsDir, sentToThreadCalls, launchedThreadCalls, path };
  });
}

it.effect(
  "POST /api/share/send dispatches text and persists image attachment to an existing thread",
  () =>
    Effect.gen(function* () {
      const { handler, attachmentsDir, sentToThreadCalls, path } = yield* makeTestHarness();
      const fs = yield* FileSystem.FileSystem;
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const base64 = Buffer.from(pngBytes).toString("base64");

      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/share/send", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              threadId: "thread-existing",
              text: "Fix this layout bug",
              attachments: [
                {
                  type: "image",
                  name: "bug.png",
                  mimeType: "image/png",
                  sizeBytes: pngBytes.byteLength,
                  dataUrl: `data:image/png;base64,${base64}`,
                },
              ],
            }),
          }),
        ),
      );

      expect(response.status).toBe(200);
      const body = (yield* Effect.promise(() => response.json())) as {
        threadId: string;
        projectId: string;
        messageId: string;
        created: boolean;
      };
      expect(body.threadId).toBe("thread-existing");
      expect(body.projectId).toBe("project-main");
      expect(body.created).toBe(false);
      expect(sentToThreadCalls).toHaveLength(1);
      const sent = sentToThreadCalls[0]!;
      expect(sent.text).toBe("Fix this layout bug");
      const attachments = sent.attachments as ReadonlyArray<{ id: string; name: string }>;
      expect(attachments).toHaveLength(1);
      const storedFile = path.join(attachmentsDir, `${attachments[0]!.id}.png`);
      expect(yield* fs.exists(storedFile)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("POST /api/share/send launches a new thread when given projectId", () =>
  Effect.gen(function* () {
    const { handler, launchedThreadCalls } = yield* makeTestHarness();
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/api/share/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            projectId: "project-main",
            text: "https://example.com\nInvestigate this page",
          }),
        }),
      ),
    );

    expect(response.status).toBe(200);
    const body = (yield* Effect.promise(() => response.json())) as {
      threadId: string;
      projectId: string;
      messageId: string;
      created: boolean;
    };
    expect(body.projectId).toBe("project-main");
    expect(body.created).toBe(true);
    expect(body.messageId).toBeTruthy();
    expect(launchedThreadCalls).toHaveLength(1);
    expect(launchedThreadCalls[0]?.generateTitle).toBe(true);
    expect(launchedThreadCalls[0]?.title).toBe("https://example.com");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("POST /api/share/send rejects empty payload, missing scope, and archived threads", () =>
  Effect.gen(function* () {
    const { handler } = yield* makeTestHarness();
    const emptyResponse = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/api/share/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ threadId: "thread-existing", text: "   " }),
        }),
      ),
    );
    expect(emptyResponse.status).toBe(400);

    const readOnly = yield* makeTestHarness({ scopes: ["orchestration:read"] });
    const forbiddenResponse = yield* Effect.promise(() =>
      readOnly.handler(
        new Request("http://localhost/api/share/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ threadId: "thread-existing", text: "Hi" }),
        }),
      ),
    );
    expect(forbiddenResponse.status).toBe(403);

    const archived = yield* makeTestHarness({ archived: true });
    const archivedResponse = yield* Effect.promise(() =>
      archived.handler(
        new Request("http://localhost/api/share/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ threadId: "thread-existing", text: "Hi" }),
        }),
      ),
    );
    expect(archivedResponse.status).toBe(404);
  }).pipe(Effect.provide(NodeServices.layer)),
);

void MessageId;
