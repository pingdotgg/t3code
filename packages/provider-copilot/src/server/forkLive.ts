// @effect-diagnostics nodeBuiltinImport:off globalConsole:off effectFnOpportunity:off - Standalone check script, run by hand.
// Fork-only tooling (see FORK.md). Never include in a pull request to another repository.
//
// Started by `node scripts/fork-check.ts dry|live`, which fetches the SDK's runtime for this
// platform and points NODE_PATH at it. Prints one PASS, FAIL, SKIP or INFO line per check.
// It asserts on what happened (a prompt, a tool call, a file on disk), never on a reply's wording.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { GitHubCopilotSettings } from "../settings.ts";
import { makeGitHubCopilotAdapterV2 } from "./adapter.ts";
import { makeCopilotSdkClient, resolveCopilotLaunch } from "./copilotSdkClient.ts";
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

/** The status check Settings runs, for the shipped runtime (empty path) or a named binary. */
const checkStatus = Effect.fn("forkLive.checkStatus")(function* (input: {
  readonly name: string;
  readonly binaryPath: string;
  readonly expectBundled: boolean;
}) {
  const settings = yield* decodeSettings({ enabled: true, binaryPath: input.binaryPath });
  const launch = yield* resolveCopilotLaunch(settings.binaryPath, process.env);
  if (launch.command === null) {
    return report("SKIP", input.name, `${launch.binary} is not installed or not on PATH`);
  }
  if (input.expectBundled && !launch.bundled) {
    return report("FAIL", input.name, "an empty Binary path did not find the SDK's runtime");
  }
  const status = yield* checkGitHubCopilotProviderStatus(settings, process.env);
  const problems = [
    input.expectBundled &&
    expectedRuntimeVersion !== undefined &&
    status.version !== expectedRuntimeVersion
      ? `runtime reports ${status.version}, the SDK pin is built for ${expectedRuntimeVersion}`
      : undefined,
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
}) {
  const runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
    cwd: input.cwd,
    interactionMode: "default",
    runtimeMode: input.runtimeMode,
  };
  const adapter = yield* makeGitHubCopilotAdapterV2({
    instanceId: INSTANCE_ID,
    settings: yield* decodeSettings({ enabled: true }),
    environment: process.env,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    selfInvocation: yield* resolveSelfInvocation(),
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
    yield* session.startTurn(
      makeTurnInput({
        cwd: input.cwd,
        runtimeMode: input.runtimeMode,
        threadId,
        providerThread,
        ordinal: runOrdinal,
        text,
      }),
    );
    let prompted = 0;
    const toolItems = new Set<string>();
    const terminal = yield* Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(received);
        if (event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending") {
          prompted++;
          yield* session.respondToRuntimeRequest({
            requestId: event.runtimeRequest.id,
            decision: "decline",
          });
        }
        if (
          event.type === "turn_item.updated" &&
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

  const turns: Array<TurnResult> = [];
  for (const text of input.prompts) {
    const first = yield* runTurn(text);
    // A model that answers without touching a tool tests nothing; ask once more.
    const idle = first.status === "completed" && first.toolCalls === 0 && first.prompted === 0;
    turns.push({ ...(idle ? yield* runTurn(text) : first), retried: idle });
  }
  return turns;
}, Effect.scoped);

interface TurnResult {
  readonly status: string;
  readonly prompted: number;
  readonly toolCalls: number;
  readonly retried: boolean;
}

const describeTurn = (turn: TurnResult | undefined) =>
  turn === undefined
    ? "no turn"
    : `ended ${turn.status}, ${turn.toolCalls} tool call(s), asked ${turn.prompted} time(s)${turn.retried ? ", after one retry" : ""}`;

const READ_PROMPT =
  "Run only the shell command `git --no-pager status` by itself, then answer in one short sentence.";
const writePrompt = (file: string) =>
  `Create a file named ${file} containing the word hi, with one shell command or your file tool. Then say done.`;

/** Full access and auto: nothing asks, and the write really happens. */
const checkUnpromptedMode = Effect.fn("forkLive.checkUnpromptedMode")(function* (
  cwd: string,
  runtimeMode: RuntimeMode,
) {
  const name = `${runtimeMode}: a read and a write run without asking`;
  const file = `probe-${runtimeMode}.txt`;
  const turns = yield* runTurnsInMode({
    cwd,
    runtimeMode,
    prompts: [READ_PROMPT, writePrompt(file)],
  });
  const problems = [
    ...turns.flatMap((turn, index) => [
      turn.status === "completed" ? undefined : `turn ${index + 1} ended ${turn.status}`,
      turn.prompted === 0 ? undefined : `turn ${index + 1} asked ${turn.prompted} time(s)`,
    ]),
    NodeFS.existsSync(NodePath.join(cwd, file))
      ? undefined
      : `${file} was not created (write turn ${describeTurn(turns[1])})`,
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
    write === undefined || write.prompted === 0
      ? `the write did not ask (${describeTurn(write)})`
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
  const settings = yield* decodeSettings({ enabled: true });
  const launch = yield* resolveCopilotLaunch(settings.binaryPath, input.environment);
  if (launch.command === null) return yield* Effect.die("the Copilot runtime was not found");
  const client = makeCopilotSdkClient({
    command: launch.command,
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
 * On-demand MCP loading, measured against a server with 81 tools in a throwaway Copilot home so
 * the user's own servers and settings stay out of it.
 */
const checkMcpOnDemand = Effect.fn("forkLive.checkMcpOnDemand")(function* (cwd: string) {
  const name = "MCP tools on demand: smaller first request, and the tool is still found";
  if (mcpFixture === undefined) return report("SKIP", name, "FORK_MCP_FIXTURE is not set");
  const home = makeCopilotHome(mcpFixture);
  const environment = { ...process.env, COPILOT_HOME: home };
  const status = yield* checkGitHubCopilotProviderStatus(
    yield* decodeSettings({ enabled: true }),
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
    settings: yield* decodeSettings({ enabled: true }),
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

const DRY_NAME = "the SDK's runtime starts and answers with the pinned version";

/** Asks the runtime for its own version, so it passes signed in, signed out or half signed in. */
const dry = guarded(
  DRY_NAME,
  Effect.gen(function* () {
    const launch = yield* resolveCopilotLaunch("", process.env);
    if (!launch.bundled || launch.command === null) {
      return report("FAIL", DRY_NAME, "an empty Binary path did not find the SDK's runtime");
    }
    const client = makeCopilotSdkClient({ command: launch.command, args: [], env: process.env });
    const version = yield* Effect.promise(async () => {
      try {
        await client.start();
        return await client.runtimeVersion();
      } finally {
        await client.stop().catch(() => undefined);
      }
    });
    report(
      version === expectedRuntimeVersion ? "PASS" : "FAIL",
      `${DRY_NAME} (Copilot ${version})`,
      version === expectedRuntimeVersion
        ? undefined
        : `the SDK pin is built for ${expectedRuntimeVersion}`,
    );
  }),
);

const scratchRepository = command === "live" ? makeScratchRepository() : NodeOS.tmpdir();

const live = Effect.gen(function* () {
  const cwd = scratchRepository;
  const shipped = "shipped runtime: starts, signed in, pinned version";
  const status = yield* checkStatus({
    name: shipped,
    binaryPath: "",
    expectBundled: true,
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => report("FAIL", shipped, Cause.pretty(cause).split("\n")[0])),
    ),
  );
  const installed = "installed CLI: compatible with the SDK pin";
  yield* guarded(
    installed,
    checkStatus({
      name: installed,
      binaryPath: flag("--binary") ?? "copilot",
      expectBundled: false,
    }),
  );
  if (status === undefined) {
    return report("SKIP", "all turn checks", "the shipped runtime is not ready");
  }
  checkContextLabels(status.models);
  yield* guarded("full-access", checkUnpromptedMode(cwd, "full-access"));
  yield* guarded("auto", checkUnpromptedMode(cwd, "auto"));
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
        IdAllocator.layer,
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
