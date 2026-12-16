// Through the real Claude adapter: a thread whose tool overrides name MCP servers opens its query walled (strict MCP
// config and the wall's hook, which blocks on failure); a thread without them opens as before.
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { onlyMcpServers } from "./botTools.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof ClaudeSdk>()),
  resolveSettings: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const modelSelection = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
} satisfies ModelSelection;
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

function turnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly toolOverrides: ThreadToolOverrides | undefined;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: "Claude MCP wall",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
  };
  return {
    appThread,
    threadId: input.threadId,
    runId: RunId.make(`run-${input.threadId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make(`attempt-${input.threadId}`),
    rootNodeId: NodeId.make(`node-${input.threadId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${input.threadId}`),
      text: "Hello.",
      attachments: [],
    },
    modelSelection,
    runtimePolicy,
  };
}

// Opens one turn on a thread and returns the options its query was opened with.
const openedQueryOptions = (name: string, toolOverrides: ThreadToolOverrides | undefined) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      let opened: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions | undefined;
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CLAUDE_SETTINGS,
        environment: {},
        attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-wall-" }),
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.succeed(`native-${name}`),
          open: (input) =>
            Effect.sync(() => {
              opened = input.options;
              return {
                messages: Stream.never,
                offer: () => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: Effect.die("unexpected permission rules read"),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Effect.void,
              };
            }),
          forkSession: () => Effect.die("unused"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make(`thread-${name}`);
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make(`environment-${name}`),
        threadId,
        providerSessionId: `mcp-session-${name}`,
        providerInstanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test-only",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: "github",
              transport: { type: "stdio", command: "github-mcp", args: [], env: [] },
            },
          ],
          disabledSkills: [],
          fingerprint: name,
        },
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-${name}`),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        turnInput({ threadId, providerThread, now: yield* DateTime.now, toolOverrides }),
      );
      return opened;
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

const denies = (hook: ClaudeSdk.HookCallback, server: string) =>
  hook(
    {
      hook_event_name: "PreToolUse",
      tool_name: `mcp__${server}__x`,
      tool_input: {},
      tool_use_id: "use-1",
      mcp_server: { name: server, source: "dynamic" },
    } as unknown as ClaudeSdk.HookInput,
    "use-1",
    { signal: new AbortController().signal },
  ).then(
    (output) =>
      (output as { readonly hookSpecificOutput?: { readonly permissionDecision?: string } })
        .hookSpecificOutput?.permissionDecision === "deny",
  );

describe("a Claude thread's MCP wall, through the adapter", () => {
  it.effect("a thread launched walled opens walled to the servers passed", () =>
    Effect.gen(function* () {
      const options = yield* openedQueryOptions(
        "walled",
        onlyMcpServers({ mcpServers: { github: {}, mail: {} } }, ["github"]),
      );
      assert.strictEqual(options?.strictMcpConfig, true);
      const matchers = options?.hooks?.PreToolUse ?? [];
      assert.deepStrictEqual(
        matchers.map((matcher) => matcher.onFailure),
        ["block"],
      );
      const hook = matchers[0]!.hooks[0]!;
      assert.isFalse(yield* Effect.promise(() => denies(hook, "github")));
      assert.isTrue(yield* Effect.promise(() => denies(hook, "mail")));
    }),
  );

  it.effect("a thread given plain MCP switches, an empty map or a switch-off, opens unwalled", () =>
    Effect.gen(function* () {
      for (const toolOverrides of [{ mcpServers: {} }, { mcpServers: { mail: false } }]) {
        const options = yield* openedQueryOptions(
          `plain-${Object.keys(toolOverrides.mcpServers).length}`,
          toolOverrides,
        );
        assert.isDefined(options);
        assert.isUndefined(options?.strictMcpConfig);
        assert.isUndefined(options?.hooks?.PreToolUse);
      }
    }),
  );

  it.effect(
    "an empty MCP map opens the same query as no override: same options, so the same reuse key",
    () =>
      Effect.gen(function* () {
        const none = yield* openedQueryOptions("same-none", undefined);
        const empty = yield* openedQueryOptions("same-empty", { mcpServers: {} });
        assert.deepStrictEqual(Object.keys(empty ?? {}).sort(), Object.keys(none ?? {}).sort());
        assert.deepStrictEqual(empty?.mcpServers, none?.mcpServers);
        assert.deepStrictEqual(empty?.allowedTools, none?.allowedTools);
      }),
  );

  it.effect("a thread without MCP overrides opens as before", () =>
    Effect.gen(function* () {
      const options = yield* openedQueryOptions("plain", undefined);
      assert.isDefined(options);
      assert.isUndefined(options?.strictMcpConfig);
      assert.isUndefined(options?.hooks?.PreToolUse);
    }),
  );
});
