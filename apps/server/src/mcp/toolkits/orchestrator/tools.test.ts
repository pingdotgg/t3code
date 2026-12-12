import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, type SkillTarget, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SkillHost from "../../../skills/SkillHost.ts";
import * as SkillManager from "../../../skills/SkillManager.ts";
import * as SkillPackages from "../../../skills/SkillPackages.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import * as OrchestratorHandlers from "./handlers.ts";
import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("validates agent view and edit parameters", () => {
  const inspect = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.inspect_skill.parametersSchema,
  );
  expect(Exit.isSuccess(inspect({ inspection: { type: "view", id: "review" } }))).toBe(true);
  expect(Exit.isSuccess(inspect({ inspection: { type: "view", path: "/tmp/skill" } }))).toBe(true);
  expect(Exit.isFailure(inspect({ inspection: { type: "view" } }))).toBe(true);
  expect(
    Exit.isFailure(inspect({ inspection: { type: "view", id: "review", path: "/tmp/skill" } })),
  ).toBe(true);
  expect(
    Exit.isSuccess(
      inspect({
        inspection: { type: "view", id: "review", file: "SKILL.md", startLine: 2, maxLines: 20 },
      }),
    ),
  ).toBe(true);
  expect(
    Exit.isFailure(inspect({ inspection: { type: "view", id: "review", startLine: 0 } })),
  ).toBe(true);
  expect(
    Exit.isFailure(inspect({ inspection: { type: "view", id: "review", maxLines: 2001 } })),
  ).toBe(true);

  const manage = Schema.decodeUnknownExit(OrchestratorToolkit.tools.manage_skills.parametersSchema);
  const edit = { type: "edit", id: "review", digest: "digest", content: "text" };
  expect(Exit.isSuccess(manage({ operation: edit }))).toBe(true);
  expect(Exit.isSuccess(manage({ operation: { ...edit, file: "notes.txt" } }))).toBe(true);
  expect(
    Exit.isSuccess(
      manage({
        operation: {
          type: "edit",
          id: "review",
          digest: "digest",
          oldText: "a",
          newText: "b",
          replaceAll: true,
        },
      }),
    ),
  ).toBe(true);
  for (const operation of [
    { ...edit, oldText: "a" },
    { ...edit, oldText: "a", newText: "b" },
    { ...edit, replaceAll: true },
    { type: "edit", id: "review", digest: "digest", delete: true, file: "SKILL.md" },
    { type: "edit", id: "review", digest: "digest", delete: true },
    { type: "edit", id: "review", digest: "digest", delete: true, file: "" },
    { type: "edit", id: "review", digest: "digest", oldText: "", newText: "b" },
    {
      type: "edit",
      id: "review",
      digest: "digest",
      oldText: "x".repeat(256 * 1024 + 1),
      newText: "b",
    },
    {
      type: "edit",
      id: "review",
      digest: "digest",
      oldText: "a",
      newText: "x".repeat(256 * 1024 + 1),
    },
    {
      type: "copy",
      name: "internal",
      directory: "/tmp/skills",
      digest: "digest",
      workKey: "work",
    },
  ])
    expect(Exit.isFailure(manage({ operation })), JSON.stringify(operation)).toBe(true);
  expect(
    Exit.isFailure(
      manage({ operation: { type: "batch", operations: [edit, { ...edit, file: "notes.txt" }] } }),
    ),
  ).toBe(true);
  expect(
    Exit.isFailure(
      manage({
        operation: {
          type: "batch",
          operations: [
            { type: "copy", name: "internal", directory: "/tmp", digest: "d", workKey: "w" },
          ],
        },
      }),
    ),
  ).toBe(true);
  expect(
    Exit.isSuccess(
      manage({
        operation: {
          type: "source.save",
          source: {
            id: "local",
            label: "Local",
            kind: "local",
            enabled: true,
            executable: "",
            registry: "",
          },
        },
      }),
    ),
  ).toBe(true);
});

const fullAccessThreadId = ThreadId.make("thread:mcp-skills-full");
const supervisedThreadId = ThreadId.make("thread:mcp-skills-supervised");
const shells = new Map([
  [fullAccessThreadId, liveThreadShell(fullAccessThreadId)],
  [supervisedThreadId, liveThreadShell(supervisedThreadId, { runtimeMode: "approval-required" })],
]);
const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const clientCaller = (
  access: "read-only" | "approval-required" | "auto" | "full-access",
  linked?: boolean,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access, linked },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

type SkillManagerService = (typeof SkillManager.SkillManager)["Service"];

const handlerLayer = (manager: SkillManagerService) =>
  McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(SkillManager.SkillManager, manager),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
        }),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ThreadHandoff.ThreadHandoff)({}),
        Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
      ),
    ),
  );

type ServerLayer = ReturnType<typeof handlerLayer>;

const call = (
  layer: ServerLayer,
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      Effect.sync(() => content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((text) => JSON.parse(text) as unknown),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
    Effect.provide(layer),
  );

const failureCode = (outcome: unknown) =>
  typeof outcome === "object" && outcome !== null && "code" in outcome
    ? (outcome as { code: string }).code
    : undefined;

const skillHarness = (fs: FileSystem.FileSystem, directory: string, source: string) => {
  const target = `${directory}/agent/skills`;
  const busy = Ref.make(false);
  const refreshed = Ref.make<ReadonlyArray<SkillTarget>>([]);
  return Effect.gen(function* () {
    const busyRef = yield* busy;
    const refreshedRef = yield* refreshed;
    const dependencies = yield* Layer.build(
      Layer.mergeAll(
        ServerSettings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: true }),
        SkillPackages.layer,
        Layer.succeed(SkillHost.SkillHost, {
          targets: Effect.succeed([
            { id: "fixture", label: "Fixture", directory: target },
          ] satisfies ReadonlyArray<SkillTarget>),
          discovered: Effect.succeed([]),
          busy: Ref.get(busyRef),
          refresh: (bindings) => Ref.set(refreshedRef, bindings),
        }),
        Sqlite.layerMemory,
      ).pipe(Layer.provideMerge(ServerConfig.layerTest(directory, directory))),
    );
    const manager = Context.get(
      yield* Layer.build(
        SkillManager.layer.pipe(Layer.provide(Layer.succeedContext(dependencies))),
      ),
      SkillManager.SkillManager,
    );
    yield* manager.mutate({
      type: "install",
      sourceId: "local",
      locator: source,
      skill: "",
      targetIds: ["fixture"],
    });
    yield* manager.drain;
    return { manager, target, refreshed: refreshedRef, busy: busyRef };
  });
};

it.effect("reads and edits a managed skill end to end through MCP", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-mcp-" });
    const source = `${directory}/source`;
    yield* fs.makeDirectory(source, { recursive: true });
    yield* fs.writeFileString(
      `${source}/SKILL.md`,
      `---\nname: review\ndescription: Review a change\n---\n${Array.from(
        { length: 6 },
        (_, index) => `line-${index + 1}\n`,
      ).join("")}`,
    );
    const { manager, target, refreshed } = yield* skillHarness(fs, directory, source);
    const layer = handlerLayer(manager);
    const fullAccess = threadCaller(fullAccessThreadId);

    const listed = (yield* call(layer, "list_managed_skills", fullAccess)) as {
      skills: ReadonlyArray<{ id: string; activeDigest: string }>;
    };
    expect(listed.skills).toHaveLength(1);
    const { id, activeDigest } = listed.skills[0]!;

    const paged = (yield* call(layer, "inspect_skill", fullAccess, {
      inspection: { type: "view", id, file: "SKILL.md", startLine: 5, maxLines: 2 },
    })) as { files: ReadonlyArray<{ path: string; after: string }>; truncated: boolean };
    expect(paged.files.find((file) => file.path === "SKILL.md")?.after).toBe("line-1\nline-2\n");
    expect(paged.truncated).toBe(true);

    const first = (yield* call(layer, "manage_skills", fullAccess, {
      operation: {
        type: "edit",
        id,
        digest: activeDigest,
        content: "---\nname: review\ndescription: First edit\n---\nfirst\n",
      },
    })) as { queued: boolean; digest: string };
    expect(first.queued).toBe(false);
    expect(first.digest).not.toBe(activeDigest);
    expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toContain("first");

    const second = (yield* call(layer, "manage_skills", fullAccess, {
      operation: { type: "edit", id, digest: first.digest, oldText: "first", newText: "second" },
    })) as { queued: boolean; digest: string };
    expect(second.queued).toBe(false);
    expect(second.digest).not.toBe(first.digest);

    const viewed = (yield* call(layer, "inspect_skill", fullAccess, {
      inspection: { type: "view", id },
    })) as { files: ReadonlyArray<{ path: string; after: string }> };
    expect(viewed.files.find((file) => file.path === "SKILL.md")?.after).toContain("second");
    expect((yield* Ref.get(refreshed)).map((entry) => entry.id)).toContain("fixture");

    // A discovered, unmanaged package is readable by path without touching managed state.
    const unmanaged = `${directory}/unmanaged`;
    yield* fs.makeDirectory(unmanaged, { recursive: true });
    yield* fs.writeFileString(
      `${unmanaged}/SKILL.md`,
      "---\nname: external\ndescription: External skill\n---\nPreview only\n",
    );
    const preview = (yield* call(layer, "inspect_skill", fullAccess, {
      inspection: { type: "view", path: `${unmanaged}/SKILL.md` },
    })) as { name: string; files: ReadonlyArray<{ path: string; after: string }> };
    expect(preview.name).toBe("external");
    expect(preview.files.find((file) => file.path === "SKILL.md")?.after).toContain("Preview only");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("denies skill tools to callers without full access", () =>
  Effect.gen(function* () {
    const manager = Context.get(
      yield* Layer.build(Layer.mock(SkillManager.SkillManager)({})),
      SkillManager.SkillManager,
    );
    const layer = handlerLayer(manager);
    const cases = [
      threadCaller(supervisedThreadId),
      clientCaller("read-only"),
      clientCaller("approval-required", true),
      clientCaller("auto", true),
    ];
    for (const scope of cases) {
      const inspected = yield* call(layer, "inspect_skill", scope, {
        inspection: { type: "view", path: "/tmp/skill" },
      });
      expect(failureCode(inspected)).toBe("capability_denied");
      const managed = yield* call(layer, "manage_skills", scope, {
        operation: { type: "refresh" },
      });
      expect(failureCode(managed)).toBe("capability_denied");
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("returns edit diagnostics for stale digests and missing replacement text", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-mcp-errors-" });
    const source = `${directory}/source`;
    yield* fs.makeDirectory(source, { recursive: true });
    yield* fs.writeFileString(
      `${source}/SKILL.md`,
      "---\nname: review\ndescription: Review a change\n---\nReview it.\n",
    );
    const { manager } = yield* skillHarness(fs, directory, source);
    const layer = handlerLayer(manager);
    const fullAccess = threadCaller(fullAccessThreadId);
    const listed = (yield* call(layer, "list_managed_skills", fullAccess)) as {
      skills: ReadonlyArray<{ id: string; activeDigest: string }>;
    };
    const { id, activeDigest } = listed.skills[0]!;

    const stale = yield* call(layer, "manage_skills", fullAccess, {
      operation: { type: "edit", id, digest: "0".repeat(64), content: "x" },
    });
    expect(failureCode(stale)).toBe("orchestration_error");
    expect(JSON.stringify(stale)).toContain("Expected digest");

    const missing = yield* call(layer, "manage_skills", fullAccess, {
      operation: { type: "edit", id, digest: activeDigest, oldText: "absent", newText: "x" },
    });
    expect(failureCode(missing)).toBe("orchestration_error");
    expect(JSON.stringify(missing)).toContain("was not found");
    expect(yield* fs.readFileString(`${directory}/agent/skills/review/SKILL.md`)).toContain(
      "Review it.",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
