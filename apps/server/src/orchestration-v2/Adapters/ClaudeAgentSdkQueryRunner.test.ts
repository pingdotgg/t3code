// oxlint-disable effecttsgo/node-builtin-import -- the fake CLI and its leftover child are real processes.
import type * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as PortScanner from "../../preview/PortScanner.ts";
import { FetchHttpClient } from "effect/http";
import * as Gateway from "../../mcp/McpGateway.ts";
import * as McpClientOAuth from "../../mcp/McpClientOAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as ProcessRunner from "../../processRunner.ts";
import {
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkBindings,
  type ClaudeAgentSdkQueryOpenInput,
  layerQueryRunner,
  makeClaudeDescendantPoll,
  makeLayerQueryRunner,
  markedLinuxProcesses,
  markedMacOsProcesses,
  readCgroupTreeMembers,
  scopeJobsSince,
  selectMarkedMacOsDescendants,
  spawnClaudeProcessGroup,
} from "./ClaudeAdapter.ts";

const FORK_SESSION_ID = "11111111-1111-4111-8111-111111111111";

const sessionEntry = (uuid: string, parentUuid: string | null, message: unknown) => ({
  type: parentUuid === null ? "user" : "assistant",
  uuid,
  parentUuid,
  sessionId: FORK_SESSION_ID,
  cwd: "/repo",
  isSidechain: false,
  timestamp: "2026-10-01T00:00:00.000Z",
  message,
});

const writeClaudeSession = Effect.fnUntraced(function* (
  configDir: string,
  entries: ReadonlyArray<unknown> = [
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000002", "aaaaaaaa-0000-4000-8000-000000000001", {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
    }),
  ],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectDir = path.join(configDir, "projects", "-repo");
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(projectDir, `${FORK_SESSION_ID}.jsonl`),
    entries.map((line) => JSON.stringify(line)).join("\n"),
  );
  return projectDir;
});

const makeTestQueryRunner = (sdk: ClaudeAgentSdkBindings = {}) =>
  makeLayerQueryRunner(sdk).pipe(
    Layer.provide(PortScanner.layerTest),
    Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect("forks a session stored under the instance's own CLAUDE_CONFIG_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-fork-config-",
      });
      const projectDir = yield* writeClaudeSession(configDir);
      const hostConfigDir = (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;

      const runner = yield* ClaudeAgentSdkQueryRunner.pipe(Effect.provide(makeTestQueryRunner()));
      const forked = yield* runner.forkSession({
        sessionId: FORK_SESSION_ID,
        options: { dir: "/repo" },
        environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        threadId: ThreadId.make("thread-fork-config-dir"),
        providerSessionId: ProviderSessionId.make("session-fork-config-dir"),
      });

      assert.notEqual(forked.sessionId, FORK_SESSION_ID);
      const transcript = yield* fileSystem.readFileString(
        path.join(projectDir, `${forked.sessionId}.jsonl`),
      );
      assert.include(transcript, '"content":"hello"');
      assert.include(transcript, '"text":"hi"');
      const inheritedHead = transcript
        .trim()
        .split("\n")
        .findLast((line) => line.includes('"type":"assistant"'))
        ?.match(/"uuid"\s*:\s*"([^"]+)"/)?.[1];
      assert.isString(inheritedHead);
      assert.equal(forked.headMessageId, inheritedHead);
      assert.equal((yield* HostProcess.Environment).CLAUDE_CONFIG_DIR, hostConfigDir);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("finds a subagent's launch call under the instance's own CLAUDE_CONFIG_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-subagent-config-",
      });
      const subagentsDir = path.join(
        yield* writeClaudeSession(configDir),
        FORK_SESSION_ID,
        "subagents",
      );
      yield* fileSystem.makeDirectory(subagentsDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(subagentsDir, "agent-a1.jsonl"),
        JSON.stringify({
          ...sessionEntry("bbbbbbbb-0000-4000-8000-000000000001", null, {
            role: "user",
            content: "launch brief",
          }),
          isSidechain: true,
          agentId: "a1",
        }),
      );
      // Current CLIs record the launch call only in this sidecar, not in the transcript.
      yield* fileSystem.writeFileString(
        path.join(subagentsDir, "agent-a1.meta.json"),
        JSON.stringify({ agentType: "general-purpose", toolUseId: "toolu_launch" }),
      );

      const runner = yield* ClaudeAgentSdkQueryRunner.pipe(Effect.provide(makeTestQueryRunner()));
      const toolUseId = yield* runner.subagentLaunchToolUseId({
        sessionId: FORK_SESSION_ID,
        agentId: "a1",
        dir: "/repo",
        environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        threadId: ThreadId.make("thread-subagent-config-dir"),
        providerSessionId: ProviderSessionId.make("session-subagent-config-dir"),
      });

      assert.equal(toolUseId, "toolu_launch");
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const realQueryRunner = makeTestQueryRunner();

const resumedMcpQueryInput = {
  threadId: ThreadId.make("thread-restart-registration"),
  providerSessionId: ProviderSessionId.make("session-restart-registration"),
  options: {
    resume: FORK_SESSION_ID,
    model: "claude-sonnet-4-6",
    tools: [],
    permissionMode: "default",
    mcpServers: {
      "t3-code": {
        type: "http",
        url: "http://localhost:3773/mcp",
        headers: { Authorization: "Bearer test-mcp-credential" },
      },
    },
  },
} satisfies ClaudeAgentSdkQueryOpenInput;

it.effect("resumes a session whose history exceeds the status-probe output limit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-claude-large-history-",
    });
    yield* writeClaudeSession(configDir, [
      sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, {
        role: "user",
        content: "x".repeat(9 * 1024 * 1024),
      }),
    ]);
    const queryCalls: Array<Parameters<typeof ClaudeSdk.query>[0]> = [];
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: (input) => {
            queryCalls.push(input);
            return { close: () => {} } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({
      ...resumedMcpQueryInput,
      resume: true,
      options: { ...options, cwd: "/repo", env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } },
    });
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
    assert.equal(queryCalls.length, 1);
    assert.equal(queryCalls[0]?.options?.resume, FORK_SESSION_ID);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reopens a stalled MCP registration with every server before delivering the resumed prompt",
  () =>
    Effect.gen(function* () {
      const input = {
        ...resumedMcpQueryInput,
        options: {
          ...resumedMcpQueryInput.options,
          mcpServers: {
            tracker: { type: "http", url: "http://localhost:3900/mcp/" },
            offline: { type: "http", url: "http://10.255.255.1:3900/mcp/" },
            ...resumedMcpQueryInput.options.mcpServers,
          },
        },
      } satisfies ClaudeAgentSdkQueryOpenInput;
      const registrationStarted = Promise.withResolvers<void>();
      const disposalStarted = Promise.withResolvers<void>();
      const finishDisposal = Promise.withResolvers<void>();
      const prompts: AsyncIterable<ClaudeSdk.SDKUserMessage>[] = [];
      const queryCalls: Array<Parameters<typeof ClaudeSdk.query>[0]> = [];
      let firstCloseCalls = 0;
      let secondCloseCalls = 0;
      const secondRegistrationCalls: Array<Record<string, ClaudeSdk.McpServerConfig>> = [];
      const firstRegistration = () => {
        registrationStarted.resolve();
        return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
      };
      const secondRegistration = async (servers: Record<string, ClaudeSdk.McpServerConfig>) => {
        secondRegistrationCalls.push(servers);
        return {
          added: ["tracker", "offline", "t3-code"],
          removed: [],
          errors: { offline: "connection timed out" },
        };
      };
      const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          makeTestQueryRunner({
            query: (input) => {
              queryCalls.push(input);
              const { prompt } = input;
              assert.notTypeOf(prompt, "string");
              if (typeof prompt === "string") throw new Error("Expected streaming input");
              prompts.push(prompt);
              return {
                initializationResult: async () => ({}),
                setMcpServers: prompts.length === 1 ? firstRegistration : secondRegistration,
                close: () => {
                  if (prompts.length === 1) firstCloseCalls += 1;
                  else secondCloseCalls += 1;
                },
                [Symbol.asyncDispose]: async () => {
                  firstCloseCalls += 1;
                  disposalStarted.resolve();
                  await finishDisposal.promise;
                },
              } as unknown as ClaudeSdk.Query;
            },
          }),
        ),
      );
      const opening = yield* runner.open(input).pipe(Effect.forkChild);
      yield* Effect.promise(() => registrationStarted.promise);
      yield* TestClock.adjust("90 seconds");
      yield* Effect.promise(() => disposalStarted.promise);
      assert.equal(queryCalls.length, 1);
      finishDisposal.resolve();
      const session = yield* Fiber.join(opening);
      yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));

      assert.equal(firstCloseCalls, 1);
      assert.equal(secondCloseCalls, 0);
      assert.equal(queryCalls.length, 2);
      for (const call of queryCalls) {
        assert.equal(call.options?.resume, FORK_SESSION_ID);
        assert.isUndefined(call.options?.mcpServers);
      }
      assert.deepEqual(secondRegistrationCalls, [input.options.mcpServers]);
      assert.isUndefined(session.unavailableMcpServers);
      const message = {
        type: "user",
        message: { role: "user", content: "Continue where you left off." },
        parent_tool_use_id: null,
        session_id: FORK_SESSION_ID,
      } satisfies ClaudeSdk.SDKUserMessage;
      yield* session.offer(message);
      assert.isTrue((yield* Effect.promise(() => prompts[0]![Symbol.asyncIterator]().next())).done);
      const delivered = yield* Effect.promise(() => prompts[1]![Symbol.asyncIterator]().next());
      assert.deepEqual(delivered.value, message);
      assert.isFalse(delivered.done);
    }),
);

it.effect("drops the user's MCP servers when registration stalls on the retry too", () =>
  Effect.gen(function* () {
    const input = {
      ...resumedMcpQueryInput,
      options: {
        ...resumedMcpQueryInput.options,
        mcpServers: {
          offline: { type: "http", url: "http://10.255.255.1:3900/mcp/" },
          ...resumedMcpQueryInput.options.mcpServers,
        },
      },
    } satisfies ClaudeAgentSdkQueryOpenInput;
    const stalled = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const registrations: Array<Record<string, ClaudeSdk.McpServerConfig>> = [];
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: () => {
            const attempt = registrations.length;
            return {
              initializationResult: async () => ({}),
              setMcpServers: (servers: Record<string, ClaudeSdk.McpServerConfig>) => {
                registrations.push(servers);
                if (attempt === 2) {
                  return Promise.resolve({ added: ["t3-code"], removed: [], errors: {} });
                }
                stalled[attempt]!.resolve();
                return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
              },
              close: () => {},
              [Symbol.asyncDispose]: async () => {},
            } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const opening = yield* runner.open(input).pipe(Effect.forkChild);
    for (const attempt of stalled) {
      yield* Effect.promise(() => attempt.promise);
      yield* TestClock.adjust("90 seconds");
    }
    const session = yield* Fiber.join(opening);
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));

    assert.deepEqual(registrations, [
      input.options.mcpServers,
      input.options.mcpServers,
      resumedMcpQueryInput.options.mcpServers,
    ]);
    assert.deepEqual(session.unavailableMcpServers, ["offline"]);
  }),
);

it.effect.each([
  { case: "a readable rule list", errors: undefined, readable: true },
  { case: "a settings file Claude skipped", errors: [{ file: "settings.json" }], readable: false },
])("reads Claude's permission rules only when no settings file was skipped: $case", (testCase) =>
  Effect.gen(function* () {
    const rules = [{ behavior: "deny" as const, rule: "mcp__probe__redeploy" }];
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: () =>
            ({
              close: () => {},
              request: async () => ({
                response:
                  "response" in testCase
                    ? testCase.response
                    : { state: { rules, errors: testCase.errors } },
              }),
            }) as unknown as ClaudeSdk.Query,
        }),
      ),
    );
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({ ...resumedMcpQueryInput, options });
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
    const exit = yield* Effect.exit(session.listPermissionRules);
    if (testCase.readable) assert.deepEqual(exit, Exit.succeed(rules));
    else assert.isTrue(Exit.isFailure(exit));
  }),
);

it.effect("starts the next CLI of a session once the closed one has exited", () =>
  Effect.gen(function* () {
    const clis: Array<NodeEvents.EventEmitter & { pid: number | undefined }> = [];
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: ({ options }) => {
            const { signal } = new AbortController();
            options!.spawnClaudeCodeProcess!({ command: "claude", args: [], env: {}, signal });
            const init = { type: "system", subtype: "init", session_id: "cleared" };
            const answer = Promise.withResolvers<void>();
            answer.promise.catch(() => {});
            if (clis.length === 1) answer.reject(new Error("The first CLI rejects a Stop."));
            return {
              next: async () => ({ done: false, value: init }),
              interrupt: () => answer.promise,
              // The SDK rejects the interrupts that wait, and every later one.
              close: () => answer.reject(new Error("Query closed before response received")),
            } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const spawnClaudeCodeProcess = () => {
      const pid: number | undefined = Number.MAX_SAFE_INTEGER;
      const cli = Object.assign(new NodeEvents.EventEmitter(), { exitCode: null, pid });
      clis.push(cli);
      return cli as unknown as ClaudeSdk.SpawnedProcess;
    };
    const open = (resume: string) =>
      runner.open({
        ...resumedMcpQueryInput,
        options: { ...options, resume, spawnClaudeCodeProcess },
      });

    const closed = yield* open(FORK_SESSION_ID);
    // After `/clear` it writes the transcript of another session.
    yield* closed.messages.pipe(Stream.take(1), Stream.runDrain);
    // It goes on after a Stop that it rejects, so that Stop does not count.
    yield* Effect.flip(closed.interrupt);
    yield* closed.close;
    const next = yield* Effect.forkChild(open("cleared"));
    clis[0]!.emit("error", new Error("An aborted CLI still runs."));
    yield* TestClock.adjust("9 seconds");
    assert.lengthOf(clis, 1);
    clis[0]!.emit("exit", 0, null);
    const stopped = yield* Fiber.join(next);

    // From here on no CLI answers or exits. After a forced Stop the next one starts at once,
    // both while the Stop still waits and after a second Stop.
    const stop = yield* Effect.forkChild(Effect.flip(stopped.interrupt), {
      startImmediately: true,
    });
    yield* stopped.close;
    yield* Fiber.join(stop);
    yield* stopped.close;
    const stoppedTwice = yield* open("cleared");
    const firstStop = yield* stoppedTwice.interrupt.pipe(
      Effect.timeoutOption("10 seconds"),
      Effect.forkChild,
    );
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(firstStop);
    yield* stoppedTwice.close;
    yield* Effect.flip(stoppedTwice.interrupt);
    yield* stoppedTwice.close;
    const hanging = yield* open("cleared");

    yield* hanging.close;
    const late = yield* Effect.forkChild(open("cleared"));
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(late);
    // One wait is enough, for example when the open is retried or it is closed again.
    yield* hanging.close;
    const failed = yield* open("cleared");

    clis[5]!.pid = undefined;
    clis[5]!.emit("error", new Error("A CLI that never started emits no exit."));
    yield* failed.close;
    yield* open("cleared");
    assert.lengthOf(clis, 7);
  }),
);

it.effect("still waits for exit when a CLI kept past a Stop is closed later", () =>
  Effect.gen(function* () {
    const clis: Array<NodeEvents.EventEmitter & { pid: number | undefined }> = [];
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: ({ options }) => {
            const { signal } = new AbortController();
            options!.spawnClaudeCodeProcess!({ command: "claude", args: [], env: {}, signal });
            const messages = [
              { type: "system", subtype: "init", session_id: FORK_SESSION_ID },
              {
                type: "result",
                subtype: "error_during_execution",
                is_error: true,
                errors: [],
                session_id: FORK_SESSION_ID,
              },
            ];
            return {
              next: async () => {
                const value = messages.shift();
                return value ? { done: false, value } : { done: true, value: undefined };
              },
              interrupt: async () => {},
              close: () => {},
            } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const spawnClaudeCodeProcess = () => {
      const cli = Object.assign(new NodeEvents.EventEmitter(), {
        exitCode: null,
        pid: Number.MAX_SAFE_INTEGER,
      });
      clis.push(cli);
      return cli as unknown as ClaudeSdk.SpawnedProcess;
    };
    const open = () =>
      runner.open({
        ...resumedMcpQueryInput,
        options: { ...options, resume: FORK_SESSION_ID, spawnClaudeCodeProcess },
      });

    // Settling after a Stop clears the stopped flag, so a later close still waits for exit.
    const settled = yield* open();
    yield* settled.interrupt;
    yield* settled.messages.pipe(Stream.take(2), Stream.runDrain);
    yield* settled.close;
    const afterSettled = yield* Effect.forkChild(open());
    yield* TestClock.adjust("9 seconds");
    assert.lengthOf(clis, 1);
    clis[0]!.emit("exit", 0, null);
    const reused = yield* Fiber.join(afterSettled);

    // Offering a new turn also clears the stopped flag if result raced ahead of interrupt.
    yield* reused.interrupt;
    yield* reused.offer({
      type: "user",
      message: { role: "user", content: "next turn" },
      parent_tool_use_id: null,
      session_id: FORK_SESSION_ID,
    });
    yield* reused.close;
    const afterOffer = yield* Effect.forkChild(open());
    yield* TestClock.adjust("9 seconds");
    assert.lengthOf(clis, 2);
    clis[1]!.emit("exit", 0, null);
    yield* Fiber.join(afterOffer);
    assert.lengthOf(clis, 3);
  }),
);

it.effect("times out a CLI that never boots", () =>
  Effect.gen(function* () {
    const bootWait = "5 minutes" as const;
    const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const booted = Promise.withResolvers<void>();
    let queryCallCount = 0;
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: () => {
            queryCallCount += 1;
            const waiting = attempts[queryCallCount - 1]!;
            return {
              initializationResult: () => {
                waiting.resolve();
                return booted.promise;
              },
              // The CLI answers control requests only after it has booted.
              setMcpServers: async () => {
                waiting.resolve();
                await booted.promise;
                return { added: ["t3-code"], removed: [], errors: {} };
              },
              close: () => {},
              [Symbol.asyncDispose]: async () => {},
            } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const { resume, ...options } = resumedMcpQueryInput.options;
    const opening = yield* runner
      .open({ ...resumedMcpQueryInput, options: { ...options, sessionId: resume } })
      .pipe(Effect.result, Effect.forkChild);
    yield* Effect.promise(() => attempts[0]!.promise);
    yield* TestClock.adjust(bootWait);
    yield* Effect.promise(() => attempts[1]!.promise);
    yield* TestClock.adjust(bootWait);
    const result = yield* Fiber.join(opening);

    assert.equal(result._tag, "Failure");
    assert.equal(queryCallCount, 2);
    if (result._tag === "Failure")
      assert.equal(
        makeProviderFailure({
          cause: { _tag: "ProviderAdapterTurnStartError", cause: result.failure },
        }).message,
        "Claude timed out while starting up. Retry the turn; if it keeps failing, check Claude and the server logs.",
      );
  }),
);

function fakeClaudeCli(script: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-claude-cli-"));
  const cli = NodePath.join(dir, "claude");
  NodeFS.writeFileSync(cli, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return cli;
}

const openFakeCli = (cli: string) =>
  Effect.gen(function* () {
    const runner = yield* ClaudeAgentSdkQueryRunner;
    return yield* runner.open({
      threadId: ThreadId.make("thread-fake-cli"),
      providerSessionId: ProviderSessionId.make("session-fake-cli"),
      options: {
        sessionId: "native-session-fake-cli",
        model: "claude-sonnet-4-6",
        tools: [],
        permissionMode: "default",
        pathToClaudeCodeExecutable: cli,
      },
    });
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude CLI process", () => {
  const scopes = HostProcess.Platform.defaultValue() === "linux" ? [false, true] : [false];
  it.effect.each(scopes)("stops detached MCP helpers (scope missing: %s)", (missingScope) =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli("cat >/dev/null");
      const dir = NodePath.dirname(cli);
      const fifo = NodePath.join(dir, "alive");
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      const alive = NodeFS.createReadStream(fifo);
      const started = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const stopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const threadId = ThreadId.make("thread-helper");
      const config = ServerConfig.layerTest(dir, dir);
      const gateway = yield* Gateway.McpGateway.pipe(
        Effect.provide(
          Gateway.layer.pipe(
            Layer.provide(McpClientOAuth.layer),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(config),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
      );
      const instance = ProviderInstanceId.make("claude");
      const endpoint = "http://localhost/mcp";
      const authorizationHeader = "Bearer test-token";
      yield* gateway.route({
        enabled: true,
        threadId,
        credentialId: "credential",
        providerInstanceId: instance,
        endpoint,
        authorizationHeader,
        tools: { servers: [], disabledSkills: [], fingerprint: "test" },
      });
      const routes = yield* gateway.stdio(threadId, "credential");
      assert.isDefined(routes);
      const env = { HOME: dir, PATH: (yield* HostProcess.Environment).PATH };
      const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          makeTestQueryRunner({
            query: ({ options }) => {
              const child = options!.spawnClaudeCodeProcess!({
                command: cli,
                args: [],
                cwd: dir,
                env,
                signal: new AbortController().signal,
              });
              return {
                initializationResult: async () => ({}),
                setMcpServers: async () => ({ errors: {} }),
                close: () => child.stdin.end(),
              } as unknown as ClaudeSdk.Query;
            },
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(Gateway.McpGateway, gateway),
                // A login session can start Claude in a scope without being able to join it.
                Layer.succeed(AgentScope, {
                  ...AgentScope.defaultValue(),
                  wrap: ({ command, args }) =>
                    Effect.succeed({
                      command,
                      args,
                      unit: missingScope ? "t3code-missing.scope" : undefined,
                    }),
                }),
                ServerSettingsService.layerTest({ mcpGatewayEnabled: true }),
                config,
              ),
            ),
          ),
        ),
      );
      const command = "/bin/sh";
      const args = [
        "-c",
        `read -r line
        perl -e 'setpgrp(0,0); exec @ARGV' sh -c 'sleep 600 > alive & echo $! > pid'
        echo '{"id":1,"result":{"capabilities":{}}}'
        cat >/dev/null`,
      ];
      const session = yield* runner.open({
        threadId,
        providerSessionId: ProviderSessionId.make("session-helper"),
        mcpSession: {
          threadId,
          environmentId: EnvironmentId.make("env"),
          providerInstanceId: instance,
          providerSessionId: "credential",
          endpoint,
          authorizationHeader,
          browserToolsAvailable: false,
          tools: {
            servers: [{ name: "files", transport: { type: "stdio", command, args, env: [] } }],
            disabledSkills: [],
            fingerprint: "test",
          },
        },
        options: {
          cwd: dir,
          pathToClaudeCodeExecutable: cli,
          env,
          sessionId: "test",
          model: "test",
          tools: [],
          permissionMode: "default",
          mcpServers: { files: { command, args } },
        },
      });
      const [route] = routes.values();
      assert.isDefined(route);
      yield* route.handle("POST", undefined, Buffer.from('{"method":"initialize","id":1}'));
      yield* Effect.promise(() => started);
      yield* session.close;
      assert.isDefined(session.exited);
      yield* session.exited;
      yield* TestClock.adjust("2 seconds");
      yield* Effect.promise(() => stopped);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // The leftover child holds a FIFO open; its death produces EOF without polling.
  it.effect("stops what the CLI left running when the session closes", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          'sleep 600 > "$dir/alive" &',
          'echo $! > "$dir/leftover.pid"',
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const stopped = yield* Deferred.make<string>();
      const turnStart = DateTime.nowUnsafe();
      const session = yield* openFakeCli(cli).pipe(
        Effect.provide(
          realQueryRunner.pipe(
            Layer.provide(
              Layer.succeed(AgentScope, {
                ...AgentScope.defaultValue(),
                wrap: ({ command, args }) =>
                  Effect.succeed({ command, args, unit: "t3code-claude-test.scope" }),
                stop: (unit) => Deferred.succeed(stopped, unit).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
      );
      let closed = false;
      yield* Effect.addFinalizer(() => (closed ? Effect.void : session.close.pipe(Effect.ignore)));
      yield* Effect.promise(() => leftoverStarted);
      // The job shares the CLI's group, as a worker an MCP server starts does, so a Stop closes.
      assert.isTrue(yield* session.jobsRunSince(turnStart));
      yield* session.close;
      closed = true;
      yield* Effect.promise(() => leftoverStopped);
      assert.strictEqual(yield* Deferred.await(stopped), "t3code-claude-test.scope");
    }),
  );

  it.effect("reports a CLI's SIGKILL to its scope, but not the one that closes the session", () =>
    Effect.gen(function* () {
      const open = Effect.fnUntraced(function* (script: string) {
        const cli = fakeClaudeCli(script);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
        );
        const stopped = yield* Deferred.make<boolean | undefined>();
        const session = yield* openFakeCli(cli).pipe(
          Effect.provide(
            realQueryRunner.pipe(
              Layer.provide(
                Layer.succeed(AgentScope, {
                  ...AgentScope.defaultValue(),
                  wrap: ({ command, args }) =>
                    Effect.succeed({ command, args, unit: "t3code-claude.scope" }),
                  stop: (_unit, options) =>
                    Deferred.succeed(stopped, options?.sigkill).pipe(Effect.asVoid),
                }),
              ),
            ),
          ),
        );
        return { session, stopped: Deferred.await(stopped) };
      });

      const killed = yield* open("kill -KILL $$");
      assert.strictEqual(yield* killed.stopped, true);

      const closed = yield* open("trap 'kill -KILL $$' TERM\ncat > /dev/null");
      yield* closed.session.close;
      assert.strictEqual(yield* closed.stopped, false);
    }),
  );

  // The default AgentScope is what macOS gets: no systemd scope to catch a job outside the CLI's group.
  it.effect("stops a job the CLI started in its own process group when the session closes", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
          'echo $! > "$dir/leftover.pid"',
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
    }),
  );

  // A Bash call's shell leads its own group and exits at once, so its `nohup … &` job is
  // re-parented, in the dead shell's group, before a poll records it.
  it.effect("stops a job the CLI detached before a poll saw it when the session closes", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `perl -e 'setpgrp(0, 0); exec @ARGV' sh -c 'sleep 600 > "$1/alive" & echo $! > "$1/leftover.pid"' sh "$dir"`,
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
    }),
  );

  // What a Stop asks before it keeps the CLI: the same detached job, read while the CLI runs.
  it.effect("finds a job the running CLI detached since the turn began", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `perl -e 'setpgrp(0, 0); exec @ARGV' sh -c 'sleep 600 > "$1/alive" & echo $! > "$1/leftover.pid"' sh "$dir"`,
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      alive.resume();

      // Process start times are wall-clock times, so the turn starts on the wall clock too.
      const turnStart = DateTime.nowUnsafe();
      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.addFinalizer(() => session.close.pipe(Effect.ignore));
      yield* Effect.promise(() => leftoverStarted);
      assert.isTrue(yield* session.jobsRunSince(turnStart));
      // A turn that starts after the job did not start it. Start times read a second early.
      assert.isFalse(
        yield* session.jobsRunSince(DateTime.add(DateTime.nowUnsafe(), { seconds: 3 })),
      );
    }),
  );

  // `echo` is a shell builtin, so the CLI says it is ready without starting a process.
  const readyFifo = (dir: string) => {
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "ready")]);
    const ready = NodeFS.createReadStream(NodePath.join(dir, "ready"));
    return new Promise<void>((resolve) => ready.once("data", () => resolve()));
  };

  // Use a fixed table. On a busy host an unrelated unreadable process also prevents reuse.
  it.effect("ignores the fresh CLI's group watcher but counts its next child", () =>
    Effect.gen(function* () {
      const cli = processRow(1000, 10, 1);
      const watcher = {
        ...processRow(1001, cli.pid, 1),
        pgid: cli.pid,
        startTimeMicros: 1_100_000,
      };
      const worker = { ...processRow(1002, cli.pid, 1), pgid: cli.pid, startTimeMicros: 1_200_000 };
      const detachedWorker = { ...worker, ppid: 1, pgid: worker.pid };
      const tables = [
        { rows: [cli, watcher], complete: true },
        { rows: [cli, worker, watcher], complete: true },
        { rows: [cli, watcher], complete: false },
        { rows: [cli, detachedWorker, watcher], complete: true },
      ];
      const tracker = makeClaudeDescendantPoll(
        Effect.sync(() => tables.shift() ?? { rows: [], complete: false }),
      ).track(cli.pid);
      assert.deepStrictEqual(yield* tracker.startedSinceWhileRunning(1), {
        work: [],
        startedSince: [],
      });
      assert.deepStrictEqual(yield* tracker.startedSinceWhileRunning(1), {
        work: [worker],
        startedSince: [],
      });
      // A table that dropped a row blocks reuse without forgetting tracked descendants.
      assert.isUndefined(yield* tracker.startedSinceWhileRunning(1));
      assert.deepStrictEqual(yield* tracker.startedSinceWhileRunning(1), {
        work: [detachedWorker],
        startedSince: [],
      });
    }),
  );

  // A worker that left the tree in the CLI's group, with a clean environment and so no marker.
  it.effect("finds a job in the running CLI's group that left its tree without the marker", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir="${0%/*}"',
          '( env -i /bin/sleep 600 < /dev/null > /dev/null 2>&1 & echo $! > "$dir/leftover.pid" )',
          'echo > "$dir/ready"',
          "exec cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const ready = readyFifo(dir);
      const turnStart = DateTime.nowUnsafe();
      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.addFinalizer(() => session.close.pipe(Effect.ignore));
      yield* Effect.promise(() => ready);
      assert.isTrue(yield* session.jobsRunSince(turnStart));
    }),
  );

  // A marked job that launchd adopted is spared only when its executable is an app's.
  it.effect("counts a job as running when the macOS marker sweep cannot finish", () =>
    Effect.gen(function* () {
      const marker = "T3_TEST_MARKER=1";
      const rows = [{ pid: 4242, ppid: 1, pgid: 4242, startTimeSeconds: 0 }];
      const output = (stdout: string) => ({
        stdout,
        stderr: "",
        code: ChildProcessSpawner.ExitCode(0),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      });
      const timedOut = new ProcessRunner.ProcessTimeoutError({
        command: "ps",
        argumentCount: 6,
        timeoutMs: 5_000,
      });
      const sweep = (answers: { readonly environments: boolean; readonly executables: boolean }) =>
        markedMacOsProcesses({
          rows,
          marker,
          run: ({ args }) => {
            if (args.includes("pid=,comm=")) {
              return answers.executables
                ? Effect.succeed(output("4242 /bin/sleep"))
                : Effect.fail(timedOut);
            }
            if (!answers.environments) return Effect.fail(timedOut);
            return Effect.succeed(
              output(args.includes("-E") ? `4242 501 sleep 600 ${marker}` : "4242 501 sleep 600"),
            );
          },
        });

      // A restricted process can show only argv, even when ps -E succeeds.
      const unmarked = (command: string, extended: string) =>
        markedMacOsProcesses({
          rows,
          marker,
          run: ({ args }) => Effect.succeed(output(args.includes("-E") ? extended : command)),
        }).pipe(Effect.provideService(HostProcess.UserId, 501));
      assert.deepEqual(yield* unmarked("", ""), { marked: [], complete: true });
      const malformed = "4242 ? sleep 600";
      assert.deepEqual(yield* unmarked(malformed, malformed), { marked: [], complete: false });
      assert.deepEqual(yield* unmarked("4242 501 sleep 600", "4242 501 sleep 600"), {
        marked: [],
        complete: false,
      });
      assert.deepEqual(yield* unmarked("4242 502 sleep 600", "4242 502 sleep 600"), {
        marked: [],
        complete: true,
      });
      const argv = `4242 501 echo ${marker}`;
      assert.deepEqual(yield* unmarked(argv, `${argv} PATH=/usr/bin`), {
        marked: [],
        complete: true,
      });

      // The launchd root exits before ps can name it. Its child is still marked.
      const partial = yield* markedMacOsProcesses({
        rows: [...rows, processRow(4243, 4242, 1)],
        marker,
        run: ({ args }) =>
          Effect.succeed(
            args.includes("pid=,comm=")
              ? { ...output(""), code: ChildProcessSpawner.ExitCode(1) }
              : output(args.includes("-E") ? `4243 501 sleep 600 ${marker}` : "4243 501 sleep 600"),
          ),
      });
      assert.deepEqual(partial, { marked: [], complete: false });

      assert.deepEqual(yield* sweep({ environments: true, executables: true }), {
        marked: rows,
        complete: true,
      });
      assert.deepEqual(yield* sweep({ environments: false, executables: true }), {
        marked: [],
        complete: false,
      });
      assert.deepEqual(yield* sweep({ environments: true, executables: false }), {
        marked: [],
        complete: false,
      });
    }),
  );

  // A job that made itself undumpable keeps its environment from its own user. So does a zombie,
  // which has exited.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "counts an unreadable live process of this user as a possible job, and no other",
    () =>
      Effect.gen(function* () {
        const job = NodeChildProcess.spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
        yield* Effect.addFinalizer(() => Effect.sync(() => job.kill()));
        const exited = NodeChildProcess.spawnSync("true").pid;
        const fileSystem = yield* FileSystem.FileSystem;
        const denyingEnvironments = (zombie?: number) =>
          FileSystem.FileSystem.of({
            ...fileSystem,
            readFileString: (path, encoding) =>
              path.endsWith("/environ")
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readFileString",
                      pathOrDescriptor: path,
                    }),
                  )
                : path === `/proc/${zombie}/stat`
                  ? Effect.succeed(`${zombie} (sleep) Z 1 ${zombie} ${zombie} 0 -1`)
                  : fileSystem.readFileString(path, encoding),
          });
        const row = (pid: number) => ({ pid, ppid: 1, pgid: pid, startTimeSeconds: 0 });
        const sweep = (pids: ReadonlyArray<number>, zombie?: number) =>
          markedLinuxProcesses({
            fileSystem: denyingEnvironments(zombie),
            rows: pids.map(row),
            marker: "T3_TEST_MARKER=1",
          });

        assert.deepEqual(yield* sweep([exited]), { marked: [], complete: true });
        assert.deepEqual(yield* sweep([job.pid!]), { marked: [], complete: false });
        assert.deepEqual(yield* sweep([job.pid!], job.pid!), { marked: [], complete: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads the processes of a cgroup and of every cgroup below it", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cgroup-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );
      NodeFS.mkdirSync(NodePath.join(root, "container", "inner"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(root, "cgroup.procs"), "100\n");
      NodeFS.writeFileSync(NodePath.join(root, "cgroup.stat"), "nr_descendants 2\n");
      NodeFS.writeFileSync(NodePath.join(root, "container", "cgroup.procs"), "200\n201\n");
      NodeFS.writeFileSync(NodePath.join(root, "container", "inner", "cgroup.procs"), "300\n");
      const fileSystem = yield* FileSystem.FileSystem;
      const members = yield* readCgroupTreeMembers({ fileSystem, root });
      assert.deepEqual(
        [...members].toSorted((a, b) => a - b),
        [100, 200, 201, 300],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("treats a child that joins the scope after the process snapshot as work", () =>
    Effect.gen(function* () {
      const cli = processRow(100, 1, 0);
      const parent = processRow(200, 100, 0);
      let forked = false;
      const fileSystem = FileSystem.makeNoop({
        readDirectory: () => Effect.succeed([]),
        readFileString: (path) =>
          Effect.succeed(
            path.endsWith("/cgroup") ? "0::/test" : forked ? "100\n200\n300\n" : "100\n200\n",
          ),
      });
      const check = (fork: boolean, complete = true) =>
        scopeJobsSince({
          fileSystem,
          unit: "t3code-claude-test.scope",
          cliPid: cli.pid,
          sinceSeconds: 1,
          readProcessTable: Effect.sync(() => {
            forked = fork;
            return { rows: [cli, parent], complete };
          }),
        });
      assert.isFalse(yield* check(false));
      assert.isTrue(yield* check(true));
      assert.isTrue(yield* check(false, false));
    }),
  );

  // T3 starts the holder with the CLI, so on the turn that launched the CLI it is as new as a job.
  it.effect.each([
    { scope: "only its holder", environs: { 200: "own" }, jobs: false },
    { scope: "a job beside its holder", environs: { 200: "own", 300: "none" }, jobs: true },
    { scope: "a sleep the user started", environs: { 200: "none" }, jobs: true },
    { scope: "another scope's holder", environs: { 200: "other" }, jobs: true },
    { scope: "a process it cannot read", environs: { 200: "unreadable" }, jobs: true },
  ] as const)("counts jobs on the launching turn of a scope with $scope", ({ environs, jobs }) =>
    Effect.gen(function* () {
      const unit = "t3code-claude-test.scope";
      const environ = {
        own: `PATH=/bin\0T3CODE_SCOPE_HOLDER=${unit}\0`,
        other: "PATH=/bin\0T3CODE_SCOPE_HOLDER=t3code-claude-other.scope\0",
        none: "PATH=/bin\0",
      };
      const files = new Map<string, string>([
        ["/proc/100/cgroup", "0::/test"],
        ["/sys/fs/cgroup/test/cgroup.procs", ["100", ...Object.keys(environs)].join("\n")],
      ]);
      for (const [pid, kind] of Object.entries(environs)) {
        if (kind !== "unreadable") files.set(`/proc/${pid}/environ`, environ[kind]);
      }
      const found = yield* scopeJobsSince({
        fileSystem: FileSystem.makeNoop({
          readDirectory: () => Effect.succeed([]),
          readFileString: (path) => {
            const text = files.get(path);
            return text === undefined
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: path,
                  }),
                )
              : Effect.succeed(text);
          },
        }),
        unit,
        cliPid: 100,
        sinceSeconds: 49,
        readProcessTable: Effect.succeed({
          rows: [
            processRow(100, 1, 50),
            ...Object.keys(environs).map((pid) => processRow(Number(pid), 100, 50)),
          ],
          complete: true,
        }),
      });
      assert.equal(found, jobs);
    }),
  );

  // In a scope the CLI's cgroup answers. The test's CLI shares the runner's cgroup, so only a
  // bound past every process proves the read; a failed read would answer true.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reads the jobs of a scoped CLI from its cgroup",
    () =>
      Effect.gen(function* () {
        const cli = fakeClaudeCli(
          [
            'dir=$(dirname "$0")',
            `setsid sh -c 'sleep 600 > "$1/alive" & echo $! > "$1/leftover.pid"' sh "$dir"`,
            "cat > /dev/null",
          ].join("\n"),
        );
        const dir = NodePath.dirname(cli);
        NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
            } catch {}
            NodeFS.rmSync(dir, { recursive: true, force: true });
          }),
        );
        const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
        const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
        alive.resume();

        const turnStart = DateTime.nowUnsafe();
        const session = yield* openFakeCli(cli).pipe(
          Effect.provide(
            realQueryRunner.pipe(
              Layer.provide(
                Layer.succeed(AgentScope, {
                  ...AgentScope.defaultValue(),
                  wrap: ({ command, args }) =>
                    Effect.succeed({ command, args, unit: "t3code-claude-test.scope" }),
                }),
              ),
            ),
          ),
        );
        yield* Effect.addFinalizer(() => session.close.pipe(Effect.ignore));
        yield* Effect.promise(() => leftoverStarted);
        assert.isTrue(yield* session.jobsRunSince(turnStart));
        assert.isFalse(
          yield* session.jobsRunSince(DateTime.add(DateTime.nowUnsafe(), { seconds: 3 })),
        );
      }),
  );

  const processRow = (pid: number, ppid: number, startedSecond: number) => ({
    pid,
    ppid,
    pgid: pid,
    startTimeSeconds: startedSecond,
  });

  it.effect(
    "stops at exit only what the CLI left running, never a process that took a job's pid",
    () => {
      const orphan = processRow(1300, 1, 1);
      // Unrelated processes take both finished jobs' pids, one in the second its job started.
      const unrelated = [processRow(1100, 1, 2), processRow(1200, 1, 1)];
      const tables = [
        [
          processRow(1000, 10, 0),
          processRow(1001, 1000, 0),
          processRow(1100, 1001, 1),
          processRow(1200, 1001, 1),
          processRow(1300, 1001, 1),
        ],
        [processRow(1000, 10, 0), orphan],
        [processRow(1000, 10, 0), ...unrelated, orphan],
        [...unrelated, orphan],
      ];
      const tracker = makeClaudeDescendantPoll(
        Effect.sync(() => ({ rows: tables.shift() ?? [], complete: true })),
      ).track(1000);
      return Effect.gen(function* () {
        yield* tracker.refresh;
        yield* tracker.refresh;
        yield* tracker.refresh;
        assert.deepStrictEqual(
          (yield* tracker.leftovers).tracked.map((row) => row.pid),
          [1300],
        );
      });
    },
  );

  it.effect("reads the process table once per poll for every working CLI", () => {
    let reads = 0;
    const descendantPoll = makeClaudeDescendantPoll(
      Effect.sync(() => {
        reads++;
        return {
          rows: [
            processRow(1000, 10, 0),
            processRow(1100, 1000, 1),
            processRow(1200, 10, 1),
            processRow(1300, 1200, 2),
            processRow(2000, 10, 0),
            processRow(2100, 2000, 1),
          ],
          complete: true,
        };
      }),
    );
    const first = descendantPoll.track(1000);
    first.commands.add(1200);
    const second = descendantPoll.track(2000);
    return Effect.gen(function* () {
      first.work();
      second.work();
      yield* descendantPoll.poll;
      assert.strictEqual(reads, 1);
      assert.deepStrictEqual(
        [...first.tracked.values()].map((row) => row.pid),
        [1300, 1100],
      );
      assert.deepStrictEqual(
        [...second.tracked.values()].map((row) => row.pid),
        [2100],
      );
      yield* first.leftovers;
      assert.isTrue(descendantPoll.hasLive());
      // A settled turn reads the table once more, then idles out of polls.
      yield* second.settle;
      assert.strictEqual(reads, 3);
      assert.isFalse(descendantPoll.hasLive());
      yield* descendantPoll.poll;
      assert.strictEqual(reads, 3);
    });
  });

  it.effect("spares LaunchServices .app bundles but still stops other marked macOS jobs", () =>
    Effect.gen(function* () {
      const rows = [
        processRow(4728, 1, 10),
        processRow(4729, 4728, 11),
        processRow(5100, 1, 10),
        processRow(6001, 6000, 10),
        processRow(7000, 1, 10),
      ];
      const marked = new Set([4728, 4729, 5100, 6001]);
      const select = (comm: string) =>
        selectMarkedMacOsDescendants(rows, marked, () => Effect.succeed(comm));

      const selected = yield* select(
        [" 4728 /Applications/My App.app/Contents/MacOS/My App", " 5100 /usr/local/bin/node"].join(
          "\n",
        ),
      );
      assert.deepStrictEqual(
        selected.marked.map((row) => row.pid),
        [5100, 6001],
      );
      // An unknown executable spares the launchd root, never a job under a live parent.
      const unknown = yield* select("");
      assert.deepStrictEqual(
        unknown.marked.map((row) => row.pid),
        [6001],
      );
    }),
  );

  const rootRefusal =
    "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";

  const startupFailureMessage = (stderr: string) =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(`printf '%s\\n' '${stderr}' >&2\nexit 1`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
      );
      const session = yield* openFakeCli(cli);
      const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      return Exit.isFailure(exit)
        ? makeProviderFailure({ cause: exit.cause, class: "transport_error" }).message
        : "";
    });

  // Startup stderr can carry paths, tokens, or settings, so only the known
  // refusal reaches the failure the client shows.
  it.effect("keeps other startup stderr out of the turn failure", () =>
    Effect.gen(function* () {
      const surrounded = yield* startupFailureMessage(
        `token=sk-private-123\n${rootRefusal}\nat /home/private/settings.json`,
      );
      assert.include(surrounded, rootRefusal);
      assert.notInclude(surrounded, "sk-private-123");
      assert.notInclude(surrounded, "/home/private");

      const unknown = yield* startupFailureMessage("token=sk-private-123");
      assert.notInclude(unknown, "sk-private-123");
      // The exit status carries no private text and tells the user the CLI itself died.
      assert.include(unknown, "Claude Code process exited with code 1");

      const missingConversation = yield* startupFailureMessage(
        "No conversation found with session ID: sk-private-123",
      );
      assert.include(missingConversation, "could not find this conversation");
      assert.notInclude(missingConversation, "sk-private-123");
    }).pipe(Effect.provide(realQueryRunner)),
  );

  // What Claude Code writes when the session store behind --resume is gone.
  it.effect("names a resumed conversation Claude Code cannot find", () =>
    Effect.gen(function* () {
      const missing = "No conversation found with session ID: native-session-fake-cli";
      const result = JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 0,
        duration_ms: 0,
        duration_api_ms: 0,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        permission_denials: [],
        errors: [missing],
        session_id: "native-session-fake-cli",
        uuid: "00000000-0000-4000-8000-000000000000",
      });
      const cli = fakeClaudeCli(
        `printf '%s\\n' '${result}'\nprintf '%s\\n' '${missing}' >&2\nexit 1`,
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
      );
      const session = yield* openFakeCli(cli);
      const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.include(
          makeProviderFailure({ cause: exit.cause, class: "transport_error" }).message,
          "could not find this conversation",
        );
      }
    }).pipe(Effect.provide(realQueryRunner)),
  );

  // The CLI keeps running its turn after its pipes close, so a server that
  // crashed would leave it working next to the session it resumes. One that ignores
  // TERM needs the KILL, which a `sleep` on a hung PATH entry used to hold off forever.
  it.effect("stops the CLI when the server that started it goes away", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        ["trap '' TERM", 'exec /bin/sleep 600 > "$(dirname "$0")/alive"'].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      const shadowSleep = NodePath.join(dir, "bin", "sleep");
      NodeFS.mkdirSync(NodePath.dirname(shadowSleep));
      NodeFS.writeFileSync(shadowSleep, `#!/bin/sh\n: > '${dir}/shadow-slept'\n`, { mode: 0o755 });
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      const child = spawnClaudeProcessGroup({
        command: cli,
        args: [],
        cwd: dir,
        env: { ...process.env, PATH: `${NodePath.dirname(shadowSleep)}:/usr/bin:/bin` },
        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- This crash fixture closes pipes itself; aborting on test teardown raises an unrelated process error.
        signal: new AbortController().signal,
      }) as NodeChildProcess.ChildProcess;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            signalProcessGroup(child.pid ?? 0, "SIGKILL");
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const turnStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const turnStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();
      yield* Effect.promise(() => turnStarted);

      // A dying server's descriptors close; the kernel would do this for it.
      for (const pipe of child.stdio) pipe?.destroy();
      yield* Effect.promise(() => turnStopped);
      assert.isFalse(NodeFS.existsSync(NodePath.join(dir, "shadow-slept")));
    }),
  );

  // A native cwd makes libuv wait for chdir, which a hung mount stalls with the whole server.
  it.effect("enters the cwd in the child, so a missing one fails the CLI and not the spawn", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli('pwd -P > "$(dirname "$0")/cwd"');
      const dir = NodePath.dirname(cli);
      const workspace = NodePath.join(dir, "work space");
      NodeFS.mkdirSync(workspace);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const exitCode = (cwd: string) =>
        Effect.promise(
          () =>
            new Promise<number | null>((resolve) =>
              spawnClaudeProcessGroup({
                command: cli,
                args: [],
                cwd,
                env: process.env,
                signal: new AbortController().signal,
              }).once("exit", resolve),
            ),
        );
      assert.equal(yield* exitCode(workspace), 0);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(dir, "cwd"), "utf8"),
        `${NodeFS.realpathSync(workspace)}\n`,
      );
      assert.equal(yield* exitCode(NodePath.join(dir, "missing")), 125);
    }),
  );

  it.effect("marks the CLI's jobs with its thread and counts it as an agent until it exits", () => {
    let runningAgents = 0;
    let releaseAgent!: () => void;
    const agentReleased = new Promise<void>((resolve) => (releaseAgent = resolve));
    const runner = layerQueryRunner.pipe(
      Layer.provide(
        Layer.effect(
          PortScanner.PortDiscovery,
          Effect.gen(function* () {
            const base = yield* PortScanner.PortDiscovery;
            return {
              ...base,
              trackAgent: () => {
                runningAgents += 1;
                return () => {
                  runningAgents -= 1;
                  releaseAgent();
                };
              },
            };
          }),
        ).pipe(Layer.provide(PortScanner.layerTest)),
      ),
      Layer.provide(
        Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `printf '%s %s' "$${PortScanner.AGENT_THREAD_ENV}" "$CLAUDE_CODE_TASK_LIST_ID" > "$dir/thread"`,
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "thread")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const threadRead = new Promise<string>((resolve) => {
        let thread = "";
        NodeFS.createReadStream(NodePath.join(dir, "thread"), "utf8")
          .on("data", (chunk) => (thread += chunk))
          .once("end", () => resolve(thread));
      });

      const session = yield* openFakeCli(cli);
      assert.equal(yield* Effect.promise(() => threadRead), "thread-fake-cli thread-fake-cli");
      assert.equal(runningAgents, 1);
      yield* session.close;
      yield* Effect.promise(() => agentReleased);
      assert.equal(runningAgents, 0);
    }).pipe(Effect.provide(runner));
  });
});
