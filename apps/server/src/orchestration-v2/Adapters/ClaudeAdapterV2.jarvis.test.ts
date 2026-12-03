import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Tool } from "effect/ai";
import { beforeEach, vi } from "vite-plus/test";

import * as JarvisCli from "../../jarvis/JarvisCli.ts";
import { EnvironmentToolkit } from "../../mcp/toolkits/environment/tools.ts";
import { HtmlToolkit } from "../../mcp/toolkits/html/tools.ts";
import { MessageToolkit } from "../../mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { PreviewControlsToolkit } from "../../mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { ThemeToolkit } from "../../mcp/toolkits/theme/tools.ts";
import { ThreadToolkit } from "../../mcp/toolkits/thread/tools.ts";
import { WorktreeToolkit } from "../../mcp/toolkits/worktree/tools.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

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
const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
} satisfies ModelSelection;
const FULL_ACCESS = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const JARVIS_TAGS = ["jarvis", "jarvis:2026-12-01"];
const JARVIS_THREAD_DISALLOWED = [
  "Bash",
  "PowerShell",
  "Monitor",
  "Agent",
  "Workflow",
  "mcp__t3-code__t3_thread_send",
];
const OVERHAUL_WRITE_TOOLS = [
  "mcp__t3-code__t3_thread_handoff",
  "mcp__t3-code__t3_thread_import",
  "mcp__t3-code__t3_workflow",
  "mcp__t3-code__t3_mcp_server_update",
  "mcp__t3-code__t3_feedback",
];
const T3_MCP_ENDPOINT = "http://127.0.0.1:43123/mcp";

const jarvisServerFor = (threadId: ThreadId): JarvisCli.JarvisMcpServer => ({
  type: "stdio",
  command: "/opt/bun/bin/bun",
  args: [
    "/home/owner/dev/jarvis/src/mcp/server.ts",
    "--rucode-thread",
    threadId,
    "--rucode-environment",
    "environment-jarvis",
  ],
  env: { HOME: "/home/owner", PATH: "/usr/bin:/bin" },
});

const stubJarvisCli = (answer: "server" | "none") => {
  const asked: Array<ThreadId> = [];
  const service = JarvisCli.JarvisCli.of({
    info: Effect.die("info is not part of this adapter's contract"),
    status: Effect.die("status is not part of this adapter's contract"),
    cards: () => Effect.die("cards is not part of this adapter's contract"),
    decide: () => Effect.die("decide is not part of this adapter's contract"),
    mcpServerFor: (threadId) =>
      Effect.sync(() => {
        asked.push(threadId);
        return answer === "server" ? Option.some(jarvisServerFor(threadId)) : Option.none();
      }),
  });
  return { service, asked };
};

const mcpSessionFor = (threadId: ThreadId): McpProviderSession.McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make("environment-jarvis"),
  threadId,
  providerSessionId: `mcp-session-${threadId}`,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  endpoint: T3_MCP_ENDPOINT,
  authorizationHeader: "Bearer jarvis-thread-token",
  browserToolsAvailable: true,
});

const readOnlyToolkitToolNames = () =>
  [
    ...Object.values(OrchestratorToolkit.tools),
    ...Object.values(ThreadToolkit.tools),
    ...Object.values(WorktreeToolkit.tools),
    ...Object.values(ProjectToolkit.tools),
    ...Object.values(EnvironmentToolkit.tools),
    ...Object.values(ThemeToolkit.tools),
    ...Object.values(PreviewControlsToolkit.tools),
    ...Object.values(HtmlToolkit.tools),
    ...Object.values(MessageToolkit.tools),
  ]
    .filter((tool) => Context.get(tool.annotations, Tool.Readonly))
    .map((tool) => `mcp__t3-code__${tool.name}`);

describe("ClaudeAdapterV2 Jarvis MCP query overrides", () => {
  const threadId = ThreadId.make("thread-jarvis-overrides");

  it.effect(
    "registers Jarvis's stdio server and pre-approves only Jarvis and read-only tools",
    () =>
      Effect.gen(function* () {
        const jarvis = stubJarvisCli("server");
        const overrides = ClaudeAdapterV2.claudeMcpQueryOverrides({
          mcpSession: {
            ...mcpSessionFor(threadId),
            tools: {
              servers: [
                {
                  name: "supabase",
                  transport: { type: "stdio", command: "npx", args: ["supabase-mcp"], env: [] },
                },
              ],
              disabledSkills: [],
              fingerprint: "a",
            },
          },
          readOnlySandbox: false,
          jarvis: { server: yield* jarvis.service.mcpServerFor(threadId) },
        });

        assert.deepEqual(overrides.mcpServers, {
          "t3-code": {
            type: "http",
            url: T3_MCP_ENDPOINT,
            headers: { Authorization: "Bearer jarvis-thread-token" },
            timeout: ClaudeAdapterV2.CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
          },
          jarvis: {
            type: "stdio",
            command: "/opt/bun/bin/bun",
            args: [
              "/home/owner/dev/jarvis/src/mcp/server.ts",
              "--rucode-thread",
              threadId,
              "--rucode-environment",
              "environment-jarvis",
            ],
            env: { HOME: "/home/owner", PATH: "/usr/bin:/bin" },
          },
        });
        const allowedTools = overrides.allowedTools ?? [];
        assert.include(allowedTools, "mcp__jarvis__*");
        assert.include(allowedTools, "mcp__t3-code__t3_thread_list");
        assert.include(allowedTools, "mcp__t3-code__t3_submit_output");
        assert.notInclude(allowedTools, "mcp__t3-code__*");
        assert.notInclude(allowedTools, "mcp__t3-code__t3_mcp_servers_read");
        assert.notInclude(allowedTools, "mcp__t3-code__t3_thread_send");
      }),
  );

  it("pre-approves no t3-code tool that is not annotated read-only, and none of the overhaul's write tools", () => {
    const allowedTools =
      ClaudeAdapterV2.claudeMcpQueryOverrides({
        mcpSession: mcpSessionFor(threadId),
        readOnlySandbox: false,
        jarvis: { server: Option.some(jarvisServerFor(threadId)) },
      }).allowedTools ?? [];
    const readOnly = readOnlyToolkitToolNames();

    for (const tool of [...OVERHAUL_WRITE_TOOLS, "mcp__t3-code__t3_mcp_servers_read"]) {
      assert.notInclude(allowedTools, tool);
    }
    const t3Tools = allowedTools.filter((tool) => tool.startsWith("mcp__t3-code__"));
    assert.isAbove(t3Tools.length, 0);
    for (const tool of t3Tools) assert.include(readOnly, tool);
    assert.deepEqual(
      [...t3Tools].sort(),
      readOnly.filter((tool) => tool !== "mcp__t3-code__t3_mcp_servers_read").sort(),
    );
  });

  it("omits the Jarvis server, and still restricts the allowlist, when Jarvis has none to give", () => {
    const withSession = ClaudeAdapterV2.claudeMcpQueryOverrides({
      mcpSession: mcpSessionFor(threadId),
      readOnlySandbox: false,
      jarvis: { server: Option.none() },
    });
    assert.deepEqual(Object.keys(withSession.mcpServers ?? {}), ["t3-code"]);
    assert.notInclude(withSession.allowedTools ?? [], "mcp__t3-code__*");

    const withoutSession = ClaudeAdapterV2.claudeMcpQueryOverrides({
      mcpSession: undefined,
      readOnlySandbox: false,
      jarvis: { server: Option.none() },
    });
    assert.isUndefined(withoutSession.mcpServers);
    assert.include(withoutSession.allowedTools ?? [], "mcp__jarvis__*");
  });

  it("opens a new Claude process when a thread gains or loses the Jarvis restrictions", () => {
    const base: ClaudeAdapterV2.ClaudeRuntimeQueryPolicy = {
      permissionMode: "dontAsk",
      tools: [],
      installPermissionCallback: false,
    };
    const overrides = { allowedTools: ["mcp__jarvis__*"] };
    const baseKey = ClaudeAdapterV2.claudeEffectiveQueryPolicyKey(base, overrides);
    assert.notEqual(
      ClaudeAdapterV2.claudeEffectiveQueryPolicyKey(
        { ...base, disallowedTools: ["Bash"] },
        overrides,
      ),
      baseKey,
    );
    assert.notEqual(
      ClaudeAdapterV2.claudeEffectiveQueryPolicyKey({ ...base, settingSources: [] }, overrides),
      baseKey,
    );
  });
});

describe("ClaudeAdapterV2 Jarvis thread restrictions", () => {
  const makeHarness = (input: {
    readonly launchArgs?: string;
    readonly jarvisCli?: JarvisCli.JarvisCli["Service"];
    readonly withMcpSession?: boolean;
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const sdkMessages = yield* Queue.unbounded<SDKMessage>();
      const opened: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOptions> = [];
      let closedQueries = 0;
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const makeAdapter = ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs: input.launchArgs ?? "" },
        environment: {},
        attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-jarvis-" }),
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.succeed("native-thread-claude-jarvis"),
          open: (openInput) =>
            Effect.sync(() => {
              opened.push(openInput.options);
              return {
                messages: Stream.fromQueue(sdkMessages),
                offer: () => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                renameSession: () => Effect.void,
                stopTask: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                listPermissionRules: Effect.succeed([]),
                interrupt: Effect.void,
                close: Effect.sync(() => {
                  closedQueries += 1;
                }),
              };
            }),
          forkSession: () => Effect.die("unused forkSession"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const adapter = yield* input.jarvisCli === undefined
        ? makeAdapter
        : makeAdapter.pipe(Effect.provideService(JarvisCli.JarvisCli, input.jarvisCli));
      const threadId = ThreadId.make("thread-claude-jarvis");
      if (input.withMcpSession === true) {
        yield* (yield* McpProviderSessions.McpProviderSessions).set(mcpSessionFor(threadId));
      }
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-jarvis"),
        modelSelection: MODEL_SELECTION,
        runtimePolicy: FULL_ACCESS,
        promptSuggestions: Effect.succeed(false),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: MODEL_SELECTION,
        runtimePolicy: FULL_ACCESS,
      });
      const terminalReceipts = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => events.push(event)).pipe(
            Effect.andThen(
              event.type === "turn.terminal" ? Queue.offer(terminalReceipts, event) : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      );

      let turnsStarted = 0;
      const startTurn = Effect.fnUntraced(function* (turn: {
        readonly tags?: ReadonlyArray<string>;
        readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
        readonly providerWake?: boolean;
      }) {
        const now = yield* DateTime.now;
        const appThread: OrchestrationV2AppThread = {
          createdBy: "system",
          creationSource: "server",
          id: threadId,
          projectId: ProjectId.make("project-jarvis"),
          title: "Jarvis · 2026-12-01",
          providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
          modelSelection: MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
          ...(turn.tags === undefined ? {} : { tags: [...turn.tags] }),
        };
        const providerTurnOrdinal = turnsStarted + 1;
        turnsStarted = providerTurnOrdinal;
        const attemptId = RunAttemptId.make(`attempt-claude-jarvis-${providerTurnOrdinal}`);
        yield* runtime.startTurn({
          appThread,
          threadId,
          runId: RunId.make(`run-${attemptId}`),
          runOrdinal: providerTurnOrdinal,
          providerTurnOrdinal,
          attemptId,
          rootNodeId: NodeId.make(`node-${attemptId}`),
          providerThread,
          message: {
            createdBy: turn.providerWake === true ? "agent" : "system",
            creationSource: turn.providerWake === true ? "provider" : "server",
            messageId: MessageId.make(`message-${attemptId}`),
            text: "Give me the morning brief.",
            attachments: [],
          },
          modelSelection: MODEL_SELECTION,
          runtimePolicy: turn.runtimePolicy ?? FULL_ACCESS,
        });
        const options = opened.at(-1);
        if (options === undefined) throw new Error("The turn did not open a Claude query.");
        return options;
      });

      const askToUse = (options: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions, toolName: string) => {
        const canUseTool = options.canUseTool;
        if (canUseTool === undefined) throw new Error("The query has no permission callback.");
        return Effect.promise((): Promise<PermissionResult | null> =>
          canUseTool(
            toolName,
            {},
            {
              signal: new AbortController().signal,
              toolUseID: `tool-use-${toolName}`,
              requestId: `request-${toolName}`,
            },
          ),
        );
      };

      const settleTurn = Effect.fnUntraced(function* () {
        const settled = events.filter((event) => event.type === "turn.terminal").length;
        yield* Queue.offer(sdkMessages, {
          type: "result",
          subtype: "success",
          duration_ms: 1,
          duration_api_ms: 1,
          is_error: false,
          num_turns: 1,
          result: "Done.",
          stop_reason: "end_turn",
          total_cost_usd: 0,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          terminal_reason: "completed",
          uuid: `00000000-0000-4000-8000-00000000000${settled + 1}`,
          session_id: "native-thread-claude-jarvis",
        } as unknown as SDKMessage);
        yield* Queue.take(terminalReceipts);
      });

      return {
        threadId,
        startTurn,
        settleTurn,
        askToUse,
        events,
        opened,
        closedQueries: () => closedQueries,
      };
    });

  const layers = Layer.mergeAll(
    IdAllocator.layer,
    McpProviderSessions.layer,
    NodeServices.layer,
    NodeCrypto.layer,
  );

  const assertRestricted = (options: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions) => {
    assert.equal(options.permissionMode, "dontAsk");
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.settingSources, []);
    assert.isUndefined(options.allowDangerouslySkipPermissions);
    for (const tool of JARVIS_THREAD_DISALLOWED) {
      assert.include(options.disallowedTools ?? [], tool);
    }
    assert.notInclude(options.allowedTools ?? [], "mcp__t3-code__*");
    assert.notInclude(options.allowedTools ?? [], "mcp__t3-code__t3_mcp_servers_read");
  };

  it.effect(
    "opens a full-access, system-created Jarvis thread with bypass launch arguments restricted",
    () =>
      Effect.gen(function* () {
        const jarvis = stubJarvisCli("server");
        const harness = yield* makeHarness({
          launchArgs: "--dangerously-skip-permissions --permission-mode bypassPermissions",
          jarvisCli: jarvis.service,
          withMcpSession: true,
        });
        const options = yield* harness.startTurn({ tags: JARVIS_TAGS });

        assertRestricted(options);
        assert.notProperty(options.extraArgs ?? {}, "dangerously-skip-permissions");
        assert.notProperty(options.extraArgs ?? {}, "permission-mode");
        assert.deepEqual(jarvis.asked, [harness.threadId]);
        const jarvisServer = jarvisServerFor(harness.threadId);
        assert.deepEqual(options.mcpServers?.["jarvis"], {
          ...jarvisServer,
          args: [...jarvisServer.args],
        });
        assert.equal(options.mcpServers?.["t3-code"]?.type, "http");
        assert.include(options.allowedTools ?? [], "mcp__jarvis__*");
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("ignores a permission-mode launch argument on a supervised Jarvis thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ launchArgs: "--permission-mode acceptEdits" });
      const options = yield* harness.startTurn({
        tags: JARVIS_TAGS,
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      });
      assertRestricted(options);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("keeps a Jarvis thread in plan interaction mode restricted to dontAsk", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({});
      const options = yield* harness.startTurn({
        tags: JARVIS_TAGS,
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "plan",
          cwd: "/workspace",
        }),
      });
      assertRestricted(options);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("restricts a Jarvis thread without a Jarvis entry when no Jarvis service exists", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        launchArgs: "--dangerously-skip-permissions",
        withMcpSession: true,
      });
      const options = yield* harness.startTurn({ tags: JARVIS_TAGS });
      assertRestricted(options);
      assert.deepEqual(Object.keys(options.mcpServers ?? {}), ["t3-code"]);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("restricts a Jarvis thread without a Jarvis entry when Jarvis is unavailable", () =>
    Effect.gen(function* () {
      const jarvis = stubJarvisCli("none");
      const harness = yield* makeHarness({ jarvisCli: jarvis.service });
      const options = yield* harness.startTurn({ tags: JARVIS_TAGS });
      assertRestricted(options);
      assert.deepEqual(jarvis.asked, [harness.threadId]);
      assert.isUndefined(options.mcpServers);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("keeps host MCP configuration out of a Jarvis thread that has a Jarvis server", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        jarvisCli: stubJarvisCli("server").service,
        withMcpSession: true,
      });
      const options = yield* harness.startTurn({ tags: JARVIS_TAGS });
      assert.isTrue(options.strictMcpConfig);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("keeps host MCP configuration out of a Jarvis thread that has no Jarvis server", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ jarvisCli: stubJarvisCli("none").service });
      const options = yield* harness.startTurn({ tags: JARVIS_TAGS });
      assert.isUndefined(options.mcpServers);
      assert.isTrue(options.strictMcpConfig);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("does not set strict MCP configuration on an ordinary thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ withMcpSession: true });
      const options = yield* harness.startTurn({ tags: ["work"] });
      assert.notProperty(options, "strictMcpConfig");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  const UNUSABLE_LAUNCH_SETTINGS = [
    { label: "missing", launchArgs: "--settings missing-settings.json" },
    { label: "malformed", launchArgs: "--settings '{not json'" },
  ] as const;

  it.effect.each(UNUSABLE_LAUNCH_SETTINGS)(
    "launches a Jarvis thread when the launch settings are $label",
    ({ launchArgs }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ launchArgs });
        const options = yield* harness.startTurn({ tags: JARVIS_TAGS });
        assertRestricted(options);
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect.each(UNUSABLE_LAUNCH_SETTINGS)(
    "still rejects an ordinary thread when the launch settings are $label",
    ({ launchArgs }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ launchArgs });
        const exit = yield* Effect.exit(harness.startTurn({ tags: ["work"] }));
        assert.isTrue(Exit.isFailure(exit));
        assert.lengthOf(harness.opened, 0);
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("opens an untagged full-access thread with bypass and Claude's own tools", () =>
    Effect.gen(function* () {
      const jarvis = stubJarvisCli("server");
      const harness = yield* makeHarness({ jarvisCli: jarvis.service, withMcpSession: true });
      const options = yield* harness.startTurn({ tags: ["work"] });

      assert.equal(options.permissionMode, "bypassPermissions");
      assert.isTrue(options.allowDangerouslySkipPermissions);
      assert.deepEqual(options.tools, { type: "preset", preset: "claude_code" });
      assert.notProperty(options, "settingSources");
      assert.notProperty(options, "disallowedTools");
      assert.deepEqual(options.allowedTools, ["mcp__t3-code__*"]);
      assert.deepEqual(Object.keys(options.mcpServers ?? {}), ["t3-code"]);
      assert.deepEqual(jarvis.asked, []);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("still honours a bypass launch argument on an untagged supervised thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ launchArgs: "--dangerously-skip-permissions" });
      const options = yield* harness.startTurn({
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      });
      assert.equal(options.permissionMode, "bypassPermissions");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect(
    "denies thread send and MCP server reads on a Jarvis thread without asking, and allows its tools",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ jarvisCli: stubJarvisCli("server").service });
        const options = yield* harness.startTurn({ tags: JARVIS_TAGS });

        for (const tool of [
          "mcp__t3-code__t3_thread_send",
          "mcp__t3-code__t3_mcp_servers_read",
          "Bash",
          "mcp__supabase__query",
        ]) {
          const result = yield* harness.askToUse(options, tool);
          assert.equal(result?.behavior, "deny", tool);
        }
        for (const tool of ["mcp__jarvis__propose", "mcp__t3-code__t3_thread_list"]) {
          const result = yield* harness.askToUse(options, tool);
          assert.equal(result?.behavior, "allow", tool);
        }
        assert.isFalse(harness.events.some((event) => event.type === "runtime_request.updated"));
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  const CAPABILITY_LAUNCH_ARGS =
    "--plugin-dir /tmp/plug --settings '{\"hooks\":{}}' --add-dir /tmp/extra --mcp-config /tmp/mcp.json";

  it.effect("drops plugins, launch settings, extra flags and directories on a Jarvis thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ launchArgs: CAPABILITY_LAUNCH_ARGS });
      const options = yield* harness.startTurn({ tags: JARVIS_TAGS });

      assertRestricted(options);
      assert.isUndefined(options.plugins);
      assert.notProperty(options.settings ?? {}, "hooks");
      assert.deepEqual(
        Object.keys(options.extraArgs ?? {}).filter((key) => key !== "thinking-display"),
        [],
      );
      assert.notInclude(options.additionalDirectories ?? [], "/tmp/extra");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect(
    "still applies plugins, launch settings, extra flags and directories to an untagged thread",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ launchArgs: CAPABILITY_LAUNCH_ARGS });
        const options = yield* harness.startTurn({ tags: ["work"] });

        assert.deepEqual(options.plugins, [{ type: "local", path: "/tmp/plug" }]);
        assert.deepEqual((options.settings as { hooks?: unknown } | undefined)?.hooks, {});
        assert.equal(options.extraArgs?.["mcp-config"], "/tmp/mcp.json");
        assert.include(options.additionalDirectories ?? [], "/tmp/extra");
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live(
    "replaces a live ordinary process when a provider wake finds the thread tagged Jarvis",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({});
        const ordinary = yield* harness.startTurn({ tags: ["work"] });
        assert.equal(ordinary.permissionMode, "bypassPermissions");
        assert.equal(harness.opened.length, 1);
        yield* harness.settleTurn();

        const restricted = yield* harness.startTurn({ tags: JARVIS_TAGS, providerWake: true });

        assert.equal(harness.opened.length, 2);
        assert.equal(harness.closedQueries(), 1);
        assertRestricted(restricted);
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live(
    "keeps the live process when a provider wake finds an untagged thread still untagged",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({});
        yield* harness.startTurn({ tags: ["work"] });
        yield* harness.settleTurn();
        yield* harness.startTurn({ tags: ["work"], providerWake: true });

        assert.equal(harness.opened.length, 1);
        assert.equal(harness.closedQueries(), 0);
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );
});
