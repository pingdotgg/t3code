import { EnvironmentId, type ProviderReplayEntry } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  activeSeq,
  bigPickle,
  dirResp,
  ev,
  execOk,
  instanceId,
  listMcp,
  openResumed,
  out,
  PROMPT_ID,
  promptSeq,
  req,
  reqData,
  SESSION,
  sessionInfo,
  threadId,
  toolOk,
  WORK,
} from "./OpenCode2AdapterV2.harness.testkit.ts";

const MOVED = "/work/opencode2-moved";
const T3_SERVER = "t3-code-thread_opencode2-adapter";

const sessionMoved = ev("session.moved", {
  sessionID: SESSION,
  location: { directory: MOVED },
  projectID: "global",
});

const sessionGet = (directory: string) =>
  reqData("session.get", { sessionID: SESSION }, sessionInfo({ location: { directory } }));

const shellInfo = (id: string, cwd = WORK) => ({
  id,
  command: "sleep 600",
  status: "running",
  cwd,
  shell: "/bin/sh",
  file: "/remote/output",
  metadata: { sessionID: SESSION },
  time: { started: 1 },
});

const shellOut = (output: string, cursor: number, query: unknown = "<any>") =>
  req("shell.output", query, dirResp({ output, cursor, size: cursor, truncated: false }));

const addT3 = (directory: string) => [
  ...req("mcp.add", { server: T3_SERVER, "location[directory]": directory, config: "<any>" }),
  ...listMcp(T3_SERVER, "connected", directory),
];

const removeT3 = (directory: string) =>
  req("mcp.remove", { server: T3_SERVER, "location[directory]": directory });

const streamDropped: ReadonlyArray<ProviderReplayEntry> = [
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
];

const finishedDuringGap = req(
  "message.list",
  { sessionID: SESSION, order: "desc", limit: "50" },
  {
    data: [
      { id: "msg_idle_gap", time: { created: 3 }, type: "idle", outcome: "succeeded" },
      { id: PROMPT_ID, time: { created: 1 }, type: "user", text: "hi" },
    ],
    cursor: {},
  },
);

const registerT3Mcp = Effect.gen(function* () {
  const mcp = yield* McpProviderSessions.McpProviderSessions;
  yield* Effect.addFinalizer(() => mcp.clear(threadId));
  yield* mcp.set({
    environmentId: EnvironmentId.make("environment:opencode2-adapter"),
    threadId,
    providerSessionId: "mcp:opencode2-adapter",
    providerInstanceId: instanceId,
    endpoint: "http://127.0.0.1:3773/mcp",
    authorizationHeader: "Bearer thread-credential",
    browserToolsAvailable: false,
  });
});

it.layer(McpProviderSessions.layer)("OpenCode2 session directory and T3 MCP", (it) => {
  it.effect("reconnects T3 MCP that OpenCode left failed before prompting", () =>
    Effect.gen(function* () {
      yield* registerT3Mcp;
      const target = { server: T3_SERVER, "location[directory]": WORK };
      const { thread } = yield* openResumed(
        [
          // OpenCode ignores an unchanged config, so the add succeeds and the server stays failed.
          ...req("mcp.add", { ...target, config: "<any>" }),
          ...listMcp(T3_SERVER, "failed"),
          ...req("mcp.connect", target),
          ...listMcp(T3_SERVER, "connected"),
          ...promptSeq(),
          ev("mcp.status.changed", { server: T3_SERVER }),
          execOk(),
          // Connecting succeeds even when the server fails again, so the agent is not told of its tools.
          ...req("mcp.add", { ...target, config: "<any>" }),
          ...listMcp(T3_SERVER, "failed"),
          ...req("mcp.connect", target),
          ...listMcp(T3_SERVER, "failed"),
          ...req("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
          }),
          ...promptSeq(),
          execOk(),
          ...req("mcp.remove", target),
        ],
        { version: "2.2.6" },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("registers T3 MCP where the agent moved its session", () =>
    Effect.gen(function* () {
      yield* registerT3Mcp;
      const { thread } = yield* openResumed(
        [
          ...addT3(WORK),
          ...promptSeq(),
          sessionMoved,
          execOk(),
          ...removeT3(WORK),
          ...addT3(MOVED),
          ...promptSeq(),
          execOk(),
          ...removeT3(MOVED),
        ],
        { version: "2.2.6" },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("registers T3 MCP where the session moved while the event stream was down", () =>
    Effect.gen(function* () {
      yield* registerT3Mcp;
      const inventory = [
        ...req("rpc.call", "<any>", { output: null }),
        ...reqData("job.list", { kind: "shell" }, []),
      ];
      const reconnectedAgain = yield* Deferred.make<void>();
      let refreshing = false;
      const { thread } = yield* openResumed(
        [
          ...addT3(WORK),
          ...promptSeq("<any>", PROMPT_ID),
          ...streamDropped,
          ...inventory,
          ...activeSeq(),
          ...finishedDuringGap,
          // A second gap hides the move while the first directory read is in flight.
          ...sessionGet(WORK),
          ...streamDropped,
          ...inventory,
          ...sessionGet(MOVED),
          ...addT3(MOVED),
          ...promptSeq(),
          execOk(),
          ...removeT3(MOVED),
        ],
        {
          version: "2.2.6",
          processExit: Effect.never,
          beforeResponse: (path) => {
            if (!refreshing) return Effect.void;
            if (path.endsWith("/job"))
              return Deferred.succeed(reconnectedAgain, undefined).pipe(Effect.asVoid);
            return path.endsWith(SESSION) ? Deferred.await(reconnectedAgain) : Effect.void;
          },
        },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      refreshing = true;
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("stops a shell where it started after its session moved", () =>
    Effect.gen(function* () {
      const shellID = "sh_background";
      const { harness, session, thread } = yield* openResumed([
        ...promptSeq(),
        ...toolOk(
          "call-shell",
          "shell",
          { command: "sleep 600", background: true },
          [{ type: "text", text: "Launched" }],
          { shellID },
        ),
        ...shellOut("", 0),
        sessionMoved,
        execOk(),
        ...shellOut("", 0, { id: shellID, "location[directory]": WORK, cursor: "0" }),
        ...req("shell.remove", { id: shellID, "location[directory]": WORK }),
      ]);
      yield* thread.turn("hi");
      const { providerThread } = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 1,
      );
      yield* session.stopTask!({ providerThread, taskId: shellID });
      assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
    }),
  );

  it.effect("recovers and stops shells launched on either side of a missed session move", () =>
    Effect.gen(function* () {
      const id = "sh_moved";
      const before = { id: "sh_original", "location[directory]": WORK };
      const target = { id, "location[directory]": MOVED };
      const info = shellInfo(id, MOVED);
      const { harness, session, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execOk(),
          ...streamDropped,
          ...req("rpc.call", "<any>", { output: null }),
          ...reqData(
            "job.list",
            { kind: "shell" },
            [id, before.id].map((shellID) => ({
              kind: "shell",
              shellID,
              sessionID: SESSION,
              command: info.command,
              status: "running",
            })),
          ),
          ...req(
            "shell.get",
            { id, "location[directory]": WORK },
            { status: 404, body: { _tag: "ShellNotFoundError", id, message: "Not found" } },
          ),
          ...sessionGet(MOVED),
          ...req("shell.get", target, { location: { directory: MOVED }, data: info }),
          ...shellOut("ready", 5, target),
          ...req("shell.get", before, dirResp(shellInfo(before.id))),
          ...shellOut("old", 3, before),
          ...activeSeq(),
          ...shellOut("", 5, { ...target, cursor: "5" }),
          ...req("shell.remove", target),
          ...shellOut("", 3, { ...before, cursor: "3" }),
          ...req("shell.remove", before),
        ],
        { version: "2.2.6", processExit: Effect.never },
      );
      yield* thread.turn("hi");
      const { providerThread } = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 2,
      );
      yield* session.stopTask!({ providerThread, taskId: id });
      yield* session.stopTask!({ providerThread, taskId: before.id });
      assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
    }),
  );
});
