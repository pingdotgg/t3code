/**
 * Records an IBM Bob ACP replay transcript through the real orchestrator and BobAdapter.
 * Run from apps/server with `bob` on PATH (or T3_BOB_BIN), signed in with `bob` and `/login`:
 *   node scripts/record-bob-acp-replay-fixture.ts --scenario simple
 * Every prompt is a real Bob turn on the signed-in account.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderReplayEntry } from "@t3tools/contracts";
import { BobSettings } from "@t3tools/provider-bob/settings";
import {
  BOB_DRIVER_KIND,
  bobAcpArgs,
  bobAutoApproves,
  makeBobAcpRuntime,
  makeBobAdapter,
} from "@t3tools/provider-bob/testing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as EffectAcpProtocol from "effect-acp/protocol";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { ACP_PROTOCOL } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import { provideDeterministicTestRuntime } from "../testkit/DeterministicRuntime.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "../testkit/fixtures/index.ts";
import { materializeFixtureInput } from "../testkit/fixtures/shared.ts";
import { runOrchestratorV2Scenario } from "../testkit/OrchestratorScenario.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

const wallClock = Clock.Clock.defaultValue();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const decodeBobSettings = Schema.decodeSync(BobSettings);
const HOME_PLACEHOLDER = "/home/bob-replay";
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;
// Bob names each tool call `tooluse_` and 22 random characters.
const TOOL_CALL_ID = /\btooluse_[A-Za-z0-9_-]+/gu;
/**
 * Bob lists the user's own skills and commands with its built-in ones and does
 * not say which is which, so the recorded list is replaced by this one.
 */
const REPLAY_COMMANDS = [
  { name: "init", description: "Create project instructions for Bob" },
  { name: "review", description: "Review the current changes" },
];

interface JsonRpcMessage {
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface WireMessage {
  readonly direction: "incoming" | "outgoing";
  readonly message: JsonRpcMessage;
}

function readArgValues(name: string): ReadonlyArray<string> {
  const args = process.argv.slice(2);
  return args.flatMap((arg, index) => (arg === name && args[index + 1] ? [args[index + 1]!] : []));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((entry) => mapStrings(entry, map));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, mapStrings(entry, map)]),
  );
}

/** Tees raw ACP lines in wire order. Replay drives one process, so a restart is an error. */
function makeWireTee() {
  const wire: Array<WireMessage> = [];
  let runtimeCount = 0;
  const attachRuntime = () => {
    runtimeCount += 1;
    if (runtimeCount > 1) {
      throw new Error("The Bob recording spawned a second ACP process; replay drives one.");
    }
    let incomingBuffer = "";
    const push = (direction: WireMessage["direction"], line: string) => {
      if (line.trim().length === 0) return;
      wire.push({ direction, message: decodeJson(line) as JsonRpcMessage });
    };
    return {
      logIncoming: true,
      logOutgoing: true,
      logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
        Effect.sync(() => {
          if (event.stage !== "raw" || typeof event.payload !== "string") return;
          if (event.direction === "outgoing") {
            for (const line of event.payload.split("\n")) push("outgoing", line);
            return;
          }
          incomingBuffer += event.payload;
          const lines = incomingBuffer.split("\n");
          incomingBuffer = lines.pop() ?? "";
          for (const line of lines) push("incoming", line);
        }),
    };
  };
  // Bob settles every turn through the session/prompt response, so it is
  // done once each prompt T3 sent has been answered.
  const bobHasPendingWork = () => {
    const pending = new Set<string>();
    for (const { direction, message } of wire) {
      if (direction === "outgoing" && message.method === "session/prompt") {
        pending.add(String(message.id));
      } else if (direction === "incoming" && message.method === undefined) {
        pending.delete(String(message.id));
      }
    }
    return pending.size > 0;
  };
  return { wire, attachRuntime, bobHasPendingWork };
}

function frameLabel(kind: string, method: string, params: unknown): string {
  const update = isRecord(params) && isRecord(params.update) ? params.update : undefined;
  const updateType = typeof update?.sessionUpdate === "string" ? `:${update.sessionUpdate}` : "";
  return `${kind}:${method}${updateType}`;
}

/** Pairs JSON-RPC ids with their methods and emits the logical frames acp-replay-agent reads. */
function wireToEntries(wire: ReadonlyArray<WireMessage>): {
  readonly entries: Array<ProviderReplayEntry>;
  readonly droppedFrames: number;
} {
  const entries: Array<ProviderReplayEntry> = [];
  const t3Requests = new Map<string, string>();
  const agentRequests = new Map<string, string>();
  let droppedFrames = 0;
  for (const { direction, message } of wire) {
    const type = direction === "outgoing" ? "expect_outbound" : "emit_inbound";
    if (typeof message.method === "string") {
      const isRequest = message.id !== undefined && message.id !== null;
      if (isRequest) {
        (direction === "outgoing" ? t3Requests : agentRequests).set(
          String(message.id),
          message.method,
        );
      }
      const kind = isRequest ? "request" : "notification";
      entries.push({
        type,
        label: frameLabel(kind, message.method, message.params),
        frame: {
          kind,
          method: message.method,
          ...(message.params === undefined ? {} : { params: message.params }),
        },
      });
      continue;
    }
    const pending = direction === "outgoing" ? agentRequests : t3Requests;
    const method = pending.get(String(message.id));
    if (method === undefined) {
      // A response to a request T3 never saw; T3's protocol drops it, so replay
      // never sees it either.
      droppedFrames += 1;
      continue;
    }
    pending.delete(String(message.id));
    entries.push({
      type,
      label: `response:${method}`,
      frame: {
        kind: "response",
        method,
        ...(message.result === undefined ? {} : { result: message.result }),
        ...(message.error === undefined ? {} : { error: message.error }),
      },
    });
  }
  return { entries, droppedFrames };
}

const T3_INSTRUCTIONS_BODY = /<t3_code_instructions>\n[\s\S]*?\n<\/t3_code_instructions>/u;
// A turn on another model sends its own runtime info, which the filter below
// keeps; its model stays pinned and the linking guidance does not.
const PULL_REQUEST_LINKING_BODY = /<pull_request_linking>\n[\s\S]*?\n<\/pull_request_linking>/u;

/** Replaces T3-owned request content so prompt wording changes do not invalidate recordings. */
function normalizeOutboundFrame(frame: Record<string, unknown>) {
  const params = isRecord(frame.params) ? frame.params : undefined;
  if (params === undefined) return frame;
  switch (frame.method) {
    case "initialize":
      // Pin what T3 advertises (the elicitation capability is why Bob sends
      // its forms to T3); the rest is <any>.
      return {
        ...frame,
        params: Object.fromEntries(
          Object.keys(params).map((key) => [
            key,
            key === "protocolVersion" || key === "clientCapabilities" || key === "_meta"
              ? params[key]
              : "<any>",
          ]),
        ),
      };
    case "session/new":
    case "session/load":
    case "session/resume":
      return { ...frame, params: { ...params, mcpServers: "<any>" } };
    case "session/prompt": {
      if (!Array.isArray(params.prompt)) return frame;
      const prompt = params.prompt.filter(
        // Replay rebuilds the runtime notes, which name the model and effort the prompt ran with.
        (part) =>
          !(
            isRecord(part) &&
            part.type === "text" &&
            typeof part.text === "string" &&
            part.text.startsWith("<runtime_info>")
          ),
      );
      return {
        ...frame,
        params: {
          ...params,
          prompt: prompt.map((part) =>
            isRecord(part) && typeof part.text === "string"
              ? {
                  ...part,
                  text: part.text
                    .replace(
                      T3_INSTRUCTIONS_BODY,
                      "<t3_code_instructions>\n<any>\n</t3_code_instructions>",
                    )
                    .replace(
                      PULL_REQUEST_LINKING_BODY,
                      "<pull_request_linking>\n<any>\n</pull_request_linking>",
                    ),
                }
              : part,
          ),
        },
      };
    }
    default:
      return frame;
  }
}

/** Replaces the command list, which names the recording user's own skills. */
function normalizeInboundFrame(frame: Record<string, unknown>): Record<string, unknown> {
  const params = isRecord(frame.params) ? frame.params : undefined;
  const update = isRecord(params?.update) ? params.update : undefined;
  if (update?.sessionUpdate !== "available_commands_update") return frame;
  return {
    ...frame,
    params: { ...params, update: { ...update, availableCommands: REPLAY_COMMANDS } },
  };
}

/** Collects Bob session ids in first-seen order. */
function collectSessionIds(entries: ReadonlyArray<ProviderReplayEntry>): ReadonlyArray<string> {
  const ids: Array<string> = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.length > 0 && !ids.includes(value)) ids.push(value);
  };
  for (const entry of entries) {
    if (entry.type === "runtime_exit" || !isRecord(entry.frame)) continue;
    const frame = entry.frame;
    if (frame.kind === "response" && frame.method === "session/new" && isRecord(frame.result)) {
      add(frame.result.sessionId);
    }
    if (entry.type === "emit_inbound" && isRecord(frame.params)) add(frame.params.sessionId);
  }
  return ids;
}

function normalizeEntries(input: {
  readonly entries: ReadonlyArray<ProviderReplayEntry>;
  readonly workspace: string;
  readonly home: string;
  readonly user: string;
}): Array<ProviderReplayEntry> {
  const sessionIds = collectSessionIds(input.entries);
  const replacements: Array<readonly [string, string]> = [
    // Bob's session ids are 32 hex characters.
    ...sessionIds.map((id, index) => [id, String(index + 1).padStart(32, "0")] as const),
    // A HOME of "/" (root) or "" would replace every slash, method names included.
    ...(input.workspace.length <= 1 ? [] : [[input.workspace, "<workspace>"] as const]),
    ...(input.home.length <= 1 ? [] : [[input.home, HOME_PLACEHOLDER] as const]),
  ];
  // Tool call ids, numbered in first-seen order.
  const toolCallIds: Array<string> = [];
  const numberToolCallIds = (text: string) =>
    text.replace(TOOL_CALL_ID, (id) => {
      if (!toolCallIds.includes(id)) toolCallIds.push(id);
      return `tooluse_${String(toolCallIds.indexOf(id) + 1).padStart(22, "0")}`;
    });
  // Shell output (e.g. `ls -l`) names the recording user.
  const user = /^[a-z_][a-z0-9_-]*$/iu.test(input.user) ? input.user : "";
  const userPattern = user.length === 0 ? undefined : new RegExp(`\\b${user}\\b`, "gu");
  const replaceAll = (text: string) => {
    const replaced = replacements.reduce(
      (current, [from, to]) => (from.length === 0 ? current : current.replaceAll(from, to)),
      text,
    );
    const named =
      userPattern === undefined ? replaced : replaced.replace(userPattern, "bob-replay");
    return numberToolCallIds(named).replace(EMAIL, "user@bob-replay.example");
  };
  return input.entries.map((entry) => {
    if (entry.type === "runtime_exit" || !isRecord(entry.frame)) return entry;
    const frame =
      entry.type === "expect_outbound"
        ? normalizeOutboundFrame(entry.frame)
        : normalizeInboundFrame(entry.frame);
    return {
      ...entry,
      ...(entry.label === undefined ? {} : { label: replaceAll(entry.label) }),
      frame: mapStrings(frame, replaceAll),
    };
  });
}

const RecorderEnv = Config.all({
  T3_BOB_BIN: Config.String("T3_BOB_BIN").pipe(Config.option, Config.map(Option.getOrUndefined)),
  TMPDIR: Config.String("TMPDIR").pipe(Config.option, Config.map(Option.getOrUndefined)),
  HOME: Config.String("HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
  USER: Config.String("USER").pipe(Config.option, Config.map(Option.getOrUndefined)),
});

const recordScenario = Effect.fn("recordBobScenario")(function* (fixtureName: string) {
  const recorderEnv = yield* RecorderEnv;
  const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find((candidate) => candidate.name === fixtureName);
  const variant = fixture?.providers.find((provider) => provider.driver === BOB_DRIVER_KIND);
  if (fixture === undefined || variant === undefined) {
    return yield* Effect.die(new Error(`No Bob replay fixture named '${fixtureName}'.`));
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = decodeBobSettings({
    enabled: true,
    binaryPath: recorderEnv.T3_BOB_BIN ?? "bob",
  });
  const fixtureInput = fixture.buildInput();
  // Same README and seeded files as the replay workspace, so client-mediated
  // fs reads answer identically at replay time.
  const workspace = yield* checkpointWorkspace(fixtureName, fixtureInput.workspaceFiles);
  const realWorkspace = yield* fs.realPath(workspace);
  const materialized = yield* materializeFixtureInput({
    scenario: fixtureName,
    fixtureInput,
    driver: BOB_DRIVER_KIND,
    modelSelection: variant.modelSelection,
  }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
  const scenario = {
    name: `${fixtureName}/bob-record`,
    commands: materialized.commands,
    // Gated fixtures pace replay with gates on the test clock. Live, Bob and
    // wall time pace themselves, so a fixture that gates records its
    // dispatches only and then waits for Bob to idle.
    steps: materialized.steps.some(
      (step) =>
        step.type === "release_replay_gate" || step.type === "release_replay_gate_after_waiting",
    )
      ? materialized.steps.filter((step) => step.type === "dispatch")
      : materialized.steps.map((step) =>
          step.type === "finish_held_run" ? { ...step, type: "await_run_status" as const } : step,
        ),
    projectionThreadIds: materialized.projectionThreadIds,
    runtimePolicyOverride: { ...variant.runtimePolicyOverride, cwd: realWorkspace },
  };

  const tee = makeWireTee();
  let launchArgs: ReadonlyArray<string> = [];
  const layerRegistry = ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const environment = yield* HostProcess.Environment;
      const adapter = yield* makeBobAdapter({
        instanceId: variant.modelSelection.instanceId,
        settings,
        environment,
        selfInvocation: yield* resolveSelfInvocation(),
        // Production's launch, `--auto-approve` included, with the protocol logger teeing raw lines.
        makeRuntime: ({ runtimePolicy, processEnvironment, ...input }) => {
          const autoApprove = bobAutoApproves(runtimePolicy);
          launchArgs = bobAcpArgs(autoApprove);
          return makeBobAcpRuntime({
            ...input,
            protocolLogging: tee.attachRuntime(),
            settings,
            environment: { ...environment, ...processEnvironment },
            autoApprove,
          });
        },
      });
      // The scenario runs on the replay TestClock so its clock steps order
      // dispatches as replay will. Bob itself runs on wall time, so the
      // adapter's session does too.
      const onWallClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.provideService(effect, Clock.Clock, wallClock);
      return [
        {
          ...adapter,
          openSession: (input) =>
            adapter.openSession(input).pipe(
              Effect.map((session): ProviderAdapter.ProviderAdapterSessionRuntime => ({
                ...session,
                startTurn: (turnInput) => onWallClock(session.startTurn(turnInput)),
                steerTurn: (turnInput) => onWallClock(session.steerTurn(turnInput)),
                interruptTurn: (turnInput) => onWallClock(session.interruptTurn(turnInput)),
                respondToRuntimeRequest: (turnInput) =>
                  onWallClock(session.respondToRuntimeRequest(turnInput)),
              })),
              onWallClock,
            ),
        },
      ];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(TestProviderHost.layer(), IdAllocator.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

  // Same deterministic runtime as replay (TestClock, seeded ids), so the
  // scenario's clock steps order dispatches exactly as they will on replay.
  // The session stays open until every prompt is answered and Bob has been
  // quiet for a few seconds, so the transcript holds everything replay emits.
  let quietPolls = 0;
  let seenFrames = -1;
  const waitForBobIdle = Effect.sleep("1 second").pipe(
    Effect.andThen(
      Effect.sync(() => {
        quietPolls = seenFrames === tee.wire.length ? quietPolls + 1 : 0;
        seenFrames = tee.wire.length;
        return quietPolls >= 3 && !tee.bobHasPendingWork();
      }),
    ),
    Effect.repeat({ until: (idle) => idle }),
    Effect.timeout("5 minutes"),
    Effect.orDie,
    Effect.asVoid,
    Effect.provideService(Clock.Clock, wallClock),
  );
  // A scenario step waits without limit, so a turn Bob never finishes (one
  // more approval than the fixture answers) ends here with its frames kept.
  const stalled = Effect.sleep("6 minutes").pipe(
    Effect.provideService(Clock.Clock, wallClock),
    Effect.as(Exit.die(new Error(`Bob did not finish ${fixtureName} within 6 minutes.`))),
  );
  const exit = yield* runOrchestratorV2Scenario(scenario, { afterSteps: waitForBobIdle }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(scenario, layerRegistry, {
        settings: ProviderReplayHarness.enabledInstanceSettings(variant),
      }),
    ),
    provideDeterministicTestRuntime,
    Effect.scoped,
    Effect.exit,
    Effect.raceFirst(stalled),
  );

  const { entries, droppedFrames } = wireToEntries(tee.wire);
  const closedCleanly = entries.some(
    (entry) =>
      entry.type === "expect_outbound" &&
      isRecord(entry.frame) &&
      entry.frame.method === "session/close",
  );
  const initialize = entries.find(
    (entry) =>
      entry.type === "emit_inbound" && isRecord(entry.frame) && entry.frame.method === "initialize",
  );
  const agentInfo =
    initialize?.type === "emit_inbound" &&
    isRecord(initialize.frame) &&
    isRecord(initialize.frame.result) &&
    isRecord(initialize.frame.result.agentInfo)
      ? initialize.frame.result.agentInfo
      : {};
  const transcript = {
    provider: BOB_DRIVER_KIND,
    protocol: ACP_PROTOCOL,
    version: "1",
    scenario: fixtureName,
    metadata: {
      generatedBy: "live-bob-recorder",
      bobVersion: agentInfo.version ?? "unknown",
      launchArgs,
      normalization:
        "Session ids are numbered 32-digit ids and tool call ids are numbered tooluse_ ids, both in first-seen order; the workspace is <workspace>, HOME is /home/bob-replay and the recording user is bob-replay. T3-owned prompt text, MCP servers and initialize params other than clientCapabilities and _meta are <any>. The command list, which names the recording user's skills, is replaced by a two-entry synthetic one, and emails are removed. Timestamps are kept as recorded.",
      droppedFrames,
    },
    entries: [
      ...normalizeEntries({
        entries,
        workspace: realWorkspace,
        home: recorderEnv.HOME ?? "",
        user: recorderEnv.USER ?? "",
      }),
      { type: "runtime_exit", status: closedCleanly ? "success" : "cancelled" } as const,
    ],
  };
  const { entries: transcriptEntries, ...header } = transcript;
  const write = (file: string) =>
    fs.writeFileString(
      file,
      [
        encodeJson({ type: "transcript_start", ...header }),
        ...transcriptEntries.map((entry) => encodeJson(entry)),
        "",
      ].join("\n"),
    );

  // The live orchestration must already satisfy the fixture's assertions
  // before the fixture is written, so a changed Bob response can never replace
  // a good fixture with one that fails replay. A recording costs a real Bob
  // turn, so a failed one is kept in the temp directory for inspection.
  const outputPath = readArgValues("--out")[0] ?? (yield* path.fromFileUrl(variant.transcriptFile));
  const liveFailure = Exit.isSuccess(exit)
    ? Result.try(() => variant.assertOutput(exit.value, transcript))
    : Result.fail(Cause.squash(exit.cause));
  if (Result.isFailure(liveFailure)) {
    const dumpPath = path.join(
      recorderEnv.TMPDIR ?? "/tmp",
      `bob-replay-${fixtureName}-failed.ndjson`,
    );
    yield* write(dumpPath);
    yield* Console.log(
      `Live orchestration failed ${fixtureName}; left ${outputPath} unchanged. Recording kept at ${dumpPath}`,
    );
    return yield* Effect.die(liveFailure.failure);
  }
  yield* write(outputPath);
  yield* Console.log(`Wrote ${transcriptEntries.length} Bob ACP replay entries to ${outputPath}`);
});

const scenarios = readArgValues("--scenario").flatMap((value) => value.split(","));
if (scenarios.length === 0) {
  throw new Error("Pass --scenario <fixture name>[,<fixture name>...]");
}
if (scenarios.length > 1 && readArgValues("--out").length > 0) {
  throw new Error("--out cannot be used with multiple scenarios; run them separately.");
}

await Effect.runPromise(
  Effect.forEach(scenarios, (name) => Effect.scoped(recordScenario(name)), {
    discard: true,
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
