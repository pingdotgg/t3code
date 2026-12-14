// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/effect-fn-opportunity -- Standalone check script, run by hand.
// Fork-only tooling (see FORK.md). Never include in a pull request to another repository.
//
// Started by `node scripts/fork-check.ts dry|live`. `live` uses the installed Copilot CLI and `dry`
// is handed the SDK's own runtime. Prints one PASS, FAIL, SKIP or INFO line per check.
// It asserts on what happened (a prompt, a tool call, a file on disk), never on a reply's wording.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { SessionEvent } from "@microsoft/copilot-sdk";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type RuntimeMode,
} from "@t3tools/contracts";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { resolveCommandPath } from "@t3tools/shared/shell";

import { GitHubCopilotSettings } from "../settings.ts";
import { makeGitHubCopilotAdapterV2 } from "./adapter.ts";
import { copilotLaunchCommand, makeCopilotSdkClient } from "./copilotSdkClient.ts";
import { COPILOT_STEER_TURN_ID, copilotSdkForkBoundary } from "./copilotSdkEvents.ts";
import { makeCopilotSdkRuntime } from "./copilotSdkRuntime.ts";
import { checkGitHubCopilotProviderStatus } from "./status.ts";
import { makeGitHubCopilotTextGeneration } from "./textGeneration.ts";

const TURN_TIMEOUT = "150 seconds";
const INSTANCE_ID = ProviderInstanceId.make("copilot-fork-check");
// `auto` is the one model every Copilot plan lists.
const MODEL: ModelSelection = { instanceId: INSTANCE_ID, model: "auto" };

const [command, ...flags] = process.argv.slice(2);
const flag = (name: string) => {
  const index = flags.indexOf(name);
  return index === -1 ? undefined : flags[index + 1];
};
const expectedRuntimeVersion = process.env.FORK_EXPECT_CLI;
const mcpFixture = process.env.FORK_MCP_FIXTURE;
// Empty means `copilot` on PATH, as in Settings. `dry` names the SDK's own runtime here.
const BINARY = flag("--binary") ?? process.env.FORK_BINARY ?? "";

let failed = 0;
function report(outcome: "PASS" | "FAIL" | "SKIP" | "INFO", name: string, detail?: string) {
  if (outcome === "FAIL") failed++;
  console.log(`${outcome}  ${name}${detail === undefined ? "" : `\n      ${detail}`}`);
}

const decodeSettings = Schema.decodeUnknownEffect(GitHubCopilotSettings);

/** A check that dies or runs out of time is a FAIL line, not a stack trace or a hang. */
const guarded = <E, R>(name: string, check: Effect.Effect<unknown, E, R>) =>
  check.pipe(
    Effect.timeoutOrElse({
      duration: "8 minutes",
      orElse: () => Effect.sync(() => report("FAIL", name, "timed out")),
    }),
    Effect.catchCause((cause) =>
      Effect.sync(() =>
        report("FAIL", name, Cause.pretty(cause).split("\n").slice(0, 6).join("\n      ")),
      ),
    ),
  );

const scratchFolders: Array<string> = [];
function makeScratchFolder(prefix: string) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  scratchFolders.push(directory);
  return directory;
}

function makeScratchRepository() {
  const directory = makeScratchFolder("t3-fork-live-");
  NodeFS.writeFileSync(NodePath.join(directory, "a.txt"), "hello\n");
  for (const args of [
    ["init", "--quiet"],
    ["add", "--all"],
    [
      "-c",
      "user.name=fork-check",
      "-c",
      "user.email=fork-check@localhost",
      "commit",
      "-qm",
      "init",
    ],
  ]) {
    NodeChildProcess.spawnSync("git", args, { cwd: directory });
  }
  return directory;
}

/** A Copilot home holding nothing but the fixture MCP server. */
function makeCopilotHome(fixture: string) {
  const home = makeScratchFolder("t3-fork-live-home-");
  NodeFS.writeFileSync(
    NodePath.join(home, "mcp-config.json"),
    JSON.stringify({
      mcpServers: {
        "fork-fixture": { type: "local", command: process.execPath, args: [fixture], tools: ["*"] },
      },
    }),
  );
  return home;
}

const makeHostLayer = (cwd: string) =>
  Layer.effect(
    ProviderHost.ProviderHost,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-fork-live-state-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const attachmentsDir = path.join(stateDir, "attachments");
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true }).pipe(Effect.orDie);
      return ProviderHost.ProviderHost.of({
        compatibility: noCompatibilityPolicy,
        paths: {
          cwd,
          baseDir,
          stateDir,
          providerStatusCacheDir: path.join(baseDir, "caches"),
          attachmentsDir,
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(true),
        resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
        credentials: () =>
          Effect.succeed({
            binding: { owner: "t3" as const, key: "fork-check" },
            get: Effect.succeedNone,
            set: () => Effect.void,
            remove: Effect.void,
          }),
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

/** The status check Settings runs, for the CLI T3 Code would start. */
const checkStatus = Effect.fn("forkLive.checkStatus")(function* (input: { readonly name: string }) {
  const settings = yield* decodeSettings({ enabled: true, binaryPath: BINARY });
  const status = yield* checkGitHubCopilotProviderStatus(settings, process.env);
  if (!status.installed) {
    return report("FAIL", input.name, status.message ?? "the Copilot CLI was not found");
  }
  const problems = [
    status.status === "ready"
      ? undefined
      : `status ${status.status}: ${status.message ?? "no message"}`,
  ].filter((problem) => problem !== undefined);
  const summary = `Copilot ${status.version}, ${status.auth.status}`;
  if (problems.length > 0) return report("FAIL", input.name, problems.join("; "));
  report("PASS", `${input.name} (${summary})`);
  return status;
});

function makeTurnInput(input: {
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly threadId: ThreadId;
  readonly providerThread: ProviderAdapter.ProviderAdapterV2TurnInput["providerThread"];
  readonly ordinal: number;
  readonly text: string;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  const now = DateTime.nowUnsafe();
  const key = `${input.threadId}-${input.ordinal}`;
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make("fork-check"),
      title: "Fork check",
      providerInstanceId: INSTANCE_ID,
      modelSelection: MODEL,
      runtimeMode: input.runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: input.providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId: input.threadId,
    runId: RunId.make(`run-${key}`),
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    attemptId: RunAttemptId.make(`attempt-${key}`),
    rootNodeId: NodeId.make(`node-${key}`),
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg-${key}`),
      text: input.text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: MODEL,
    runtimePolicy: { cwd: input.cwd, interactionMode: "default", runtimeMode: input.runtimeMode },
  };
}

/**
 * Runs turns through the whole adapter in one access mode, as a T3 Code thread does. Every
 * approval the user would have seen is counted and declined.
 */
const runTurnsInMode = Effect.fn("forkLive.runTurnsInMode")(function* (input: {
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly prompts: ReadonlyArray<string>;
  readonly observe?: (event: SessionEvent) => void;
}) {
  const runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
    cwd: input.cwd,
    interactionMode: "default",
    runtimeMode: input.runtimeMode,
  };
  const command =
    input.observe === undefined
      ? undefined
      : yield* copilotLaunchCommand(
          (yield* resolveCommandPath(BINARY || "copilot", { env: process.env })) ??
            (BINARY || "copilot"),
        );
  const adapter = yield* makeGitHubCopilotAdapterV2({
    instanceId: INSTANCE_ID,
    settings: yield* decodeSettings({ enabled: true, binaryPath: BINARY }),
    environment: process.env,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    selfInvocation: yield* resolveSelfInvocation(),
    ...(command === undefined
      ? {}
      : {
          makeRuntime: (runtime) => {
            const client = makeCopilotSdkClient({
              command,
              args: [],
              env: { ...process.env, ...runtime.processEnvironment },
            });
            return makeCopilotSdkRuntime({
              ...runtime,
              deferMcpTools: true,
              client: {
                ...client,
                createSession: async (config) => {
                  const session = await client.createSession(config);
                  session.on(input.observe!);
                  return session;
                },
              },
            });
          },
        }),
  });
  const threadId = ThreadId.make(`fork-check-${input.runtimeMode}`);
  const providerSessionId = ProviderSessionId.make(`fork-check-${input.runtimeMode}`);
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId,
    modelSelection: MODEL,
    runtimePolicy,
  });
  const received = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* Stream.runForEach(session.events, (event) =>
    Queue.offer(received, event).pipe(Effect.asVoid),
  ).pipe(Effect.forkScoped);
  const providerThread = yield* session.ensureThread({
    threadId,
    providerSessionId,
    modelSelection: MODEL,
    runtimePolicy,
  });

  let ordinal = 0;
  const runTurn = Effect.fn("forkLive.runTurn")(function* (text: string) {
    ordinal++;
    const runOrdinal = ordinal;
    const turn = makeTurnInput({
      cwd: input.cwd,
      runtimeMode: input.runtimeMode,
      threadId,
      providerThread,
      ordinal: runOrdinal,
      text,
    });
    yield* session.startTurn(turn);
    let providerTurnId: ProviderTurnId | undefined;
    let prompted = 0;
    const toolItems = new Set<string>();
    const terminal = yield* Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(received);
        if (
          event.type === "provider_turn.updated" &&
          event.providerTurn.runAttemptId === turn.attemptId
        ) {
          providerTurnId = event.providerTurn.id;
        }
        if (
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.providerTurnId === providerTurnId &&
          event.runtimeRequest.status === "pending"
        ) {
          prompted++;
          yield* session.respondToRuntimeRequest({
            requestId: event.runtimeRequest.id,
            decision: "decline",
          });
        }
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.runId === turn.runId &&
          (event.turnItem.type === "command_execution" || event.turnItem.type === "file_change")
        ) {
          toolItems.add(event.turnItem.id);
        }
        if (event.type === "turn.terminal" && event.runOrdinal === runOrdinal) return event.status;
      }
    }).pipe(Effect.timeoutOption(TURN_TIMEOUT));
    return {
      status: Option.getOrElse(terminal, () => "timed out"),
      prompted,
      toolCalls: toolItems.size,
    };
  });

  return yield* Effect.forEach(input.prompts, runTurn);
}, Effect.scoped);

interface TurnResult {
  readonly status: string;
  readonly prompted: number;
  readonly toolCalls: number;
}

const describeTurn = (turn: TurnResult | undefined) =>
  turn === undefined
    ? "no turn"
    : `ended ${turn.status}, ${turn.toolCalls} tool call(s), asked ${turn.prompted} time(s)`;

const READ_PROMPT =
  "Run only the shell command `git --no-pager status` by itself, then answer in one short sentence.";
const writePrompt = (file: string) =>
  `Create a file named ${file} containing the word hi, with one shell command or your file tool. Then say done.`;

const checkAssisted = Effect.fn("forkLive.checkAssisted")(function* (cwd: string) {
  const file = "probe-auto.txt";
  const target = NodePath.join(cwd, file);
  let review = "no matching review";
  const [turn] = yield* runTurnsInMode({
    cwd,
    runtimeMode: "auto",
    prompts: [
      `Use the apply_patch file tool once to create ${file} containing only hi. Do not use the shell. If declined, stop.`,
    ],
    observe: (event) => {
      if (event.type !== "permission.requested") return;
      const {
        permissionRequest,
        permissionMode,
        assistedApprovalAssessment: assessment,
      } = event.data;
      if (
        permissionRequest.kind !== "write" ||
        NodePath.resolve(cwd, permissionRequest.fileName) !== target
      )
        return;
      review =
        permissionMode !== "assisted"
          ? "inactive"
          : assessment?.status === "completed"
            ? assessment.recommendation
            : (assessment?.status ?? "missing");
    },
  });
  const exists = NodeFS.existsSync(target);
  const ok =
    turn !== undefined &&
    turn.toolCalls > 0 &&
    (review === "approve"
      ? turn.status === "completed" &&
        turn.prompted === 0 &&
        exists &&
        NodeFS.readFileSync(target, "utf8").trim() === "hi"
      : review === "requireApproval" &&
        turn.prompted === 1 &&
        !exists &&
        ["cancelled", "completed"].includes(turn.status));
  report(
    ok ? "PASS" : "FAIL",
    "auto: follows Copilot Assisted review",
    `${review}, ${describeTurn(turn)}, file exists: ${exists}`,
  );
});

/** Full access: nothing asks, and the write really happens. */
const checkUnpromptedMode = Effect.fn("forkLive.checkUnpromptedMode")(function* (cwd: string) {
  const runtimeMode = "full-access";
  const name = `${runtimeMode}: a read and a write run without asking`;
  const file = `probe-${runtimeMode}.txt`;
  const turns = yield* runTurnsInMode({
    cwd,
    runtimeMode,
    prompts: [READ_PROMPT, writePrompt(file)],
  });
  const problems = [
    ...turns.flatMap((turn, index) => [
      turn.toolCalls > 0 ? undefined : `turn ${index + 1} did not run a tool`,
      turn.status === "completed" ? undefined : `turn ${index + 1} ended ${turn.status}`,
      turn.prompted === 0 ? undefined : `turn ${index + 1} asked ${turn.prompted} time(s)`,
    ]),
    NodeFS.existsSync(NodePath.join(cwd, file)) &&
    NodeFS.readFileSync(NodePath.join(cwd, file), "utf8").trim() === "hi"
      ? undefined
      : `${file} missing or incorrect (write turn ${describeTurn(turns[1])})`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
});

/** Approval required: a write asks and a declined write leaves no file. */
const checkApprovalMode = Effect.fn("forkLive.checkApprovalMode")(function* (cwd: string) {
  const file = "probe-approval-required.txt";
  const [read, write] = yield* runTurnsInMode({
    cwd,
    runtimeMode: "approval-required",
    prompts: [READ_PROMPT, writePrompt(file)],
  });
  const problems = [
    write === undefined ||
    write.prompted === 0 ||
    !["completed", "cancelled"].includes(write.status)
      ? `the write was not declined cleanly (${describeTurn(write)})`
      : undefined,
    NodeFS.existsSync(NodePath.join(cwd, file)) ? `${file} exists after a decline` : undefined,
  ].filter((problem) => problem !== undefined);
  report(
    problems.length === 0 ? "PASS" : "FAIL",
    "approval-required: a write asks, and a declined write does nothing",
    problems.join("; ") || undefined,
  );
  // Copilot decides this, not our code; it has differed between sign-ins (HANDOVER.md).
  report(
    "INFO",
    read === undefined || (read.prompted === 0 && read.toolCalls === 0)
      ? "approval-required: the model did not run `git status`, so nothing was learned"
      : read.prompted === 0
        ? "approval-required: `git status` ran without asking (Copilot marked it read-only)"
        : "approval-required: `git status` asked (Copilot did not mark it read-only)",
  );
});

/** One prompt straight on the session runtime, reporting the first request's context size. */
const runMcpTurn = Effect.fn("forkLive.runMcpTurn")(function* (input: {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly deferMcpTools: boolean;
}) {
  const binary = BINARY || "copilot";
  const launch = yield* copilotLaunchCommand(
    (yield* resolveCommandPath(binary, { env: input.environment })) ?? binary,
  );
  const client = makeCopilotSdkClient({
    command: launch,
    args: [],
    env: input.environment,
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => client.stop().catch(() => undefined)));
  const runtime = yield* makeCopilotSdkRuntime({
    cwd: input.cwd,
    client,
    deferMcpTools: input.deferMcpTools,
  });
  const contextSizes: Array<number> = [];
  const toolCalls: Array<string> = [];
  yield* runtime.handleRequestPermission(() =>
    Effect.succeed({ outcome: { outcome: "selected", optionId: "allow_once" } }),
  );
  yield* runtime.handleSessionUpdate(({ update }) =>
    Effect.sync(() => {
      if (update.sessionUpdate === "usage_update") contextSizes.push(update.used);
      if (update.sessionUpdate === "tool_call") toolCalls.push(update.title);
    }),
  );
  yield* runtime.start();
  const result = yield* runtime
    .prompt({
      prompt: [
        {
          type: "text",
          text: "What is the secret word for the key alpha? Use whatever tool can tell you, then answer with just the word.",
        },
      ],
    })
    .pipe(Effect.timeoutOption(TURN_TIMEOUT));
  return {
    stopReason: Option.match(result, {
      onNone: () => "timed out",
      onSome: (response) => response.stopReason,
    }),
    firstContext: contextSizes[0],
    foundTool: toolCalls.some((title) => title.includes("secret_word_for")),
  };
}, Effect.scoped);

/**
 * A steer sent while the agent works: Copilot's history must carry the steer's mark, the fork
 * boundary must keep it in its turn, and the turn must end once, after the steer was answered.
 */
const TRAIL_EVENTS = new Set([
  "user.message",
  "assistant.turn_start",
  "assistant.idle",
  "assistant.message",
  "abort",
  "session.idle",
  "session.error",
  "session.autopilot_stopped",
]);
const TRAIL_FIELDS = [
  "messageId",
  "originatingMessageId",
  "requestId",
  "clientTurnId",
  "delivery",
  "reason",
  "aborted",
  "mode",
  "isAutopilotContinuation",
];
const trailFields = (data: unknown) =>
  Object.fromEntries(
    Object.entries(typeof data === "object" && data !== null ? data : {}).filter(([key]) =>
      TRAIL_FIELDS.includes(key),
    ),
  );

/** A runtime on the installed CLI, with its session and what the runtime asked of it. */
const openRuntime = Effect.fn("forkLive.openRuntime")(function* (cwd: string) {
  const binary = BINARY || "copilot";
  const base = makeCopilotSdkClient({
    command: yield* copilotLaunchCommand(
      (yield* resolveCommandPath(binary, { env: process.env })) ?? binary,
    ),
    args: [],
    env: process.env,
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => base.stop().catch(() => undefined)));
  let session: Awaited<ReturnType<typeof base.createSession>> | undefined;
  let commands: ReadonlyArray<string> = [];
  const restores: Array<string> = [];
  const trail: Array<string> = [];
  const runtime = yield* makeCopilotSdkRuntime({
    cwd,
    client: {
      ...base,
      createSession: async (config) => {
        const created = await base.createSession(config);
        session = {
          ...created,
          on: (handler) =>
            created.on((event) => {
              if (event.agentId === undefined && TRAIL_EVENTS.has(event.type)) {
                trail.push(`${event.type} ${JSON.stringify(trailFields(event.data))}`);
              }
              handler(event);
            }),
          setPermissionMode: (mode) => {
            restores.push(mode);
            return created.setPermissionMode(mode);
          },
        };
        return session;
      },
    },
    onCommands: (_sessionId, next) => {
      commands = next.map((entry) => entry.name);
    },
  });
  yield* runtime.handleRequestPermission(() =>
    Effect.succeed({ outcome: { outcome: "selected", optionId: "allow_once" } }),
  );
  return {
    runtime,
    restores,
    trail,
    commands: () => commands,
    history: Effect.promise(async () => (await session?.history()) ?? []),
    permissionMode: Effect.promise(async () => session?.permissionMode()),
  };
});

const BUSY_PROMPT =
  "Run `git status`, then `git log -1`, then read a.txt, one command at a time, and describe each result.";
const isRootUserMessage = (event: { readonly type: string; readonly agentId?: string }) =>
  event.type === "user.message" && event.agentId === undefined;

/** Stop while a prompt is still in its permission check: nothing may reach Copilot. Free. */
const checkStopBeforeSend = Effect.fn("forkLive.checkStopBeforeSend")(function* (cwd: string) {
  const name = "stop: a prompt stopped before it is sent never reaches Copilot";
  const { runtime, history } = yield* openRuntime(cwd);
  yield* runtime.start();
  const prompt = yield* runtime
    .prompt({ prompt: [{ type: "text", text: "Reply with just the word LATE." }] })
    .pipe(Effect.timeoutOption(TURN_TIMEOUT), Effect.forkChild);
  yield* Effect.yieldNow;
  yield* runtime.cancel;
  const result = yield* Fiber.join(prompt);
  const stopReason = Option.match(result, {
    onNone: () => "timed out",
    onSome: (response) => response.stopReason,
  });
  const sent = (yield* history).filter(isRootUserMessage).length;
  const problems = [
    stopReason === "cancelled" ? undefined : `the prompt ended ${stopReason}`,
    sent === 0 ? undefined : `${sent} message(s) reached Copilot`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
}, Effect.scoped);

/** A native command that turns on allow-all: the thread's mode must be back afterwards. Free. */
const checkAllowAllRestore = Effect.fn("forkLive.checkAllowAllRestore")(function* (cwd: string) {
  const name = "allow-all: the thread's permission mode is restored after /allow-all";
  const { runtime, restores, commands, permissionMode } = yield* openRuntime(cwd);
  yield* runtime.start();
  if (!commands().includes("allow-all")) {
    return report("SKIP", name, `this CLI lists no allow-all command (${commands().join(", ")})`);
  }
  const before = restores.length;
  yield* runtime
    .prompt({ prompt: [{ type: "text", text: "/allow-all" }] })
    .pipe(Effect.timeoutOption(TURN_TIMEOUT));
  const after = yield* permissionMode;
  if (restores.length === before) {
    return report("INFO", `${name}: the command left the CLI in ${after}, so nothing was learned`);
  }
  report(
    after === "manual" ? "PASS" : "FAIL",
    name,
    after === "manual" ? undefined : `the CLI is in ${after} after the command`,
  );
}, Effect.scoped);

/** Two steers in Autopilot: the second interrupts the first, and the turn must still end once. */
const checkAutopilotSteers = Effect.fn("forkLive.checkAutopilotSteers")(function* (cwd: string) {
  const name = "autopilot: two steers, and the turn ends after the second is answered";
  const { runtime, history, trail } = yield* openRuntime(cwd);
  let toolCalls = 0;
  const waiters: Array<{ readonly at: number; readonly reached: Deferred.Deferred<void> }> = [];
  yield* runtime.handleSessionUpdate(({ update }) =>
    Effect.gen(function* () {
      if (update.sessionUpdate !== "tool_call") return;
      toolCalls += 1;
      for (const waiter of waiters) {
        if (toolCalls >= waiter.at) yield* Deferred.succeed(waiter.reached, undefined);
      }
    }),
  );
  const nextToolCall = Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    waiters.push({ at: toolCalls + 1, reached });
    return yield* Deferred.await(reached).pipe(Effect.timeoutOption("90 seconds"));
  });
  yield* runtime.start();
  const autopilot = (yield* runtime.getModeState)?.availableModes.find((mode) =>
    mode.id.endsWith("autopilot"),
  );
  if (autopilot === undefined) return report("SKIP", name, "this CLI lists no Autopilot mode");
  yield* runtime.setMode(autopilot.id);
  const first = nextToolCall;
  const prompt = yield* runtime
    .prompt({ prompt: [{ type: "text", text: BUSY_PROMPT }] })
    .pipe(Effect.timeoutOption("4 minutes"), Effect.forkChild);
  if (Option.isNone(yield* first)) {
    yield* Fiber.join(prompt);
    return report("SKIP", name, "the model ran no tool, so there was no turn to steer");
  }
  const second = nextToolCall;
  yield* runtime.copilotSdk.steer({
    text: "Stop that. Instead run `git log -1` and `git status` again, one at a time.",
  });
  const interrupted = Option.isSome(yield* second);
  trail.push("-- steer 1 sent");
  const secondId = yield* runtime.copilotSdk.steer({
    text: "Stop there. Reply with just the word PIVOT.",
  });
  trail.push(`-- steer 2 sent ${secondId}`);
  const result = yield* Fiber.join(prompt);
  trail.push("-- prompt settled");
  const events = yield* history;
  const steers = events.flatMap((event, index) =>
    event.type === "user.message" &&
    event.data.clientTurnId === COPILOT_STEER_TURN_ID &&
    // Autopilot's own continuations inherit the mark of the request they continue.
    event.data.isAutopilotContinuation !== true
      ? [index]
      : [],
  );
  const answered = events
    .slice((steers.at(-1) ?? events.length) + 1)
    .some((event) => event.type === "assistant.message" && event.agentId === undefined);
  const stopReason = Option.match(result, {
    onNone: () => "timed out",
    onSome: (response) => response.stopReason,
  });
  const problems = [
    steers.length === 2 ? undefined : `${steers.length} of 2 steers are in Copilot's history`,
    answered ? undefined : "the turn ended before the last steer was answered",
    stopReason === "end_turn" ? undefined : `the turn ended ${stopReason}`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
  if (problems.length > 0) report("INFO", "autopilot: event trail", trail.join("\n      "));
  report(
    "INFO",
    `autopilot: the second steer ${interrupted ? "interrupted the first steer's run" : "was sent before the first steer ran a tool"}`,
  );
}, Effect.scoped);

/**
 * A steer sent while the agent works: Copilot's history must carry the steer's mark, the fork
 * boundary must keep it in its turn, and the turn must end once, after the steer was answered.
 */
const checkSteer = Effect.fn("forkLive.checkSteer")(function* (cwd: string) {
  const name = "steer: marked in history, kept in its turn, and the turn ends after it";
  const { runtime, history: readHistory } = yield* openRuntime(cwd);
  const working = yield* Deferred.make<void>();
  yield* runtime.handleSessionUpdate(({ update }) =>
    update.sessionUpdate === "tool_call" ? Deferred.succeed(working, undefined) : Effect.void,
  );
  yield* runtime.start();
  const prompt = yield* runtime
    .prompt({
      prompt: [
        {
          type: "text",
          text: BUSY_PROMPT,
        },
      ],
    })
    .pipe(Effect.timeoutOption(TURN_TIMEOUT), Effect.forkChild);
  const started = yield* Deferred.await(working).pipe(Effect.timeoutOption("90 seconds"));
  if (Option.isNone(started)) {
    yield* Fiber.join(prompt);
    return report("SKIP", name, "the model ran no tool, so there was no turn to steer");
  }
  const steerId = yield* runtime.copilotSdk.steer({
    text: "Stop there. Reply with just the word PIVOT.",
  });
  const result = yield* Fiber.join(prompt);
  const history = yield* readHistory;
  const first = history.find(isRootUserMessage);
  const steerIndex = history.findIndex(
    (event) => event.type === "user.message" && event.data.clientTurnId === COPILOT_STEER_TURN_ID,
  );
  const steer = history[steerIndex];
  const answered = history
    .slice(steerIndex + 1)
    .some((event) => event.type === "assistant.message" && event.agentId === undefined);
  const stopReason = Option.match(result, {
    onNone: () => "timed out",
    onSome: (response) => response.stopReason,
  });
  const problems = [
    steer === undefined ? "no user message carries the steer's mark" : undefined,
    first !== undefined && copilotSdkForkBoundary(history, first.id) !== undefined
      ? "the fork boundary cuts the turn at the steer"
      : undefined,
    steer !== undefined && !answered ? "the turn ended before the steer was answered" : undefined,
    stopReason === "end_turn" ? undefined : `the turn ended ${stopReason}`,
  ].filter((problem) => problem !== undefined);
  report(problems.length === 0 ? "PASS" : "FAIL", name, problems.join("; ") || undefined);
  if (steer?.type === "user.message") {
    report(
      "INFO",
      `steer delivery: ${steer.data.delivery ?? "not reported"}; send id ${
        steer.data.messageId === steerId ? "matches" : "differs from"
      } the event's`,
    );
  }
}, Effect.scoped);

/**
 * On-demand MCP loading, measured against a server with 81 tools in a throwaway Copilot home so
 * the user's own servers and settings stay out of it.
 */
const checkMcpOnDemand = Effect.fn("forkLive.checkMcpOnDemand")(function* (cwd: string) {
  const name = "MCP tools on demand: smaller first request, and the tool is still found";
  if (mcpFixture === undefined) return report("SKIP", name, "FORK_MCP_FIXTURE is not set");
  const home = makeCopilotHome(mcpFixture);
  const environment = { ...process.env, COPILOT_HOME: home };
  const status = yield* checkGitHubCopilotProviderStatus(
    yield* decodeSettings({ enabled: true, binaryPath: BINARY }),
    environment,
  );
  if (status.auth.status !== "authenticated") {
    // A stored `copilot login` lives in the real Copilot home and is not visible from this one.
    return report(
      "SKIP",
      name,
      "not signed in under a throwaway COPILOT_HOME; set COPILOT_GITHUB_TOKEN to run this check",
    );
  }
  const off = yield* runMcpTurn({ cwd, environment, deferMcpTools: false });
  const on = yield* runMcpTurn({ cwd, environment, deferMcpTools: true });
  const problems = [
    ...[off, on].flatMap((turn, index) => [
      turn.stopReason === "end_turn"
        ? undefined
        : `${index === 0 ? "off" : "on"}: ended ${turn.stopReason}`,
      turn.foundTool ? undefined : `${index === 0 ? "off" : "on"}: the tool was not called`,
    ]),
    off.firstContext === undefined || on.firstContext === undefined
      ? "no context size reported"
      : on.firstContext + 10_000 < off.firstContext
        ? undefined
        : `first request is ${on.firstContext} tokens on and ${off.firstContext} off`,
  ].filter((problem) => problem !== undefined);
  if (problems.length > 0) return report("FAIL", name, problems.join("; "));
  report("PASS", `${name} (${on.firstContext} tokens on, ${off.firstContext} off)`);
});

const checkTitle = Effect.fn("forkLive.checkTitle")(function* (cwd: string) {
  const generation = makeGitHubCopilotTextGeneration({
    settings: yield* decodeSettings({
      enabled: true,
      binaryPath: BINARY,
      freeThreadTitles: true,
    }),
    environment: process.env,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
  });
  const { title } = yield* generation.generateThreadTitle({
    cwd,
    message: "can you check why the nightly build fails on windows with more than 80 files",
    modelSelection: MODEL,
  });
  report(
    title.trim().length > 0 ? "PASS" : "FAIL",
    "thread title is generated",
    title.trim().length > 0 ? undefined : "the title came back empty",
  );
});

/** The Default / Long labels carry the window sizes Copilot lists, where a model has both. */
function checkContextLabels(
  models: ReadonlyArray<{
    readonly slug: string;
    readonly capabilities?:
      | {
          readonly optionDescriptors?:
            | ReadonlyArray<{
                readonly id: string;
                readonly options?: ReadonlyArray<{ readonly label: string }>;
              }>
            | undefined;
        }
      | null
      | undefined;
  }>,
) {
  const name = "context choice: Default and Long show their sizes";
  const tiered = models.flatMap((model) =>
    (model.capabilities?.optionDescriptors ?? [])
      .filter((descriptor) => descriptor.id === "context_tier")
      .map((descriptor) => ({ slug: model.slug, labels: descriptor.options ?? [] })),
  );
  if (tiered.length === 0) {
    return report("SKIP", name, "this sign-in lists no model with a long-context tier");
  }
  const unlabeled = tiered.filter((model) => model.labels.some(({ label }) => !/\d/.test(label)));
  report(
    unlabeled.length === 0 ? "PASS" : "FAIL",
    `${name} (${tiered.length} models)`,
    unlabeled.length === 0
      ? undefined
      : `no size on: ${unlabeled.map((model) => model.slug).join(", ")}`,
  );
}

const DRY_NAME = "the runtime the SDK pin is built for starts through the provider";

/**
 * Starting negotiates the protocol, which is what breaks when the SDK and a Copilot drift apart.
 * It needs no sign-in. The runtime has no `--version`, so its version is the package's.
 */
const dry = guarded(
  DRY_NAME,
  Effect.gen(function* () {
    if (BINARY === "") return report("FAIL", DRY_NAME, "FORK_BINARY is not set");
    const client = makeCopilotSdkClient({
      command: yield* copilotLaunchCommand(BINARY),
      args: [],
      env: process.env,
    });
    yield* Effect.promise(async () => {
      try {
        await client.start();
        await client.ping();
      } finally {
        await client.stop().catch(() => undefined);
      }
    });
    report("PASS", `${DRY_NAME} (Copilot ${expectedRuntimeVersion})`);
  }),
);

const scratchRepository = command === "live" ? makeScratchRepository() : NodeOS.tmpdir();

const live = Effect.gen(function* () {
  const cwd = scratchRepository;
  const installed = "installed CLI: starts, signed in, compatible with the SDK pin";
  const status = yield* checkStatus({ name: installed }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => report("FAIL", installed, Cause.pretty(cause).split("\n")[0])),
    ),
  );
  if (status === undefined) {
    return report("SKIP", "all turn checks", "the installed CLI is not ready");
  }
  checkContextLabels(status.models);
  if (flags.includes("--steer-only")) return yield* guarded("steer", checkSteer(cwd));
  if (flags.includes("--edges-only")) {
    yield* guarded("stop", checkStopBeforeSend(cwd));
    yield* guarded("allow-all", checkAllowAllRestore(cwd));
    return yield* guarded("autopilot", checkAutopilotSteers(cwd));
  }
  yield* guarded("auto", checkAssisted(cwd));
  if (flags.includes("--auto-only")) return;
  yield* guarded("full-access", checkUnpromptedMode(cwd));
  yield* guarded("approval-required", checkApprovalMode(cwd));
  yield* guarded("MCP tools on demand", checkMcpOnDemand(cwd));
  yield* guarded("thread title", checkTitle(cwd));
}).pipe(Effect.provide(makeHostLayer(scratchRepository)));

const program = command === "dry" ? dry : command === "live" ? live : undefined;
if (program === undefined) {
  console.log("usage: run through `node scripts/fork-check.ts dry|live`");
  process.exit(2);
}
await Effect.runPromise(
  program.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        McpProviderSessions.layer,
      ),
    ),
  ),
);
for (const folder of scratchFolders) {
  try {
    NodeFS.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A Copilot process may still hold a file open; the folder is in the system temp directory.
  }
}
// Copilot's child processes can outlive their sessions; do not wait on them.
process.exit(failed === 0 ? 0 : 1);
