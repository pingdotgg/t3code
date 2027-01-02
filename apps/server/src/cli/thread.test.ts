// oxlint-disable effecttsgo/node-builtin-import -- Junction fixtures work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import { vi } from "vite-plus/test";

import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  launchModelSelection,
  readLatestMessages,
  resolveProject,
  threadCommand,
  ThreadToolSessionConnector,
  type ThreadTools,
  waitForRun,
} from "./thread.ts";

const provideToolSession = (call: McpToolSession["call"]) =>
  Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call }));

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

const listKeepsDelegatedThreads = (knowsFilter: boolean, expectedCalls: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = { ...item("child"), parentThreadId: "root", relationshipToParent: "subagent" };
    let calls = 0;
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list") {
          calls += 1;
          if (!knowsFilter && "excludeLocalSubagents" in args)
            return Effect.succeed({
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Invalid parameters for tool 't3_thread_list': Unknown argument "excludeLocalSubagents". Accepted arguments: projectId, includeSubagents, cursor, limit.`,
                },
              ],
            });
          const all = args.includeSubagents
            ? args.excludeLocalSubagents === true
              ? [root, delegated]
              : [root, subagent, delegated]
            : [root];
          const cursor = Number(args.cursor);
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: all.slice(cursor, cursor + 2),
              nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
              total: all.length,
            },
          });
        }
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated"],
    );
    assert.equal(calls, expectedCalls);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

it.effect("list skips pages of local subagents and keeps delegated threads", () =>
  listKeepsDelegatedThreads(true, 1),
);

it.effect("list asks once more without the filter when an older server refuses it", () =>
  listKeepsDelegatedThreads(false, 3),
);

it.effect("list --json lists every pull request linked to a thread, not the 5-entry preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-prs-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8];
    const entry = (number: number) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: "agent",
      state: "open",
      watching: false,
      watchStartedAt: null,
    });
    // The server previews at most 5 open pull requests in thread results.
    const thread = {
      threadId: "thread-1",
      projectId,
      title: "Stack",
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      pullRequests: numbers.slice(0, 5).map(entry),
      pullRequestCount: numbers.length,
      openPullRequestCount: numbers.length,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [thread],
              nextCursor: null,
              total: 1,
            },
          });
        if (tool === "list_thread_pull_requests")
          return Effect.succeed({
            structuredContent: {
              pullRequests: numbers.map(entry),
              chains: [],
              nextCursor: null,
              total: numbers.length,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      pullRequests?: Array<{ number: number }>;
    }>;
    assert.deepStrictEqual(
      (listed[0]?.pullRequests ?? []).map((pr) => pr.number).toSorted((a, b) => a - b),
      numbers,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list shows that a thread is waiting for an answer, not only that it is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const asking = {
      threadId: "asking",
      projectId,
      title: "Free disk space",
      createdBy: "user",
      creationSource: "mcp",
      status: "running",
      latestRunId: "run-1",
      providerInstanceId: "claudeAgent",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 1,
      waitingForInput: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [asking],
              nextCursor: null,
              total: 1,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const line = String(
      (yield* TestConsole.logLines).find((entry) => String(entry).startsWith("asking")),
    );
    assert.match(line, /input|answer|question/i);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("send answers the question a thread waits on instead of queuing behind it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
    let requestIds = ["request-1"];
    let questions: ReadonlyArray<Record<string, unknown>> = [];
    const withSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool === "t3_thread_send") {
        return Effect.succeed({
          structuredContent: {
            threadId,
            messageId: "message-1",
            runId,
            status: "queued",
            delivery: "queued",
          },
        });
      }
      if (tool !== "t3_pending_request") return Effect.die(`unexpected ${tool} call`);
      const action = (args as { readonly action: string }).action;
      return Effect.succeed({
        structuredContent:
          action === "list"
            ? { requestIds }
            : action === "read"
              ? { requestId: "request-1", questions }
              : { sequence: 7 },
      });
    });
    const send = (message: string, ...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        message,
        "--base-dir",
        baseDir,
        ...flags,
      ]).pipe(withSession);
    const fixed = {
      id: "color",
      allowCustomAnswer: false,
      options: [
        { label: "Blue", value: "blue" },
        { label: '" blue "', value: " blue " },
      ],
    };
    for (const { question, message, answer } of [
      { question: { id: "color", options: [] }, message: " blue ", answer: " blue " },
      { question: fixed, message: "Blue", answer: "blue" },
      { question: { ...fixed, allowCustomAnswer: true }, message: "Blue", answer: "blue" },
      // Provider values that differ only in whitespace stay distinct.
      { question: fixed, message: " blue ", answer: " blue " },
      { question: { ...fixed, multiSelect: true }, message: "blue", answer: ["blue"] },
      {
        question: { ...fixed, multiSelect: true, allowCustomAnswer: true },
        message: "Blue",
        answer: ["blue"],
      },
    ]) {
      questions = [question];
      yield* send(message);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "respond",
        threadId,
        requestId: "request-1",
        answers: { color: answer },
      });
    }
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Answered.");

    const unanswered = `Thread ${threadId} is waiting on a question this message does not answer. Answer it in T3 Code.`;
    for (const { pending, message, detail } of [
      {
        pending: [
          { id: "color", options: [] },
          { id: "size", options: [] },
        ],
        message: "blue",
        detail: `Thread ${threadId} is waiting on 2 questions. Answer them in T3 Code.`,
      },
      { pending: [fixed], message: "red", detail: unanswered },
      { pending: [fixed], message: "blue ", detail: unanswered },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2 }],
        message: "blue",
        detail: unanswered,
      },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2, allowCustomAnswer: true }],
        message: "blue",
        detail: unanswered,
      },
    ]) {
      questions = pending;
      const error = yield* Effect.flip(send(message));
      assert.strictEqual(error.message, detail);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "read",
        threadId,
        requestId: "request-1",
      });
    }

    // An answer would continue the session --fresh asks to leave.
    questions = [{ id: "color", options: [] }];
    const refused = yield* Effect.flip(send("blue", "--fresh"));
    assert.match(refused.message, /waiting on a question.*--fresh/);
    assert.deepStrictEqual(calls.at(-1)?.args, { action: "list", threadId });

    requestIds = [];
    yield* send("Start over", "--fresh");
    assert.deepStrictEqual(calls.at(-1), {
      tool: "t3_thread_send",
      args: { threadId, message: "Start over", mode: "queue", freshContext: true },
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

/**
 * Runs `t3 thread send <args>` against a live-looking server whose tools answer through `call`.
 * `SCHEMA` in args stands for a JSON Schema file written for the run.
 */
const runSend = (
  args: ReadonlyArray<string>,
  call: McpToolSession["call"] = () => Effect.die("no tool call expected"),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const schemaPath = path.join(baseDir, "schema.json");
    yield* fs.writeFileString(schemaPath, JSON.stringify({ type: "object" }));
    const calls: Array<{
      readonly tool: string;
      readonly args: Readonly<Record<string, unknown>>;
    }> = [];
    // Runs in one test share a console, so each reports only the lines it added.
    const logsBefore = (yield* TestConsole.logLines).length;
    const errorsBefore = (yield* TestConsole.errorLines).length;
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "send",
      threadId,
      "Add STEERED",
      ...args.map((arg) => (arg === "SCHEMA" ? schemaPath : arg)),
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, input) => {
        calls.push({ tool, args: input });
        return call(tool, input);
      }),
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    return {
      error,
      calls,
      logs: (yield* TestConsole.logLines).slice(logsBefore),
      errors: (yield* TestConsole.errorLines).slice(errorsBefore),
    };
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

const sendResult = (delivery: string, sentRunId: RunId = runId) => ({
  structuredContent: {
    threadId,
    messageId: "message-1",
    runId: sentRunId,
    status: delivery === "queued" ? "queued" : "running",
    delivery,
  },
});

it.effect("send answers the question a thread waits on unless it must start or join a turn", () =>
  Effect.gen(function* () {
    for (const [name, args, answers] of [
      ["default", [], true],
      ["auto", ["--mode", "auto"], true],
      ["steer", ["--mode", "steer"], false],
      ["restart", ["--mode", "restart"], false],
      ["output schema", ["--output-schema", "SCHEMA"], false],
    ] as const) {
      const { error, calls, logs } = yield* runSend(args, (tool, input) => {
        if (tool === "t3_thread_send") return Effect.succeed(sendResult("queued"));
        if (tool !== "t3_pending_request") return Effect.die(`unexpected ${tool} call`);
        return Effect.succeed({
          structuredContent:
            input.action === "list"
              ? { requestIds: ["request-1"] }
              : input.action === "read"
                ? { requestId: "request-1", questions: [{ id: "color", options: [] }] }
                : { sequence: 7 },
        });
      });
      assert.strictEqual(error, undefined, name);
      if (answers) {
        assert.deepStrictEqual(
          calls.at(-1),
          {
            tool: "t3_pending_request",
            args: {
              action: "respond",
              threadId,
              requestId: "request-1",
              answers: { color: "Add STEERED" },
            },
          },
          name,
        );
        assert.strictEqual(logs.at(-1), "Answered.", name);
      } else {
        assert.deepStrictEqual(
          calls.map((entry) => entry.tool),
          ["t3_thread_send"],
          name,
        );
        assert.deepStrictEqual(
          calls[0]?.args.outputSchema,
          name === "output schema" ? { type: "object" } : undefined,
          name,
        );
      }
    }
  }),
);

it.effect("list resolves external tracked folders without overriding registered projects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-tracked-path-" });
    const baseDir = path.join(root, "state");
    const primary = path.join(root, "primary");
    const external = path.join(root, "shared");
    const cwd = path.join(external, "src");
    const unrelated = path.join(root, "shared-copy");
    yield* fs.makeDirectory(primary);
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* fs.makeDirectory(unrelated);
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });

    const first = {
      id: ProjectId.make("primary-project"),
      title: "Primary project",
      workspaceRoot: primary,
      trackedFolders: [{ path: external, name: "Shared" }],
    };
    const other = {
      ...first,
      id: ProjectId.make("other-project"),
      title: "Other project",
      workspaceRoot: unrelated,
    };
    const registered = {
      id: ProjectId.make("shared-project"),
      title: "Shared project",
      workspaceRoot: external,
    };
    let projects: ReadonlyArray<typeof first | typeof registered> = [first];
    const calls: unknown[] = [];
    const list = (project?: string) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "list",
        "--json",
        "--base-dir",
        baseDir,
        ...(project === undefined ? [] : ["--project", project]),
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          if (tool === "t3_thread_list") {
            calls.push(args.projectId);
            return Effect.succeed({
              structuredContent: {
                projectId: args.projectId,
                currentThreadId: null,
                threads: [],
                nextCursor: null,
                total: 0,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        }),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

    yield* list();
    yield* list(path.join(external, "src", "not-created.ts"));
    assert.deepStrictEqual(calls, [first.id, first.id]);
    const notFound = yield* Effect.flip(list(unrelated));
    assert.include(notFound.message, "No T3 Code project matches");

    projects = [first, other];
    const ambiguous = yield* Effect.flip(list());
    assert.include(ambiguous.message, "Primary project (primary-project)");
    assert.include(ambiguous.message, "Other project (other-project)");
    assert.include(ambiguous.message, "Pass a project id instead.");

    projects = [first, { ...other, trackedFolders: [{ path: cwd, name: "Nested" }] }];
    yield* list();
    projects = [first, other, registered];
    yield* list();
    assert.deepStrictEqual(calls, [first.id, first.id, other.id, registered.id]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);

it.effect(
  "start resolves project ids and registered aliases through absolute, relative, and home-relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const homeId = ProjectId.make("00000000-0000-4000-8000-000000000001");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const aliasRoot = path.join(home, "My Project Alias");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const linkedModels = path.join(workspaceRoot, "src", "models");
      const outsideDir = path.join(root, "outside");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(linkedModels, { recursive: true });
      yield* fs.makeDirectory(outsideDir);
      yield* fs.makeDirectory(cwd);
      yield* Effect.promise(() => NodeFSP.symlink(workspaceRoot, aliasRoot, "junction"));
      yield* Effect.promise(() =>
        NodeFSP.symlink(linkedModels, path.join(cwd, "models"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(outsideDir, path.join(cwd, "outside"), "junction"),
      );
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: homeId, title: "Home", workspaceRoot: home },
        { id: ProjectId.make("alias-project"), title: "Alias", workspaceRoot: aliasRoot },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        {
          id: ProjectId.make("absent-project"),
          title: "Absent",
          workspaceRoot: path.join(aliasRoot, "absent"),
        },
        {
          id: ProjectId.make("physical-absent-project"),
          title: "Physical absent",
          workspaceRoot: path.join(workspaceRoot, "absent"),
        },
        {
          id: ProjectId.make("outside-absent-project"),
          title: "Outside absent",
          workspaceRoot: path.join(cwd, "outside", "absent"),
        },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const withSession = provideToolSession((tool, args) => {
        switch (tool) {
          case "t3_project_list":
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          case "t3_thread_launch":
            return Effect.succeed({
              structuredContent: { threadId, projectId: args.projectId, runId: null },
            });
          default:
            return Effect.die(`unexpected ${tool} call`);
        }
      });

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        [`${homeId}\r`, homeId],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [aliasRoot, "alias-project"],
        [path.join(aliasRoot, "nested"), "nested-project"],
        [path.join(aliasRoot, "nested", "not-created", "plan.ts"), "nested-project"],
        [path.join(aliasRoot, "not-created", "plan.ts"), "alias-project"],
        [path.join(aliasRoot, "absent", "plan.ts"), "absent-project"],
        [path.join(aliasRoot, "absent"), "absent-project"],
        [path.join(workspaceRoot, "absent", "plan.ts"), "physical-absent-project"],
        [path.join(cwd, "outside", "absent", "new.ts"), "outside-absent-project"],
        [path.join(cwd, "models"), "intended-project"],
        [path.join(cwd, "models", "new.ts"), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", homeId],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          withSession,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
      }

      const outsideError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        path.join(cwd, "outside", "new.ts"),
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(outsideError._tag, "ThreadProjectNotFoundError");

      const unknownIdError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        "00000000-0000-4000-8000-000000000000",
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(unknownIdError._tag, "ThreadProjectNotFoundError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

it.effect("--wait follows the sent run to its continuation's terminal status", () =>
  Effect.gen(function* () {
    const continuation = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId: continuation, status: "failed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 0 }, recentRuns: [] }],
    });

    const outcome = yield* waitForRun(tools, threadId, runId);

    assert.deepStrictEqual(outcome, { type: "ended", runId: continuation, status: "failed" });
    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000 },
      ],
    );
  }),
);

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
) => [
  {
    recentRuns: [
      { runId, ordinal: 1 },
      { runId: laterRun, ordinal: 2 },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false },
];

it.effect("--wait lasts until background work the agent waits on wakes it and that run ends", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
          // The wake run submits the result the first run owes, which the server stores there.
          output: { head: "abc" },
        },
      ],
      // The wake run starts from a notification, which the messages view leaves out.
      t3_thread_read: laterRunReads(wakeRun, []),
    });

    const outcome = yield* waitForRun(tools, threadId, runId, true);

    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
      ],
    );
    assert.deepStrictEqual(outcome, {
      type: "ended",
      runId: wakeRun,
      status: "completed",
      output: { head: "abc" },
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ];
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        t3_thread_read: [
          ownOnly,
          { thread: { pendingRequestCount: 0 } },
          ownOnly,
          ...withWake("running"),
          ...withWake("completed"),
        ],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect("--wait stops when the thread waits for an answer instead of polling forever", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "queued", timedOut: true },
        { threadId, runId, status: "queued", timedOut: true },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), { type: "needs_input" });
  }),
);

it.effect("--wait stops on a hold only once no running turn can release it", () =>
  Effect.gen(function* () {
    const held = { threadId, runId, status: "queued", timedOut: true, queueHeld: true };
    const busy = { thread: { pendingRequestCount: 0, activeRunId: "run-active" } };
    const idle = { thread: { pendingRequestCount: 0, activeRunId: null } };

    const released = scriptedTools({
      t3_thread_wait: [held, held, { threadId, runId, status: "completed", timedOut: false }],
      t3_thread_read: [busy, idle],
    });
    assert.deepStrictEqual(yield* waitForRun(released.tools, threadId, runId), {
      type: "ended",
      runId,
      status: "completed",
    });

    let slices = 0;
    const stuck = {
      call: ((tool: string, args?: Record<string, unknown>) =>
        tool === "t3_thread_wait"
          ? (args?.timeoutMs === 1 ? Effect.void : TestClock.adjust("15 seconds")).pipe(
              Effect.map(() => {
                slices += 1;
                return held;
              }),
            )
          : Effect.succeed(idle)) as ThreadTools["call"],
    } satisfies ThreadTools;
    assert.deepStrictEqual(yield* waitForRun(stuck, threadId, runId), { type: "held" });
    // Two minutes of slices after the first one that saw the hold, plus the final recheck.
    assert.strictEqual(slices, 10);

    let recheckSlices = 0;
    const releasedOnRecheck = {
      call: ((tool: string, args?: Record<string, unknown>) =>
        tool === "t3_thread_wait"
          ? (args?.timeoutMs === 1 ? Effect.void : TestClock.adjust("2 minutes")).pipe(
              Effect.map(() => {
                recheckSlices += 1;
                return args?.timeoutMs === 1
                  ? { threadId, runId, status: "completed", timedOut: false }
                  : held;
              }),
            )
          : Effect.succeed(idle)) as ThreadTools["call"],
    } satisfies ThreadTools;
    assert.deepStrictEqual(yield* waitForRun(releasedOnRecheck, threadId, runId), {
      type: "ended",
      runId,
      status: "completed",
    });
    assert.strictEqual(recheckSlices, 3);
  }),
);

it.effect("send passes --mode to the server, defaults to queue, and prints the delivery", () =>
  Effect.gen(function* () {
    for (const [args, mode, delivery, text] of [
      [[], "queue", "queued", "Queued."],
      [["--mode", "auto"], "auto", "started", "Started."],
      [["--mode", "steer"], "steer", "steered", "Steered."],
      [["--mode", "restart"], "restart", "restarted", "Restarted."],
    ] as const) {
      const { error, calls, logs } = yield* runSend(args, (tool) =>
        Effect.succeed(
          tool === "t3_pending_request"
            ? { structuredContent: { requestIds: [] } }
            : sendResult(delivery),
        ),
      );
      assert.strictEqual(error, undefined, mode);
      assert.deepStrictEqual(calls.at(-1), {
        tool: "t3_thread_send",
        args: { threadId, message: "Add STEERED", mode },
      });
      assert.strictEqual(logs.at(-1), text);
    }
  }),
);

it.effect("send refuses --output-schema with --mode steer or restart before any call", () =>
  Effect.gen(function* () {
    for (const mode of ["steer", "restart"]) {
      const { error, calls } = yield* runSend([
        "--mode",
        mode,
        "--output-schema",
        "missing-schema.json",
      ]);
      assert.strictEqual(error?._tag, "ThreadUsageError");
      assert.include(error?.message, `--mode ${mode}`);
      assert.deepStrictEqual(calls, []);
    }
  }),
);

const makeThreadDetail = (latestRunId: RunId) => ({
  threadId,
  projectId: "project-1",
  title: "Thread",
  createdBy: "user",
  creationSource: "web",
  status: "completed",
  latestRunId,
  activeRunId: null,
  providerInstanceId: "codex",
  model: "test",
  runtimeMode: "full-access",
  interactionMode: "default",
  linkedPullRequest: null,
  titleRegeneration: null,
  branch: null,
  worktreePath: null,
  parentThreadId: null,
  relationshipToParent: null,
  runCount: 2,
  itemCount: 4,
  pendingRequestCount: 0,
  archived: false,
  settled: false,
  settledAt: null,
  snoozed: false,
  snoozedUntil: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

it.effect(
  "send --mode steer --wait waits for the run that holds the steer and prints its reply",
  () =>
    Effect.gen(function* () {
      const runningRun = RunId.make("run-running");
      const item = (position: number, fields: Record<string, unknown>) => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        itemId: `item-${position}`,
        messageId: null,
        createdBy: "agent",
        creationSource: null,
        status: "completed",
        title: null,
        textTruncated: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...fields,
      });
      const thread = makeThreadDetail(runningRun);
      const requeued = RunId.make("run-requeued");
      const otherRun = RunId.make("run-other");
      const before = item(0, {
        runId: runningRun,
        type: "assistant_message",
        text: "REPLY BEFORE STEER",
      });
      const steer = (position: number, runId: RunId, status: string) =>
        item(position, {
          runId,
          type: "user_message",
          messageId: "message-1",
          createdBy: "user",
          status,
          text: "Add STEERED",
        });
      const answer = (position: number, runId: RunId) =>
        item(position, { runId, type: "assistant_message", text: "DONE STEERED" });
      // The server requeues an unread steer by moving its one item to the message's own run,
      // and hides that item while the run is queued or was cancelled before it started.
      const requeuedRun = (status: string) => ({
        runId: requeued,
        ordinal: 2,
        status,
        providerInstanceId: "codex",
        model: "test",
        requestedAt: "2026-01-01T00:00:00.000Z",
        startedAt:
          status === "queued" || status === "cancelled" ? null : "2026-01-01T00:00:01.000Z",
        completedAt: null,
        userMessageId: "message-1",
      });
      const pendingSteer = { items: [before, steer(1, runningRun, "pending")] };
      const queuedRequeue = { items: [before], runs: [requeuedRun("queued")] };
      const startedRequeue = {
        items: [before, steer(1, requeued, "completed"), answer(2, requeued)],
        runs: [requeuedRun("completed")],
      };
      // Each scenario lists what the server shows on each read; the last one stays.
      const scenarios: ReadonlyArray<{
        readonly name: string;
        readonly views: ReadonlyArray<{
          readonly items: ReadonlyArray<ReturnType<typeof item>>;
          readonly runs?: ReadonlyArray<ReturnType<typeof requeuedRun>>;
          /** What a cursorless read serves, when newer items push the steer off it. */
          readonly newest?: ReadonlyArray<ReturnType<typeof item>>;
        }>;
        readonly waited: ReadonlyArray<RunId>;
        readonly runStatus?: Readonly<Record<string, string>>;
        /** A run whose wait times out because the queue holds it. */
        readonly stillQueued?: RunId;
        readonly polls?: true;
        readonly json?: true;
        readonly fails?: {
          readonly tag: string;
          readonly message: string;
          readonly runId?: RunId;
        };
      }> = [
        {
          name: "read by the running run",
          views: [{ items: [before, steer(1, runningRun, "completed"), answer(2, runningRun)] }],
          waited: [runningRun],
          polls: true,
        },
        {
          name: "shown as completed by a provider without receipts, then requeued",
          views: [{ items: [before, steer(1, runningRun, "completed")] }, startedRequeue],
          waited: [runningRun, requeued],
          polls: true,
        },
        {
          name: "read by the running run, off the newest page",
          views: [
            {
              items: [before, steer(1, runningRun, "completed"), answer(2, runningRun)],
              newest: [answer(2, runningRun)],
            },
          ],
          waited: [runningRun],
          // Without the whole-timeline lookup the steer stays unseen until the deadline.
          polls: true,
        },
        {
          name: "requeued behind another queued turn, hidden while queued",
          views: [queuedRequeue, startedRequeue],
          waited: [runningRun, requeued],
        },
        {
          name: "still pending when the run ends, requeued later",
          views: [pendingSteer, startedRequeue],
          waited: [runningRun, requeued],
          polls: true,
        },
        {
          name: "requeued into a held queue",
          views: [
            {
              items: [before, item(1, { runId: runningRun, type: "error", text: "Login expired" })],
              runs: [requeuedRun("queued")],
            },
          ],
          waited: [runningRun, requeued, requeued, requeued],
          runStatus: { [runningRun]: "failed" },
          stillQueued: requeued,
          fails: { tag: "ThreadSteerNotDeliveredError", message: "Login expired" },
        },
        {
          name: "requeued, then held while the CLI waits on it",
          views: [queuedRequeue],
          waited: [runningRun, requeued, requeued, requeued],
          stillQueued: requeued,
          json: true,
          fails: {
            tag: "ThreadSteerNotDeliveredError",
            message: "Resume or cancel",
            runId: requeued,
          },
        },
        {
          name: "requeued and cancelled before the CLI saw it queued",
          views: [{ items: [before], runs: [requeuedRun("cancelled")] }],
          waited: [runningRun],
          fails: { tag: "ThreadSteerNotDeliveredError", message: "without confirming" },
        },
        {
          name: "requeued, then promoted to a steer on another running turn",
          views: [
            { items: [before, steer(1, otherRun, "pending")], runs: [requeuedRun("cancelled")] },
            {
              items: [before, steer(1, otherRun, "completed"), answer(2, otherRun)],
              runs: [requeuedRun("cancelled")],
            },
          ],
          waited: [runningRun, otherRun],
          polls: true,
        },
        {
          name: "requeued and cancelled while queued",
          views: [queuedRequeue, { items: [before], runs: [requeuedRun("cancelled")] }],
          waited: [runningRun, requeued],
          runStatus: { [requeued]: "cancelled" },
          json: true,
          fails: {
            tag: "ThreadSteerNotDeliveredError",
            message: "without confirming",
            runId: requeued,
          },
        },
        {
          name: "dropped by Stop",
          views: [{ items: [before, steer(1, runningRun, "cancelled")] }],
          waited: [runningRun],
          fails: { tag: "ThreadSteerNotDeliveredError", message: "without confirming" },
        },
        {
          name: "rolled back with its turn",
          views: [{ items: [before] }],
          waited: [runningRun],
          runStatus: { [runningRun]: "rolled_back" },
          fails: { tag: "ThreadRunEndedError", message: "rolled_back" },
        },
        {
          name: "still pending at the deadline",
          views: [pendingSteer],
          waited: [runningRun],
          polls: true,
          fails: { tag: "ThreadSteerNotDeliveredError", message: "Check the thread" },
        },
      ];
      for (const scenario of scenarios) {
        let reads = 0;
        const firstRead = yield* Deferred.make<void>();
        const flags = ["--mode", "steer", "--wait", ...(scenario.json ? ["--json"] : [])];
        const fiber = yield* Effect.forkChild(
          runSend(flags, (tool, args) => {
            switch (tool) {
              case "t3_thread_send":
                return Effect.succeed(sendResult("steered", runningRun));
              case "t3_thread_wait": {
                if (args.runId === undefined) {
                  return Effect.succeed({
                    structuredContent: {
                      threadId,
                      runId: runningRun,
                      status: "running",
                      timedOut: true,
                    },
                  });
                }
                const queued = args.runId === scenario.stillQueued;
                // Two held slices span the two minutes a finished turn has to release the hold.
                return Effect.as(
                  queued && args.timeoutMs !== 1 ? TestClock.adjust("2 minutes") : Effect.void,
                  {
                    structuredContent: {
                      threadId,
                      runId: args.runId,
                      status: queued
                        ? "queued"
                        : (scenario.runStatus?.[String(args.runId)] ?? "completed"),
                      timedOut: queued,
                      ...(queued ? { queueHeld: true } : {}),
                    },
                  },
                );
              }
              case "t3_thread_read": {
                const view = scenario.views[Math.min(reads++, scenario.views.length - 1)]!;
                const after = typeof args.afterPosition === "number" ? args.afterPosition : -1;
                const newest = args.afterPosition === undefined ? view.newest : undefined;
                return Effect.succeed({
                  structuredContent: {
                    thread,
                    recentRuns: view.runs ?? [],
                    items: (newest ?? view.items).filter((entry) => entry.position > after),
                    nextPosition: null,
                    hasMore: false,
                    ...(newest === undefined ? {} : { earlierPosition: 0 }),
                  },
                }).pipe(Effect.tap(() => Deferred.succeed(firstRead, undefined)));
              }
              default:
                return Effect.die(`unexpected ${tool} call`);
            }
          }),
        );
        if (scenario.polls) {
          yield* Deferred.await(firstRead);
          yield* TestClock.adjust("121 seconds");
        }
        const { error, calls, logs } = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          calls
            .filter((entry) => entry.tool === "t3_thread_wait" && entry.args.runId !== undefined)
            .map((entry) => entry.args.runId),
          [...scenario.waited],
          scenario.name,
        );
        assert.notInclude(logs, "REPLY BEFORE STEER", scenario.name);
        if (scenario.fails === undefined) {
          assert.strictEqual(error, undefined, scenario.name);
          assert.strictEqual(logs.at(-1), "DONE STEERED", scenario.name);
        } else {
          assert.strictEqual(error?._tag, scenario.fails.tag, scenario.name);
          assert.include(error?.message, scenario.fails.message, scenario.name);
        }
        if (scenario.json) {
          assert.deepInclude(
            JSON.parse(String(logs.at(-1))),
            { runId: scenario.fails?.runId, status: "steer_not_delivered", reply: null },
            scenario.name,
          );
        }
      }
    }),
);

it.effect("send --mode restart on an idle thread fails with the server's one-line reason", () =>
  Effect.gen(function* () {
    const reason = `Thread ${threadId} has no running turn that can be steered. Send with mode: "auto" or "queue" to start a new turn there.`;
    const { error, errors } = yield* runSend(["--mode", "restart"], () =>
      Effect.succeed({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              _tag: "OrchestratorMcpFailure",
              code: "thread_not_sendable",
              message: reason,
            }),
          },
        ],
      }),
    );

    assert.strictEqual(error?._tag, "ThreadToolFailedError");
    assert.deepStrictEqual(errors, [reason]);
  }),
);

it.effect("send --mode steer --wait on an idle thread follows background wakes", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-wake");
    const { error, calls, logs } = yield* runSend(["--mode", "steer", "--wait"], (tool, args) => {
      switch (tool) {
        case "t3_thread_send":
          return Effect.succeed(sendResult("started", runId));
        case "t3_thread_wait":
          if (args.runId === undefined) {
            return Effect.succeed({
              structuredContent: { threadId, runId: null, status: "idle", timedOut: false },
            });
          }
          return Effect.succeed({
            structuredContent: {
              threadId,
              runId: args.runId,
              status: "completed",
              timedOut: false,
              ...(args.untilDelegatedWorkSettled === true
                ? { resultRun: { runId: wakeRun, status: "completed" } }
                : {}),
            },
          });
        case "t3_thread_read":
          return Effect.succeed({
            structuredContent: {
              thread: makeThreadDetail(wakeRun),
              recentRuns: [
                {
                  runId,
                  ordinal: 1,
                  status: "completed",
                  providerInstanceId: "codex",
                  model: "test",
                  requestedAt: "2026-01-01T00:00:00.000Z",
                  startedAt: "2026-01-01T00:00:00.000Z",
                  completedAt: "2026-01-01T00:00:01.000Z",
                  userMessageId: "message-1",
                },
                {
                  runId: wakeRun,
                  ordinal: 2,
                  status: "completed",
                  providerInstanceId: "codex",
                  model: "test",
                  requestedAt: "2026-01-01T00:00:02.000Z",
                  startedAt: "2026-01-01T00:00:02.000Z",
                  completedAt: "2026-01-01T00:00:03.000Z",
                },
              ],
              items:
                args.runLimit === 1
                  ? [
                      {
                        position: 0,
                        visibility: "local",
                        sourceThreadId: threadId,
                        itemId: "item-0",
                        runId: wakeRun,
                        messageId: null,
                        createdBy: "agent",
                        creationSource: null,
                        type: "assistant_message",
                        status: "completed",
                        title: null,
                        text: "WAKE REPLY",
                        textTruncated: false,
                        updatedAt: "2026-01-01T00:00:03.000Z",
                      },
                    ]
                  : [],
              nextPosition: null,
              hasMore: false,
            },
          });
        default:
          return Effect.die(`unexpected ${tool} call`);
      }
    });

    assert.strictEqual(error, undefined);
    assert.strictEqual(
      calls.some(
        (entry) =>
          entry.tool === "t3_thread_wait" &&
          entry.args.runId === runId &&
          entry.args.untilDelegatedWorkSettled === true,
      ),
      true,
    );
    assert.strictEqual(logs.at(-1), "WAKE REPLY");
  }),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

it.effect("start --local asks for the project folder and rejects worktree flags", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-start-local-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("sample");
    const strategies: Array<unknown> = [];
    const start = (...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        projectId,
        "Fix it",
        ...flags,
        "--base-dir",
        baseDir,
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list") {
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Sample", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          }
          if (tool !== "t3_thread_launch") return Effect.die(`unexpected ${tool} call`);
          strategies.push(args.workspaceStrategy);
          return Effect.succeed({ structuredContent: { threadId, projectId, runId } });
        }),
      );

    yield* start();
    yield* start("--local");
    yield* start("--worktree", "main", "--branch", "fix");
    const launched = [
      undefined,
      { type: "root" },
      { type: "worktree", baseRef: "main", branch: "fix" },
    ];
    assert.deepStrictEqual(strategies, launched);

    for (const flags of [
      ["--worktree", "main"],
      ["--branch", "fix"],
    ]) {
      const error = yield* Effect.flip(start("--local", ...flags));
      assert.strictEqual(error.message, "--local can't be combined with --worktree or --branch.");
    }
    assert.deepStrictEqual(strategies, launched);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("configure sets the model, then prints what the thread now uses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-configure-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    let modelSelection: unknown = { instanceId: "codex", model: "gpt-5.4" };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--provider",
      "codex",
      "--model",
      "gpt-5.5",
      "--option",
      "reasoningEffort=high",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool !== "t3_thread_configure") return Effect.die(`unexpected ${tool} call`);
        calls.push(args);
        const input = args as { readonly modelSelection?: unknown };
        if (input.modelSelection !== undefined) {
          modelSelection = input.modelSelection;
          return Effect.succeed({ structuredContent: { sequence: 3 } });
        }
        return Effect.succeed({
          structuredContent: {
            threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
      }),
    );
    assert.deepStrictEqual(calls, [
      {
        threadId,
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
      { threadId },
    ]);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "codex/gpt-5.5  reasoningEffort=high");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("settle and unsettle organize the named thread and report its new state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-settle-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    const toolSession = provideToolSession((tool, args) => {
      if (tool !== "t3_thread_organize") return Effect.die(`unexpected ${tool} call`);
      calls.push(args);
      return Effect.succeed({ structuredContent: { sequence: calls.length } });
    });
    yield* run(["settle", threadId, "--base-dir", baseDir]).pipe(toolSession);
    yield* run(["unsettle", threadId, "--json", "--base-dir", baseDir]).pipe(toolSession);
    assert.deepStrictEqual(calls, [
      { threadId, action: "settle" },
      { threadId, action: "unsettle" },
    ]);
    assert.deepStrictEqual((yield* TestConsole.logLines).slice(-2), [
      "Settled.",
      JSON.stringify({ threadId, settled: false }),
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show counts the replacement reply even when a withdrawn draft sorts last", () =>
  Effect.gen(function* () {
    const message = { type: "assistant_message", status: "completed", text: "" };
    const items = [
      { ...message, position: 0 },
      { ...message, position: 1, status: "cancelled", text: "Partial" },
      { ...message, position: 2, text: "Recovered" },
      { ...message, position: 3, status: "cancelled" },
    ];
    const { tools } = scriptedTools({
      t3_thread_read: [{ thread: { itemCount: items.length } }, { items, hasMore: false }],
    });
    const { messages } = yield* readLatestMessages(tools, threadId, 3);
    assert.deepStrictEqual(
      messages.map((item) => item.text),
      ["", "Partial", "Recovered"],
    );
  }),
);

/** Serves t3_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const commitAll = (cwd: string) =>
  Effect.andThen(
    git(cwd, ["add", "."]),
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]),
  );

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-worktree-" });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "t3-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "t3-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* commitAll(repo);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "t3/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "t3/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    const worktreeAlias = path.join(root, "worktree-alias");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, worktreeAlias, "junction"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample], worktreeAlias, "pkg/not-created/yet.ts"),
      sample,
    );
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    const aliasRoot = path.join(root, "sample-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, aliasRoot, "junction"));
    const alias = project("project-alias", aliasRoot);
    const nested = project("project-nested", path.join(repo, "pkg"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample, alias, nested], path.join(worktree, "pkg")),
      nested,
    );
    const aliased = yield* Effect.flip(resolveFrom([sample, alias], worktree));
    assert.strictEqual(aliased._tag, "ThreadUsageError");
    assert.include(aliased.message, "sample (project-sample)");
    assert.include(aliased.message, "sample-alias (project-alias)");

    const otherRoot = path.join(root, "other-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, otherRoot, "junction"));
    const other = project("project-other", otherRoot);
    for (const file of ["pkg/index.ts", "pkg/new.ts"]) {
      const error = yield* Effect.flip(resolveFrom([alias, other], repo, file));
      assert.strictEqual(error._tag, "ThreadUsageError");
      assert.include(error.message, "sample-alias (project-alias)");
      assert.include(error.message, "other-alias (project-other)");
    }

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
