// oxlint-disable effecttsgo/node-builtin-import -- homedir, userInfo and a synchronous digest have no Effect service.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  FactoryActionError,
  type FactoryAnswerNeedInput,
  type FactoryForemanSendInput,
  type FactorySaveSpecInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  crewRow,
  MAX_STATUS_BYTES,
  type Run,
  runIn,
} from "../../../../factory/workflows/lib/factory-status.ts";
import {
  KeyValues,
  layerKeyValues,
  store,
  type StoreValueError,
} from "../workflows/stepServices.ts";

/** The programs of this Mac that the actions may start. */
export class FactoryPrograms extends Context.Service<
  FactoryPrograms,
  {
    /** Never through a shell. What a failed program printed is dropped. */
    readonly run: (
      program: "orca" | "probe",
      args: ReadonlyArray<string>,
    ) => Effect.Effect<Awaited<ReturnType<Run>>>;
  }
>()("t3/factory/FactoryActions/FactoryPrograms") {}

const layerPrograms = Layer.sync(FactoryPrograms, () => {
  const home = NodeOS.homedir();
  const { username } = NodeOS.userInfo();
  return FactoryPrograms.of({
    run: Effect.fn("FactoryPrograms.run")((program, args) =>
      Effect.promise((signal) => runIn(home, username, signal)(program, args)),
    ),
  });
});

/** The only writes the Factory page makes. */
export class FactoryActions extends Context.Service<
  FactoryActions,
  {
    readonly foremanSend: (
      input: FactoryForemanSendInput,
    ) => Effect.Effect<void, FactoryActionError>;
    readonly checkNow: () => Effect.Effect<void, FactoryActionError>;
    readonly answerNeed: (input: FactoryAnswerNeedInput) => Effect.Effect<void, FactoryActionError>;
    readonly saveSpec: (input: FactorySaveSpecInput) => Effect.Effect<void, FactoryActionError>;
  }
>()("t3/factory/FactoryActions") {}

const CHECK_EVERY_MS = 60_000;
const MAX_ANSWERS = 200;

const { optionalKey, NullOr } = Schema;
const Targets = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ key: Schema.String })),
  agents: Schema.Array(
    Schema.Struct({ key: Schema.String, kind: Schema.String, project: NullOr(Schema.String) }),
  ),
  foremen: optionalKey(
    Schema.Array(Schema.Struct({ project: Schema.String, agentKey: NullOr(Schema.String) })),
  ),
  needsYou: optionalKey(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        kind: Schema.String,
        choices: Schema.Array(Schema.String),
      }),
    ),
  ),
});
const targetsEntry = store.entry("factory.status", Targets);
const StatusDocument = Schema.StructWithRest(
  Schema.Struct({ sources: Schema.Record(Schema.String, Schema.Json) }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const statusEntry = store.entry("factory.status", StatusDocument);
const encodeStatus = Schema.encodeEffect(Schema.fromJsonString(StatusDocument));
const probedAtEntry = store.entry("factory.probe.at", Schema.Number);
const Answers = Schema.Record(
  Schema.String,
  Schema.Struct({ answer: Schema.String, answeredAt: Schema.Number }),
);
const answersEntry = store.entry("factory.answers", Answers);
const specsEntry = store.entry(
  "factory.specs",
  Schema.Record(Schema.String, Schema.Struct({ text: Schema.String, savedAt: Schema.Number })),
);

const decodeAgentList = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ result: Schema.Struct({ agents: Schema.Array(Schema.Unknown) }) }),
  ),
);
// Other hosts can appear in the list, and a chat there is another Mac's.
const isLocalChat = Schema.is(
  Schema.Struct({
    kind: Schema.Literal("chat"),
    hostId: Schema.Literal("local"),
    orcaSessionId: Schema.String.check(Schema.isUUID()),
  }),
);
const decodeProbe = Schema.decodeEffect(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.Record(Schema.String, Schema.Unknown))),
);

/** The key `factory-status` gives an agent row in place of its Orca session id. */
const keyOf = (id: string) => NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 12);

const failed = () => new FactoryActionError({ reason: "failed" });
const notCurrent = () => new FactoryActionError({ reason: "not-current" });
const isFactoryActionError = Schema.is(FactoryActionError);

const make = Effect.gen(function* () {
  const keyValues = yield* KeyValues;
  const programs = yield* FactoryPrograms;
  const probing = yield* Semaphore.make(1);
  let lastCheckAt = -CHECK_EVERY_MS;

  /** Every other failure, defects too, reaches the page as one fixed sentence. */
  const guarded = <A>(
    effect: Effect.Effect<A, FactoryActionError | StoreValueError | Schema.SchemaError, KeyValues>,
  ) =>
    effect.pipe(
      Effect.provideService(KeyValues, keyValues),
      Effect.mapError((error) => (isFactoryActionError(error) ? error : failed())),
      Effect.catchCauseIf(Cause.hasDies, () =>
        Effect.logWarning("A factory action stopped on a defect.").pipe(
          Effect.andThen(Effect.fail(failed())),
        ),
      ),
    );

  const run = Effect.fn("FactoryActions.run")(function* (
    program: "orca" | "probe",
    args: ReadonlyArray<string>,
  ) {
    const output = yield* programs.run(program, args);
    if (output.ok) return output.stdout;
    yield* Effect.logWarning("A factory program failed.", {
      program,
      errorCategory: output.errorCategory,
    });
    return yield* failed();
  });

  const targets = targetsEntry.get.pipe(
    Effect.flatMap(
      Option.match({ onNone: () => Effect.fail(notCurrent()), onSome: Effect.succeed }),
    ),
  );

  const foremanSend = Effect.fn("FactoryActions.foremanSend")(function* (
    input: FactoryForemanSendInput,
  ) {
    const { projects, agents, foremen = [] } = yield* targets;
    if (!projects.some(({ key }) => key === input.project)) return yield* notCurrent();
    const agentKey =
      input.agentKey ?? foremen.find(({ project }) => project === input.project)?.agentKey;
    const listed = agents.some(
      ({ key, kind, project }) =>
        key === agentKey &&
        kind === "chat" &&
        // The document itself names the Foreman; a chat the caller names must be the project's.
        (input.agentKey === undefined || project === input.project),
    );
    if (!listed) return yield* notCurrent();
    const { result } = yield* decodeAgentList(yield* run("orca", ["agent", "list", "--json"]));
    const chat = result.agents
      .filter(isLocalChat)
      .find(({ orcaSessionId }) => keyOf(orcaSessionId) === agentKey);
    if (chat === undefined) return yield* notCurrent();
    yield* run("orca", [
      "agent",
      "send",
      `orca_session_id:${chat.orcaSessionId}`,
      // As `--flag=value`, text that starts with `--` cannot be read as a flag.
      `--text=${input.text}`,
      ...(input.steer === true ? ["--now"] : []),
      "--json",
    ]);
  }, guarded);

  const probe = Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    if (startedAt - lastCheckAt < CHECK_EVERY_MS) {
      return yield* new FactoryActionError({ reason: "too-soon" });
    }
    // Checked first: each run sends a paid prompt to every crew.
    if (Option.isNone(yield* statusEntry.get)) return yield* notCurrent();
    lastCheckAt = startedAt;
    const rows = yield* decodeProbe(yield* run("probe", []));
    const checkedAt = yield* Clock.currentTimeMillis;
    yield* store.transaction(
      Effect.gen(function* () {
        const status = yield* statusEntry.get;
        if (Option.isNone(status)) return yield* notCurrent();
        const next = {
          ...status.value,
          sources: {
            ...status.value.sources,
            crews: { ok: true, at: checkedAt, errorCategory: null },
          },
          crews: rows.map((row) => crewRow(row, checkedAt)),
        };
        // The page reads nothing above the limit. `factory-status` cuts other rows to make room, so
        // forgetting the last probe hands this one to its next run.
        if (Buffer.byteLength(yield* encodeStatus(next), "utf8") > MAX_STATUS_BYTES) {
          return yield* probedAtEntry.delete;
        }
        yield* statusEntry.set(next);
        yield* probedAtEntry.set(checkedAt);
      }),
    );
  });
  const checkNow = Effect.fn("FactoryActions.checkNow")(function* () {
    const ran = yield* probing.withPermitsIfAvailable(1)(probe);
    if (Option.isNone(ran)) return yield* new FactoryActionError({ reason: "too-soon" });
  }, guarded);

  const answerNeed = Effect.fn("FactoryActions.answerNeed")(function* (
    input: FactoryAnswerNeedInput,
  ) {
    const { needsYou = [] } = yield* targets;
    const need = needsYou.find(({ key }) => key === input.id);
    if (need === undefined || (need.kind !== "blind-pick" && need.kind !== "decision")) {
      return yield* notCurrent();
    }
    if (!need.choices.includes(input.answer)) return yield* notCurrent();
    const answeredAt = yield* Clock.currentTimeMillis;
    yield* answersEntry.update((current) => {
      const kept = Object.entries(Option.getOrElse(current, (): typeof Answers.Type => ({})))
        .filter(([id]) => id !== input.id)
        .toSorted(([, a], [, b]) => b.answeredAt - a.answeredAt)
        .slice(0, MAX_ANSWERS - 1);
      return Object.fromEntries([[input.id, { answer: input.answer, answeredAt }], ...kept]);
    });
  }, guarded);

  const saveSpec = Effect.fn("FactoryActions.saveSpec")(function* (input: FactorySaveSpecInput) {
    const { projects } = yield* targets;
    if (!projects.some(({ key }) => key === input.project)) return yield* notCurrent();
    const savedAt = yield* Clock.currentTimeMillis;
    yield* specsEntry.update((current) => ({
      ...Option.getOrElse(current, () => ({})),
      [input.project]: { text: input.text, savedAt },
    }));
  }, guarded);

  return FactoryActions.of({ foremanSend, checkNow, answerNeed, saveSpec });
});

/** Without the programs, so a test never starts a real one. */
export const layerWithPrograms = Layer.effect(FactoryActions, make).pipe(
  Layer.provide(layerKeyValues),
);

export const layer = layerWithPrograms.pipe(Layer.provide(layerPrograms));
