// The steps that involve someone else: an agent that returns data, and a person who answers.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Activity from "effect/workflow/Activity";
import * as DurableDeferred from "effect/workflow/DurableDeferred";

import { checkOptions } from "./options.ts";
import { stepReferences } from "./runReferences.ts";
import {
  claim,
  type InRun,
  journaled,
  stop,
  jsonSchemaOf,
  type StepFailed,
  text,
  waitAs,
  wakeOf,
} from "./workflow.ts";
import type { IssueAddress } from "./WorkflowForge.ts";
import {
  type AgentLaunch,
  agentMessageId,
  type AgentModel,
  AgentResult,
  AgentTurn,
  type WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import { TurnSpend, type UltracodeBudget } from "./UltracodeBudget.ts";

/** A thread an agent step ran in, to hand to a later step that should continue it. */
export interface AgentThread {
  readonly threadId: string;
  /** The linked environment it is in. Absent for this one. */
  readonly environment?: string | undefined;
}

const CORRECTIONS = 2;
// Reads of a linked turn's result that may fail in a row before the step gives the turn up. Each
// is one round of the link's own retries, as many as it took to give up before reads were repeated.
const LOST_READS = 4;

export interface AgentOptions<A, I> extends AgentLaunch {
  readonly brief: string;
  /** The new thread's title. `<workflow>: <step>` by default. */
  readonly title?: string;
  readonly returns?: Schema.Codec<A, I>;
  readonly model?: AgentModel;
  readonly project?: string;
  readonly environment?: string;
  readonly thread?: AgentThread;
  /**
   * The issue this job is about. Its thread shows the issue, and the issue's page lists the
   * thread. Only for a thread on this server, not one in a linked `environment`.
   */
  readonly issue?: IssueAddress;
  /** How long the agent has. Past it the thread is stopped and the step has failed. */
  readonly timeout?: Duration.Input;
  /**
   * Let the agent end a turn without its `returns` and answer from a later one, as an agent does
   * that waits to be woken: by a pull request it watches, by work it left running. Only when
   * its thread has done nothing for this long is it asked for the result. Without it, a turn
   * that ends without the result is asked at once.
   */
  readonly quiet?: Duration.Input;
}

type Attempt<A> =
  | { readonly outcome: "done"; readonly value: A; readonly thread: AgentThread }
  | { readonly outcome: "failed"; readonly reason: string; readonly thread?: AgentThread };

const AGENT_OPTIONS = [
  "brief",
  "returns",
  "model",
  "project",
  "environment",
  "thread",
  "issue",
  "timeout",
  "quiet",
  "title",
  "workspace",
  "reviewWorktreeOf",
  "runtimeMode",
  "interactionMode",
];

// What only shapes a new thread: a continued one keeps its project, machine, model and modes.
const NEW_THREAD_OPTIONS = [
  "project",
  "environment",
  "model",
  "title",
  "workspace",
  "reviewWorktreeOf",
  "runtimeMode",
  "interactionMode",
] as const;

/** What the engine needs to see one turn of an agent step through to its end. */
export const TurnWatch = Schema.Struct({
  agent: Schema.Struct({
    step: Schema.String,
    turn: AgentTurn,
    startedAt: Schema.optional(Schema.Number),
    timeoutMs: Schema.optional(Schema.Number),
    quietMs: Schema.optional(Schema.Number),
    owesOutput: Schema.Boolean,
    onFailure: Schema.Literals(["pause", "return"]),
  }),
});
export type TurnWatch = typeof TurnWatch.Type;

/** How a watched turn ended: its result, or why it could not be read, which pauses the run. */
export const TurnEnd = Schema.Union([
  Schema.Struct({ result: AgentResult }),
  Schema.Struct({ lost: Schema.String }),
]);
export type TurnEnd = typeof TurnEnd.Type;

/** The turn's result, or its thread stopped when the step's time is up. */
export const settleTurn = Effect.fn("workflow.agent.settle")(function* ({
  agent: watch,
}: TurnWatch): Effect.fn.Return<TurnEnd, never, WorkflowAgents> {
  const agents = yield* WorkflowAgents;
  const { turn, startedAt } = watch;
  const threadOf = { threadId: turn.threadId, environment: turn.environment };
  // A linked machine out of reach says nothing about its turn, so a step that returns its
  // failure keeps watching the same turn. Reads that fail in a row are counted, and one that saw
  // the turn at work first starts the count again. Past the count the step has failed with its
  // turn left alone: stopping it then would stop a healthy turn the moment the link is back.
  const outOfReach = (error: WorkflowAgentError) =>
    turn.environment !== undefined && error.final !== true;
  let lostReads = 0;
  const resultOf = (quiet: number | undefined) =>
    agents.result(turn, { quiet: quiet === undefined ? undefined : Duration.millis(quiet) }).pipe(
      watch.onFailure === "pause"
        ? Function.identity
        : Function.flow(
            Effect.retry({
              while: (error) => {
                if (!outOfReach(error)) return false;
                lostReads = error.reached === true ? 1 : lostReads + 1;
                return lostReads < LOST_READS;
              },
            }),
            Effect.catch((error) =>
              Effect.succeed<AgentResult>(
                outOfReach(error)
                  ? {
                      ending: "unreadable",
                      detail: `${text(error)}; its turn may still be running`,
                      reply: "",
                    }
                  : { ending: "failed", detail: text(error), reply: "" },
              ),
            ),
          ),
    );
  const settled = Effect.gen(function* () {
    if (watch.timeoutMs === undefined || startedAt === undefined) {
      return yield* resultOf(watch.quietMs);
    }
    const limit = Duration.millis(watch.timeoutMs);
    const left = startedAt + watch.timeoutMs - (yield* Clock.currentTimeMillis);
    if (left > 0) {
      const result = yield* resultOf(watch.quietMs).pipe(
        Effect.timeoutOption(Duration.millis(left)),
      );
      if (Option.isSome(result)) return result.value;
    }
    // A stop that still fails pauses the run, so resuming tries the stop again. A step that
    // returns its failure says the turn may still be running.
    const stopping = agents
      .interrupt(
        { ...threadOf, turnId: turn.turnId },
        { reason: "Its workflow step ran out of time" },
      )
      .pipe(Effect.retry({ times: 2 }));
    const stop: "stopped" | "ended" | "failed" = yield* watch.onFailure === "pause"
      ? stopping
      : stopping.pipe(Effect.orElseSucceed(() => "failed" as const));
    const late = `it was not done after ${Duration.format(limit)}`;
    if (stop === "ended") {
      // The turn ended before it could be stopped, maybe long ago, as a run that resumes late
      // finds it. What it left is the answer when it is one, read in bounded time: the read can
      // follow a restart continuation that is still running.
      const read = yield* resultOf(undefined).pipe(Effect.timeoutOption("5 seconds"));
      if (Option.isSome(read)) {
        const ended = read.value;
        if (ended.ending !== "completed" || !watch.owesOutput || ended.output !== undefined) {
          return ended;
        }
        // Stopping the later turn it may answer from could stop someone else's.
        return {
          ending: "stopped" as const,
          detail: `${late}: its turn ended without its result, and the agent may still be at work on its thread`,
          reply: "",
        };
      }
    }
    return {
      ending: "stopped" as const,
      detail: `${late}${stop === "stopped" ? "" : ", and its turn could not be stopped"}`,
      reply: "",
    };
  });
  return yield* settled.pipe(
    Effect.map((result): TurnEnd =>
      result.ending === "unreadable" && watch.onFailure === "pause"
        ? { lost: result.detail }
        : { result },
    ),
    Effect.catch((error) => Effect.succeed<TurnEnd>({ lost: text(error) })),
  );
});

// An agent turn's wait takes no signal from outside: only the engine's watch ends it.
const NOTHING_FITS = WorkflowStore.jsonText({ not: {} });
// A result journaled when the wait for a turn still ran inside its activity, which kept the
// engine from stopping, and every workflow call with it, until the turn ended.
const Opened = Schema.Union([AgentResult, Schema.Struct({ ending: Schema.Literal("watching") })]);
const decodeTurnEnd = Schema.decodeUnknownEffect(Schema.toCodecJson(TurnEnd));
const encodeWatch = Schema.encodeEffect(Schema.toCodecJson(TurnWatch));

const attempt = Effect.fn("workflow.agent")(function* <A, I>(
  name: string,
  options: AgentOptions<A, I>,
  /** What a failure does: pause the run at this step, or come back as the step's answer. */
  onFailure: "pause" | "return",
  budget?: UltracodeBudget,
): Effect.fn.Return<Attempt<A>, StepFailed, InRun> {
  checkOptions(`agent("${name}")`, options, AGENT_OPTIONS);
  if (options.thread !== undefined) {
    const shaping = NEW_THREAD_OPTIONS.filter((key) => options[key] !== undefined);
    if (shaping.length > 0) {
      return yield* Effect.die(
        new Error(
          `agent("${name}") continues \`thread\`, which keeps how it started. Drop ${shaping.map((key) => `\`${key}\``).join(", ")}.`,
        ),
      );
    }
  }
  const run = yield* claim(name);
  const agents = yield* WorkflowAgents;
  const outputSchema =
    options.returns === undefined ? undefined : jsonSchemaOf(options.returns, true);
  // Only a turn asked for a result can owe one from a later turn.
  const quiet =
    options.quiet === undefined || outputSchema === undefined
      ? undefined
      : Duration.fromInputUnsafe(options.quiet);
  const outputCodec =
    options.returns === undefined ? undefined : Schema.toCodecJson(options.returns);
  const decodeOutput = outputCodec === undefined ? undefined : Schema.decodeEffect(outputCodec);
  const timeoutMs =
    options.timeout === undefined
      ? undefined
      : Duration.toMillis(Duration.fromInputUnsafe(options.timeout));
  const threadOf = (turn: AgentTurn): AgentThread => ({
    threadId: turn.threadId,
    ...(turn.environment === undefined ? {} : { environment: turn.environment }),
  });
  const launch: AgentLaunch | undefined =
    options.workspace === undefined &&
    options.reviewWorktreeOf === undefined &&
    options.runtimeMode === undefined &&
    options.interactionMode === undefined
      ? undefined
      : {
          workspace: options.workspace,
          reviewWorktreeOf: options.reviewWorktreeOf,
          runtimeMode: options.runtimeMode,
          interactionMode: options.interactionMode,
        };
  // What the agent's thread touches, its issue and the pull requests it links, is this step's.
  const touches = stepReferences(run.store, run.runId, name);
  const keyOf = (key: string) => `${run.runId}/${name}/${key}`;
  const start = (key: string, prompt: string, thread: AgentThread | undefined) =>
    agents
      .start({
        key: keyOf(key),
        origin: { runId: run.runId, workflow: run.workflow, step: name },
        title: options.title ?? `${run.workflow}: ${name}`,
        // Only the step's own `thread` is refused them; a correction on the thread it made is not.
        launch: thread === undefined || thread === options.thread ? launch : undefined,
        prompt,
        outputSchema,
        model: options.model,
        project: options.project,
        environment: thread === undefined ? options.environment : thread.environment,
        thread: thread?.threadId,
        issue: options.issue,
      })
      .pipe(
        Effect.provideContext(touches),
        Effect.tap((turn) =>
          run.store.stepThread(
            run.runId,
            name,
            turn.threadId,
            turn.environment ?? null,
            turn.turnId,
          ),
        ),
        Effect.zipWith(Clock.currentTimeMillis, (turn, startedAt): AgentTurn => ({
          ...turn,
          startedAt,
        })),
        // No machine, no project, no link: for a step that takes failure as an answer, that is one.
        onFailure === "pause"
          ? Function.identity
          : Effect.catch((error) =>
              Effect.succeed<AgentTurn>({ threadId: "", turnId: "", failed: text(error) }),
            ),
      );
  /**
   * The turn's result. The engine watches the turn outside the run and wakes the run once it
   * ends, so an engine that stops while an agent works is not held up by it.
   */
  const ended = Effect.fn("workflow.agent.ended")(function* (
    turn: AgentTurn,
    startedAt: number | undefined,
    round: number,
    correction: number,
  ) {
    const watch = WorkflowStore.jsonText(
      yield* encodeWatch({
        agent: {
          step: name,
          turn,
          startedAt,
          timeoutMs,
          quietMs: quiet === undefined ? undefined : Duration.toMillis(quiet),
          owesOutput: outputSchema !== undefined,
          onFailure,
        },
      }).pipe(Effect.orDie),
    );
    const first = `agent/${name}/${round}/result/${correction}`;
    for (let lost = 0; ; lost++) {
      const at = lost === 0 ? first : `${first}/again/${lost}`;
      const wake = wakeOf(at);
      const token = yield* DurableDeferred.token(wake);
      const opened = yield* journaled(
        run,
        name,
        at,
        Opened,
        Effect.gen(function* () {
          yield* run.store.runStatus(run.runId, "waiting", `agent ${name}`);
          yield* run.store.waitOpened({
            runId: run.runId,
            name: at,
            workflow: run.workflow,
            key: undefined,
            token,
            schemaJson: NOTHING_FITS,
            requestJson: null,
            watchJson: watch,
            deadline: null,
          });
          yield* run.watchTurn(at);
          return { ending: "watching" as const };
        }),
      );
      if (opened.ending !== "watching") return opened;
      const woke = yield* DurableDeferred.await(wake);
      const end = yield* Effect.orDie(decodeTurnEnd(woke.value));
      yield* Activity.make({ name: `${at}/close`, execute: run.store.waitClosed(run.runId, at) });
      if ("result" in end) return end.result;
      // Fails the first time it is reached, which pauses the run here. Resuming the run reaches
      // it again, and the turn is watched once more.
      yield* journaled(
        run,
        name,
        `${at}/lost`,
        Schema.Void,
        Effect.flatMap(run.store.mark(run.runId, `${at}/lost`), (arrivals) =>
          arrivals > 1 ? Effect.void : Effect.fail(end.lost),
        ),
      );
    }
  });
  const done = (round: number, produced: Schema.Json, said?: string) =>
    journaled(
      run,
      name,
      `agent/${name}/${round}/done`,
      Schema.Void,
      Effect.all(
        [
          run.store.stepEnded(run.runId, name, "completed", null),
          run.store.stepResult(run.runId, name, produced, said),
          run.store.runResumed(run.runId),
        ],
        { discard: true },
      ),
    );

  for (let round = 0; ; round++) {
    let turn = yield* journaled(
      run,
      name,
      `agent/${name}/${round}/start`,
      AgentTurn,
      Effect.andThen(
        run.store.stepStarted(run.runId, name, "agent", agentMessageId(keyOf(`${round}`))),
        start(`${round}`, options.brief, options.thread),
      ),
    );
    // Counted from the step's first turn, so corrections do not buy more time.
    const startedAt = turn.startedAt;
    let problem = turn.failed === undefined ? "" : `the agent could not be started: ${turn.failed}`;
    let stopped = false;
    let died = false;
    let limited = false;
    for (let correction = 0; turn.failed === undefined; correction++) {
      const result = yield* ended(turn, startedAt, round, correction);
      if (budget !== undefined) {
        const spend = yield* journaled(
          run,
          name,
          `agent/${name}/${round}/spend/${correction}`,
          TurnSpend,
          agents.measureTurn?.(turn, budget.price) ?? Effect.succeed(null),
        );
        const exhausted = budget.charge(spend);
        if (exhausted) {
          died = result.ending === "failed";
          limited = true;
          problem = exhausted;
          break;
        }
      }
      if (result.ending !== "completed") {
        stopped = result.ending === "stopped";
        died = result.ending === "failed";
        limited = result.usageLimited === true;
        problem = `the agent's turn was ${stopped ? "stopped" : "cut short"}: ${result.detail}`;
        break;
      }
      if (decodeOutput === undefined) {
        yield* done(round, result.reply);
        return { outcome: "done", value: result.reply as A, thread: threadOf(turn) };
      }
      // What the submitted result got wrong; undefined when nothing was submitted.
      let misfit: string | undefined;
      if (result.output !== undefined) {
        const decoded = yield* Effect.result(decodeOutput(result.output));
        if (Result.isSuccess(decoded)) {
          yield* done(round, result.output, result.reply);
          return { outcome: "done", value: decoded.success, thread: threadOf(turn) };
        }
        misfit = text(decoded.failure);
      }
      problem =
        misfit === undefined
          ? "the agent did not return a result: its turn ended with none accepted"
          : `the agent's result did not fit: ${misfit}`;
      if (correction >= CORRECTIONS) break;
      // Back to the same thread: it has the context and only owes the result.
      const corrected = yield* journaled(
        run,
        name,
        `agent/${name}/${round}/correct/${correction}`,
        AgentTurn,
        Effect.andThen(
          run.store.stepMessage(
            run.runId,
            name,
            agentMessageId(keyOf(`${round}/correct/${correction}`)),
          ),
          start(
            `${round}/correct/${correction}`,
            misfit === undefined
              ? "Your turn ended without an accepted result. Do not redo the work: call `t3_submit_output` now with the result of what you did."
              : `The result you submitted does not fit: ${misfit}\nDo not redo the work: call \`t3_submit_output\` again with a corrected result.`,
            threadOf(turn),
          ),
        ),
      );
      if (corrected.failed !== undefined) {
        problem = `${problem}, and it could not be asked again: ${corrected.failed}`;
        break;
      }
      turn = corrected;
    }
    // The turn may only be out of sight, not dead: it is stopped before another does its work again.
    // A stop that does not get through pauses the run unrecorded, or gives up a step that returns.
    let lingers = false;
    if (died && turn.failed === undefined) {
      const lost = turn;
      lingers = !(yield* journaled(
        run,
        name,
        `agent/${name}/${round}/stop`,
        Schema.Boolean,
        agents
          .interrupt(
            { ...threadOf(lost), turnId: lost.turnId },
            { reason: "Its workflow step gave up on this turn" },
          )
          .pipe(
            Effect.retry({ times: 2 }),
            Effect.as(true),
            onFailure === "pause" ? Function.identity : Effect.catch(() => Effect.succeed(false)),
          ),
      ));
      if (lingers) problem = `${problem}; its turn could not be stopped`;
    }
    // A turn that died is not the job's fault the first time: once more, on a thread of its own,
    // or on the same thread for a step that continues one, since only that thread has its project.
    // Anything else is not tried again behind a person's back: one they stopped, one that never
    // started, one a usage limit ended, or one that did its work and would not give its result.
    if (round % 2 === 0 && died && !lingers && !limited) continue;
    if (onFailure === "return") {
      yield* journaled(
        run,
        name,
        `agent/${name}/${round}/failed`,
        Schema.Void,
        Effect.andThen(
          run.store.stepEnded(run.runId, name, "failed", problem),
          run.store.runResumed(run.runId),
        ),
      );
      return {
        outcome: "failed",
        reason: problem,
        ...(turn.failed === undefined ? { thread: threadOf(turn) } : {}),
      };
    }
    // Fails the first time it is reached, which pauses the run here. Resuming the run reaches it
    // again, and the next round starts.
    yield* journaled(
      run,
      name,
      `agent/${name}/${round}/pause`,
      Schema.Void,
      Effect.flatMap(run.store.mark(run.runId, `${name}/pause/${round}`), (arrivals) =>
        arrivals > 1 ? Effect.void : Effect.fail(problem),
      ),
      // Resuming starts the agent's job again from the top, which is a person's call.
      true,
    );
    // Odd rounds are retries. Skip the unused one so a manual resume gets its own retry.
    if (limited && round % 2 === 0) round++;
  }
});

export const budgetedAgent =
  (budget: UltracodeBudget) =>
  <A = string, I = string>(name: string, options: AgentOptions<A, I>) =>
    Effect.gen(function* () {
      const result = yield* Effect.orDie(attempt(name, options, "return", budget));
      if (result.outcome === "failed") return yield* stop(result.reason);
      return { value: result.value, thread: result.thread };
    });

const orPause = <A = string, I = string>(
  name: string,
  options: AgentOptions<A, I>,
): Effect.Effect<{ readonly value: A; readonly thread: AgentThread }, never, InRun> =>
  Effect.flatMap(Effect.orDie(attempt(name, options, "pause")), (result) =>
    result.outcome === "done"
      ? Effect.succeed({ value: result.value, thread: result.thread })
      : // `pause` never returns a failure: the step fails first, which pauses the run.
        Effect.die(new Error(`Agent step ${name} failed without pausing: ${result.reason}`)),
  );

/**
 * An agent doing one job in a thread a person can open. It returns data checked against `returns`,
 * or its last message without one. It starts a thread in `project`, in the linked `environment`
 * when one is named, or continues `thread` where that is. Past `timeout` it is stopped. A turn
 * that dies is tried once more, then the run pauses at this step.
 */
export const agent = Object.assign(orPause, {
  /**
   * For a workflow that decides for itself what a failed agent means: another model, another
   * machine, or stop. An agent that could not be started, died twice, stayed out of reach, ran
   * out of time or never gave its result comes back as `failed` with the reason, and the run
   * goes on.
   */
  try: <A = string, I = string>(
    name: string,
    options: AgentOptions<A, I>,
  ): Effect.Effect<Attempt<A>, never, InRun> => Effect.orDie(attempt(name, options, "return")),
});

/** A choice that says what picking it does, or that takes an answer only with a reason. */
// Types, not interfaces, so a question's request and its answer are still JSON.
export type AskChoice<Value extends string = string> = {
  readonly value: Value;
  readonly description?: string;
  readonly requireReason?: boolean;
};

/** Something to look at before answering, shown on the question. */
export type AskLink = {
  readonly label: string;
  readonly url: string;
};

type ChoiceValue<C> = C extends string ? C : C extends AskChoice<infer Value> ? Value : never;

/** What a person answered, and who and when as the server saw it. */
export type AskAnswer<Choice extends string> = {
  readonly choice: Choice;
  readonly reason?: string;
  /** The name of the client, tool or agent thread that sent the answer. */
  readonly answeredBy?: string;
  /** The client session that sent it, for an answer given in the app. */
  readonly answeredBySession?: string;
  readonly answeredAt?: string;
};

const ASK_OPTIONS = ["title", "choices", "kind", "data", "links", "timeout"];
const ASK_CHOICE_OPTIONS = ["value", "description", "requireReason"];
const ASK_LINK_OPTIONS = ["label", "url"];

const answeredFields = {
  answeredBy: Schema.optional(Schema.String),
  answeredBySession: Schema.optional(Schema.String),
  answeredAt: Schema.optional(Schema.String),
};
const givenReason = Schema.String.check(Schema.isPattern(/\S/));

const readChoice = (name: string, choice: unknown): AskChoice => {
  if (typeof choice === "string") return { value: choice };
  if (typeof choice !== "object" || choice === null) {
    throw new Error(
      `ask("${name}")'s choices are text or \`{ value, description?, requireReason? }\`.`,
    );
  }
  checkOptions(`ask("${name}")'s choice`, choice, ASK_CHOICE_OPTIONS);
  const { value, description, requireReason } = choice as Record<string, unknown>;
  if (
    typeof value !== "string" ||
    (description !== undefined && typeof description !== "string") ||
    (requireReason !== undefined && typeof requireReason !== "boolean")
  ) {
    throw new Error(
      `ask("${name}")'s choice takes \`value\` and \`description\` as text and \`requireReason\` as true or false.`,
    );
  }
  return {
    value,
    ...(description === undefined || description.trim() === "" ? {} : { description }),
    ...(requireReason === true ? { requireReason } : {}),
  };
};

const readLink = (name: string, link: unknown): AskLink => {
  if (typeof link === "object" && link !== null) {
    checkOptions(`ask("${name}")'s link`, link, ASK_LINK_OPTIONS);
    const { label, url } = link as Record<string, unknown>;
    if (typeof label === "string" && label.trim() !== "" && typeof url === "string") {
      const protocol = URL.parse(url)?.protocol;
      if (protocol === "https:" || protocol === "http:") return { label, url };
    }
  }
  throw new Error(`ask("${name}")'s links are \`{ label, url }\`, each with an http or https url.`);
};

/**
 * A question a person answers with one of `choices`; `None` when the timeout passes first. `data`
 * is the same facts as the title, for whatever lays the question out. `kind` is one of the
 * workflow's `asks`, which lists filter by; any other kind is asked the same and listed as Other.
 */
export const ask = <const Choices extends ReadonlyArray<string | AskChoice>>(
  name: string,
  options: {
    readonly title: string;
    readonly choices: Choices;
    readonly kind?: string;
    readonly data?: Schema.Json;
    readonly links?: ReadonlyArray<AskLink>;
    readonly timeout?: Parameters<typeof waitAs>[2]["timeout"];
  },
): Effect.Effect<Option.Option<AskAnswer<ChoiceValue<Choices[number]>>>, never, InRun> =>
  Effect.suspend(() => {
    checkOptions(`ask("${name}")`, options, ASK_OPTIONS);
    const kind = options.kind;
    if (kind !== undefined && typeof kind !== "string") {
      throw new Error(
        `ask("${name}")'s kind is the name of one of the workflow's \`asks\`, as text.`,
      );
    }
    if (options.links !== undefined && !Array.isArray(options.links)) {
      throw new Error(`ask("${name}")'s links are a list of \`{ label, url }\`.`);
    }
    const choices = options.choices.map((choice) => readChoice(name, choice));
    const links = (options.links ?? []).map((link) => readLink(name, link));
    const values = choices.map((choice) => choice.value);
    const needReason = choices.filter((choice) => choice.requireReason).map((c) => c.value);
    const free = values.filter((value) => !needReason.includes(value));
    const answer = (picks: ReadonlyArray<string>, reason: Schema.Top) =>
      Schema.Struct({ choice: Schema.Literals(picks), reason, ...answeredFields });
    const optionalReason = answer(free, Schema.optional(Schema.String));
    const requiredReason = answer(needReason, givenReason);
    const returns =
      needReason.length === 0
        ? optionalReason
        : free.length === 0
          ? requiredReason
          : Schema.Union([optionalReason, requiredReason]);
    const described = choices.filter(
      (choice) => choice.description !== undefined || choice.requireReason,
    );
    return Effect.orDie(
      waitAs("ask", name, {
        returns: returns as unknown as Schema.Codec<AskAnswer<ChoiceValue<Choices[number]>>>,
        timeout: options.timeout,
        request: {
          title: options.title,
          // Plain values, so a client that knows no `choiceDetails` still offers every choice.
          choices: values,
          ...(described.length === 0 ? {} : { choiceDetails: described }),
          ...(links.length === 0 ? {} : { links }),
          ...(kind === undefined ? {} : { kind }),
          ...(options.data === undefined ? {} : { data: options.data }),
        },
      }),
    );
  });

/**
 * Why `value` does not answer a question asked with `request`, in words that name the choice, or
 * undefined when nothing in it is missing. The wait's schema refuses it as well, in less plain words.
 */
export const answerProblem = (request: unknown, value: unknown): string | undefined => {
  const field = (from: unknown, key: string): unknown =>
    typeof from === "object" && from !== null ? (from as Record<string, unknown>)[key] : undefined;
  const choice = field(value, "choice");
  const reason = field(value, "reason");
  const details = field(request, "choiceDetails");
  if (typeof choice !== "string" || !Array.isArray(details)) return undefined;
  const needed = details.some(
    (detail) => field(detail, "value") === choice && field(detail, "requireReason") === true,
  );
  return needed && (typeof reason !== "string" || reason.trim() === "")
    ? `"${choice}" needs a reason. Send one with the answer.`
    : undefined;
};
