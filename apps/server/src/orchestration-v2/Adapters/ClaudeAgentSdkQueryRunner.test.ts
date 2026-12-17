// oxlint-disable effecttsgo/node-builtin-import -- the fake CLI and its leftover child are real processes.
import type * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t2code/contracts/baseSchemas";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t2code/shared/HostProcess";
import { AgentScope } from "@t2code/shared/AgentScope";
import { ProviderEventLoggers } from "@t2code/provider-core/server/ProviderEventLoggers";
import { makeProviderFailure } from "@t2code/provider-core/server/failure";
import { signalProcessGroup } from "@t2code/provider-core/server/processGroup";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Gateway from "../../mcp/McpGateway.ts";
import * as McpClientOAuth from "../../mcp/McpClientOAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as LaunchedChild from "../../process/launchedChild.ts";
import * as ProcessLauncher from "../../process/ProcessLauncher.ts";
import { ClaudeAgentSdkQueryRunner, type ClaudeAgentSdkBindings, type ClaudeAgentSdkQueryOpenInput, layerQueryRunner, makeClaudeDescendantPoll, makeLayerQueryRunner, selectMarkedMacOsDescendants, spawnClaudeProcessGroup } from "./ClaudeAdapter.ts";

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
        prefix: "t2-claude-fork-config-",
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
const forkRunnerLayer = layerQueryRunner.pipe(
  Layer.provide(PortScanner.layerTest),
  Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
);

it.effect("forked Claude sessions keep their compaction chain", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-claude-fork-compact-",
      });
      const uuid = (n: number) => `bbbbbbbb-0000-4000-8000-00000000000${n}`;
      const turn = (id: number, parent: string | null, role: "user" | "assistant") => ({
        ...sessionEntry(uuid(id), parent, {
          role,
          content: role === "user" ? `question ${id}` : [{ type: "text", text: `answer ${id}` }],
        }),
        type: role,
      });
      const projectDir = yield* writeClaudeSession(configDir, [
        turn(1, null, "user"),
        turn(2, uuid(1), "assistant"),
        turn(3, uuid(2), "user"),
        turn(4, uuid(3), "assistant"),
        {
          ...sessionEntry(uuid(5), null, undefined),
          type: "system",
          subtype: "compact_boundary",
          content: "Conversation compacted",
          logicalParentUuid: uuid(4),
          compactMetadata: {
            trigger: "manual",
            preTokens: 19979,
            preservedSegment: { headUuid: uuid(3), anchorUuid: uuid(6), tailUuid: uuid(4) },
            preservedMessages: {
              anchorUuid: uuid(6),
              uuids: [uuid(3), uuid(4)],
              allUuids: [uuid(3), uuid(4)],
            },
            postTokens: 3589,
          },
        },
        {
          ...turn(6, uuid(5), "user"),
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
        },
        turn(7, uuid(4), "user"),
        turn(8, uuid(7), "assistant"),
      ]);

      const runner = yield* ClaudeAgentSdkQueryRunner;
      const forked = yield* runner.forkSession({
        sessionId: FORK_SESSION_ID,
        options: { dir: "/repo" },
        environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        threadId: ThreadId.make("thread-fork-compaction"),
        providerSessionId: ProviderSessionId.make("session-fork-compaction"),
      });

      const entries: ReadonlyArray<{
        readonly uuid?: string;
        readonly subtype?: string;
        readonly compactMetadata?: {
          readonly preservedSegment: Record<"headUuid" | "anchorUuid" | "tailUuid", string>;
          readonly preservedMessages: {
            readonly anchorUuid: string;
            readonly uuids: string[];
            readonly allUuids: string[];
          };
        };
      }> = (yield* fileSystem.readFileString(path.join(projectDir, `${forked.sessionId}.jsonl`)))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const forkedUuids = new Set(entries.map((entry) => entry.uuid));
      const boundary = entries.find((entry) => entry.subtype === "compact_boundary");
      assert.isDefined(boundary?.compactMetadata);
      const { preservedSegment, preservedMessages } = boundary!.compactMetadata!;
      const danglingRefs = [
        ...Object.values(preservedSegment),
        preservedMessages.anchorUuid,
        ...preservedMessages.uuids,
        ...preservedMessages.allUuids,
      ].filter((ref) => !forkedUuids.has(ref));
      assert.deepEqual(danglingRefs, [], "compaction refs missing from the forked transcript");
    }).pipe(Effect.provide(forkRunnerLayer)),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
it.effect("forked Claude sessions keep their compaction chain", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-claude-fork-compact-",
      });
      const uuid = (n: number) => `bbbbbbbb-0000-4000-8000-00000000000${n}`;
      const turn = (id: number, parent: string | null, role: "user" | "assistant") => ({
        ...sessionEntry(uuid(id), parent, {
          role,
          content: role === "user" ? `question ${id}` : [{ type: "text", text: `answer ${id}` }],
        }),
        type: role,
      });
      const projectDir = yield* writeClaudeSession(configDir, [
        turn(1, null, "user"),
        turn(2, uuid(1), "assistant"),
        turn(3, uuid(2), "user"),
        turn(4, uuid(3), "assistant"),
        {
          ...sessionEntry(uuid(5), null, undefined),
          type: "system",
          subtype: "compact_boundary",
          content: "Conversation compacted",
          logicalParentUuid: uuid(4),
          compactMetadata: {
            trigger: "manual",
            preTokens: 19979,
            preservedSegment: { headUuid: uuid(3), anchorUuid: uuid(6), tailUuid: uuid(4) },
            preservedMessages: {
              anchorUuid: uuid(6),
              uuids: [uuid(3), uuid(4)],
              allUuids: [uuid(3), uuid(4)],
            },
            postTokens: 3589,
          },
        },
        {
          ...turn(6, uuid(5), "user"),
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
        },
        turn(7, uuid(4), "user"),
        turn(8, uuid(7), "assistant"),
      ]);

      const runner = yield* ClaudeAgentSdkQueryRunner;
      const forked = yield* runner.forkSession({
        sessionId: FORK_SESSION_ID,
        options: { dir: "/repo" },
        environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        threadId: ThreadId.make("thread-fork-compaction"),
        providerSessionId: ProviderSessionId.make("session-fork-compaction"),
      });

      const entries: ReadonlyArray<{
        readonly uuid?: string;
        readonly subtype?: string;
        readonly compactMetadata?: {
          readonly preservedSegment: Record<"headUuid" | "anchorUuid" | "tailUuid", string>;
          readonly preservedMessages: {
            readonly anchorUuid: string;
            readonly uuids: string[];
            readonly allUuids: string[];
          };
        };
      }> = (yield* fileSystem.readFileString(path.join(projectDir, `${forked.sessionId}.jsonl`)))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const forkedUuids = new Set(entries.map((entry) => entry.uuid));
      const boundary = entries.find((entry) => entry.subtype === "compact_boundary");
      assert.isDefined(boundary?.compactMetadata);
      const { preservedSegment, preservedMessages } = boundary!.compactMetadata!;
      const danglingRefs = [
        ...Object.values(preservedSegment),
        preservedMessages.anchorUuid,
        ...preservedMessages.uuids,
        ...preservedMessages.allUuids,
      ].filter((ref) => !forkedUuids.has(ref));
      assert.deepEqual(danglingRefs, [], "compaction refs missing from the forked transcript");
    }).pipe(Effect.provide(forkRunnerLayer)),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("finds a subagent's launch call under the instance's own CLAUDE_CONFIG_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-claude-subagent-config-",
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
      "t2-code": {
        type: "http",
        url: "http://localhost:3772/mcp",
        headers: { Authorization: "Bearer test-mcp-credential" },
      },
    },
  },
} satisfies ClaudeAgentSdkQueryOpenInput;

it.effect("resumes a session whose history exceeds the status-probe output limit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t2-claude-large-history-",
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
          added: ["tracker", "offline", "t2-code"],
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
                  return Promise.resolve({ added: ["t2-code"], removed: [], errors: {} });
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
  { case: "a reply without a rule list", response: {}, readable: false },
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
                return { added: ["t2-code"], removed: [], errors: {} };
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
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-claude-cli-"));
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
                ServerSettingsService.layerTest(),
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
      const session = yield* openFakeCli(cli).pipe(
        Effect.provide(
          realQueryRunner.pipe(
            Layer.provide(
              Layer.succeed(AgentScope, {
                ...AgentScope.defaultValue(),
                wrap: ({ command, args }) =>
                  Effect.succeed({ command, args, unit: "t2code-claude-test.scope" }),
                stop: (unit) => Deferred.succeed(stopped, unit).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
      );
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
      assert.strictEqual(yield* Deferred.await(stopped), "t2code-claude-test.scope");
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

  // Live clock: the job is found by polling while the CLI runs, and the CLI exits on its own.
  it.live("stops a job the CLI started in its own process group when the CLI exits", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
          'echo $! > "$dir/leftover.pid"',
          "sleep 3",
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
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.promise(() => leftoverStopped);
    }),
  );

  const processRow = (pid: number, ppid: number, startedSecond: number) => ({
    pid,
    ppid,
    pgid: pid,
    startTimeSeconds: startedSecond,
  });
  const byNumber = (left: number, right: number) => left - right;

  it.effect(
    "keeps only the descendants the CLI still has running, however many jobs it ran",
    () => {
      let table: ReadonlyArray<ReturnType<typeof processRow>> = [];
      const tracker = makeClaudeDescendantPoll(Effect.sync(() => table)).track(1000);
      const jobs = (poll: number) => [0, 1, 2, 3].map((job) => 1100 + poll * 4 + job);
      return Effect.gen(function* () {
        for (let poll = 0; poll < 50; poll++) {
          table = [
            processRow(1000, 10, 0),
            processRow(1001, 1000, 0),
            // A job that outlives the shell that started it is re-parented.
            ...(poll === 0 ? [processRow(1003, 1000, 0)] : []),
            processRow(1002, poll === 0 ? 1003 : 1, 0),
            ...jobs(poll).map((pid) => processRow(pid, 1001, 1)),
          ];
          yield* tracker.refresh;
          // A failed `ps` reads as no rows.
          table = [];
          yield* tracker.refresh;
        }
        assert.strictEqual(tracker.tracked.size, 6);
        assert.deepStrictEqual(
          [...tracker.tracked.values()].map((row) => row.pid).toSorted(byNumber),
          [1001, 1002, ...jobs(49)],
        );
      });
    },
  );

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
      const tracker = makeClaudeDescendantPoll(Effect.sync(() => tables.shift() ?? [])).track(1000);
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

  it.effect("rejects a same-second pid reuse after an intervening lower precision snapshot", () => {
    const cli = processRow(1000, 10, 0);
    const child = processRow(1100, 1000, 1);
    const orphan = { ...child, ppid: 1 };
    const tables = [
      [cli, { ...child, startTimeMicros: 1000001 }],
      [cli, orphan],
      [{ ...orphan, startTimeMicros: 1000002 }, processRow(1101, orphan.pid, 2)],
    ];
    const tracker = makeClaudeDescendantPoll(Effect.sync(() => tables.shift() ?? [])).track(
      cli.pid,
    );
    return Effect.gen(function* () {
      yield* tracker.refresh;
      yield* tracker.refresh;
      assert.deepStrictEqual(yield* tracker.leftovers, { tracked: [], startedSince: [] });
    });
  });

  // The poll and a session close read the table independently. The older table still lists a
  // re-parented job and the child it just started; the newer one lists a job started since.
  it.effect(
    "stops at exit what the poll and a session close found, reading at the same time",
    () => {
      type Table = ReadonlyArray<ReturnType<typeof processRow>>;
      const cli = processRow(1000, 10, 0);
      const olderReadStarted = Deferred.makeUnsafe<void>();
      const olderRead = Deferred.makeUnsafe<Table>();
      let read: Effect.Effect<Table> = Effect.succeed([
        cli,
        processRow(1001, 1000, 0),
        processRow(1100, 1001, 1),
      ]);
      const tracker = makeClaudeDescendantPoll(Effect.suspend(() => read)).track(1000);
      return Effect.gen(function* () {
        yield* tracker.refresh;
        read = Deferred.succeed(olderReadStarted, undefined).pipe(
          Effect.andThen(Deferred.await(olderRead)),
        );
        const older = yield* tracker.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(olderReadStarted);
        read = Effect.succeed([cli, processRow(1200, 1, 1), processRow(1300, 1000, 2)]);
        const newer = yield* tracker.refresh.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(olderRead, [
          cli,
          processRow(1100, 1, 1),
          processRow(1200, 1100, 1),
        ]);
        yield* Fiber.join(older);
        yield* Fiber.join(newer);
        read = Effect.succeed([processRow(1200, 1, 1), processRow(1300, 1, 2)]);
        assert.deepStrictEqual(
          (yield* tracker.leftovers).tracked.map((row) => row.pid).toSorted(byNumber),
          [1200, 1300],
        );
      });
    },
  );

  it.effect("reads the process table once per poll for every working CLI", () => {
    let reads = 0;
    const descendantPoll = makeClaudeDescendantPoll(
      Effect.sync(() => {
        reads++;
        return [
          processRow(1000, 10, 0),
          processRow(1100, 1000, 1),
          processRow(1200, 10, 1),
          processRow(1300, 1200, 2),
          processRow(2000, 10, 0),
          processRow(2100, 2000, 1),
        ];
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

  it.effect(
    "does not record a poll's table into a CLI that started working after the read began",
    () => {
      const readStarted = Deferred.makeUnsafe<void>();
      const table = Deferred.makeUnsafe<ReadonlyArray<ReturnType<typeof processRow>>>();
      const descendantPoll = makeClaudeDescendantPoll(
        Deferred.succeed(readStarted, undefined).pipe(Effect.andThen(Deferred.await(table))),
      );
      return Effect.gen(function* () {
        const first = descendantPoll.track(1000);
        first.work();
        const polling = yield* descendantPoll.poll.pipe(Effect.forkChild);
        yield* Deferred.await(readStarted);
        // The earlier process at pid 2000 exited and the pid went to a newly tracked CLI.
        const late = descendantPoll.track(2000);
        late.work();
        yield* Deferred.succeed(table, [
          processRow(1000, 10, 0),
          processRow(1100, 1000, 1),
          processRow(2000, 10, 0),
          processRow(2100, 2000, 1),
        ]);
        yield* Fiber.join(polling);
        assert.deepStrictEqual(
          [...first.tracked.values()].map((row) => row.pid),
          [1100],
        );
        assert.strictEqual(late.tracked.size, 0);
      });
    },
  );

  it.effect("reads the CLI's process tree once when its turn ends and not while it is idle", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `while read -r line; do case "$line" in *'"type":"user"'*) break;; esac; done`,
          `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
          'echo $! > "$dir/leftover.pid"',
          `echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"native-session-fake-cli"}'`,
          'read -r _ < "$dir/exit"',
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "exit")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();
      let listings = 0;
      const countingSpawner = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          return ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand" && command.command === "ps") listings += 1;
            return spawner.spawn(command);
          });
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      const session = yield* openFakeCli(cli).pipe(
        Effect.provide(
          layerQueryRunner.pipe(
            Layer.provide(countingSpawner),
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const turnEnded = yield* Deferred.make<void>();
      yield* session.messages.pipe(
        Stream.tap((message) =>
          message.type === "result" ? Deferred.succeed(turnEnded, undefined) : Effect.void,
        ),
        Stream.runDrain,
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* session.offer({
        type: "user",
        message: { role: "user", content: "Start a job." },
        parent_tool_use_id: null,
        session_id: "native-session-fake-cli",
      });
      yield* Deferred.await(turnEnded);
      const listingsAtTurnEnd = listings;
      yield* TestClock.adjust("1 minute");
      // The CLI exits on its own, so only the turn-end read can have recorded the job.
      yield* Effect.promise(() => NodeFS.promises.writeFile(NodePath.join(dir, "exit"), "\n"));
      yield* Effect.promise(() => leftoverStopped);
      assert.equal(listings, listingsAtTurnEnd + 1);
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

  // A restarted server reaps recorded CLIs, so a CLI must never run before its record exists.
  it.effect("records the CLI before it runs and forgets it once it exits", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        ['dir=$(dirname "$0")', 'printf \'%s %s\' "$$" "$(cat "$dir/record")" > "$dir/seen"'].join(
          "\n",
        ),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "seen")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const forgotten = yield* Deferred.make<void>();
      let registered = 0;
      spawnClaudeProcessGroup(
        {
          command: cli,
          args: [],
          cwd: dir,
          env: process.env,
          // @effect-diagnostics-next-line abortControllerInEffect:off - The CLI exits on its own.
          signal: new AbortController().signal,
        },
        undefined,
        undefined,
        undefined,
        (pid) => {
          registered = pid;
          NodeFS.writeFileSync(NodePath.join(dir, "record"), String(pid));
          return () => Deferred.doneUnsafe(forgotten, Effect.void);
        },
        // Linux servers launch it, so its pid and record come only once it has started.
        LaunchedChild.makeLaunch(yield* ChildProcessSpawner.ChildProcessSpawner),
      );
      const seen = yield* Effect.promise(() =>
        NodeFS.promises.readFile(NodePath.join(dir, "seen"), "utf8"),
      );
      assert.equal(seen, `${registered} ${registered}`);
      yield* Deferred.await(forgotten);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Under memory pressure a healthy launcher can answer one unrelated spawn after the deadline.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps a running CLI alive when the launcher is late to answer another spawn",
    () =>
      Effect.gen(function* () {
        const cli = fakeClaudeCli('echo "$$ $PPID" > "$(dirname "$0")/pids"; exec sleep 600');
        const dir = NodePath.dirname(cli);
        NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "pids")]);
        const spawner = Context.get(
          yield* Layer.build(Layer.effectContext(ProcessLauncher.make("1 second"))),
          ChildProcessSpawner.ChildProcessSpawner,
        );
        const child = spawnClaudeProcessGroup(
          {
            command: cli,
            args: [],
            cwd: dir,
            env: process.env,
            // @effect-diagnostics-next-line abortControllerInEffect:off - The finalizer kills the group.
            signal: new AbortController().signal,
          },
          undefined,
          undefined,
          undefined,
          undefined,
          LaunchedChild.makeLaunch(spawner),
        );
        const exited = yield* Deferred.make<string | null>();
        child.once("exit", (_code: number | null, signal: string | null) =>
          Deferred.doneUnsafe(exited, Exit.succeed(signal)),
        );
        const [cliPid, launcherPid] = (yield* Effect.promise(() =>
          NodeFS.promises.readFile(NodePath.join(dir, "pids"), "utf8"),
        ))
          .trim()
          .split(" ")
          .map(Number);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(launcherPid!, "SIGCONT");
            } catch {}
            try {
              signalProcessGroup(child.pid ?? 0, "SIGKILL");
            } catch {}
            NodeFS.rmSync(dir, { recursive: true, force: true });
          }),
        );
        assert.notEqual(launcherPid, process.pid, "the CLI was launched by the helper");

        // A stall: the launcher answers, but only after the one-second deadline.
        process.kill(launcherPid!, "SIGSTOP");
        // @effect-diagnostics-next-line globalTimersInEffect:off - Ends the stall while the spawn below waits.
        const resume = setTimeout(() => {
          try {
            process.kill(launcherPid!, "SIGCONT");
          } catch {}
        }, 1500);
        yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(resume)));
        const runTrue = spawner.spawn(ChildProcess.make("true", [])).pipe(
          Effect.flatMap((handle) => handle.exitCode),
          Effect.scoped,
        );
        yield* Effect.ignore(runTrue);
        // A launch that completes once the stall is over shows the launcher has settled.
        yield* runTrue;

        // A killed CLI stays a zombie until reaped, so its state is read rather than signalled.
        const state = NodeFS.promises.readFile(`/proc/${cliPid}/stat`, "utf8").then(
          (stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0],
          () => "gone",
        );
        assert.notInclude(
          ["Z", "X", "gone"],
          yield* Effect.promise(() => state),
          "the running CLI was killed",
        );
        assert.isFalse(Deferred.isDoneUnsafe(exited), "the running CLI was reported as exited");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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
          `printf '%s' "$${PortScanner.AGENT_THREAD_ENV}" > "$dir/thread"`,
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
      assert.equal(yield* Effect.promise(() => threadRead), "thread-fake-cli");
      assert.equal(runningAgents, 1);
      yield* session.close;
      yield* Effect.promise(() => agentReleased);
      assert.equal(runningAgents, 0);
    }).pipe(Effect.provide(runner));
  });
});
