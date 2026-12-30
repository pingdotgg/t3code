import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as Support from "../../../../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
} from "../../../../testkit/PersistenceFixtures.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import { ScanResult, TraceResult, ExportResult } from "../../../guardrails/schemas.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as McpCallBudget from "../../McpCallBudget.ts";

const support = Support.makeMcpTestBaseLayer({ name: "guardrails" });
const layer = McpHttpServer.layerGuardrailsToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(BotThreads.layer),
  Layer.provideMerge(support),
);
const threadId = ThreadId.make("thread:audit");
const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-local"),
  requestNamespace: "test",
  issuedAt: 0,
  thread: { threadId, providerInstanceId: TEST_PROVIDER_INSTANCE_ID, providerSessionId: "audit" },
  client: undefined,
  capabilities: new Set(["orchestration"]),
};
const clientInfo = { name: "audit", version: "1" };
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientInfo,
  clientCapabilities: {},
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});

const call = Effect.fn("test.guardrails.call")(function* (
  name: string,
  args: Record<string, unknown>,
  scope = invocation,
) {
  const server = yield* McpServer.McpServer;
  const result = yield* server
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  if (!result.isError)
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: JSON.stringify(result.structuredContent),
    });
  return result;
});
const decodeScan = Schema.decodeUnknownSync(ScanResult);
const decodeTrace = Schema.decodeUnknownSync(TraceResult);
const decodeExport = Schema.decodeUnknownSync(ExportResult);
const hash = (text: string) => {
  let n = 0x811c9dc5;
  for (const c of text) n = Math.imul(n ^ c.charCodeAt(0), 0x01000193);
  return (n >>> 0).toString(16);
};

it.effect("advertises stable, strict and documented read-only tools only after discovery", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tools = server.tools.map(({ tool }) => tool);
    const exposure = McpToolExposure.make(
      () => tools.map((t) => ({ ...t, description: t.description ?? "" })),
      () => Effect.void,
    );
    expect(new Set(tools.map((t) => t.name)).size).toBe(3);
    expect(JSON.stringify(tools).length).toBeLessThan(80000);
    for (const t of tools) {
      expect(exposure.isListed("test", t.name)).toBe(false);
      expect(t.name).toMatch(/^guardrails_[a-z]+_[a-z]+$/);
      expect(t.name.length).toBeLessThanOrEqual(64);
      expect(t.description?.length).toBeGreaterThanOrEqual(40);
      expect(t.description?.length).toBeLessThanOrEqual(1500);
      expect(JSON.stringify(t)).not.toMatch(
        /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\u00ad]|<important>|ignore previous instructions/iu,
      );
      expect(t.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(t.outputSchema).toMatchObject({ type: "object" });
      for (const prop of Object.values(t.inputSchema.properties ?? {})) {
        expect(prop).toMatchObject({ description: expect.stringMatching(/\S/) });
      }
      expect(t.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    expect((yield* exposure.search("test", "guardrails")).tools).toHaveLength(3);
    expect(
      tools.map((t) => ({
        name: t.name,
        title: t.title,
        description: hash(t.description ?? ""),
        definition: hash(JSON.stringify(t)),
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "definition": "bb59a613",
          "description": "96b7aeff",
          "name": "guardrails_scan_changes",
          "title": "Scan changes for guardrails",
        },
        {
          "definition": "3e0838a1",
          "description": "ae4d7c55",
          "name": "guardrails_trace_causes",
          "title": "Trace guardrail causes",
        },
        {
          "definition": "303c5991",
          "description": "1bc3579f",
          "name": "guardrails_export_rules",
          "title": "Export guardrail lint rules",
        },
      ]
    `);
  }).pipe(Effect.provide(layer)),
);

it.live("audits Git snapshots, thread prompts and delegates through the registered handlers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const runner = yield* ProcessRunner.ProcessRunner;
    const git = Effect.fn("test.git")(function* (...args: string[]) {
      const result = yield* runner.run({
        command: "git",
        cwd,
        args: [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.org",
          ...args,
        ],
      });
      expect(result.code, result.stderr).toBe(0);
      return result.stdout;
    });
    const write = (file: string, text: string) => fs.writeFileString(cwd + "/" + file, text);
    yield* git("init", "-q");
    yield* fs.makeDirectory(cwd + "/app");
    yield* fs.makeDirectory(cwd + "/.t3");
    yield* write(
      ".t3/guardrails.json",
      JSON.stringify({
        bannedImports: ["old.lib"],
        extraPatterns: [
          {
            id: "local",
            category: "unasked_friction",
            pattern: "blockInput\\(",
            title: "Local",
            reason: "Review",
          },
        ],
      }),
    );
    yield* write("app/eslint.config.mjs", "export default [];\n");
    yield* write("app/AGENTS.md", "Policy\nEvery edit must require a reason.\n");
    yield* write("app/old-guard.test.js", "readFileSync('src/foo.js');\n");
    yield* write("app/index.js", "import 'old.lib';\n");
    yield* git("add", ".");
    yield* git("commit", "-qm", "base");
    yield* write("app/AGENTS.md", "Updated\n");
    yield* write("app/index.js", "import 'old.lib';\nblockInput();\n");
    yield* git("add", "app/index.js");
    yield* write(
      "app/index.js",
      "import 'old.lib';\nblockInput();\nif (user.viewAs) return denied();\n",
    );
    const before = yield* git("status", "--porcelain");
    const sink = yield* EventSink.EventSinkV2;
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
    const child = ThreadId.make("thread:reviewer");
    const thread = makeThread(threadId, now, {
      worktreePath: cwd,
      pullRequests: [
        {
          host: "github.com",
          repository: "org/app",
          number: 42,
          url: "https://github.com/org/app/pull/42",
          source: "manual",
          linkedAt: "2026-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("parent", thread),
        threadCreatedEvent(
          "child",
          makeThread(child, now, {
            title: "Review",
            lineage: {
              parentThreadId: threadId,
              rootThreadId: threadId,
              relationshipToParent: "subagent",
            },
          }),
        ),
        messageUpdatedEvent(
          "prompt",
          makeMessage(threadId, MessageId.make("prompt"), now, {
            role: "user",
            text: "Show results. token=private-example",
          }),
        ),
        messageUpdatedEvent(
          "feedback",
          makeMessage(child, MessageId.make("feedback"), now, {
            text: "You must add a reason validator.",
          }),
        ),
        {
          type: "subagent.updated",
          id: EventId.make("task"),
          threadId,
          occurredAt: now,
          payload: {
            id: NodeId.make("task"),
            threadId,
            runId: null,
            parentNodeId: NodeId.make("node"),
            origin: "app_owned",
            createdBy: "agent",
            driver: TEST_PROVIDER_DRIVER,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            providerThreadId: null,
            childThreadId: child,
            nativeTaskRef: null,
            prompt: "Review",
            title: "Review",
            model: null,
            status: "completed",
            result: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    const scan = yield* call("guardrails_scan_changes", {
      paths: ["app/index.js"],
      threadIds: [threadId, "missing"],
    });
    expect(scan.isError, JSON.stringify(scan.content)).toBe(false);
    const result = decodeScan(scan.structuredContent);
    expect(result.findings.map((f) => f.id)).toEqual(["local", "role-gate"]);
    expect(result.threadContext).toMatchObject([
      {
        provider: "codex",
        userPrompts: ["Show results. token=[redacted]"],
        pullRequests: [{ repository: "org/app", number: 42 }],
      },
    ]);
    expect(result.warnings).toHaveLength(1);
    const trace = decodeTrace(
      (yield* call("guardrails_trace_causes", {
        ref: "HEAD",
        samplePaths: ["app/index.js"],
        threadIds: [threadId],
      })).structuredContent,
    );
    expect(trace.causes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ surface: "instructions", path: "app/AGENTS.md", line: 2 }),
        expect.objectContaining({
          surface: "thread_history",
          threadId: child,
          provenance: "reviewer_demanded",
        }),
        expect.objectContaining({ surface: "repo_precedent", path: "app/old-guard.test.js" }),
      ]),
    );
    const output = decodeExport(
      (yield* call("guardrails_export_rules", {
        scopePath: "app",
        ref: "HEAD",
        bannedImports: ["other"],
      })).structuredContent,
    );
    expect(output.detectedStack).toBe("eslint");
    expect(output.grandfatheredFilesByRule).toEqual({
      "no-guard-test-files": ["old-guard.test.js"],
      "no-source-scraping-tests": ["old-guard.test.js"],
      "no-banned-imports": ["index.js"],
      "no-exact-api-key-pins": [],
    });
    const strict = decodeExport(
      (yield* call("guardrails_export_rules", {
        scopePath: "app",
        ref: "HEAD",
        rules: ["no-guard-test-files"],
        grandfatherExisting: false,
      })).structuredContent,
    );
    expect(strict.grandfatheredFilesByRule).toEqual({ "no-guard-test-files": [] });
    const shell = decodeExport(
      (yield* call("guardrails_export_rules", {
        scopePath: "app",
        stack: "hygiene-sh",
        bannedImports: ["other"],
      })).structuredContent,
    );
    expect(yield* git("status", "--porcelain")).toBe(before);
    const file = shell.filesToCreate[0]!;
    yield* write(file.path, file.content);
    const check = runner.run({ command: "sh", args: [file.path], cwd });
    expect((yield* check).code).toBe(0);
    yield* write(
      "app/new-guard.test.js",
      "import 'other';\nexpect(Object.keys(x).sort()).toEqual([]);",
    );
    const failure = yield* check;
    expect(failure.code).toBe(1);
    expect(failure.stderr).toContain("no-banned-imports");
    expect(failure.stderr).toContain("no-exact-api-key-pins");
    expect(failure.stderr).toContain("no-guard-test-files");
    yield* git("commit", "-qm", "staged");
    const range = decodeScan(
      (yield* call("guardrails_scan_changes", { baseRef: "HEAD~1", mergeBase: true }))
        .structuredContent,
    );
    expect(range.diffSpec).toBe("HEAD~1...HEAD");
    expect(range.findings.map((f) => f.id)).toEqual(["local"]);
    const invalid = yield* call("guardrails_scan_changes", { headRef: "HEAD" });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain("baseRef");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects unknown keys, invalid limits, outside clients and over-budget calls without echoing arguments",
  () =>
    Effect.gen(function* () {
      for (const args of [{ maxFindings: 201 }, { other: "private-example" }]) {
        const invalid = yield* call("guardrails_scan_changes", args);
        expect(invalid.isError).toBe(true);
        expect(JSON.stringify(invalid.content)).toContain("invalid_request");
        expect(JSON.stringify(invalid.content)).not.toContain("private-example");
      }
      const denied = yield* Effect.flip(
        call(
          "guardrails_export_rules",
          {},
          {
            ...invocation,
            thread: undefined,
            client: { sessionId: "outside", label: "outside", access: "read-only" },
          },
        ),
      );
      expect(denied.message).toContain("not found");
      const budget = McpCallBudget.makeCallBudget(1);
      const audit = call("guardrails_trace_causes", {}).pipe(
        Effect.provideService(McpCallBudget.McpCallBudget, budget),
      );
      yield* call("guardrails_trace_causes", { maxCauses: 0 }).pipe(
        Effect.provideService(McpCallBudget.McpCallBudget, budget),
      );
      expect(JSON.stringify((yield* audit).content)).toContain("rate_limited");
    }).pipe(Effect.provide(layer)),
);
