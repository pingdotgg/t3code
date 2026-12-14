import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";
import { stableStringify } from "@t3tools/shared/relaySigning";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { UpdateReceipts } from "../cloud/updateReceipts.ts";
import { AccountRouting } from "../orchestration-v2/AccountRouting.ts";
import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkBack } from "../peer/PeerLinkBack.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { SettlementRequests } from "../peer/SettlementRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { CommandRunner } from "../commandRunner/CommandRunner.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { IssueService } from "../issue/IssueService.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { SharedSettings } from "../sharedSettings/SharedSettings.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { VisualStudioDebugger } from "../visualStudio/VisualStudioDebugger.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { DocumentText } from "./DocumentText.ts";
import { ProviderMcp } from "./ProviderMcp.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };
import catalogRevisions from "./mcpToolCatalogRevisions.json" with { type: "json" };
import publishedInputs from "./mcpToolInputContracts.json" with { type: "json" };

// Registration only stores tool definitions, so the handlers' services are never called.
const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AccountRouting)({}),
  Layer.mock(AnalyticsService)({}),
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  MemoryAdmission.layerTest(),
  Layer.mock(TaskFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(SettlementRequests)({}),
  Layer.mock(PeerLinkBack)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderMcp)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(CommandRunner)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  Layer.mock(SharedSettings)({}),
  Layer.mock(FeedbackStore)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(TerminalManager)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(UpdateReceipts)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
  Layer.mock(VisualStudioDebugger)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

it.effect.each([true, false])(
  "registers reciprocal linking with the links setting %s",
  (linkedEnvironments) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const linkBack = server.tools.find(({ tool }) => tool.name === "t3_link_back");
      expect(linkBack).toBeDefined();
      const visible = Context.getOrUndefined(linkBack!.annotations, McpSchema.EnabledWhen);
      expect(
        visible?.({
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "peer", version: "1" },
        }),
      ).toBe(linkedEnvironments);
    }).pipe(
      Effect.provide(layerAdvertisedTools),
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make("here"),
        capabilities: new Set<never>(),
        issuedAt: 0,
        requestNamespace: "client:peer",
        thread: undefined,
        client: { sessionId: "peer", label: "Box", access: "approval-required", linked: true },
        linkedEnvironments,
      }),
    ),
);

// Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
it.effect("only request_secret and send_to_user ask Claude Code to load them up front", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const alwaysLoad = mcp.tools
      .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
      .map(({ tool }) => [tool.name, tool._meta] as const)
      .sort(([first], [second]) => first.localeCompare(second));
    expect(alwaysLoad).toEqual([
      ["request_secret", { "anthropic/alwaysLoad": true }],
      ["send_to_user", { "anthropic/alwaysLoad": true }],
    ]);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

// CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
// needs the agent-context-increase label. Lower the values when the text shrinks.
// Only another environment's peer link sees these, never an agent.
const PEER_LINK_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "t3_shared_task_activity",
  "t3_shared_scheduled_tasks",
  "t3_claim_scheduled_task_occurrence",
  "t3_shared_settings",
  "t3_link_back",
]);

// The tool list depends on the host, so each platform's is measured wherever the test runs.
const mcpToolListJson = (platform: NodeJS.Platform, includePeerTools = false) =>
  McpServer.McpServer.pipe(
    // The model sees these fields. outputSchema and annotations are protocol metadata.
    Effect.map((mcp) =>
      JSON.stringify(
        mcp.tools
          .filter(({ tool }) => includePeerTools || !PEER_LINK_ONLY_TOOLS.has(tool.name))
          .sort(({ tool: a }, { tool: b }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
          .map(({ tool }) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
      ),
    ),
    Effect.provide(
      McpHttpServer.layerTools.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(toolHandlerServices),
        Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
      ),
    ),
  );

it.effect("records each published MCP tool list revision", () =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const fingerprint = Effect.fnUntraced(function* (platform: NodeJS.Platform) {
      const tools = yield* mcpToolListJson(platform, true);
      return yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(stableStringify(JSON.parse(tools))),
      );
    });
    const published = catalogRevisions.at(-1);
    expect(
      {
        linux: yield* fingerprint("linux"),
        darwin: yield* fingerprint("darwin"),
        win32: yield* fingerprint("win32"),
      },
      "Append a revision when the published catalog changes. Existing tool names must keep accepting their previous inputs.",
    ).toEqual(published);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

interface PublishedInput {
  properties: Record<string, unknown>;
  required?: ReadonlyArray<string>;
}

// Keep hashing the original inputs so pinned catalogs can still send exactly those.
function withoutOptionalFields(input: PublishedInput, added: readonly string[]) {
  const properties = { ...input.properties };
  for (const field of added) {
    expect(properties[field]).toBeDefined();
    expect(input.required ?? []).not.toContain(field);
    delete properties[field];
  }
  return { ...input, properties };
}

it.effect("keeps previously published tool inputs available", () =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const list = yield* mcpToolListJson("win32", true);
    const tools = JSON.parse(list) as ReadonlyArray<{
      name: string;
      inputSchema: PublishedInput;
    }>;
    const inputContracts = yield* Effect.forEach(tools, ({ name, inputSchema }) => {
      let publishedSchema = inputSchema;
      const work = ["workKey", "kind", "round"];
      if (name === "delegate_task") {
        publishedSchema = withoutOptionalFields(inputSchema, [
          "reviewTarget",
          "worktreeCommit",
          ...work,
        ]);
      } else if (name === "t3_thread_launch") {
        publishedSchema = withoutOptionalFields(inputSchema, [
          "requiredWorktreeCommit",
          "reviewHead",
          ...work,
        ]);
      } else if (name === "create_threads") {
        publishedSchema = withoutOptionalFields(inputSchema, work);
        const threads = publishedSchema.properties.threads as { items: PublishedInput };
        publishedSchema.properties.threads = {
          ...threads,
          items: withoutOptionalFields(threads.items, work),
        };
      }
      return digest
        .digestHex(Digest.sha256, new TextEncoder().encode(stableStringify(publishedSchema)))
        .pipe(Effect.map((hash) => [name, hash] as const));
    });
    expect(
      Object.fromEntries(inputContracts),
      "Keep published input contracts unchanged and record every new tool. Introduce a new name for a changed contract.",
    ).toEqual(publishedInputs);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("agent context on every platform matches the committed budget", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const agentsMdPath = yield* (yield* Path.Path).fromFileUrl(
      new URL("../../../../AGENTS.md", import.meta.url),
    );
    const linux = yield* mcpToolListJson("linux");
    expect(
      yield* mcpToolListJson("darwin"),
      "macOS registers Linux's tools; give it its own budget value if that changes.",
    ).toBe(linux);
    const measured = {
      agentsMdBytes: (yield* fileSystem.readFile(agentsMdPath)).byteLength,
      claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
      codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
      mcpToolListJsonBytes: utf8Bytes(linux),
      windowsMcpToolListJsonBytes: utf8Bytes(yield* mcpToolListJson("win32")),
    };

    expect(
      measured,
      "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
    ).toEqual(budget);
  }).pipe(Effect.provide(NodeServices.layer)),
);

// A budget total lets one sentence copied onto many tools through once the number is raised.
const MAX_TOOLS_PER_SENTENCE = 5;
const MIN_SENTENCE_CHARS = 40;

// Descriptions nested in the input schema count: the repeated environmentId sentence lived there.
const schemaDescriptions = (node: unknown): string[] => {
  if (Array.isArray(node)) return node.flatMap(schemaDescriptions);
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === "description" && typeof value === "string" ? [value] : schemaDescriptions(value),
  );
};

const toolsBySentence = (descriptions: ReadonlyArray<readonly [string, string]>) => {
  const sentences = new Map<string, Set<string>>();
  for (const [name, description] of descriptions) {
    for (const raw of description.split(/(?<=[.!?])\s+/)) {
      const sentence = raw.trim();
      if (sentence.length < MIN_SENTENCE_CHARS) continue;
      const tools = sentences.get(sentence) ?? new Set<string>();
      tools.add(name);
      sentences.set(sentence, tools);
    }
  }
  return sentences;
};

it.effect("no description sentence is repeated on more than a few tools", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const sentences = toolsBySentence(
      mcp.tools
        .filter(({ tool }) => !PEER_LINK_ONLY_TOOLS.has(tool.name))
        .map(
          ({ tool }) =>
            [
              tool.name,
              [tool.description ?? "", ...schemaDescriptions(tool.inputSchema)].join(" "),
            ] as const,
        ),
    );
    const repeated = [...sentences]
      .filter(([, tools]) => tools.size > MAX_TOOLS_PER_SENTENCE)
      .map(
        ([sentence, tools]) => `"${sentence}" is on ${tools.size} tools: ${[...tools].join(", ")}`,
      );
    expect(
      repeated,
      `Move a sentence shared by more than ${MAX_TOOLS_PER_SENTENCE} tools into the shared server instructions instead of repeating it on each tool.`,
    ).toEqual([]);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

it("finds a sentence shared by tools", () => {
  const shared = "Pass the environment id of the machine this call should run on.";
  const sentences = toolsBySentence([
    ["a", `Does a. ${shared}`],
    ["b", `Does b. ${shared}`],
  ]);
  expect([...sentences.get(shared)!]).toEqual(["a", "b"]);
  expect(sentences.size).toBe(1);
});
