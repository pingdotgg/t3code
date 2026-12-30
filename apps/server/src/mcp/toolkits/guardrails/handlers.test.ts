import { Linter, type ESLint } from "eslint";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ThreadId,
  TurnItemId,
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
  makeTurnItem,
  turnItemUpdatedEvent,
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
          "definition": "54bbb81e",
          "description": "96b7aeff",
          "name": "guardrails_scan_changes",
          "title": "Scan changes for guardrails",
        },
        {
          "definition": "b3777c33",
          "description": "ae4d7c55",
          "name": "guardrails_trace_causes",
          "title": "Trace guardrail causes",
        },
        {
          "definition": "b3d10400",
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
        ignorePaths: ["skip.js"],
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
        turnItemUpdatedEvent(
          "observed",
          makeTurnItem(threadId, TurnItemId.make("activity"), now, {
            type: "command_execution",
            input: "cat app/AGENTS.md",
            exitCode: 0,
          }),
        ),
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
    yield* sink.write({
      events: Array.from({ length: 9 }, (_, i) =>
        messageUpdatedEvent(
          "update" + i,
          makeMessage(
            threadId,
            MessageId.make("update" + i),
            DateTime.add(now, { seconds: i + 1 }),
            { role: "user", text: "Correction " + i },
          ),
        ),
      ),
    });
    const corrected = decodeScan(
      (yield* call("guardrails_scan_changes", { threadIds: [threadId] })).structuredContent,
    );
    expect(corrected.threadContext[0]?.userPrompts).toEqual([
      "Show results. token=[redacted]",
      ...Array.from({ length: 5 }, (_, i) => "Correction " + (4 + i)),
    ]);
    const trace = decodeTrace(
      (yield* call("guardrails_trace_causes", {
        ref: "HEAD",
        samplePaths: ["app/index.js"],
        keywords: ["reason"],
        threadIds: [threadId],
      })).structuredContent,
    );
    expect(trace.causes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ surface: "instructions", path: "app/AGENTS.md", line: 2 }),
        expect.objectContaining({
          surface: "thread_history",
          path: "activity/activity",
          provenance: "instruction_triggered",
        }),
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
    const allRules = [
      "no-guard-test-files",
      "no-source-scraping-tests",
      "no-exact-api-key-pins",
      "no-banned-imports",
    ];
    const plugin = decodeExport(
      (yield* call("guardrails_export_rules", {
        scopePath: "app",
        rules: allRules,
        bannedImports: ["other"],
      })).structuredContent,
    );
    expect(plugin.grandfatheredFilesByRule["no-guard-test-files"]).toEqual(["old-guard.test.js"]);
    const shell = decodeExport(
      (yield* call("guardrails_export_rules", {
        scopePath: "app",
        stack: "hygiene-sh",
        rules: allRules,
        bannedImports: ["other"],
      })).structuredContent,
    );
    expect(yield* git("status", "--porcelain")).toBe(before);
    const file = shell.filesToCreate[0]!;
    const module = plugin.filesToCreate[0]!;
    yield* write(file.path, file.content);
    yield* write(module.path, module.content);
    const root = yield* fs.realPath(cwd + "/app");
    const url = NodeURL.pathToFileURL(root + "/guardrails.mjs").href;
    const generated = yield* Effect.promise(
      () => import(/* @vite-ignore */ url) as Promise<{ default: ESLint.Plugin }>,
    );
    const linter = new Linter({ cwd: root });
    const lint = (name: string, text: string) =>
      linter
        .verify(
          text,
          [
            {
              plugins: { guardrails: generated.default },
              rules: Object.fromEntries(allRules.map((r) => ["guardrails/" + r, "error"])),
            },
          ],
          { filename: root + "/" + name },
        )
        .map((m) => [m.ruleId, m.line]);
    const check = runner.run({ command: "sh", args: [file.path], cwd });
    for (const [name, source] of [
      ["old-guard.test.js", "readFileSync('src/foo.js');"],
      ["index.js", "import 'old.lib';"],
      ["real-guard.js", "export const ok=true;"],
      [
        "real-guard.test.js",
        `import "./real-guard.js";
// require("other")
/* readFileSync('src/foo.js') */
const text = "expect(Object.keys(x).sort()).toEqual([]);";
readFileSync("fixtures/a.json");`,
      ],
    ] as const) {
      yield* write("app/" + name, source);
      expect(lint(name, source)).toEqual([]);
    }
    const clean = yield* check;
    expect(clean.code, clean.stderr).toBe(0);
    const fixtures = [
      ["new-guard.test.js", "const ok = true;", 1, "no-guard-test-files"],
      [
        "read.test.js",
        "const file='src/a.ts';\nfs.promises.readFile(\n file\n);",
        2,
        "no-source-scraping-tests",
      ],
      [
        "pin.test.js",
        "expect(\n Object.keys(x)\n .sort()).toEqual([]);",
        2,
        "no-exact-api-key-pins",
      ],
      [
        "sql.test.js",
        "sql.match(/`[^`]+`/g);\nassert.equal(Object.keys(fields).sort(), []);",
        2,
        "no-exact-api-key-pins",
      ],
      ["import.js", "\nimport {\n  foo\n} from 'other';", 2, "no-banned-imports"],
      ["dynamic.js", "\nimport(\n 'other'\n);", 2, "no-banned-imports"],
      ["required.js", "\nrequire('old.lib');", 2, "no-banned-imports"],
    ] as const;
    for (const [name, source, line, rule] of fixtures) {
      yield* write("app/" + name, source);
      expect(lint(name, source), name).toEqual([["guardrails/" + rule, line]]);
    }
    const failure = yield* check;
    expect(failure.code).toBe(1);
    for (const [name, , line, rule] of fixtures)
      expect(failure.stderr).toContain(name + ":" + line + ": " + rule);
    yield* write(".t3/guardrails.json", JSON.stringify({ ignorePaths: ["app"] }));
    yield* write("skip.js", "blockInput();");
    yield* write("app/untracked.js", "blockInput();\n");
    yield* fs.writeFile(cwd + "/app/binary.test.js", new Uint8Array([0xff, 0, 0x80]));
    yield* fs.symlink("untracked.js", cwd + "/app/linked.js");
    const local = decodeScan((yield* call("guardrails_scan_changes", {})).structuredContent);
    expect(local.findings.some((f) => f.id === "local" && f.path === "app/untracked.js")).toBe(
      true,
    );
    expect(local.ignoredFiles).toBe(1);
    expect(local.warnings.join(" ")).toMatch(/guardrails.json changed/);
    expect(local.warnings.join(" ")).toMatch(/symlink, binary/);
    expect(local.findings.some((f) => f.path === "app/linked.js")).toBe(false);
    yield* git("add", ".t3/guardrails.json", "app/binary.test.js");
    yield* git("commit", "-qm", "staged");
    const range = decodeScan(
      (yield* call("guardrails_scan_changes", { baseRef: "HEAD~1", mergeBase: true }))
        .structuredContent,
    );
    expect(range.diffSpec).toBe("HEAD~1...HEAD");
    expect(range.findings.map((f) => f.id)).toEqual(["local"]);
    expect(range.warnings.join(" ")).toContain("base configuration");
    yield* git("rm", "-q", ".t3/guardrails.json");
    yield* git("commit", "-qm", "no config");
    const partial = decodeTrace(
      (yield* call("guardrails_trace_causes", {
        ref: "HEAD",
        samplePaths: ["app/index.js"],
        keywords: ["reason"],
      })).structuredContent,
    );
    expect(partial.truncated).toBe(true);
    expect(partial.causes.map((c) => c.path)).toEqual(
      expect.arrayContaining(["app/AGENTS.md", "app/old-guard.test.js"]),
    );
    expect((yield* call("guardrails_export_rules", { ref: "HEAD" })).isError).toBe(true);
    const scoped = decodeTrace(
      (yield* call("guardrails_trace_causes", { ref: "HEAD", categories: ["blind_logging"] }))
        .structuredContent,
    );
    expect(scoped.truncated).toBe(false);
    for (const scopePath of ["../other", "C:/outside", "./D:escape"]) {
      const rejected = yield* call("guardrails_export_rules", { scopePath });
      expect(JSON.stringify(rejected.content)).toContain("invalid_request");
    }
    const gitFailure = yield* call("guardrails_scan_changes", { baseRef: "missing-branch" });
    expect(JSON.stringify(gitFailure.content)).toContain("orchestration_error");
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
        if ("maxFindings" in args) expect(JSON.stringify(invalid.content)).toContain("maxFindings");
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
