import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DispatchPairActions from "./DispatchPairActions.ts";

const MIB_8 = 8 * 1024 * 1024;
const actor = { subject: "person-1", label: "Pixel phone" };

const output = (stdout: unknown, code = 0, stderr = ""): ProcessRunner.ProcessRunOutput => ({
  stdout: JSON.stringify(stdout),
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const reply = (type: string, extra: Record<string, unknown> = {}) =>
  output({ v: 1, type, ok: true, ...extra });

const refusal = (reason: string) =>
  output(
    { v: 1, type: "pair-error", ok: false, code: "pair_refused", reason, msg: `refused ${reason}` },
    24,
    "ERROR_CODE=pair_refused\n",
  );

const stateReply = (initiative = "notes-ux") =>
  output({
    v: 1,
    type: "pair-state",
    pairs: [
      {
        initiative,
        title: "Notes UX",
        host: "rucode",
        environment_id: "env-1",
        parent_thread_id: "thread-1",
        dir: "/abs/checkout",
        generation: 1,
        state: "running",
        state_reason: "",
        lifecycle: "running",
        started_at: "",
        closed_at: "",
        start: {
          ceiling_usd: 200,
          driver_model: "sonnet",
          supervisor_model: "opus",
          permission_mode: "bypassPermissions",
          dir: "/abs/checkout",
          status: "",
          done: "",
          handoff: "",
        },
        progress: { wave: 1, waves_total: 1, parts_merged: 0, parts_total: 1, parts_running: 0 },
        spend: {
          total_usd: 0,
          ceiling_usd: 200,
          fraction: 0,
          near_ceiling: false,
          at_ceiling: false,
          cost_state: "final",
          waves_usd: 0,
          by_seat: { driver: 0, supervisor: 0 },
        },
        supervision: {
          paused: false,
          last_checkin_at: "",
          last_wake_at: "",
          next_digest_at: "",
          wake_pending: false,
        },
        restart: { seen_at: "", reconciled_at: "" },
        decisions: [
          {
            id: "d-1",
            question: "Ship the secret plan?",
            options: [{ key: "yes", label: "Yes" }],
            needs_person: true,
            recommended: "",
            raised_at: "",
          },
          {
            id: "d-2",
            question: "Other?",
            options: [{ key: "later", label: "Later" }],
            needs_person: true,
            recommended: "",
            raised_at: "",
          },
        ],
        pending_intents: 0,
        updated_at: "",
      },
    ],
  });

/** `dp decision answer` prints the decision record itself, with no `v` or `type`. */
const decisionRecord = output({ schema: "decision", id: "d-1", state: "answered", choice: "yes" });

type Reply = (
  input: ProcessRunner.ProcessRunInput,
) => Effect.Effect<ProcessRunner.ProcessRunOutput, never, FileSystem.FileSystem>;

const setup = Effect.fnUntraced(function* (respond: Reply) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "dispatch-pair-actions-" });
  const win32 = (yield* HostProcess.Platform) === "win32";
  const dp = path.join(home, win32 ? "dp.exe" : "dp");
  yield* fs.writeFileString(dp, "");
  if (!win32) yield* fs.chmod(dp, 0o755);

  const calls: ProcessRunner.ProcessRunInput[] = [];
  const runner: ProcessRunner.ProcessRunner["Service"] = {
    run: (input) => {
      calls.push(input);
      return respond(input).pipe(Effect.provideService(FileSystem.FileSystem, fs));
    },
  };
  const layer = DispatchPairActions.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProcessRunner.ProcessRunner, runner),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
          getDescriptor: Effect.die("unused"),
        }),
        Layer.succeed(HostProcess.HomeDirectory, home),
        Layer.succeed(HostProcess.Environment, {
          PATH: home,
          CLAUDECODE: "1",
          FP_AGENT_ID: "agent-1",
          DISPATCH_INITIATIVES_ROOT: "/initiatives",
        }),
      ),
    ),
  );
  const actions = yield* DispatchPairActions.DispatchPairActions.pipe(Effect.provide(layer));
  const args = () => calls.map((call) => call.args);
  return { actions, calls, args, fs, home };
});

const always =
  (result: ProcessRunner.ProcessRunOutput): Reply =>
  () =>
    Effect.succeed(result);

const flag = (input: ProcessRunner.ProcessRunInput, name: string) =>
  input.args.find((arg) => arg.startsWith(`${name}=`))!.slice(name.length + 1);

const operator = (confirm: string) => ["--operator=rucode", `--confirm=${confirm}`, "--json"];

const startInput = {
  slug: "notes-ux",
  parentThreadId: ThreadId.make("thread-1"),
  dir: "/abs/checkout",
  ceilingUsd: 150.5,
  driverModel: "sonnet",
  supervisorModel: "opus",
  permissionMode: "bypassPermissions",
};
const startArgs = [
  "pair",
  "start",
  "notes-ux",
  "--host=rucode",
  "--parent-thread=thread-1",
  "--dir=/abs/checkout",
  "--ceiling-usd=150.5",
  "--driver-model=sonnet",
  "--supervisor-model=opus",
  "--permission-mode=bypassPermissions",
];

it.layer(NodeServices.layer)("DispatchPairActions", (it) => {
  it.effect("authorizes this server's environment", () =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(always(reply("pair-authorize")));
      expect(yield* actions.authorize({ slug: "notes-ux" })).toEqual({
        ok: true,
        coalesced: false,
      });
      expect(args()).toEqual([
        [
          "pair",
          "authorize",
          "notes-ux",
          "--environment=env-1",
          "--operator=rucode",
          "--confirm=pair authorize notes-ux",
          "--json",
        ],
      ]);
    }),
  );

  it.effect.each([
    ["without a reason", undefined, []],
    ["with an empty reason", "", []],
    ["with a reason", "not today", ["--reason=not today"]],
  ] as const)("declines %s", ([, reason, extra]) =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(always(reply("pair-decline")));
      yield* actions.decline({ slug: "notes-ux", ...(reason === undefined ? {} : { reason }) });
      expect(args()).toEqual([
        ["pair", "decline", "notes-ux", ...extra, ...operator("pair decline notes-ux")],
      ]);
    }),
  );

  it.effect.each([
    ["absent", {}, []],
    ["empty", { statusPath: "", donePath: "", handoffPath: "" }, []],
    [
      "present",
      { statusPath: "/s.md", donePath: "/d.md", handoffPath: "/h.md" },
      ["--status=/s.md", "--done=/d.md", "--handoff=/h.md"],
    ],
    ["partly present", { donePath: "/d.md" }, ["--done=/d.md"]],
  ] as const)("starts with the optional paths %s", ([, paths, extra]) =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(always(reply("pair-start")));
      yield* actions.start({ ...startInput, ...paths });
      expect(args()).toEqual([[...startArgs, ...extra, ...operator("pair start notes-ux")]]);
    }),
  );

  it.effect.each([
    [true, ["--abandon"], "pair close --abandon notes-ux"],
    [false, [], "pair close notes-ux"],
  ] as const)("stops with abandon %s", ([abandon, extra, confirm]) =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(always(reply("pair-close")));
      yield* actions.stop({ slug: "notes-ux", abandon, reason: "done for now" });
      expect(args()).toEqual([
        ["pair", "close", "notes-ux", ...extra, "--reason=done for now", ...operator(confirm)],
      ]);
    }),
  );

  it.effect.each([
    [true, "supervision-pause"],
    [false, "supervision-resume"],
  ] as const)("sets supervision paused %s", ([paused, verb]) =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(always(reply(`pair-${verb}`)));
      yield* actions.setSupervision({ slug: "notes-ux", paused });
      expect(args()).toEqual([["pair", verb, "notes-ux", ...operator(`pair ${verb} notes-ux`)]]);
    }),
  );

  it.effect("keeps dp's reason when dp refuses", () =>
    Effect.gen(function* () {
      const { actions } = yield* setup(always(refusal("already_paused")));
      const error = yield* Effect.flip(actions.setSupervision({ slug: "notes-ux", paused: true }));
      expect(error).toMatchObject({
        reason: "refused",
        dpReason: "already_paused",
        dpCode: "pair_refused",
      });
    }),
  );

  it.effect.each([
    [{ coalesced: true }, true],
    [{ coalesced: false }, false],
    [{}, false],
  ] as const)("checks in with dp answering %j", ([extra, coalesced]) =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(always(reply("pair-wake", extra)));
      expect(yield* actions.checkIn({ slug: "notes-ux" })).toEqual({ ok: true, coalesced });
      expect(args()).toEqual([["pair", "wake", "notes-ux", ...operator("pair wake notes-ux")]]);
    }),
  );

  it.effect("settles and raises the ceiling", () =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup((input) =>
        Effect.succeed(reply(`pair-${input.args[1]}`)),
      );
      yield* actions.settle({ slug: "notes-ux" });
      yield* actions.raiseCeiling({ slug: "notes-ux", usd: 300 });
      expect(args()).toEqual([
        ["pair", "settle", "notes-ux", ...operator("pair settle notes-ux")],
        ["pair", "ceiling", "notes-ux", "--usd=300", ...operator("pair ceiling notes-ux")],
      ]);
    }),
  );

  const decisionReplies: Reply = (input) =>
    Effect.succeed(input.args[0] === "decision" ? decisionRecord : stateReply());

  it.effect("answers an open decision in the pair's directory as the operator", () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message, logLevel }) => {
      logged.push({ logLevel, message });
    });
    return Effect.gen(function* () {
      const { actions, args } = yield* setup(decisionReplies);
      expect(
        yield* actions.answerDecision(
          { slug: "notes-ux", decisionId: "d-1", optionKey: "yes" },
          actor,
        ),
      ).toEqual({ ok: true, coalesced: false });
      expect(args()).toEqual([
        ["pair", "state", "notes-ux", "--json"],
        [
          "decision",
          "answer",
          "d-1",
          "yes",
          "--dir=/abs/checkout",
          "--operator=rucode",
          "--confirm=decision answer d-1 yes",
          "--json",
        ],
      ]);
      const text = JSON.stringify(logged);
      for (const expected of ['"Info"', "d-1", "yes", "person-1", "Pixel phone"]) {
        expect(text).toContain(expected);
      }
      expect(text).not.toContain("secret plan");
    }).pipe(Effect.provide(Logger.layer([logger])));
  });

  it.effect.each([
    ["an unknown decision", "notes-ux", "d-9", "yes"],
    ["an option the decision lacks", "notes-ux", "d-1", "no"],
    ["another decision's option", "notes-ux", "d-1", "later"],
    ["a pair dp does not list", "other-pair", "d-1", "yes"],
  ] as const)("refuses %s without answering", ([, slug, decisionId, optionKey]) =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(decisionReplies);
      const error = yield* Effect.flip(
        actions.answerDecision({ slug, decisionId, optionKey }, actor),
      );
      expect(error.reason).toBe("decision-not-open");
      expect(args()).toEqual([["pair", "state", slug, "--json"]]);
    }),
  );

  it.effect("reports dp's refusal of a decision answer", () =>
    Effect.gen(function* () {
      const { actions } = yield* setup((input) =>
        Effect.succeed(
          input.args[0] === "decision"
            ? output(null, 4, "dp: agent caller\nERROR_CODE=actor_unbound\n")
            : stateReply(),
        ),
      );
      const error = yield* Effect.flip(
        actions.answerDecision({ slug: "notes-ux", decisionId: "d-1", optionKey: "yes" }, actor),
      );
      expect(error).toMatchObject({ reason: "operator-unbound", dpCode: "actor_unbound" });
    }),
  );

  const receipt = {
    v: 1,
    intent: "notes-ux.g3.7",
    environment_id: "env-1",
    stage: "accepted",
    thread_id: "thread-2",
    provider_session_id: "",
    message_id: "",
    delivery: "started",
    reason: "",
    at: "2026-12-03T18:00:02Z",
  } as const;

  it.effect.each([true, false])("writes a receipt on stdin, duplicate %s", (duplicate) =>
    Effect.gen(function* () {
      const { actions, calls, args } = yield* setup(
        always(
          reply("pair-receipt", {
            intent: receipt.intent,
            stage: "accepted",
            duplicate,
            state: "running",
          }),
        ),
      );
      expect(yield* actions.writeReceipt("notes-ux", receipt)).toEqual({ duplicate });
      expect(args()).toEqual([
        ["pair", "receipt", "notes-ux", "--file=-", ...operator("pair receipt notes-ux")],
      ]);
      expect(JSON.parse(calls[0]!.stdin!)).toEqual(receipt);
    }),
  );

  it.effect("reports a server restart before recovering the pair", () =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup((input) =>
        Effect.succeed(
          input.args[1] === "recover"
            ? output({ v: 1, type: "pair-recover", pairs: [] })
            : reply("pair-host-event"),
        ),
      );
      yield* actions.hostEvent("notes-ux");
      expect(args()).toEqual([
        [
          "pair",
          "host-event",
          "notes-ux",
          "--kind=server-restarted",
          ...operator("pair host-event notes-ux"),
        ],
        ["pair", "recover", "notes-ux", "--json"],
      ]);
    }),
  );

  it.effect("does not recover when dp refuses the host event", () =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(always(refusal("wrong_state")));
      const error = yield* Effect.flip(actions.hostEvent("notes-ux"));
      expect(error.dpReason).toBe("wrong_state");
      expect(args()).toHaveLength(1);
    }),
  );

  const packing = (size: number, written: string[]): Reply =>
    Effect.fnUntraced(function* (input) {
      const fs = yield* FileSystem.FileSystem;
      const out = flag(input, "--out");
      written.push(out);
      yield* fs.writeFile(out, new Uint8Array(size).fill(7)).pipe(Effect.orDie);
      return reply("initiative-pack", { slug: "notes-ux", pack_id: "abc", path: out, bytes: size });
    });

  it.effect.each([3, MIB_8])("packs an archive of %i bytes and removes its file", (size) =>
    Effect.gen(function* () {
      const written: string[] = [];
      const { actions, args, fs } = yield* setup(packing(size, written));
      const result = yield* actions.packInitiative({ slug: "notes-ux", dir: "/abs/checkout" });
      expect(result).toMatchObject({ slug: "notes-ux", packId: "abc", bytes: size });
      expect(result.archiveBase64).toBe(Base64.encode(new Uint8Array(size).fill(7)));
      expect(args()).toEqual([
        ["initiative", "pack", "notes-ux", "--dir=/abs/checkout", `--out=${written[0]}`, "--json"],
      ]);
      expect(yield* fs.exists(written[0]!)).toBe(false);
    }),
  );

  it.effect("refuses to return an archive over 8 MiB", () =>
    Effect.gen(function* () {
      const written: string[] = [];
      const { actions, fs } = yield* setup(packing(MIB_8 + 1, written));
      const error = yield* Effect.flip(
        actions.packInitiative({ slug: "notes-ux", dir: "/abs/checkout" }),
      );
      expect(error.reason).toBe("archive-too-large");
      expect(yield* fs.exists(written[0]!)).toBe(false);
    }),
  );

  it.effect("keeps dp's reason when it will not pack a started initiative", () =>
    Effect.gen(function* () {
      const { actions } = yield* setup(always(refusal("initiative_started")));
      const error = yield* Effect.flip(
        actions.packInitiative({ slug: "notes-ux", dir: "/abs/checkout" }),
      );
      expect(error).toMatchObject({ reason: "refused", dpReason: "initiative_started" });
    }),
  );

  it.effect.each([3, MIB_8])("unpacks %i bytes from a file it then removes", (size) =>
    Effect.gen(function* () {
      const seen: { file: string; bytes: number }[] = [];
      const { actions, args, fs } = yield* setup(
        Effect.fnUntraced(function* (input) {
          const files = yield* FileSystem.FileSystem;
          const file = input.args[2]!;
          const content = yield* files.readFile(file).pipe(Effect.orDie);
          seen.push({ file, bytes: content.length });
          return reply("initiative-unpack", { slug: "notes-ux", pack_id: "abc" });
        }),
      );
      const archiveBase64 = Base64.encode(new Uint8Array(size).fill(7));
      expect(yield* actions.unpackInitiative({ archiveBase64, dir: "/abs/moved" })).toEqual({
        slug: "notes-ux",
        packId: "abc",
      });
      expect(seen).toEqual([{ file: seen[0]!.file, bytes: size }]);
      expect(args()).toEqual([
        ["initiative", "unpack", seen[0]!.file, "--dir=/abs/moved", "--json"],
      ]);
      expect(yield* fs.exists(seen[0]!.file)).toBe(false);
    }),
  );

  it.effect("removes the unpack file when dp refuses", () =>
    Effect.gen(function* () {
      const { actions, calls, fs } = yield* setup(always(refusal("initiative_exists")));
      const error = yield* Effect.flip(
        actions.unpackInitiative({ archiveBase64: "AAAA", dir: "/abs/moved" }),
      );
      expect(error.dpReason).toBe("initiative_exists");
      expect(yield* fs.exists(calls[0]!.args[2]!)).toBe(false);
    }),
  );

  it.effect.each([
    ["over 8 MiB", Base64.encode(new Uint8Array(MIB_8 + 1)), "archive-too-large"],
    ["not base64", "!!!!", "failed"],
  ] as const)("refuses an archive %s before running dp", ([, archiveBase64, reason]) =>
    Effect.gen(function* () {
      const { actions, calls } = yield* setup(always(reply("initiative-unpack")));
      const error = yield* Effect.flip(
        actions.unpackInitiative({ archiveBase64, dir: "/abs/moved" }),
      );
      expect(error.reason).toBe(reason);
      expect(calls).toEqual([]);
    }),
  );

  it.effect("releases a packed initiative", () =>
    Effect.gen(function* () {
      const { actions, args } = yield* setup(
        always(reply("initiative-release", { slug: "notes-ux", moved_to: "/moved/notes-ux" })),
      );
      expect(
        yield* actions.releaseInitiative({
          slug: "notes-ux",
          packId: "abc",
          dir: "/abs/checkout",
        }),
      ).toEqual({ slug: "notes-ux", movedTo: "/moved/notes-ux" });
      expect(args()).toEqual([
        ["initiative", "release", "notes-ux", "--pack-id=abc", "--dir=/abs/checkout", "--json"],
      ]);
    }),
  );

  it.effect("never passes the agent markers to dp", () =>
    Effect.gen(function* () {
      // Every call fails, so each action stops after its first; the state read succeeds.
      const { actions, calls } = yield* setup((input) =>
        Effect.succeed(input.args[1] === "state" ? stateReply() : refusal("wrong_state")),
      );
      const slug = { slug: "notes-ux" };
      const dir = "/abs/checkout";
      yield* Effect.forEach(
        [
          actions.authorize(slug),
          actions.decline(slug),
          actions.start(startInput),
          actions.setSupervision({ ...slug, paused: false }),
          actions.checkIn(slug),
          actions.stop({ ...slug, abandon: false, reason: "r" }),
          actions.settle(slug),
          actions.raiseCeiling({ ...slug, usd: 1 }),
          actions.answerDecision({ ...slug, decisionId: "d-1", optionKey: "yes" }, actor),
          actions.packInitiative({ ...slug, dir }),
          actions.unpackInitiative({ archiveBase64: "AAAA", dir }),
          actions.releaseInitiative({ ...slug, packId: "abc", dir }),
          actions.hostEvent("notes-ux"),
          actions.writeReceipt("notes-ux", receipt),
        ],
        Effect.flip,
      );
      // The decision answer adds a second call after its state read.
      expect(calls).toHaveLength(15);
      for (const call of calls) {
        expect(call.inheritEnv).toBe(false);
        expect(Object.keys(call.env!).sort()).toEqual(["DISPATCH_INITIATIVES_ROOT", "PATH"]);
      }
    }),
  );
});
