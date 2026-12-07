import {
  type DispatchPairActionResult,
  type DispatchPairAnswerDecisionInput,
  type DispatchPairDeclineInput,
  DispatchPairError,
  type DispatchPairErrorReason,
  type DispatchPairPackInput,
  type DispatchPairPackResult,
  type DispatchPairRaiseCeilingInput,
  type DispatchPairReleaseInput,
  type DispatchPairReleaseResult,
  type DispatchPairSetSupervisionInput,
  type DispatchPairSlugInput,
  type DispatchPairStartInput,
  type DispatchPairStopInput,
  type DispatchPairUnpackInput,
  type DispatchPairUnpackResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { locateDp } from "../pluginCards/runs/dpCommand.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  dispatchPairErrorFromExit,
  DpPairPackResult,
  DpPairReceipt,
  DpPairReceiptResult,
  DpPairReleaseResult,
  DpPairStateDocument,
  DpPairUnpackResult,
  operatorArgs,
  runDpPair,
} from "./dpPairCli.ts";

/** An archive travels base64 inside a single RPC payload. */
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;

const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(DpPairReceipt));

type Action = Effect.Effect<DispatchPairActionResult, DispatchPairError>;

export class DispatchPairActions extends Context.Service<
  DispatchPairActions,
  {
    readonly authorize: (input: DispatchPairSlugInput) => Action;
    readonly decline: (input: DispatchPairDeclineInput) => Action;
    readonly start: (input: DispatchPairStartInput) => Action;
    readonly setSupervision: (input: DispatchPairSetSupervisionInput) => Action;
    readonly checkIn: (input: DispatchPairSlugInput) => Action;
    readonly stop: (input: DispatchPairStopInput) => Action;
    readonly settle: (input: DispatchPairSlugInput) => Action;
    readonly raiseCeiling: (input: DispatchPairRaiseCeilingInput) => Action;
    /** `actor` must come from the authenticated session, never from the request payload. */
    readonly answerDecision: (
      input: DispatchPairAnswerDecisionInput,
      actor: { readonly subject: string; readonly label: string },
    ) => Action;
    readonly packInitiative: (
      input: DispatchPairPackInput,
    ) => Effect.Effect<DispatchPairPackResult, DispatchPairError>;
    readonly unpackInitiative: (
      input: DispatchPairUnpackInput,
    ) => Effect.Effect<DispatchPairUnpackResult, DispatchPairError>;
    readonly releaseInitiative: (
      input: DispatchPairReleaseInput,
    ) => Effect.Effect<DispatchPairReleaseResult, DispatchPairError>;
    /** Tells dp this server restarted, then has it reconcile the pair. */
    readonly hostEvent: (slug: string) => Effect.Effect<void, DispatchPairError>;
    readonly writeReceipt: (
      slug: string,
      receipt: DpPairReceipt,
    ) => Effect.Effect<{ readonly duplicate: boolean }, DispatchPairError>;
  }
>()("t3/dispatchPair/DispatchPairActions") {}

const done: DispatchPairActionResult = { ok: true, coalesced: false };

const failure = (reason: DispatchPairErrorReason, message: string) =>
  new DispatchPairError({ reason, dpCode: "", dpReason: "", message });

const tooLarge = failure("archive-too-large", "The initiative archive is larger than 8 MiB.");

const fileFailure = (cause: { readonly message: string }) => failure("failed", cause.message);

const call = <A>(input: Parameters<typeof runDpPair<A>>[0]) =>
  runDpPair(input).pipe(
    Effect.flatMap((result) =>
      result._tag === "ok" ? Effect.succeed(result.value) : Effect.fail(result.error),
    ),
  );

const pairCall = <A>(input: {
  readonly verb: string;
  readonly slug: string;
  readonly flags?: ReadonlyArray<string>;
  readonly confirm?: string;
  readonly type?: string;
  readonly schema: Schema.Decoder<A>;
  readonly stdin?: string;
}) =>
  call({
    args: [
      "pair",
      input.verb,
      input.slug,
      ...(input.flags ?? []),
      ...operatorArgs(input.confirm ?? `pair ${input.verb} ${input.slug}`),
      "--json",
    ],
    type: input.type ?? `pair-${input.verb}`,
    schema: input.schema,
    ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
  });

const operate = (input: {
  readonly verb: string;
  readonly slug: string;
  readonly flags?: ReadonlyArray<string>;
  readonly confirm?: string;
}) => pairCall({ ...input, schema: Schema.Struct({}) }).pipe(Effect.as(done));

const optionalFlag = (name: string, value: string | undefined) =>
  value === undefined || value === "" ? [] : [`${name}=${value}`];

// `dp decision answer` prints the decision record without the `{v,type}` envelope
// `runDpPair` requires, so a recorded answer would read there as a failure.
const runDecisionAnswer = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  const dp = yield* locateDp;
  if (dp === null) return yield* failure("dp-missing", "Could not find dp.");
  const runner = yield* ProcessRunner.ProcessRunner;
  const path = yield* Path.Path;
  const env = { ...(yield* HostProcess.Environment) };
  // dp refuses an operator whose environment looks like an agent's.
  delete env.CLAUDECODE;
  delete env.FP_AGENT_ID;
  const output = yield* runner
    .run({
      command: path.resolve(dp),
      args,
      cwd: yield* HostProcess.HomeDirectory,
      timeout: Duration.seconds(30),
      env,
      inheritEnv: false,
    })
    .pipe(
      Effect.mapError((cause) =>
        failure(cause._tag === "ProcessSpawnError" ? "dp-missing" : "failed", cause.message),
      ),
    );
  if (output.code !== 0) {
    return yield* dispatchPairErrorFromExit(output.code, output.stdout, output.stderr);
  }
});

/** Runs `use` on a path in a new temp directory and removes only that file afterwards. */
const withTempArchive = Effect.fnUntraced(function* <A, E, R>(
  use: (file: string) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs
    .makeTempDirectory({ prefix: "dispatch-pair-" })
    .pipe(Effect.mapError(fileFailure));
  const file = path.join(directory, "initiative.tar.gz");
  return yield* use(file).pipe(
    Effect.ensuring(
      fs
        .remove(file, { force: true })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not remove an initiative archive", { file, cause }),
          ),
        ),
    ),
  );
});

const make = Effect.gen(function* () {
  const services = (yield* Effect.context<
    ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
  >()).pipe(
    Context.pick(
      ProcessRunner.ProcessRunner,
      FileSystem.FileSystem,
      Path.Path,
      HostProcess.Environment,
      HostProcess.HomeDirectory,
      HostProcess.Platform,
    ),
  );
  const environment = yield* ServerEnvironment.ServerEnvironment;

  const provide = <A, E>(
    effect: Effect.Effect<A, E, ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path>,
  ) => Effect.provideContext(effect, services);

  return DispatchPairActions.of({
    authorize: Effect.fn("DispatchPairActions.authorize")(function* ({ slug }) {
      const id = yield* environment.getEnvironmentId;
      return yield* operate({ verb: "authorize", slug, flags: [`--environment=${id}`] });
    }, provide),
    decline: Effect.fn("DispatchPairActions.decline")(function* ({ slug, reason }) {
      return yield* operate({ verb: "decline", slug, flags: optionalFlag("--reason", reason) });
    }, provide),
    start: Effect.fn("DispatchPairActions.start")(function* (input) {
      return yield* operate({
        verb: "start",
        slug: input.slug,
        flags: [
          "--host=rucode",
          `--parent-thread=${input.parentThreadId}`,
          `--dir=${input.dir}`,
          `--ceiling-usd=${input.ceilingUsd}`,
          `--driver-model=${input.driverModel}`,
          `--supervisor-model=${input.supervisorModel}`,
          `--permission-mode=${input.permissionMode}`,
          ...optionalFlag("--status", input.statusPath),
          ...optionalFlag("--done", input.donePath),
          ...optionalFlag("--handoff", input.handoffPath),
        ],
      });
    }, provide),
    setSupervision: Effect.fn("DispatchPairActions.setSupervision")(function* ({ slug, paused }) {
      return yield* operate({ verb: paused ? "supervision-pause" : "supervision-resume", slug });
    }, provide),
    checkIn: Effect.fn("DispatchPairActions.checkIn")(function* ({ slug }) {
      const reply = yield* pairCall({
        verb: "wake",
        slug,
        schema: Schema.Struct({ coalesced: Schema.optionalKey(Schema.Boolean) }),
      });
      return { ...done, coalesced: reply.coalesced ?? false };
    }, provide),
    stop: Effect.fn("DispatchPairActions.stop")(function* ({ slug, abandon, reason }) {
      return yield* operate({
        verb: "close",
        slug,
        flags: [...(abandon ? ["--abandon"] : []), `--reason=${reason}`],
        confirm: abandon ? `pair close --abandon ${slug}` : `pair close ${slug}`,
      });
    }, provide),
    settle: Effect.fn("DispatchPairActions.settle")(function* ({ slug }) {
      return yield* operate({ verb: "settle", slug });
    }, provide),
    raiseCeiling: Effect.fn("DispatchPairActions.raiseCeiling")(function* ({ slug, usd }) {
      return yield* operate({ verb: "ceiling", slug, flags: [`--usd=${usd}`] });
    }, provide),
    answerDecision: Effect.fn("DispatchPairActions.answerDecision")(function* (
      { slug, decisionId, optionKey },
      actor,
    ) {
      const state = yield* call({
        args: ["pair", "state", slug, "--json"],
        type: "pair-state",
        schema: DpPairStateDocument,
      });
      const pair = state.pairs.find((entry) => entry.initiative === slug);
      const open = pair?.decisions.some(
        (decision) =>
          decision.id === decisionId && decision.options.some((option) => option.key === optionKey),
      );
      if (pair === undefined || !open) {
        return yield* failure("decision-not-open", "That decision is no longer open.");
      }
      yield* runDecisionAnswer([
        "decision",
        "answer",
        decisionId,
        optionKey,
        `--dir=${pair.dir}`,
        ...operatorArgs(`decision answer ${decisionId} ${optionKey}`),
        "--json",
      ]);
      yield* Effect.logInfo("Answered a dispatch pair decision", {
        decisionId,
        optionKey,
        subject: actor.subject,
        client: actor.label,
      });
      return done;
    }, provide),
    packInitiative: Effect.fn("DispatchPairActions.packInitiative")(function* ({ slug, dir }) {
      return yield* withTempArchive(
        Effect.fnUntraced(function* (file) {
          const packed = yield* call({
            args: ["initiative", "pack", slug, `--dir=${dir}`, `--out=${file}`, "--json"],
            type: "initiative-pack",
            schema: DpPairPackResult,
          });
          const fs = yield* FileSystem.FileSystem;
          const { size } = yield* fs.stat(file).pipe(Effect.mapError(fileFailure));
          if (Number(size) > MAX_ARCHIVE_BYTES) return yield* tooLarge;
          const archive = yield* fs.readFile(file).pipe(Effect.mapError(fileFailure));
          return {
            slug: packed.slug,
            packId: packed.pack_id,
            archiveBase64: Base64.encode(archive),
            bytes: packed.bytes,
          };
        }),
      );
    }, provide),
    unpackInitiative: Effect.fn("DispatchPairActions.unpackInitiative")(function* ({
      archiveBase64,
      dir,
    }) {
      const archive = Base64.decode(archiveBase64);
      if (Result.isFailure(archive)) {
        return yield* failure("failed", "The initiative archive is not valid base64.");
      }
      if (archive.success.length > MAX_ARCHIVE_BYTES) return yield* tooLarge;
      return yield* withTempArchive(
        Effect.fnUntraced(function* (file) {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFile(file, archive.success).pipe(Effect.mapError(fileFailure));
          const unpacked = yield* call({
            args: ["initiative", "unpack", file, `--dir=${dir}`, "--json"],
            type: "initiative-unpack",
            schema: DpPairUnpackResult,
          });
          return { slug: unpacked.slug, packId: unpacked.pack_id };
        }),
      );
    }, provide),
    releaseInitiative: Effect.fn("DispatchPairActions.releaseInitiative")(function* ({
      slug,
      packId,
      dir,
    }) {
      const released = yield* call({
        args: ["initiative", "release", slug, `--pack-id=${packId}`, `--dir=${dir}`, "--json"],
        type: "initiative-release",
        schema: DpPairReleaseResult,
      });
      return { slug: released.slug, movedTo: released.moved_to };
    }, provide),
    hostEvent: Effect.fn("DispatchPairActions.hostEvent")(function* (slug) {
      yield* operate({ verb: "host-event", slug, flags: ["--kind=server-restarted"] });
      yield* call({
        args: ["pair", "recover", slug, "--json"],
        type: "pair-recover",
        schema: Schema.Struct({}),
      });
    }, provide),
    writeReceipt: Effect.fn("DispatchPairActions.writeReceipt")(function* (slug, receipt) {
      const stdin = yield* encodeReceipt(receipt).pipe(Effect.mapError(fileFailure));
      const { duplicate } = yield* pairCall({
        verb: "receipt",
        slug,
        flags: ["--file=-"],
        schema: DpPairReceiptResult,
        stdin,
      });
      return { duplicate };
    }, provide),
  });
});

export const layer = Layer.effect(DispatchPairActions, make);
