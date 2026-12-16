// An agent step naming its MCP servers (`mcpServers`) launches its new thread with every other server the project has
// turned off (apps/server/src/fork/botTools.ts), on an agent whose MCP wall holds; on any other it's refused before
// launch. One that names none launches as before.
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { LIMITED_AT_LAUNCH } from "../fork/botTools.ts";
import { ClaudeManagedMcpConfig } from "../fork/claudeMcpWall.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import { WorkflowForge, unavailable } from "./WorkflowForge.ts";

const projectId = ProjectId.make("project-1");

it.effect(
  "a launch naming its MCP servers turns the project's others off on Invincible-Agent and Claude Code, is refused on Antigravity, and one naming none launches as before",
  () =>
    Effect.gen(function* () {
      const launched: Array<Record<string, unknown>> = [];
      // Set while a step is asked for again after a crash: its thread was already accepted.
      let alreadyStarted = false;
      const layer = WorkflowAgentThreads.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.sync(() => (alreadyStarted ? ({ deletedAt: null } as never) : null)),
            }),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: (input) =>
                Effect.suspend(() => {
                  launched.push({ ...input });
                  return Effect.die(new Error("not launched: the test reads the launch alone"));
                }),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getByWorkspaceRoot: () => Effect.succeedSome({ id: projectId } as never),
              getById: () => Effect.succeedSome({ id: projectId } as never),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                },
                {
                  driver: ProviderDriverKind.make("acpRegistry"),
                  instanceId: ProviderInstanceId.make("ia"),
                },
                {
                  driver: ProviderDriverKind.make("antigravity"),
                  instanceId: ProviderInstanceId.make("antigravity"),
                },
                {
                  driver: ProviderDriverKind.make("codex"),
                  instanceId: ProviderInstanceId.make("codex"),
                },
              ] as never),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                mcpServers: {
                  github: { enabled: true, transport: { type: "stdio", command: "github-mcp" } },
                  search: { enabled: true, transport: { type: "stdio", command: "search-mcp" } },
                  mail: { enabled: false, transport: { type: "stdio", command: "mail-mcp" } },
                },
                providerInstances: {
                  ia: { driver: "acpRegistry", config: { agentId: "invincible-agent" } },
                },
              } as never),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed("env-a" as never),
            }),
            Layer.mock(PeerLinks.PeerLinks)({ disabled: "Linked environments are off." }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({}),
            Layer.succeed(WorkflowForge, unavailable),
            Layer.mock(ThreadIssueService.ThreadIssueService)({}),
            NodeCrypto.layer,
          ),
        ),
      );
      const start = (key: string, instanceId: string, mcpServers?: ReadonlyArray<string>) =>
        Effect.flatMap(WorkflowAgents, (agents) =>
          agents
            .start({
              key,
              origin: { runId: "run-1", workflow: "bot", step: "thread" },
              title: "@docs: audit",
              prompt: "Open.",
              outputSchema: undefined,
              model: { instanceId, model: "m" },
              project: "/work/app",
              environment: undefined,
              thread: undefined,
              launch: mcpServers === undefined ? { runtimeMode: "full-access" } : { mcpServers },
            })
            .pipe(Effect.exit),
        );
      const [narrowed, claude, refused, plain, recovered] = yield* Effect.provide(
        Effect.all([
          start("run-1/thread/0", "ia", ["github"]),
          start("run-1/thread/1", "claudeAgent", ["github"]),
          start("run-1/thread/2", "antigravity", ["github"]),
          start("run-1/thread/3", "claudeAgent"),
          Effect.suspend(() => {
            alreadyStarted = true;
            return start("run-1/thread/4", "antigravity", ["github"]);
          }),
        ]).pipe(Effect.provideService(ClaudeManagedMcpConfig, () => false)),
        layer,
      );
      // On a host whose administrator-managed MCP config forbids strict, Claude holds no wall: refused.
      alreadyStarted = false;
      const [managed, codexManaged, codexPlain] = yield* Effect.provide(
        Effect.all([
          start("run-1/thread/5", "claudeAgent", ["github"]).pipe(
            Effect.provideService(ClaudeManagedMcpConfig, () => true),
          ),
          // Codex is refused whatever the host's config.
          start("run-1/thread/6", "codex", ["github"]).pipe(
            Effect.provideService(ClaudeManagedMcpConfig, () => true),
          ),
          start("run-1/thread/7", "codex", ["github"]).pipe(
            Effect.provideService(ClaudeManagedMcpConfig, () => false),
          ),
        ]),
        layer,
      );
      const walled = {
        mcpServers: {
          search: false,
          mail: false,
          [LIMITED_AT_LAUNCH]: false,
          "*allowed:github": true,
        },
      };
      assert.deepStrictEqual(launched[0]?.toolOverrides, walled);
      assert.deepStrictEqual(launched[1]?.toolOverrides, walled);
      // Antigravity also loads MCP servers of its own: refused, and nothing launched for it.
      assert.isTrue(Exit.isFailure(refused));
      const why = String(Exit.isFailure(refused) ? refused.cause : "");
      assert.include(why, "can't be enforced");
      assert.include(why, "run the step on Invincible-Agent or Claude Code");
      assert.isFalse("toolOverrides" in (launched[2] ?? {}));
      assert.isTrue(Exit.isFailure(narrowed) && Exit.isFailure(claude) && Exit.isFailure(plain));
      // A step asked for again after its thread was accepted goes on to recover that turn, not to be refused.
      assert.isTrue(Exit.isFailure(recovered));
      assert.notInclude(
        String(Exit.isFailure(recovered) ? recovered.cause : ""),
        "can't be enforced",
      );
      assert.isTrue(Exit.isFailure(managed));
      assert.include(String(Exit.isFailure(managed) ? managed.cause : ""), "managed-mcp.json");
      for (const refusedCodex of [codexManaged, codexPlain]) {
        assert.include(
          String(Exit.isFailure(refusedCodex) ? refusedCodex.cause : ""),
          "can't be enforced",
        );
      }
      assert.strictEqual(launched.length, 4);
    }),
);
