// @effect-diagnostics-next-line nodeBuiltinImport:off -- Verify the wire digest independently of the adapter.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  DISPATCH_PAIR_OPERATOR,
  dispatchPairClientRequestId,
  dispatchPairErrorFromExit,
  dispatchPairIds,
  DpPairIntent,
  DpPairIntentsDocument,
  DpPairPackResult,
  DpPairReceipt,
  DpPairReceiptResult,
  DpPairReleaseResult,
  DpPairStateDocument,
  DpPairUnpackResult,
  operatorArgs,
  runDpPair,
} from "./dpPairCli.ts";

const intent = {
  v: 1,
  type: "pair-intent",
  id: "notes-ux.g3.7",
  initiative: "notes-ux",
  generation: 3,
  seq: 7,
  kind: "deliver",
  role: "driver",
  at: "2026-12-03T18:00:00Z",
  payload: {},
};
const receipt = {
  v: 1,
  intent: "notes-ux.g3.7",
  environment_id: "env-…",
  stage: "accepted",
  thread_id: "",
  provider_session_id: "",
  message_id: "",
  delivery: "started|queued|steered|restarted",
  reason: "",
  at: "2026-12-03T18:00:02Z",
};
const stateEntry = {
  initiative: "notes-ux",
  title: "Notes UX",
  host: "rucode",
  environment_id: "env-…",
  parent_thread_id: "…",
  dir: "/abs/checkout",
  generation: 3,
  state: "running",
  state_reason: "",
  lifecycle: "running",
  started_at: "…",
  closed_at: "",
  start: {
    ceiling_usd: 200,
    driver_model: "sonnet",
    supervisor_model: "opus",
    permission_mode: "bypassPermissions",
    dir: "/abs/checkout",
    status: "…",
    done: "…",
    handoff: "…",
  },
  progress: { wave: 2, waves_total: 4, parts_merged: 3, parts_total: 7, parts_running: 1 },
  spend: {
    total_usd: 84.2,
    ceiling_usd: 200,
    fraction: 0.421,
    near_ceiling: false,
    at_ceiling: false,
    cost_state: "final|estimated|incomplete",
    waves_usd: 61.0,
    by_seat: { driver: 18.7, supervisor: 4.5 },
  },
  supervision: {
    paused: false,
    last_checkin_at: "…",
    last_wake_at: "…",
    next_digest_at: "…",
    wake_pending: false,
  },
  restart: { seen_at: "…", reconciled_at: "…" },
  seats: [
    {
      role: "driver",
      thread_id: "…",
      model: "sonnet",
      status: "active",
      since: "…",
      step: "…",
      spend_usd: 18.7,
      session_ids: ["…"],
    },
    {
      role: "supervisor",
      thread_id: "…",
      model: "opus",
      status: "late",
      since: "…",
      step: "…",
      spend_usd: 4.5,
      session_ids: ["…"],
    },
  ],
  attention: [
    { kind: "missed-checkin", part: "", detail: "…", since: "…", waiting_on_person: false },
  ],
  decisions: [
    {
      id: "…",
      question: "…",
      options: [{ key: "…", label: "…" }],
      needs_person: true,
      recommended: "",
      raised_at: "…",
    },
  ],
  pending_intents: 0,
  updated_at: "…",
};
const state = { v: 1, type: "pair-state", pairs: [stateEntry] };

const decodeState = Schema.decodeUnknownSync(DpPairStateDocument);
const decodeIntents = Schema.decodeUnknownSync(DpPairIntentsDocument);
const decodeIntent = Schema.decodeUnknownSync(DpPairIntent);
const decodeReceipt = Schema.decodeUnknownSync(DpPairReceipt);

const output = (
  stdout: string,
  code: number | null = 0,
  stderr = "",
): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr,
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const stateInput = {
  args: ["pair", "state", "--all", "--json"],
  type: "pair-state",
  schema: DpPairStateDocument,
};

const setup = Effect.fnUntraced(function* (
  reply: ProcessRunner.ProcessRunOutput | ProcessRunner.ProcessRunError,
  options: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly missing?: boolean;
    readonly relativePath?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "dispatch-pair-cli-" });
  const win32 = (yield* HostProcess.Platform) === "win32";
  const command = path.join(home, win32 ? "dp.exe" : "dp");
  if (!options.missing) {
    yield* fs.writeFileString(command, "");
    if (!win32) yield* fs.chmod(command, 0o755);
  }
  const env = {
    ...options.environment,
    PATH: options.relativePath ? path.relative(yield* HostProcess.WorkingDirectory, home) : home,
  };
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) => {
    calls.push(input);
    return "_tag" in reply ? Effect.fail(reply) : Effect.succeed(reply);
  };
  return {
    calls,
    command,
    env,
    home,
    state: runDpPair(stateInput).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, { run }),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, env),
    ),
    receipt: (cwd: string, stdin: string) =>
      runDpPair({
        args: [
          "pair",
          "receipt",
          "notes-ux",
          "--file=-",
          ...operatorArgs("pair receipt notes-ux"),
          "--json",
        ],
        type: "pair-receipt",
        schema: DpPairReceiptResult,
        cwd,
        stdin,
        timeout: "4 seconds",
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, { run }),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, env),
      ),
  };
});

it.each([
  ["env-1", "notes-ux.g3.7"],
  ["", ""],
  ["env-1", ""],
  ["", "notes-ux.g3.7"],
  ["env-a", "é🧪"],
])("hashes the newline-delimited request for %j and %j", (environmentId, intentId) => {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${environmentId}\n${intentId}`)
    .digest("hex");
  expect(dispatchPairClientRequestId(environmentId, intentId)).toBe(`dpi-${digest.slice(0, 40)}`);
});

it("derives distinct namespaced ids for each environment and intent across replays", () => {
  const expectedIds = (environmentId: string, intentId: string) => {
    const digest = NodeCrypto.createHash("sha256")
      .update(`${environmentId}\n${intentId}`)
      .digest("hex");
    const id = `dpi-${digest.slice(0, 40)}`;
    return {
      clientRequestId: id,
      commandId: `command:dp-pair:${id}`,
      messageId: `message:dp-pair:${id}`,
      threadId: `thread:dp-pair:${id}`,
    };
  };
  const initial = dispatchPairIds("env-1", "notes-ux.g3.7");
  const otherEnvironment = dispatchPairIds("env-2", "notes-ux.g3.7");
  const otherIntent = dispatchPairIds("env-1", "notes-ux.g3.8");
  expect(initial).toEqual(expectedIds("env-1", "notes-ux.g3.7"));
  expect(otherEnvironment).toEqual(expectedIds("env-2", "notes-ux.g3.7"));
  expect(otherIntent).toEqual(expectedIds("env-1", "notes-ux.g3.8"));
  expect(dispatchPairIds("env-1", "notes-ux.g3.7")).toEqual(initial);
});

it("keeps the operator confirmation in one argument", () => {
  expect(DISPATCH_PAIR_OPERATOR).toBe("rucode");
  expect(operatorArgs("pair close --abandon notes-ux")).toEqual([
    "--operator=rucode",
    "--confirm=pair close --abandon notes-ux",
  ]);
});

it.layer(NodeServices.layer)("runDpPair", (it) => {
  it.effect.each([
    ["both markers", { CLAUDECODE: "1", FP_AGENT_ID: "agent-1" }],
    ["CLAUDECODE alone", { CLAUDECODE: "1" }],
    ["FP_AGENT_ID alone", { FP_AGENT_ID: "agent-1" }],
    ["neither marker", {}],
  ] as const)("runs with an isolated host environment given %s", ([, markers]) =>
    Effect.gen(function* () {
      const {
        calls,
        command,
        env,
        home,
        state: read,
      } = yield* setup(output(JSON.stringify(state)), {
        environment: { DISPATCH_INITIATIVES_ROOT: "/initiatives", ...markers },
      });
      yield* read;
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        command,
        args: ["pair", "state", "--all", "--json"],
        cwd: home,
        inheritEnv: false,
      });
      expect(calls[0]?.env).toEqual({ PATH: home, DISPATCH_INITIATIVES_ROOT: "/initiatives" });
      expect(env).toEqual({ PATH: home, DISPATCH_INITIATIVES_ROOT: "/initiatives", ...markers });
      expect(Duration.toMillis(Duration.fromInputUnsafe(calls[0]!.timeout!))).toBe(30_000);
    }),
  );

  it.effect("sends the receipt stdin verbatim with the caller's cwd and timeout", () =>
    Effect.gen(function* () {
      const reply = {
        v: 1,
        type: "pair-receipt",
        ok: true,
        intent: "notes-ux.g3.7",
        stage: "accepted",
        duplicate: false,
        state: "running",
      };
      const { calls, receipt: write } = yield* setup(output(JSON.stringify(reply)));
      const stdin = JSON.stringify(receipt) + "\n";
      expect(yield* write("/abs/checkout", stdin)).toEqual({ _tag: "ok", value: reply });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        args: [
          "pair",
          "receipt",
          "notes-ux",
          "--file=-",
          "--operator=rucode",
          "--confirm=pair receipt notes-ux",
          "--json",
        ],
        cwd: "/abs/checkout",
        stdin,
      });
      expect(Duration.toMillis(Duration.fromInputUnsafe(calls[0]!.timeout!))).toBe(4_000);
    }),
  );

  it.effect(
    "keeps a dp found through a relative PATH entry when spawning in another directory",
    () =>
      Effect.gen(function* () {
        const {
          calls,
          command,
          home,
          state: read,
        } = yield* setup(output(JSON.stringify(state)), {
          relativePath: true,
        });
        expect(yield* read).toEqual({ _tag: "ok", value: state });
        expect(calls[0]).toMatchObject({ command, cwd: home });
      }),
  );

  it.effect("decodes every field of dispatch's state example on exit 0", () =>
    Effect.gen(function* () {
      const { state: read } = yield* setup(output(JSON.stringify(state)));
      expect(yield* read).toEqual({ _tag: "ok", value: state });
    }),
  );

  it.effect.each([
    ["another type", JSON.stringify({ ...state, type: "pair-intents" })],
    ["another version", JSON.stringify({ ...state, v: 2 })],
    ["non-JSON", "not json"],
    ["an empty reply", ""],
    [
      "a malformed entry",
      JSON.stringify({ ...state, pairs: [{ ...stateEntry, pending_intents: -1 }] }),
    ],
    ["a malformed array", JSON.stringify({ ...state, pairs: null })],
  ] as const)("returns failed for a successful process that prints %s", ([, stdout]) =>
    Effect.gen(function* () {
      const { state: read } = yield* setup(output(stdout));
      expect(yield* read).toMatchObject({
        _tag: "error",
        error: { reason: "failed", dpCode: "", dpReason: "" },
      });
    }),
  );

  it.effect("uses all error envelope fields even if stderr reports a different code", () =>
    Effect.gen(function* () {
      const envelope = {
        v: 1,
        type: "pair-error",
        ok: false,
        code: "pair_refused",
        reason: "already_paused",
        msg: "Supervision is already paused.",
      };
      const { state: read } = yield* setup(
        output(JSON.stringify(envelope), 24, "dp: different\nERROR_CODE=other\n"),
      );
      expect(yield* read).toMatchObject({
        _tag: "error",
        error: {
          reason: "refused",
          dpCode: "pair_refused",
          dpReason: "already_paused",
          message: "Supervision is already paused.",
        },
      });
    }),
  );

  it.effect.each([
    [2, "not-found"],
    [4, "operator-unbound"],
    [5, "locked"],
    [25, "deferred"],
    [26, "degraded"],
    [27, "incomplete"],
    [1, "failed"],
    [7, "failed"],
    [23, "failed"],
    [28, "failed"],
    [null, "failed"],
  ] as const)("maps exit %s to %s even when stdout has a valid success payload", ([code, reason]) =>
    Effect.gen(function* () {
      const { state: read } = yield* setup(output(JSON.stringify(state), code));
      expect(yield* read).toMatchObject({
        _tag: "error",
        error: { reason, dpCode: "", dpReason: "" },
      });
    }),
  );

  it.effect("takes the last stderr error code when stdout is not JSON", () =>
    Effect.gen(function* () {
      const { state: read } = yield* setup(
        output(
          "not JSON",
          5,
          "ERROR_CODE=earlier\ndp: Another operation holds the lock.\nERROR_CODE=locked\n",
        ),
      );
      expect(yield* read).toMatchObject({
        _tag: "error",
        error: {
          reason: "locked",
          dpCode: "locked",
          dpReason: "",
          message: "Another operation holds the lock.",
        },
      });
    }),
  );

  it.effect("reports dp's failure line rather than a warning printed before it", () =>
    Effect.gen(function* () {
      const { state: read } = yield* setup(
        output(
          "",
          1,
          "dp: warning: cannot read decisions in /abs/checkout: denied\ndp: decision d1 is already closed\nERROR_CODE=decision_closed\n",
        ),
      );
      expect(yield* read).toMatchObject({
        _tag: "error",
        error: {
          reason: "failed",
          dpCode: "decision_closed",
          message: "decision d1 is already closed",
        },
      });
    }),
  );

  it.effect("returns dp-missing when the resolved executable fails to spawn", () =>
    Effect.gen(function* () {
      const { calls, state: read } = yield* setup(
        new ProcessRunner.ProcessSpawnError({
          command: "dp",
          argumentCount: 4,
          cause: new Error("ENOENT"),
        }),
      );
      expect(yield* read).toMatchObject({
        _tag: "error",
        error: { reason: "dp-missing", dpCode: "", dpReason: "" },
      });
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect("returns dp-missing without invoking the runner when dp is absent", () =>
    Effect.gen(function* () {
      const { calls, state: read } = yield* setup(output(JSON.stringify(state)), { missing: true });
      expect(yield* read).toMatchObject({
        _tag: "error",
        error: { reason: "dp-missing", dpCode: "", dpReason: "" },
      });
      expect(calls).toEqual([]);
    }),
  );

  it.effect("returns failed when an installed dp times out", () =>
    Effect.gen(function* () {
      const { state: read } = yield* setup(
        new ProcessRunner.ProcessTimeoutError({
          command: "dp",
          argumentCount: 4,
          timeoutMs: 30_000,
        }),
      );
      expect(yield* read).toMatchObject({
        _tag: "error",
        error: { reason: "failed", dpCode: "", dpReason: "" },
      });
    }),
  );
});

it("falls back to stderr for an error envelope of the wrong version", () => {
  const stdout = JSON.stringify({
    v: 2,
    type: "pair-error",
    ok: false,
    code: "wrong",
    reason: "wrong",
    msg: "Wrong",
  });
  expect(dispatchPairErrorFromExit(24, stdout, "ERROR_CODE=pair_refused")).toMatchObject({
    reason: "refused",
    dpCode: "pair_refused",
    dpReason: "",
  });
});

it("keeps known fields and ignores additions at every state nesting level", () => {
  const withExtras = {
    ...state,
    extra: 1,
    pairs: [
      {
        ...stateEntry,
        extra: 2,
        start: { ...stateEntry.start, extra: 3 },
        seats: stateEntry.seats.map((seat) => ({ ...seat, extra: 4 })),
      },
    ],
  };
  expect(decodeState(withExtras)).toEqual(state);
});

it("makes missing state arrays empty without changing blank strings", () => {
  const {
    seats: [firstSeat],
    attention: _,
    decisions: __,
    ...entry
  } = stateEntry;
  const { session_ids: ___, ...seat } = firstSeat!;
  const decision = {
    id: "d1",
    question: "Proceed?",
    needs_person: true,
    recommended: "",
    raised_at: "",
  };
  expect(decodeState({ v: 1, type: "pair-state" })).toEqual({
    v: 1,
    type: "pair-state",
    pairs: [],
  });
  expect(decodeState({ ...state, pairs: [entry] }).pairs).toEqual([
    { ...entry, seats: [], attention: [], decisions: [] },
  ]);
  expect(
    decodeState({ ...state, pairs: [{ ...entry, seats: [seat], decisions: [decision] }] }).pairs,
  ).toEqual([
    {
      ...entry,
      seats: [{ ...seat, session_ids: [] }],
      attention: [],
      decisions: [{ ...decision, options: [] }],
    },
  ]);
});

it("decodes the raw intent line and receipt from dispatch's contract without relabeling fields", () => {
  expect(decodeIntent(intent)).toEqual(intent);
  expect(decodeReceipt(receipt)).toEqual(receipt);
});

it("keeps intent ordering and distinguishes null receipts from terminal receipts", () => {
  const deliver = {
    ...intent,
    payload: {
      from: "supervisor",
      mode: "steer",
      text: "framed",
      body: "unframed",
      message_seq: 10,
      envelope: "frame",
    },
    receipt,
  };
  const wake = {
    ...intent,
    id: "notes-ux.g3.8",
    seq: 8,
    kind: "wake",
    role: "supervisor",
    payload: { mode: "queue", reason: "flags", flags: ["missed-checkin"], text: "Wake up" },
    receipt: null,
  };
  const doc = {
    v: 1,
    type: "pair-intents",
    pairs: [
      {
        initiative: "notes-ux",
        generation: 3,
        environment_id: "env-1",
        parent_thread_id: "planner",
        state: "running",
        stage: "",
        intents: [deliver, wake],
      },
    ],
  };
  expect(decodeIntents(doc)).toEqual(doc);
});

it.each([
  [
    "launch",
    "driver",
    {
      parent_thread_id: "planner",
      cwd: "/abs/checkout",
      title: "Notes UX · Driver",
      provider: "claudeAgent",
      model: "sonnet",
      permission_mode: "bypassPermissions",
      prompt: "Drive the initiative.",
      brief_path: "/abs/brief.md",
      incarnation: 1,
    },
  ],
  [
    "reset",
    "supervisor",
    { fresh_context: true, reason: "context-limit", text: "Resume from the handover." },
  ],
  ["stop", "driver", { interrupt: true, cancel_queued: true }],
  ["settle", "supervisor", {}],
])("keeps every payload field of a %s intent", (kind, role, payload) => {
  const row = { ...intent, kind, role, payload };
  expect(decodeIntent(row)).toEqual(row);
});

it.each([
  ["launch", "driver", { parent_thread_id: "planner" }],
  ["wake", "driver", { mode: "queue", reason: "flags", flags: [], text: "Wake up" }],
  ["reset", "driver", { fresh_context: true, reason: "context-limit", text: "Resume" }],
  ["stop", "driver", {}],
])("rejects a %s intent for the %s with payload %j", (kind, role, payload) => {
  expect(() => decodeIntent({ ...intent, kind, role, payload })).toThrow();
});

it("defaults missing intent arrays and wake flags to empty lists", () => {
  const header = { v: 1, type: "pair-intents" };
  const pair = {
    initiative: "notes-ux",
    generation: 3,
    environment_id: "env-1",
    parent_thread_id: "planner",
    state: "running",
    stage: "",
  };
  const wake = {
    ...intent,
    kind: "wake",
    role: "supervisor",
    payload: { mode: "queue", reason: "flags", text: "Wake up" },
    receipt: null,
  };
  expect(decodeIntents(header)).toEqual({ ...header, pairs: [] });
  expect(decodeIntents({ ...header, pairs: [pair] })).toEqual({
    ...header,
    pairs: [{ ...pair, intents: [] }],
  });
  expect(decodeIntent(wake)).toEqual({
    ...wake,
    payload: { ...wake.payload, flags: [] },
  });
});

it.each([
  [
    DpPairPackResult,
    {
      v: 1,
      type: "initiative-pack",
      ok: true,
      slug: "notes-ux",
      pack_id: "digest",
      path: "/tmp/archive",
      bytes: 128,
    },
  ],
  [
    DpPairUnpackResult,
    { v: 1, type: "initiative-unpack", ok: true, slug: "notes-ux", pack_id: "digest" },
  ],
  [
    DpPairReleaseResult,
    { v: 1, type: "initiative-release", ok: true, slug: "notes-ux", moved_to: "/abs/moved" },
  ],
] as const)("decodes the initiative move result %s", (schema, result) => {
  expect(Schema.decodeSync(schema)(result)).toEqual(result);
});
