import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ProjectId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import { checkTriggers, daily, every, Tick, webhook, WebhookRequest } from "./triggers.ts";
import { issues, pullRequests } from "./forgeApi.ts";
import { cancel, runs, signalAll, start, withdraw } from "./stepServices.ts";
import {
  type InRun,
  invoke,
  skip,
  sleep,
  step,
  stop,
  subject,
  tags,
  text,
  title,
  wait,
  within,
  workflow,
  type WorkflowDefinition,
} from "./workflow.ts";
import { type AgentResult, WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import * as ServerSettings from "../serverSettings.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/153_WorkflowStepMessage.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import {
  Issue,
  PullRequest,
  pullRequestReferenceOf,
  type SubjectInput,
  unavailable,
  WorkflowForge,
  WorkflowForgeError,
} from "./WorkflowForge.ts";
import { issueReference, noteReference } from "./runReferences.ts";
import { agent, ask, settleTurn } from "./workflowAgent.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import type { WorkflowRun, WorkflowRunStatus } from "./WorkflowStore.ts";

const once = { retry: { times: 0 } } as const;

/** Holds the `work` step of an `owned` run in `busy` mode until the test lets it go. */
interface Latch {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly cleaned: Deferred.Deferred<void>;
  /** Holds the `bad` step of a `sibling` run until the test lets it go. */
  readonly bad: Deferred.Deferred<void>;
}

/** A workflow whose `flaky` step fails until `failures` reaches zero, counting every execution. */
const definitions = (
  counts: Ref.Ref<Record<string, number>>,
  failures: Ref.Ref<number>,
  latch: Latch,
) => {
  const count = (name: string) =>
    Ref.updateAndGet(counts, (all) => ({ ...all, [name]: (all[name] ?? 0) + 1 })).pipe(
      Effect.map((all) => all[name]!),
    );
  return [
    workflow(
      "owned",
      {
        version: 1,
        payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold", "busy"]) }),
        // Counted by how the run ended, and failing for as long as `failures` says.
        onEnd: (payload, end) =>
          Effect.gen(function* () {
            // The engine's setting for reading integers must not reach a cleanup either.
            if (yield* SqlClient.SafeIntegers) return yield* Effect.fail("SafeIntegers leaked");
            if (payload.mode === "busy") {
              // Says whether the step it cleans up after had finished.
              const all = yield* Ref.get(counts);
              yield* count(`end:busy:${all["work"] === 1 ? "after" : "before"} work`);
              return yield* Deferred.succeed(latch.cleaned, undefined);
            }
            const left = yield* Ref.getAndUpdate(failures, (rest) => Math.max(0, rest - 1));
            if (left > 0) return yield* Effect.fail("the machine would not go");
            yield* count(`end:${payload.mode}:${end.outcome}:${end.reason ?? ""}`);
          }),
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.mode === "busy") {
            yield* step(
              "work",
              { returns: Schema.Number },
              Effect.andThen(
                Effect.andThen(
                  Deferred.succeed(latch.entered, undefined),
                  Deferred.await(latch.release),
                ),
                count("work"),
              ),
            );
          }
          yield* step("take", { returns: Schema.Number, ...once }, count("take"));
          if (payload.mode === "stop") return yield* stop("no need");
          if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
        }),
    ),
    workflow(
      "flaky",
      {
        version: 1,
        payload: Schema.Struct({ id: Schema.String, settle: Schema.optional(Schema.Boolean) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.settle === true) {
            const tried = yield* step.try(
              "settled",
              { returns: Schema.Number },
              Effect.flatMap(
                Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                (left) => (left > 0 ? Effect.fail("the dependency is down") : count("settled")),
              ),
            );
            return tried.outcome === "done" ? `settled ${tried.value}` : `gave up: ${tried.reason}`;
          }
          yield* step("before", { returns: Schema.Number, ...once }, count("before"));
          const attempt = yield* step(
            "flaky",
            { returns: Schema.Number, ...once },
            Effect.flatMap(
              Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
              (left) => (left > 0 ? Effect.fail("the dependency is down") : count("flaky")),
            ),
          );
          return `done on attempt ${attempt}`;
        }),
    ),
    /** Fails `bad` beside an open wait, as long as `failures` says. */
    workflow("sibling", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
      Effect.map(
        Effect.all(
          [
            step(
              "bad",
              { returns: Schema.Number, ...once },
              Effect.andThen(
                Effect.andThen(Deferred.await(latch.bad), count("bad tries")),
                Effect.flatMap(
                  Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                  (left) => (left > 0 ? Effect.fail("the dependency is down") : count("bad")),
                ),
              ),
            ),
            wait("sib", { returns: Schema.String }),
          ],
          { concurrency: 2 },
        ),
        ([bad, sib]) => `${bad} ${Option.getOrElse(sib, () => "none")}`,
      ),
    ),
    /** Fails `bad` beside an open question, as long as `failures` says. */
    workflow("doubting", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
      Effect.map(
        Effect.all(
          [
            step(
              "bad",
              { returns: Schema.Number, ...once },
              Effect.andThen(
                Deferred.await(latch.bad),
                Effect.flatMap(
                  Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                  (left) => (left > 0 ? Effect.fail("the dependency is down") : Effect.succeed(1)),
                ),
              ),
            ),
            ask("sure", { title: "Sure?", choices: ["Yes", "No"] }),
          ],
          { concurrency: 2 },
        ),
        ([bad, sure]) => `${bad} ${Option.isSome(sure) ? sure.value.choice : "none"}`,
      ),
    ),
    workflow(
      "review",
      {
        version: 1,
        payload: Schema.Struct({ change: Schema.String, timeout: Schema.optional(Schema.String) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          yield* title(`review of ${payload.change}`);
          yield* sleep("settle", "1 millis");
          const [a, b] = yield* Effect.all(
            [
              step("check/a", { returns: Schema.Number, ...once }, count("check/a")),
              step("check/b", { returns: Schema.Number, ...once }, count("check/b")),
            ],
            { concurrency: 2 },
          );
          const verdict = yield* wait("verdict", {
            returns: Schema.Struct({ merge: Schema.Boolean }),
            channel: payload.change,
            ...(payload.timeout === undefined ? {} : { timeout: "0 millis" }),
          });
          if (Option.isNone(verdict)) return yield* stop("nobody answered");
          yield* step("after", { returns: Schema.Number, ...once }, count("after"));
          return `${a + b} checks, merge: ${verdict.value.merge}`;
        }),
    ),
    /** Reads a number from text, which its JSON Schema cannot say: any string fits that. */
    workflow("reading", { version: 1, payload: Schema.Struct({}), returns: Schema.Number }, () =>
      Effect.map(
        wait("count", { returns: Schema.FiniteFromString }),
        Option.getOrElse(() => -1),
      ),
    ),
    workflow(
      "broken",
      {
        version: 1,
        payload: Schema.Struct({
          how: Schema.Literals(["dies", "unstorable", "undefined", "nested"]),
        }),
      },
      (payload): Effect.Effect<unknown, never, InRun> => {
        if (payload.how === "dies") {
          return step(
            "dies",
            { returns: Schema.Void, ...once },
            Effect.die(new Error("null dereference")),
          );
        }
        if (payload.how === "undefined") {
          // No `returns`: read as JSON reads it, without the undefined fields.
          return Effect.map(
            step.try("void", { returns: Schema.Void, ...once }, Effect.void),
            (r) => ({ r, id: undefined, list: [undefined] }),
          );
        }
        if (payload.how === "nested") {
          return step(
            "nested",
            { returns: Schema.Json, ...once },
            Effect.succeed({ deep: [{ id: undefined }] } as unknown as Schema.Json),
          );
        }
        return Effect.asVoid(
          step("unstorable", { returns: Schema.Int, ...once }, Effect.succeed(1.5)),
        );
      },
    ),
    workflow("twice", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.gen(function* () {
        yield* step("same", { returns: Schema.Void, ...once }, Effect.void);
        yield* step("same", { returns: Schema.Void, ...once }, Effect.void);
      }),
    ),
    workflow("reserved", { version: 1, payload: Schema.Struct({}) }, () =>
      step("onEnd", { returns: Schema.Void, ...once }, Effect.void),
    ),
    ...[1, 2].map((version) =>
      workflow("versioned", { version, payload: Schema.Struct({}), returns: Schema.Number }, () =>
        Effect.succeed(version),
      ),
    ),
  ];
};

const kid = workflow(
  "kid",
  {
    version: 1,
    payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
    returns: Schema.String,
  },
  (payload) =>
    Effect.gen(function* () {
      if (payload.mode === "stop") return yield* stop("nothing to do");
      if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
      return "grown";
    }),
);
const family = [
  kid,
  /** Runs a kid as part of itself and reports how the kid ended. */
  workflow(
    "parent",
    {
      version: 1,
      payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
      returns: Schema.String,
    },
    (payload) =>
      Effect.map(invoke("kid", kid, payload), (ended) =>
        ended.outcome === "completed" ? ended.value : `${ended.outcome}: ${ended.reason}`,
      ),
  ),
  /** Invokes under a name a step of its own already has, or by a name and not the definition. */
  workflow(
    "clash",
    { version: 1, payload: Schema.Struct({ byName: Schema.optional(Schema.Boolean) }) },
    (payload) =>
      payload.byName === true
        ? // Files are not type-checked, so this is what one that passes a name does.
          invoke("child", "kid" as unknown as typeof kid, { mode: "finish" })
        : Effect.andThen(
            step("kid", { returns: Schema.Void, ...once }, Effect.void),
            invoke("kid", kid, { mode: "finish" }),
          ),
  ),
  /** Starts two kids and does not wait for them. */
  workflow(
    "spawner",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Array(Schema.String) },
    () =>
      step(
        "spawn",
        { returns: Schema.Array(Schema.String), ...once },
        Effect.forEach(["one", "two"], (key) =>
          Effect.map(start(kid, { mode: "finish" }, { key: `spawned/${key}` }), (run) => run.runId),
        ),
      ),
  ),
  /** Two agents at once, the second with a minute to finish. */
  workflow("pair", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
    Effect.map(
      Effect.all(
        [
          agent("left", { brief: "Left.", project: "p1" }),
          agent("right", { brief: "Right.", project: "p1", timeout: "1 minute" }),
        ],
        { concurrency: 2 },
      ),
      ([left, right]) => `${left.value} ${right.value}`,
    ),
  ),
];

const fix = workflow(
  "fix",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      environment: Schema.optional(Schema.String),
      // Lands with a model of its own, which a continued thread cannot take.
      reshape: Schema.optional(Schema.Boolean),
      /** The address of the issue the fix is for. */
      issue: Schema.optional(Schema.String),
    }),
    returns: Schema.String,
  },
  (payload) =>
    Effect.gen(function* () {
      const written = yield* agent("write", {
        brief: "Write the fix.",
        project: payload.project,
        ...(payload.environment === undefined ? {} : { environment: payload.environment }),
        ...(payload.issue === undefined
          ? {}
          : { issue: { project: payload.project, url: payload.issue } }),
        returns: Schema.Struct({
          branch: Schema.String,
          commits: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
        }),
      });
      const answer = yield* ask("merge", {
        title: `Merge ${written.value.branch}?`,
        choices: ["Merge", "Leave"],
        data: { branch: written.value.branch },
      });
      if (Option.isNone(answer) || answer.value.choice !== "Merge") return yield* stop("left");
      const landed = yield* agent("land", {
        brief: "Land it.",
        thread: written.thread,
        ...(payload.reshape === true ? { model: { instanceId: "codex", model: "gpt" } } : {}),
      });
      return `${written.value.branch}: ${landed.value}`;
    }),
);

/** Waits at a gate with others, until whoever keeps it lets everyone through. */
const gate = workflow(
  "gate",
  { version: 1, payload: Schema.Struct({ gate: Schema.String }), returns: Schema.String },
  (payload) =>
    Effect.map(
      wait("through", { returns: Schema.String, channel: payload.gate }),
      Option.getOrElse(() => "never"),
    ),
);
const control = [
  gate,
  /** Looks at the runs at the gates, lets one gate's through, or sends one run away. */
  workflow(
    "keeper",
    {
      version: 1,
      payload: Schema.Struct({
        act: Schema.Literals(["look", "page", "open", "dismiss", "leave"]),
      }),
      returns: Schema.Json,
    },
    (payload, run) =>
      step(
        "act",
        { returns: Schema.Json, ...once },
        Effect.gen(function* () {
          if (payload.act === "page") {
            const keys: Array<string> = [];
            let before: string | undefined;
            let pages = 0;
            while (true) {
              const page = yield* runs({ workflow: gate, keyPrefix: "visit/", limit: 2, before });
              pages++;
              keys.push(...page.map((visit) => visit.key));
              if (page.length < 2) break;
              before = page.at(-1)!.id;
            }
            return { pages, keys: keys.toSorted() };
          }
          const waiting = yield* runs({ workflow: gate, keyPrefix: "visit/" });
          if (payload.act === "open") return yield* signalAll({ channel: "north" }, "go on");
          if (payload.act === "leave") return yield* Effect.as(cancel(run.id, "done here"), null);
          if (payload.act === "dismiss") {
            const last = waiting.find((visit) => visit.key === "visit/3");
            return yield* Effect.as(cancel(last?.id ?? "", "the gate is closed"), null);
          }
          return waiting.map((visit) => `${visit.key} ${visit.status}`).toSorted();
        }),
      ),
  ),
  /** Gives the job to a second agent when the first one fails, and says how it went. */
  workflow(
    "fallback",
    {
      version: 1,
      payload: Schema.Struct({
        project: Schema.String,
        timeout: Schema.optional(Schema.Literal("1 minute")),
        /** Says which thread the first agent's failure came back with. */
        thread: Schema.optional(Schema.Boolean),
      }),
      returns: Schema.String,
    },
    (payload) =>
      Effect.gen(function* () {
        const output = Schema.Struct({ head: Schema.String });
        const first = yield* agent.try("first", {
          brief: "Fix it.",
          project: payload.project,
          returns: output,
          ...(payload.timeout === undefined ? {} : { timeout: payload.timeout }),
        });
        if (first.outcome === "done") return first.value.head;
        const second = yield* agent.try("second", {
          brief: "Fix it.",
          project: "p1",
          returns: output,
        });
        if (second.outcome === "failed") return yield* stop(second.reason);
        const where = payload.thread === true ? ` in ${first.thread?.threadId ?? "no thread"}` : "";
        return `${second.value.head} after: ${first.reason}${where}`;
      }),
  ),
];

const lockFailures = { left: 0 };
const fanFailures = { left: 0 };
/** Starts the name of the step a run queues at for a place in a pool. */
const PLACE = "@pool:";
/** The runs that got into a pool, in the order they did. */
const entered: Array<string> = [];
const holdUntilDone = (id: string) =>
  Effect.andThen(
    step(
      "entered",
      { returns: Schema.Number, ...once },
      Effect.sync(() => entered.push(id)),
    ),
    Effect.asVoid(wait("done", { returns: Schema.Null })),
  );
/** Opened by the test to let a run's cleanup finish. */
const cleanupGate = { open: Effect.void as Effect.Effect<void> };
const pooled = [
  workflow("pooled", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("p", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Fails inside its lock while `lockFailures` lasts. */
  workflow("locked", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within(
      "q",
      { limit: 1 },
      Effect.andThen(
        step(
          "try",
          { returns: Schema.Number, ...once },
          Effect.suspend(() =>
            lockFailures.left-- > 0 ? Effect.fail("not yet") : Effect.succeed(1),
          ),
        ),
        holdUntilDone(payload.id),
      ),
    ),
  ),
  workflow(
    "solo",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 1 },
    (payload) => holdUntilDone(payload.id),
  ),
  workflow(
    "soloEnd",
    {
      version: 1,
      payload: Schema.Struct({ id: Schema.String }),
      concurrency: 1,
      onEnd: (payload) =>
        Effect.andThen(
          Effect.suspend(() => cleanupGate.open),
          Effect.sync(() => entered.push(`end:${payload.id}`)),
        ),
    },
    (payload) => holdUntilDone(payload.id),
  ),
  /** No pools, and step names that only look like a pool's. */
  workflow("poolNamed", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, () =>
    Effect.andThen(
      step("pool:prepare", { returns: Schema.Void, ...once }, Effect.void),
      Effect.asVoid(wait("pool:release", { returns: Schema.Null })),
    ),
  ),
  /** Two workflows that share a pool and ask for different limits. */
  workflow("narrow", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("m", { limit: 1 }, holdUntilDone(payload.id)),
  ),
  workflow("wide", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("m", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Holds two places in `q` side by side, and fails in one of them while `fanFailures` lasts. */
  workflow("fan", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    Effect.asVoid(
      Effect.forEach(
        ["x", "y"],
        (side) =>
          within(
            "q",
            { limit: 2 },
            Effect.gen(function* () {
              yield* step(
                `entered ${side}`,
                { returns: Schema.Number, ...once },
                Effect.sync(() => entered.push(`${payload.id}/${side}`)),
              );
              yield* wait(`go ${side}`, { returns: Schema.Null });
              yield* step(
                `try ${side}`,
                { returns: Schema.Number, ...once },
                Effect.suspend(() =>
                  fanFailures.left-- > 0 ? Effect.fail("not yet") : Effect.succeed(1),
                ),
              );
              yield* wait(`done ${side}`, { returns: Schema.Null });
            }),
          ),
        { concurrency: "unbounded" },
      ),
    ),
  ),
  /** Names of its own that look like the ones a pool's queue step had before. */
  workflow(
    "soloNamed",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 1 },
    (payload) =>
      within(
        "w",
        { limit: 1 },
        Effect.andThen(
          step("pool:soloNamed", { returns: Schema.Void, ...once }, Effect.void),
          Effect.andThen(
            step("pool:w", { returns: Schema.Void, ...once }, Effect.void),
            holdUntilDone(payload.id),
          ),
        ),
      ),
  ),
  /** A step named as only a pool's own queue step may be. */
  workflow("placeNamed", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, () =>
    step(`${PLACE}mine`, { returns: Schema.Void, ...once }, Effect.void),
  ),
  /** Asks for a place in a pool from inside that pool. */
  workflow("nested", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("n", { limit: 2 }, within("n", { limit: 2 }, holdUntilDone(payload.id))),
  ),
  workflow(
    "soloNested",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 2 },
    (payload) => within("soloNested", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Fails inside its lock, carries on outside it, and holds there. */
  workflow("caught", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    Effect.andThen(
      Effect.ignore(within("c", { limit: 1 }, Effect.fail("unavailable"))),
      holdUntilDone(payload.id),
    ),
  ),
];

type Started = Parameters<WorkflowAgents["Service"]["start"]>[0];

/** Agents the test plays: it sees each turn start and decides how that turn ends. */
const fakeAgents = () => {
  const turns = new Map<
    string,
    { started: Deferred.Deferred<Started>; ended: Deferred.Deferred<AgentResult> }
  >();
  const interrupted: Array<{
    readonly threadId: string;
    readonly environment?: string | undefined;
    readonly turnId?: string | undefined;
  }> = [];
  let threads = 0;
  let refusals = 0;
  const unreadable = new Set<string>();
  const unanswered = new Set<string>();
  const unstartable = new Set<string>();
  const turn = (key: string) => {
    const known = turns.get(key);
    if (known !== undefined) return known;
    const made = {
      started: Deferred.makeUnsafe<Started>(),
      ended: Deferred.makeUnsafe<AgentResult>(),
    };
    turns.set(key, made);
    return made;
  };
  return {
    service: WorkflowAgents.of({
      start: (input) =>
        Effect.gen(function* () {
          // The engine's own setting for reading integers must not reach what a step calls.
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a step" });
          }
          if (input.project === "nowhere" || unstartable.delete(input.key)) {
            return yield* new WorkflowAgentError({ reason: "No project is registered there." });
          }
          yield* Deferred.succeed(turn(input.key).started, input);
          // As the threads do: the issue a thread is linked to is what its step touched.
          if (input.issue !== undefined && "url" in input.issue) {
            yield* noteReference({
              kind: "issue",
              key: input.issue.url,
              address: { url: input.issue.url },
              title: "",
            });
          }
          return {
            threadId: input.thread ?? `thread-${++threads}`,
            turnId: input.key,
            ...(input.environment === undefined ? {} : { environment: input.environment }),
          };
        }),
      result: (started) => {
        const once = (keys: Set<string>) =>
          [...keys].some((key) => started.turnId.endsWith(`/${key}`) && keys.delete(key));
        if (once(unreadable)) {
          return Effect.fail(new WorkflowAgentError({ reason: "the result could not be read" }));
        }
        return once(unanswered) ? Effect.never : Deferred.await(turn(started.turnId).ended);
      },
      // Counted per try, so a retry of the same stop uses up a refusal too.
      interrupt: (thread) =>
        Effect.gen(function* () {
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a stop" });
          }
          if (refusals-- > 0) return yield* new WorkflowAgentError({ reason: "the link is down" });
          interrupted.push(thread);
          const ended =
            thread.turnId !== undefined && turns.has(thread.turnId)
              ? yield* Deferred.isDone(turns.get(thread.turnId)!.ended)
              : false;
          return ended ? ("ended" as const) : ("stopped" as const);
        }),
    }),
    interrupted,
    /** The next read of a turn with this key fails. */
    unreadableResult: (key: string) => {
      unreadable.add(key);
    },
    /** The next read of a turn with this key never answers, as one that is waited past. */
    unansweredResult: (key: string) => {
      unanswered.add(key);
    },
    /** The turn of `runId` with this key cannot be started. */
    unstartable: (runId: string, key: string) => {
      unstartable.add(`${runId}/${key}`);
    },
    /** Turns down the next `count` stops. */
    refuseStops: (count: number) => {
      refusals = count;
    },
    /** The turn of `runId` with this key, once it has been started. */
    started: (runId: string, key: string) => Deferred.await(turn(`${runId}/${key}`).started),
    end: (runId: string, key: string, result: Partial<AgentResult>) =>
      Deferred.succeed(turn(`${runId}/${key}`).ended, {
        ending: "completed" as const,
        detail: "",
        reply: "",
        ...result,
      }),
  };
};

/** While set, `nightly` turns down every tick, so its start fails. */
const ticks = { refused: false };
const triggered = [
  workflow(
    "nightly",
    {
      version: 1,
      payload: Tick.check(Schema.makeFilter(() => !ticks.refused || "not now")),
      returns: Schema.String,
      triggers: [every("1 hour")],
    },
    (tick) => Effect.succeed(tick.scheduledAt),
  ),
  workflow(
    "morning",
    { version: 1, payload: Tick, triggers: [daily("09:00", { weekdays: [1, 2, 3, 4, 5] })] },
    () => Effect.void,
  ),
  workflow(
    "inbound",
    {
      version: 1,
      payload: WebhookRequest,
      triggers: [
        webhook("push", {
          key: (request) =>
            request.headers["x-delivery"] ??
            (JSON.parse(request.body) as { readonly delivery?: string }).delivery,
        }),
      ],
    },
    (request) => (request.body === "ping" ? skip("only a ping") : Effect.succeed(request.body)),
  ),
];

const sorted = [
  /** Tags its run, then asks a question of the kind it was started with, or of none. */
  workflow(
    "sorter",
    {
      version: 1,
      payload: Schema.Struct({
        tags: Schema.Array(Schema.String),
        kind: Schema.optional(Schema.String),
      }),
      asks: { feature: "Feature wanted?", intended: "Bug or intended?" },
    },
    Effect.fn(function* (payload) {
      yield* tags(payload.tags);
      const question = { title: "Which way?", choices: ["Yes", "No"] } as const;
      yield* ask(
        "sort",
        payload.kind === undefined ? question : { ...question, kind: payload.kind },
      );
    }),
  ),
  /** Asks with choices that say what they do, one of them only with a reason, and a link. */
  workflow(
    "described",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Json },
    Effect.fn(function* () {
      const answer = yield* ask("wanted", {
        title: "Build this?",
        links: [{ label: "The request", url: "https://example.com/issues/1" }],
        choices: [
          "Later",
          { value: "Yes", description: "Work starts on it" },
          { value: "No", requireReason: true },
        ],
      });
      return Option.getOrNull(answer);
    }),
  ),
  /** Finds runs by their tag, or by the kind of question they have open. */
  workflow(
    "finder",
    {
      version: 1,
      payload: Schema.Struct({
        kind: Schema.optional(Schema.String),
        tag: Schema.optional(Schema.String),
      }),
      returns: Schema.Array(Schema.String),
    },
    (payload) =>
      step(
        "find",
        { returns: Schema.Array(Schema.String) },
        Effect.map(
          runs({
            workflow: "sorter",
            ...(payload.kind === undefined ? {} : { kind: payload.kind }),
            ...(payload.tag === undefined ? {} : { tag: payload.tag }),
          }),
          (found) => found.map((run) => `${run.key} ${run.tags.join("+")}`).toSorted(),
        ),
      ),
  ),
  /** Asks, and when the question is withdrawn asks again. */
  workflow(
    "wanting",
    { version: 1, payload: Schema.Struct({}), returns: Schema.String },
    Effect.fn(function* () {
      const wanted = yield* ask("wanted", { title: "Wanted?", choices: ["Yes", "No"] });
      if (Option.isSome(wanted)) return wanted.value.choice;
      const again = yield* ask("again", { title: "Still wanted?", choices: ["Yes", "No"] });
      return Option.match(again, { onNone: () => "never", onSome: (it) => `then ${it.choice}` });
    }),
  ),
  /** Withdraws another run's question from a step. */
  workflow(
    "withdrawer",
    {
      version: 1,
      payload: Schema.Struct({ run: Schema.String, name: Schema.String }),
      returns: Schema.String,
    },
    (payload) =>
      step(
        "withdraw",
        { returns: Schema.String, ...once },
        withdraw({ run: payload.run, name: payload.name, reason: "settled elsewhere" }),
      ),
  ),
];

/** Says what it is about, once or more, then waits; or starts one about a thread and finds it. */
const about = workflow(
  "about",
  {
    version: 1,
    payload: Schema.Struct({ subjects: Schema.Array(Schema.Json) }),
  },
  Effect.fn(function* (payload) {
    for (const value of payload.subjects) yield* subject(value as SubjectInput);
    yield* wait("go", { returns: Schema.String });
  }),
);
const aboutFinder = workflow(
  "aboutFinder",
  {
    version: 1,
    payload: Schema.Struct({ threadId: Schema.String, url: Schema.String }),
    returns: Schema.Array(Schema.String),
  },
  (payload) =>
    step(
      "find",
      { returns: Schema.Array(Schema.String) },
      Effect.gen(function* () {
        yield* start(
          about,
          { subjects: [] },
          { key: "started", subject: { threadId: payload.threadId } },
        );
        const found = [
          ...(yield* runs({ workflow: about, subject: { threadId: payload.threadId } })),
          // An issue's web address finds the run about that issue, as the CLI's does.
          ...(yield* runs({ workflow: about, subject: payload.url })),
        ];
        return found.map((run) => `${run.key} ${run.subject?.kind}`);
      }),
    ),
);

const PROJECT = "/home/me/app";
const triage = workflow(
  "triage",
  {
    version: 1,
    payload: Issue,
    returns: Schema.String,
    triggers: [issues.opened({ project: PROJECT, labels: ["bug"] })],
  },
  Effect.fn(function* (issue) {
    yield* step(
      "thank",
      { returns: Schema.Void },
      issues.comment(issue, `Looking at ${issue.title}.`),
    );
    return issue.displayKey;
  }),
);
const decodeIssue = Schema.decodeSync(Issue);
const land = workflow(
  "land",
  { version: 1, payload: Schema.Struct({ url: Schema.String }), returns: Schema.String },
  Effect.fn(function* (payload) {
    const standing = yield* pullRequests.wait(
      "checks",
      { project: PROJECT, url: payload.url },
      { until: "checks", timeout: "1 hour" },
    );
    return Option.match(standing, { onNone: () => "gave up", onSome: (at) => at.checks });
  }),
);
const issueAt = (key: string, createdAt: string) =>
  decodeIssue({
    projectId: "project-1",
    projectTitle: "app",
    tracker: "github",
    host: "github.com",
    scope: "me/app",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/me/app/issues/${key}`,
    author: null,
    state: { name: "open", category: "open" },
    createdAt,
    updatedAt: createdAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  });
const decodePullRequest = Schema.decodeSync(PullRequest);
const pullRequestAt = (number: number, createdAt: string, updatedAt: string) =>
  decodePullRequest({
    provider: "github",
    host: "github.com",
    projectId: "project-1",
    projectTitle: "app",
    repository: "me/app",
    number,
    title: `Pull request ${number}`,
    url: `https://github.com/me/app/pull/${number}`,
    author: null,
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: [],
  });
/** A tracker that lists what the test put in it and remembers what was said. */
// The real trackers read the server's own tables, which do not decode under the engine's BigInts.
const asTheServerReads = <A>(answer: () => A) =>
  Effect.flatMap(SqlClient.SafeIntegers, (bigInts) =>
    bigInts
      ? Effect.fail(new WorkflowForgeError({ reason: "called with the engine's BigInts on" }))
      : Effect.sync(answer),
  );

const fakeForge = () => {
  const open: Array<Issue> = [];
  const unreadableIssueScopes = new Set<string>();
  const openPullRequests: Array<PullRequest> = [];
  const unreadablePullRequestRepositories = new Set<string>();
  const asked: Array<Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]> = [];
  const comments: Array<string> = [];
  const listIssuePage = (query: Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]) =>
    asTheServerReads(() => {
      asked.push(query);
      let incomplete = false;
      const entries: Array<Issue> = [];
      for (const issue of open) {
        if (unreadableIssueScopes.has(issue.scope)) {
          incomplete = true;
          continue;
        }
        entries.push(issue);
      }
      return { entries, incomplete };
    });
  const pullRequest = {
    state: "open",
    mergeability: "mergeable",
    url: "https://github.com/me/app/pull/7",
    checks: [{ name: "test", status: "pending", description: null, url: null }],
  };
  return {
    open,
    unreadableIssueScopes,
    openPullRequests,
    unreadablePullRequestRepositories,
    asked,
    comments,
    pullRequest,
    service: WorkflowForge.of({
      ...unavailable,
      pullRequests: {
        ...unavailable.pullRequests,
        // As the hosts list them: most recently updated first, a page at a time.
        listPage: (query) =>
          asTheServerReads(() => {
            const entries: Array<PullRequest> = [];
            const cursors: Record<string, string> = {};
            let incomplete = false;
            for (const repository of new Set(openPullRequests.map((pr) => pr.repository))) {
              if (query.cursors !== undefined && !(repository in query.cursors)) continue;
              if (unreadablePullRequestRepositories.has(repository)) {
                incomplete = true;
                continue;
              }
              const from = Number(query.cursors?.[repository] ?? 0);
              const to = from + (query.limit ?? 30);
              const sorted = openPullRequests
                .filter((pr) => pr.repository === repository)
                .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
              entries.push(...sorted.slice(from, to));
              if (to < sorted.length) cursors[repository] = String(to);
            }
            return {
              entries: entries.toSorted(
                (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
              ),
              localSearchHosts: new Set(["github.com"]),
              cursors: Object.keys(cursors).length > 0 ? cursors : undefined,
              incomplete,
            };
          }),
        // Only what a wait looks at; the rest of a pull request is the host's business.
        read: () =>
          asTheServerReads(() => structuredClone(pullRequest)).pipe(
            Effect.tap((read) =>
              noteReference(
                pullRequestReferenceOf(
                  {
                    projectId: ProjectId.make("project-1"),
                    host: "github.com",
                    repository: "me/app",
                    number: 7,
                  },
                  { url: read.url, state: read.state },
                ),
              ),
            ),
            Effect.map((read) => read as never),
          ),
      },
      issues: {
        ...unavailable.issues,
        list: (query) => Effect.map(listIssuePage(query), (page) => page.entries),
        listPage: listIssuePage,
        comment: (issue, body) =>
          asTheServerReads(
            () => void comments.push(`${"key" in issue ? issue.key : issue.url}: ${body}`),
          ).pipe(
            Effect.andThen("key" in issue ? noteReference(issueReference(issue)) : Effect.void),
          ),
      },
    }),
  };
};

/** Whether an answer's stamp is an instant between two the test saw, the ends included. */
const stampedBetween = (stamp: string, from: DateTime.Utc, to: DateTime.Utc) => {
  const at = Date.parse(stamp);
  return DateTime.toEpochMillis(from) <= at && at <= DateTime.toEpochMillis(to);
};

const harness = Effect.fnUntraced(function* (
  store?: typeof WorkflowStore.layer,
  agentService: (agents: ReturnType<typeof fakeAgents>) => WorkflowAgents["Service"] = (agents) =>
    agents.service,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflows-" });
  // The server's journal and sync settings; SQLite's defaults sync the disk on every write.
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* sql`PRAGMA synchronous = NORMAL;`;
    }),
  ).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") })),
  );
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowStepMessageMigration),
    ),
    database,
  );
  const counts = yield* Ref.make<Record<string, number>>({});
  const failures = yield* Ref.make(0);
  const latch: Latch = {
    entered: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
    cleaned: yield* Deferred.make<void>(),
    bad: yield* Deferred.make<void>(),
  };
  // One database file, so a second engine built from it is the server after a restart.
  const agents = fakeAgents();
  const forge = fakeForge();
  const all = [
    triage,
    land,
    ...definitions(counts, failures, latch),
    fix,
    ...triggered,
    ...family,
    ...control,
    ...sorted,
    ...pooled,
    about,
    aboutFinder,
  ];
  const engineOf = (registered: ReadonlyArray<WorkflowDefinition>) =>
    WorkflowEngine.layer(registered, store).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agentService(agents))),
      Layer.provide(Layer.succeed(WorkflowForge, forge.service)),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
    );
  // The engine polls its message store, backs off between retries and bounds its shutdown, all
  // on the clock, so time runs for as long as a server is up, shutdown included. A test closes
  // `clock` to hold time still until it has seen what it waits for.
  const clock = yield* Latch.make(true);
  /** With `registered`, a server whose files define only those. */
  const boot = <A, E>(
    use: Effect.Effect<A, E, Workflows.Workflows>,
    registered: ReadonlyArray<WorkflowDefinition> = all,
  ) =>
    // A restart takes time. Every boot's in-memory runner gets machine id 0, so a boot at the
    // same instant as the last one would mint message ids that one already stored.
    TestClock.adjust("1 second").pipe(
      Effect.andThen(
        Effect.raceFirst(
          Effect.scoped(Effect.provide(use, engineOf(registered))),
          Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
        ),
      ),
    );
  return { counts, failures, latch, boot, agents, forge, clock, database };
});

/** The store the engine writes to, for a test to leave what a crash would have left. */
const exposedStore = () => {
  const made = Deferred.makeUnsafe<WorkflowStore.WorkflowStore["Service"]>();
  return {
    layer: Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.tap(WorkflowStore.make, (store) => Deferred.succeed(made, store)),
    ),
    store: Deferred.await(made),
  };
};

/** The review workflow sleeps first, which is waiting too; this is its wait for a verdict. */
const atVerdict = (run: WorkflowRun) => run.status === "waiting" && run.detail === "verdict";
const status =
  (...statuses: ReadonlyArray<WorkflowRunStatus>) =>
  (run: WorkflowRun) =>
    statuses.includes(run.status);

it.effect("a paused run with an infinite retry delay stays readable and resumable", () =>
  Effect.gen(function* () {
    const paused = yield* Deferred.make<void>();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runPaused: (runId, ...rest) =>
            Effect.tap(real.runPaused(runId, ...rest), () => Deferred.succeed(paused, undefined)),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    const definition = workflow(
      "pause-infinity",
      { version: 1, payload: Schema.Struct({}), resumeAfter: ["Infinity"] },
      () => step("fail", { returns: Schema.Void, ...once }, Effect.fail("synthetic failure")),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("pause-infinity", {}, { idempotencyKey: "one" });
        yield* Deferred.await(paused);

        const listed = yield* workflows.list({ status: "paused" });
        assert.lengthOf(listed, 1);
        assert.include(listed[0], { runId, status: "paused", resumesAt: null });
        assert.include((yield* workflows.get(runId)).run, { status: "paused", resumesAt: null });
        assert.isNull((yield* workflows.waitFor(runId, status("paused"))).resumesAt);

        yield* workflows.resume(runId);
        const pausedAgain = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
        assert.equal(pausedAgain.status, "paused");
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a failing step pauses its run, and resuming runs that step again and nothing before it",
  () =>
    Effect.gen(function* () {
      const { counts, failures, boot, database } = yield* harness();
      yield* Ref.set(failures, 2);
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          const again = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(again.runId, runId);

          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "the dependency is down");
          assert.equal(paused.pauses, 1);
          // It says when it tries again by itself, which is after it paused.
          assert.isTrue(paused.resumesAt !== null && paused.resumesAt > paused.updatedAt);

          yield* workflows.resume(runId);
          const pausedAgain = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
          assert.equal(pausedAgain.status, "paused");
          return runId;
        }),
      );

      // The server restarts while the run is paused. Nothing retries it until it is resumed.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          assert.equal((yield* workflows.get(runId)).run.status, "paused");
          yield* workflows.resume(runId);
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "done on attempt 1");
          assert.equal(done.pauses, 0);
          const { steps } = yield* workflows.get(runId);
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.status, step.attempts]),
            [
              ["before", "completed", 1],
              ["flaky", "completed", 3],
            ],
          );
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });

      // An hour after it ended its engine journal goes, and starting its key again is still that run.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const journal = Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql<{ readonly n: number | bigint }>`
              SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}
            `,
          ).pipe(
            Effect.map((rows) => Number(rows[0]?.n ?? 0)),
            Effect.provide(database),
          );
          assert.isAbove(yield* journal, 0);
          yield* TestClock.adjust("2 hours");
          yield* workflows.sweep;
          assert.equal(yield* journal, 0);
          const again = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(again.runId, runId);
          assert.equal((yield* workflows.get(runId)).run.status, "completed");
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });

      // `step.try` hands the failure to the workflow instead of pausing, and runs once by default.
      yield* Ref.set(failures, 1);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "flaky",
            { id: "b", settle: true },
            { idempotencyKey: "b" },
          );
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "gave up: the dependency is down");
          assert.equal(done.pauses, 0);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal to a paused run is kept for the resume and does not run the failed step", () =>
  Effect.gen(function* () {
    const { counts, failures, latch, boot } = yield* harness();
    yield* Ref.set(failures, 2);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("sibling", {}, { idempotencyKey: "sib" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "sib");
        yield* Deferred.succeed(latch.bad, undefined);
        yield* workflows.waitFor(runId, status("paused"));
        assert.equal(
          yield* workflows.signal({ runId, wait: "sib" }, "x", { id: "sib-x" }),
          "delivered",
        );
        yield* workflows.resume(runId);
        const again = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
        assert.equal(again.status, "paused");
        yield* workflows.resume(runId);
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", "1 x"]);
        const bad = (yield* workflows.get(runId)).steps.find((step) => step.name === "bad");
        assert.equal(bad?.attempts, 3);
      }),
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { "bad tries": 3, bad: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait survives a restart, checks what it is signalled with, and steps run once", () =>
  Effect.gen(function* () {
    const { counts, boot } = yield* harness();
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "review",
          { change: "c1" },
          { idempotencyKey: "c1" },
        );
        const waiting = yield* workflows.waitFor(runId, atVerdict);
        assert.equal(waiting.title, "review of c1");
        // The sleep before the wait is a step a person can see.
        const slept = (yield* workflows.get(runId)).steps.find((step) => step.name === "settle");
        assert.deepStrictEqual([slept?.kind, slept?.status], ["sleep", "completed"]);
        const wrong = yield* workflows
          .signal({ runId, wait: "verdict" }, { merge: "yes" }, { id: "s0" })
          .pipe(Effect.flip);
        assert.include(wrong.message, "merge");
        return runId;
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Addressed by key: the sender knows the change, not the run.
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c1" },
            { merge: true },
            { id: "s1" },
          ),
          "delivered",
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: true");
      }),
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { "check/a": 1, "check/b": 1, after: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal its wait cannot read leaves the wait open for one it can", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("reading", {}, { idempotencyKey: "t1" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.signal({ runId, wait: "count" }, "many", { id: "t-many" });
        // Delivered straight or kept until the wait opens again: either way it is read.
        yield* workflows.signal({ runId, wait: "count" }, "5", { id: "t-5" });
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", 5]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal sent before its wait opens is delivered when it does", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c2" },
            { merge: false },
            { id: "s2" },
          ),
          "buffered",
        );
        const { runId } = yield* workflows.start(
          "review",
          { change: "c2" },
          { idempotencyKey: "c2" },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: false");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["stays live", "expires", "is delivered concurrently"] as const)(
  "a signal buffered as its wait opens %s",
  (how) =>
    Effect.gen(function* () {
      const looked = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const claiming = yield* Deferred.make<void>();
      const claim = yield* Deferred.make<void>();
      // Holds the signal between finding no wait and buffering, while the wait opens and finds no mail.
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.gen(function* () {
          const real = yield* WorkflowStore.make;
          let first = true;
          return WorkflowStore.WorkflowStore.of({
            ...real,
            waitAt: (address) =>
              Effect.tap(real.waitAt(address), () => {
                if (!("channel" in address) || address.channel !== "c9" || !first)
                  return Effect.void;
                first = false;
                return Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opened));
              }),
            mailNext: (addresses, passed) =>
              Effect.tap(real.mailNext(addresses, passed), (mail) =>
                mail === undefined && !first ? Deferred.succeed(checked, undefined) : Effect.void,
              ),
            mailDeliver: (id, runId, name, woke) =>
              Effect.andThen(
                Effect.andThen(Deferred.succeed(claiming, undefined), Deferred.await(claim)),
                real.mailDeliver(id, runId, name, woke),
              ),
          });
        }),
      );
      const { boot, clock, database } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const address = { workflow: "review", channel: "c9" };
          const send = workflows.signal(address, { merge: true }, { id: "s9", ttl: "1 millis" });
          const sent = yield* Effect.forkChild(
            send.pipe(
              Effect.match({ onFailure: (error) => error._tag, onSuccess: (outcome) => outcome }),
            ),
          );
          yield* Deferred.await(looked);
          const { runId } = yield* workflows.start(
            "review",
            { change: "c9" },
            { idempotencyKey: "c9" },
          );
          // Released once the open wait has looked for mail and found none.
          yield* Deferred.await(checked);
          yield* clock.close;
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(opened, undefined);
          yield* Deferred.await(claiming);
          if (how === "expires") yield* TestClock.adjust("1 millis");
          if (how === "is delivered concurrently") assert.equal(yield* send, "delivered");
          yield* Deferred.succeed(claim, undefined);
          assert.equal(
            yield* Fiber.join(sent),
            how === "expires" ? "WorkflowInputError" : "delivered",
          );
          if (how === "expires") {
            const sql = yield* Effect.provide(SqlClient.SqlClient, database);
            assert.lengthOf(yield* sql`SELECT 1 FROM workflow_mail WHERE signal_id = 's9'`, 1);
            assert.lengthOf(yield* sql`SELECT 1 FROM workflow_signals WHERE signal_id = 's9'`, 0);
            assert.equal(
              yield* workflows.signal(address, { merge: false }, { id: "replacement" }),
              "delivered",
            );
          }
          yield* clock.open;
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, `2 checks, merge: ${how !== "expires"}`);
        }).pipe(Effect.ensuring(clock.open)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait another signal claimed first wakes with that signal's value", () =>
  Effect.gen(function* () {
    // A second signal claims the wait just before the early mail is handed to it.
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.gen(function* () {
        const real = yield* WorkflowStore.make;
        return WorkflowStore.WorkflowStore.of({
          ...real,
          mailDeliver: (signalId, runId, name, woke) =>
            Effect.andThen(
              real.waitSignalled(runId, name, { expired: false, value: { merge: true } }),
              real.mailDeliver(signalId, runId, name, woke),
            ),
        });
      }),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c8" },
            { merge: false },
            { id: "s8" },
          ),
          "buffered",
        );
        const { runId } = yield* workflows.start(
          "review",
          { change: "c8" },
          { idempotencyKey: "c8" },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: true");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait past its timeout wakes with nothing, and a workflow may stop on its own", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "review",
          { change: "c3", timeout: "now" },
          { idempotencyKey: "c3" },
        );
        yield* workflows.waitFor(runId, atVerdict);
        yield* workflows.sweep;
        const stopped = yield* workflows.waitFor(runId, status("stopped"));
        assert.equal(stopped.detail, "nobody answered");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancelled run ends, and two steps with one name pause their run", () =>
  Effect.gen(function* () {
    // The start of `v3` is cut off once its row is written, before the engine has it.
    const cutOff = new Set(["v3"]);
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.tap(real.runStarted(run), () =>
              cutOff.delete(run.idempotencyKey) ? Effect.die("the server stopped") : Effect.void,
            ),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const waiting = yield* workflows.start(
          "review",
          { change: "c4" },
          { idempotencyKey: "c4" },
        );
        yield* workflows.waitFor(waiting.runId, atVerdict);
        yield* workflows.cancel(waiting.runId, "not needed");
        const cancelled = (yield* workflows.get(waiting.runId)).run;
        assert.equal(cancelled.status, "cancelled");
        assert.equal(cancelled.detail, "not needed");
        // A cancel with no reason gives none, rather than repeating that the run was cancelled.
        const unexplained = yield* workflows.start(
          "review",
          { change: "c5" },
          { idempotencyKey: "c5" },
        );
        yield* workflows.waitFor(unexplained.runId, atVerdict);
        yield* workflows.cancel(unexplained.runId);
        assert.equal((yield* workflows.get(unexplained.runId)).run.detail, null);
        // A signal for the wait it had is kept as mail, not delivered to a run that ended.
        assert.equal(
          yield* workflows.signal(
            { runId: waiting.runId, wait: "verdict" },
            { merge: true },
            { id: "s4" },
          ),
          "buffered",
        );
        // A file written for the old `title(name, text)` is refused, not titled with the name.
        assert.throws(
          () => (title as (...args: ReadonlyArray<string>) => unknown)("name", "Release v1"),
          /takes only the text/,
        );

        const twice = yield* workflows.start("twice", {}, { idempotencyKey: "t1" });
        const paused = yield* workflows.waitFor(twice.runId, status("paused"));
        assert.include(paused.detail ?? "", 'named "same"');
        // The cleanup step's name is taken by nothing else.
        const reserved = yield* workflows.start("reserved", {}, { idempotencyKey: "r1" });
        const refusedName = yield* workflows.waitFor(reserved.runId, status("paused"));
        assert.include(refusedName.detail ?? "", "cleanup step");

        const missing = yield* workflows
          .start("nothing", {}, { idempotencyKey: "n1" })
          .pipe(Effect.flip);
        assert.equal(missing._tag, "WorkflowNotRegisteredError");
        // A version asked for by name is that version or nothing, never the latest instead.
        const unknownVersion = yield* workflows
          .start("twice", {}, { idempotencyKey: "t2", version: 2 })
          .pipe(Effect.flip);
        assert.equal(unknownVersion.message, "Version 2 of workflow twice is not registered.");
        const older = yield* workflows.start("versioned", {}, { idempotencyKey: "v1", version: 1 });
        const latest = yield* workflows.start("versioned", {}, { idempotencyKey: "v2" });
        assert.equal((yield* workflows.waitFor(older.runId, status("completed"))).result, 1);
        assert.equal((yield* workflows.waitFor(latest.runId, status("completed"))).result, 2);
        // A key is one run of the workflow, whichever version starts it again.
        assert.deepStrictEqual(
          yield* workflows.start("versioned", {}, { idempotencyKey: "v1" }),
          older,
        );
        // A start cut off between its row and the engine is executed by the next start.
        const cut = yield* Effect.exit(
          workflows.start("versioned", {}, { idempotencyKey: "v3", version: 1 }),
        );
        assert.isTrue(Exit.isFailure(cut));
        const again = yield* workflows.start("versioned", {}, { idempotencyKey: "v3" });
        assert.equal((yield* workflows.waitFor(again.runId, status("completed"))).result, 1);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an agent returns checked data, a person answers, and a later step continues the thread",
  () =>
    Effect.gen(function* () {
      let kept: WorkflowStore.WorkflowStore["Service"] | undefined;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.tap(WorkflowStore.make, (real) => Effect.sync(() => void (kept = real))),
      );
      const { boot, agents } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1", issue: "https://github.com/me/app/issues/9" },
            { idempotencyKey: "f1" },
          );

          const write = yield* agents.started(runId, "write/0");
          assert.equal(write.project, "p1");
          assert.equal(write.thread, undefined);
          assert.deepStrictEqual(
            [write.outputSchema?.required, write.outputSchema?.additionalProperties],
            [["branch"], false],
          );
          // The number's own check reaches the agent, without the text JSON spells Infinity in.
          assert.deepStrictEqual(
            (write.outputSchema?.properties as Record<string, unknown> | undefined)?.commits,
            { anyOf: [{ type: "number", exclusiveMinimum: 0 }, { type: "null" }] },
          );
          // It ended its turn without a result: the same thread is asked for it, not for the work.
          yield* agents.end(runId, "write/0", { reply: "done" });
          const correction = yield* agents.started(runId, "write/0/correct/0");
          assert.equal(correction.thread, "thread-1");
          assert.include(correction.prompt, "without an accepted result");
          // What it then submitted does not fit, and it is told so, not that nothing came.
          yield* agents.end(runId, "write/0/correct/0", { output: { branch: 1 } });
          const misfit = yield* agents.started(runId, "write/0/correct/1");
          assert.include(misfit.prompt, "The result you submitted does not fit: Expected string");
          yield* agents.end(runId, "write/0/correct/1", {
            output: { branch: "fix/1" },
            reply: "Pushed fix/1.",
          });

          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          // A person reads what the agent said beside the data it returned.
          const detail = yield* workflows.get(runId);
          const written = detail.steps.find((step) => step.name === "write");
          assert.deepStrictEqual(
            [written?.result, written?.said],
            [{ branch: "fix/1" }, "Pushed fix/1."],
          );
          // Asked three times on its issue's thread, the step touched the issue once.
          assert.deepStrictEqual(
            detail.references.map(({ key, steps, origin }) => ({ key, steps, origin })),
            [{ key: "https://github.com/me/app/issues/9", steps: ["write"], origin: "step" }],
          );
          const [question] = yield* workflows.questions;
          // The agent whose work raised the question is one click from it.
          assert.deepStrictEqual(question?.thread, { threadId: "thread-1", environmentId: null });
          assert.deepStrictEqual(question?.request, {
            title: "Merge fix/1?",
            choices: ["Merge", "Leave"],
            data: { branch: "fix/1" },
          });
          const refused = yield* workflows
            .signal({ runId, wait: "merge" }, { choice: "Maybe" }, { id: "a0" })
            .pipe(Effect.flip);
          assert.include(refused.message, "merge waits for");
          // Clicked twice: one answer, and nothing kept to answer it again.
          const before = yield* DateTime.now;
          const laptop = { label: "Laptop", sessionId: "session-laptop" };
          yield* Effect.all(
            [
              workflows.answer(runId, "merge", { choice: "Merge" }, laptop),
              workflows.answer(runId, "merge", { choice: "Merge" }, laptop),
            ],
            { concurrency: "unbounded" },
          );
          const after = yield* DateTime.now;
          yield* workflows.answer(runId, "merge", { choice: "Leave" });
          assert.isUndefined(yield* kept!.mailNext([{ runId, wait: "merge" }]));

          const land = yield* agents.started(runId, "land/0");
          assert.equal(land.thread, "thread-1");
          assert.equal(land.outputSchema, undefined);
          yield* agents.end(runId, "land/0", { reply: "merged as abc123" });
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "fix/1: merged as abc123");
          assert.deepStrictEqual(yield* workflows.questions, []);
          // Each step keeps what it produced, for a person reading the run afterwards.
          const { steps } = yield* workflows.get(runId);
          const { answeredAt, ...answer } = mergeAnswer(steps);
          // The clock runs beside the test, so the stamp is some instant of the answer's call.
          assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.name === "merge" ? answer : step.result]),
            [
              ["write", { branch: "fix/1" }],
              [
                "merge",
                {
                  choice: "Merge",
                  answeredBy: "Laptop",
                  // Another Laptop is told from this one by its session, not its name.
                  answeredBySession: "session-laptop",
                },
              ],
              ["land", "merged as abc123"],
            ],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an agent whose turn dies is tried on a new thread, then its run pauses until resumed",
  () =>
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot, agents } = yield* harness(exposed.layer);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: "f2" },
          );
          yield* agents.started(runId, "write/0");
          // Its turn is stopped before the next one starts; a stop that fails pauses the run.
          agents.refuseStops(3);
          yield* agents.end(runId, "write/0", { ending: "failed", detail: "failed" });
          const refused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(refused.detail ?? "", "the link is down");
          // A stop that did not get through is tried again by itself.
          assert.isNotNull(refused.resumesAt);
          assert.equal(agents.interrupted.length, 0);
          yield* agents.started(runId, "write/1");
          assert.equal(agents.interrupted.length, 1);
          yield* agents.end(runId, "write/1", { ending: "failed", detail: "provider error" });

          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "provider error");
          // An agent that gave up starts its whole job again on resume: a person decides that.
          assert.isNull(paused.resumesAt);
          // A resume cut off before it reached the engine is put back by the sweep, still held.
          yield* (yield* exposed.store).runUnpaused(runId);
          const putBack = yield* workflows.waitFor(runId, status("paused"));
          assert.deepStrictEqual([putBack.status, putBack.resumesAt], ["paused", null]);
          yield* workflows.resume(runId);
          yield* agents.started(runId, "write/2");
          yield* agents.end(runId, "write/2", { output: { branch: "fix/2" } });
          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          yield* workflows.signal({ runId, wait: "merge" }, { choice: "Leave" }, { id: "a2" });
          const stopped = yield* workflows.waitFor(runId, status("stopped"));
          assert.equal(stopped.detail, "left");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a step that dies, or whose result cannot be stored, pauses its run like any failure",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const dies = yield* workflows.start("broken", { how: "dies" }, { idempotencyKey: "b1" });
          const died = yield* workflows.waitFor(dies.runId, status("paused"));
          assert.include(died.detail ?? "", "null dereference");
          const unstorable = yield* workflows.start(
            "broken",
            { how: "unstorable" },
            { idempotencyKey: "b2" },
          );
          const refused = yield* workflows.waitFor(unstorable.runId, status("paused"));
          assert.include(refused.detail ?? "", "unstorable");
          assert.equal((yield* workflows.get(unstorable.runId)).steps[0]?.status, "failed");
          // Never marked done on the way, so each try counts as one more pause.
          yield* workflows.waitFor(unstorable.runId, (run) => run.pauses >= 2);

          const loose = yield* workflows.start(
            "broken",
            { how: "undefined" },
            { idempotencyKey: "b3" },
          );
          const done = yield* workflows.waitFor(loose.runId, status("completed", "paused"));
          assert.deepStrictEqual(
            [done.status, done.result],
            ["completed", { r: { outcome: "done" }, list: [null] }],
          );
          const nested = yield* workflows.start(
            "broken",
            { how: "nested" },
            { idempotencyKey: "b4" },
          );
          const where = yield* workflows.waitFor(nested.runId, status("paused"));
          assert.include(where.detail ?? "", "the result.deep[0].id is undefined");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step that dies is retried like one that fails", () =>
  Effect.gen(function* () {
    let tries = 0;
    const dying = workflow("dying", { version: 1, payload: Schema.Struct({}) }, () =>
      step(
        "flaky",
        { returns: Schema.String, retry: { times: 2 } },
        Effect.suspend(() => {
          if (++tries < 3) throw new Error("not ready");
          return Effect.succeed("done");
        }),
      ),
    );
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("dying", {}, { idempotencyKey: "dying" });
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", "done"]);
      }),
      [dying],
    );
    assert.strictEqual(tries, 3);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "signals: one per wait, a retried id is not a second one, and early mail a wait cannot read is kept",
  () =>
    Effect.gen(function* () {
      let kept: WorkflowStore.WorkflowStore["Service"] | undefined;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.tap(WorkflowStore.make, (real) => Effect.sync(() => void (kept = real))),
      );
      const { boot } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const key = { workflow: "review", channel: "k1" };
          // Two signals before any run waits: the first is not what the wait expects.
          yield* workflows.signal(key, { merge: "x" }, { id: "bad" });
          yield* workflows.signal(key, { merge: true }, { id: "good" });
          const first = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1a" },
          );
          const done = yield* workflows.waitFor(first.runId, status("completed"));
          assert.equal(done.result, "2 checks, merge: true");
          // Left for whichever wait on the channel reads it, another version's perhaps.
          assert.equal((yield* kept!.mailNext([key]))?.signalId, "bad");
          // The sender retries the signal that was already delivered from the mail.
          assert.equal(yield* workflows.signal(key, { merge: true }, { id: "good" }), "delivered");

          const second = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1b" },
          );
          const third = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1c" },
          );
          yield* workflows.waitFor(second.runId, atVerdict);
          yield* workflows.waitFor(third.runId, atVerdict);
          // Nothing was left over for them, and each new signal wakes one run.
          assert.equal(yield* workflows.signal(key, { merge: false }, { id: "s1" }), "delivered");
          assert.equal(yield* workflows.signal(key, { merge: true }, { id: "s2" }), "delivered");
          const results = [
            (yield* workflows.waitFor(second.runId, status("completed"))).result,
            (yield* workflows.waitFor(third.runId, status("completed"))).result,
          ];
          // Each new signal woke one of the two runs, whichever opened its wait first.
          assert.sameMembers(
            results.map((result) => String(result).split(", ")[1]),
            ["merge: false", "merge: true"],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("signals that race for the waits on one channel each wake one of them", () =>
  Effect.gen(function* () {
    // All three senders look before any claims, and the two that lose look again together.
    const barriers = [
      { at: 3, all: Deferred.makeUnsafe<void>() },
      { at: 5, all: Deferred.makeUnsafe<void>() },
    ];
    let looked = 0;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          waitAt: (address) =>
            Effect.tap(real.waitAt(address), () => {
              if (!("channel" in address) || address.channel !== "k3") return Effect.void;
              const at = ++looked;
              const barrier = barriers.find((candidate) => at <= candidate.at);
              if (barrier === undefined) return Effect.void;
              return at === barrier.at
                ? Deferred.succeed(barrier.all, undefined)
                : Deferred.await(barrier.all);
            }),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const runs = yield* Effect.forEach(["k3a", "k3b", "k3c"], (key) =>
          workflows.start("review", { change: "k3" }, { idempotencyKey: key }),
        );
        yield* Effect.forEach(runs, (run) => workflows.waitFor(run.runId, atVerdict));
        const sent = yield* Effect.forEach(
          ["r1", "r2", "r3"],
          (id) => workflows.signal({ workflow: "review", channel: "k3" }, { merge: true }, { id }),
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(sent, ["delivered", "delivered", "delivered"]);
        for (const run of runs) yield* workflows.waitFor(run.runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "onEnd runs once however the run ends, and a cancelled run's is tried until it works",
  () =>
    Effect.gen(function* () {
      const { boot, counts, failures, latch, clock } = yield* harness();
      const ended = (step: { readonly name: string }) => step.name === "onEnd";
      const heldId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const finished = yield* workflows.start(
            "owned",
            { mode: "finish" },
            { idempotencyKey: "f" },
          );
          const stopped = yield* workflows.start(
            "owned",
            { mode: "stop" },
            { idempotencyKey: "s" },
          );
          yield* workflows.waitFor(finished.runId, status("completed"));
          yield* workflows.waitFor(stopped.runId, status("stopped"));

          const held = yield* workflows.start("owned", { mode: "hold" }, { idempotencyKey: "h" });
          yield* workflows.waitFor(held.runId, status("waiting"));
          yield* Ref.set(failures, 1);
          // Time stands still from here, so no sweep tries again before the first try is read.
          yield* clock.close;
          yield* workflows.cancel(held.runId, "not needed");
          // The first try failed, which is on the run for a person to see.
          const firstTry = (yield* workflows.get(held.runId)).steps.find(ended);
          assert.deepStrictEqual(
            [firstTry?.status, firstTry?.detail],
            ["failed", "the machine would not go"],
          );
          // The next try rests a while however often the sweep looks, and needs its version.
          yield* workflows.sweep;
          const rested = (yield* workflows.get(held.runId)).steps.find(ended);
          assert.deepStrictEqual([rested?.status, rested?.attempts], ["failed", 1]);
          assert.deepInclude(yield* workflows.unfinished, { workflow: "owned", version: 1 });
          yield* clock.open;
          return held.runId;
        }),
      );
      // Days with the server down do not end the tries.
      yield* TestClock.adjust("2 days");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // The server's own sweep makes the next try.
          const { steps } = Option.getOrThrow(
            yield* workflows.watch.pipe(
              Stream.mapEffect(() => workflows.get(heldId)),
              Stream.filter((run) =>
                run.steps.some((step) => ended(step) && step.status === "completed"),
              ),
              Stream.runHead,
            ),
          );
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.status, step.attempts]),
            [
              ["take", "completed", 1],
              ["go", "failed", 1],
              ["onEnd", "completed", 2],
            ],
          );
          assert.notDeepInclude(yield* workflows.unfinished, { workflow: "owned", version: 1 });
          // Nothing is left to do, so another look changes nothing.
          yield* workflows.sweep;
          // A cleanup that works the first time is told why the run was cancelled, too.
          const second = yield* workflows.start(
            "owned",
            { mode: "hold" },
            { idempotencyKey: "h2" },
          );
          yield* workflows.waitFor(second.runId, status("waiting"));
          yield* workflows.cancel(second.runId, "changed my mind");
          const all = yield* Ref.get(counts);
          assert.deepStrictEqual(
            Object.entries(all).filter(([name]) => name.startsWith("end:")),
            [
              ["end:finish:completed:", 1],
              ["end:stop:stopped:no need", 1],
              ["end:hold:cancelled:not needed", 1],
              ["end:hold:cancelled:changed my mind", 1],
            ],
          );

          // Cancelled with a step still going: the cleanup waits for that step to finish.
          const busy = yield* workflows.start("owned", { mode: "busy" }, { idempotencyKey: "b" });
          yield* Deferred.await(latch.entered);
          // The cancel itself comes back after a while, the step still going.
          yield* workflows.cancel(busy.runId, "not needed");
          yield* Deferred.succeed(latch.release, undefined);
          yield* Deferred.await(latch.cleaned);
          assert.equal((yield* Ref.get(counts))["end:busy:after work"], 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a stalled cancellation cleanup retry does not stop another run's timeout", () =>
  Effect.gen(function* () {
    const retried = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let attempts = 0;
    const cleanup = workflow(
      "cleanup",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() =>
            ++attempts === 1
              ? Effect.fail("cleanup service unavailable")
              : Effect.andThen(Deferred.succeed(retried, undefined), Deferred.await(release)),
          ),
      },
      () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
    );
    const timed = workflow("timed", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(wait("reply", { returns: Schema.Null, timeout: "1 minute" })),
    );
    const { boot, clock } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const cancelled = yield* workflows.start("cleanup", {}, { idempotencyKey: "cleanup" });
        yield* workflows.waitFor(cancelled.runId, status("waiting"));
        yield* workflows.cancel(cancelled.runId);
        yield* Deferred.await(retried);
        const other = yield* workflows.start("timed", {}, { idempotencyKey: "timed" });
        yield* workflows.waitFor(other.runId, status("waiting"));
        yield* clock.close;
        yield* TestClock.adjust("2 minutes");
        const afterDeadline = yield* workflows.get(other.runId);
        yield* Deferred.succeed(release, undefined);
        yield* clock.open;
        assert.equal(afterDeadline.run.status, "completed");
      }).pipe(Effect.ensuring(Effect.andThen(Deferred.succeed(release, undefined), clock.open))),
      [cleanup, timed],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancelled run's cleanup cut off by restarts runs again each time and finishes", () =>
  Effect.gen(function* () {
    // More restarts than a cleanup has tries, each while it is still at work.
    const started = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>());
    let tries = 0;
    const slow = workflow(
      "slowCleanup",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() => {
            const at = started[tries++];
            return at === undefined
              ? Effect.void
              : Effect.andThen(Deferred.succeed(at, undefined), Effect.never);
          }),
      },
      () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
    );
    const { boot } = yield* harness();
    const cleanupOf = (runId: string) =>
      Stream.unwrap(
        Effect.map(Workflows.Workflows, (workflows) =>
          workflows.watch.pipe(
            Stream.mapEffect(() => workflows.get(runId)),
            Stream.map((run) => run.steps.find((step) => step.name === "onEnd")),
          ),
        ),
      );
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("slowCleanup", {}, { idempotencyKey: "slow" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.cancel(runId, "not needed");
        yield* Deferred.await(started[0]!);
        return runId;
      }),
      [slow],
    );
    for (const at of started.slice(1)) {
      const step = yield* boot(
        Effect.andThen(Deferred.await(at), Stream.runHead(cleanupOf(runId))),
        [slow],
      );
      // Started again at once, and the try the restart cut off is not counted.
      assert.equal(Option.getOrThrow(step)?.attempts, 1);
    }
    const cleaned = yield* boot(
      Stream.runHead(Stream.filter(cleanupOf(runId), (step) => step?.status === "completed")),
      [slow],
    );
    assert.equal(Option.getOrThrow(cleaned)?.attempts, 1);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancelling a run paused at its failed onEnd still gives the cleanup every try", () =>
  Effect.gen(function* () {
    // Down for the body's own tries and the cancel's first, then back.
    let tries = 0;
    const outage = workflow(
      "outage",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() => (++tries <= 5 ? Effect.fail("cleanup service down") : Effect.void)),
      },
      () => Effect.void,
    );
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("outage", {}, { idempotencyKey: "outage" });
        yield* workflows.waitFor(runId, status("paused"));
        const cleanup = Effect.map(workflows.get(runId), (run) =>
          run.steps.find((step) => step.name === "onEnd"),
        );
        yield* workflows.cancel(runId, "not needed");
        // The body's tries are not the cancel's, so the next one rests and keeps its version.
        const first = yield* cleanup;
        assert.deepStrictEqual([first?.status, first?.attempts], ["failed", 1]);
        assert.deepInclude(yield* workflows.unfinished, { workflow: "outage", version: 1 });
        const cleaned = yield* workflows.watch.pipe(
          Stream.mapEffect(() => cleanup),
          Stream.filter((step) => step?.status === "completed"),
          Stream.runHead,
        );
        assert.equal(Option.getOrThrow(cleaned)?.attempts, 2);
      }),
      [outage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an invoked run reports how it ended, and cancelling the parent cancels it", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The kid of a parent that waits on it, once the kid itself waits.
        const heldKid = Effect.gen(function* () {
          const kid = (yield* workflows.list({})).find(
            (run) =>
              run.workflow === "kid" && (run.status === "running" || run.status === "waiting"),
          );
          return yield* workflows.waitFor(kid!.runId, status("waiting"));
        });
        const finished = yield* workflows.start(
          "parent",
          { mode: "finish" },
          { idempotencyKey: "f" },
        );
        const stopped = yield* workflows.start("parent", { mode: "stop" }, { idempotencyKey: "s" });
        assert.equal(
          (yield* workflows.waitFor(finished.runId, status("completed"))).result,
          "grown",
        );
        assert.deepStrictEqual(
          (yield* workflows.get(finished.runId)).children?.map(
            ({ workflow, status, parentStep, result }) => ({
              workflow,
              status,
              parentStep,
              result,
            }),
          ),
          [{ workflow: "kid", status: "completed", parentStep: "kid", result: null }],
        );
        assert.equal(
          (yield* workflows.waitFor(stopped.runId, status("completed"))).result,
          "stopped: nothing to do",
        );

        const held = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.detail === "kid");
        const child = yield* heldKid;
        yield* workflows.cancel(held.runId, "not needed");
        assert.equal((yield* workflows.get(child.runId)).run.status, "cancelled");

        // A kid cancelled by itself is an outcome its parent hears, not a failure.
        const second = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h2" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "kid");
        const lone = yield* heldKid;
        yield* workflows.cancel(lone.runId, "changed my mind");
        assert.equal(
          (yield* workflows.waitFor(second.runId, status("completed"))).result,
          "cancelled: changed my mind",
        );

        const spawner = yield* workflows.start("spawner", {}, { idempotencyKey: "sp" });
        const spawned = (yield* workflows.waitFor(spawner.runId, status("completed")))
          .result as ReadonlyArray<string>;
        assert.equal(spawned.length, 2);
        for (const runId of spawned) {
          assert.equal((yield* workflows.waitFor(runId, status("completed"))).result, "grown");
        }

        // A name taken twice pauses the run before the kid it names is started.
        const clash = yield* workflows.start("clash", {}, { idempotencyKey: "c" });
        assert.include(
          (yield* workflows.waitFor(clash.runId, status("paused"))).detail ?? "",
          'named "kid"',
        );
        assert.deepStrictEqual(
          (yield* workflows.list()).filter((run) => run.parentRunId === clash.runId),
          [],
        );
        const byName = yield* workflows.start("clash", { byName: true }, { idempotencyKey: "n" });
        assert.include(
          (yield* workflows.waitFor(byName.runId, status("paused"))).detail ?? "",
          "invoke takes the workflow definition, not its name",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancel cut off midway still tells the run that invoked it", () =>
  Effect.gen(function* () {
    // The cancel is cut off where it stops the run's steps, as a client that went away would.
    const reached = yield* Deferred.make<void>();
    let first = true;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          stepsCancelled: (...args) => {
            if (!first) return real.stepsCancelled(...args);
            first = false;
            return Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
          },
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const parent = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h" });
        yield* workflows.waitFor(parent.runId, (run) => run.detail === "kid");
        const kid = (yield* workflows.list({})).find((run) => run.workflow === "kid");
        yield* workflows.waitFor(kid!.runId, status("waiting"));
        const cancelling = yield* Effect.forkChild(workflows.cancel(kid!.runId, "changed my mind"));
        yield* Deferred.await(reached);
        yield* Fiber.interrupt(cancelling);
        assert.equal(
          (yield* workflows.waitFor(parent.runId, status("completed"))).result,
          "cancelled: changed my mind",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("honors the step deadline while a restarted agent turn is still running", () =>
  Effect.gen(function* () {
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const continuation = yield* Deferred.make<AgentResult>();
    const waiting = yield* Deferred.make<void>();
    const agents = WorkflowAgents.of({
      start: () => Effect.die("the agent already started"),
      // Waiting for the original follows its still-running restart continuation.
      result: () =>
        Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(continuation)),
      // A stop by the original turn's ID sees that the original already ended.
      interrupt: () => Effect.succeed("ended"),
    });
    const settling = yield* settleTurn({
      agent: {
        step: "write",
        turn: { threadId: "thread-1", turnId: "original" },
        startedAt,
        timeoutMs: 60_000,
        owesOutput: false,
        onFailure: "return",
      },
    }).pipe(
      Effect.provideService(WorkflowAgents, agents),
      Effect.timeoutOption("2 minutes"),
      Effect.forkChild,
    );
    yield* Deferred.await(waiting);
    yield* TestClock.adjust("2 minutes");
    const end = Option.getOrUndefined(yield* Fiber.join(settling));
    expect(end && "result" in end ? end.result.ending : undefined).toBe("stopped");
  }),
);

it.effect("two agents run side by side, and one past its time limit is stopped", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start("pair", {}, { idempotencyKey: "p" });
        // Both have started before either has ended.
        yield* agents.started(run.runId, "left/0");
        yield* agents.started(run.runId, "right/0");
        yield* agents.end(run.runId, "left/0", { reply: "done" });
        // The right one never answers. Its minute passes, and a stop that cannot get through
        // pauses the run without giving the turn up, so the next try stops it.
        agents.refuseStops(3);
        const refused = yield* workflows.waitFor(run.runId, status("paused"));
        assert.include(refused.detail ?? "", "the link is down");
        assert.equal(agents.interrupted.length, 0);
        const paused = yield* workflows.waitFor(
          run.runId,
          (current) => current.status === "paused" && current.detail !== refused.detail,
        );
        assert.include(paused.detail ?? "", "it was not done after 1m");
        assert.equal(agents.interrupted.length, 1);
        const { steps } = yield* workflows.get(run.runId);
        assert.deepStrictEqual(steps.map((step) => [step.name, step.status]).toSorted(), [
          ["left", "completed"],
          ["right", "failed"],
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a continued thread keeps how it started", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start(
          "fix",
          { project: "p1", reshape: true },
          { idempotencyKey: "r1" },
        );
        yield* agents.started(run.runId, "write/0");
        yield* agents.end(run.runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(run.runId, (current) => current.detail === "merge");
        yield* workflows.signal(
          { runId: run.runId, wait: "merge" },
          { choice: "Merge" },
          { id: "m" },
        );
        const paused = yield* workflows.waitFor(run.runId, status("paused"));
        assert.include(paused.detail ?? "", "Drop `model`");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an agent step in a linked environment keeps its thread there", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start(
          "fix",
          { project: "/work/app", environment: "env-b" },
          { idempotencyKey: "e1" },
        );
        const write = yield* agents.started(run.runId, "write/0");
        assert.equal(write.environment, "env-b");
        yield* agents.end(run.runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(run.runId, status("waiting"));
        yield* workflows.signal(
          { runId: run.runId, wait: "merge" },
          { choice: "Merge" },
          { id: "m1" },
        );

        // The step that continues the thread names no environment: the thread carries it.
        const land = yield* agents.started(run.runId, "land/0");
        assert.equal(land.environment, "env-b");
        assert.equal(land.thread, "thread-1");
        yield* workflows.waitFor(run.runId, (current) => current.detail === "agent land");
        const { steps } = yield* workflows.get(run.runId);
        assert.deepStrictEqual(
          steps.filter((step) => step.kind === "agent").map((step) => step.environmentId),
          ["env-b", "env-b"],
        );
        yield* workflows.cancel(run.runId, "not needed");
        // Only the step's own turn: someone else's turn on that thread is left alone.
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: "thread-1", environment: "env-b", turnId: `${run.runId}/land/0` },
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("stops a cancelled workflow's agent when its linked environment returns", () =>
  Effect.gen(function* () {
    let online = true;
    let workerStatus = "idle";
    let deliveredStops = 0;
    const { boot, agents } = yield* harness(undefined, ({ service }) => ({
      ...service,
      start: (input) =>
        Effect.tap(service.start(input), () => Effect.sync(() => (workerStatus = "working"))),
      interrupt: (turn) =>
        Effect.suspend(() => {
          if (!online) return Effect.fail(new WorkflowAgentError({ reason: "the link is down" }));
          if (turn.environment !== "env-b" || !turn.turnId?.endsWith("/write/0")) {
            return Effect.succeed("ended" as const);
          }
          workerStatus = "stopped";
          deliveredStops++;
          return Effect.succeed("stopped" as const);
        }),
    }));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "fix",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "offline-cancel" },
        );
        yield* agents.started(runId, "write/0");
        yield* workflows.waitFor(runId, (run) => run.detail === "agent write");
        online = false;
        yield* workflows.cancel(runId);
        assert.equal((yield* workflows.get(runId)).run.status, "cancelled");
        yield* workflows.sweep;
        yield* TestClock.adjust("20 minutes");
        online = true;
        yield* workflows.sweep;
        assert.equal(workerStatus, "stopped");
        yield* workflows.sweep;
        assert.equal(deliveredStops, 1);
        assert.equal(
          (yield* workflows.get(runId)).steps.find((step) => step.name === "write")?.status,
          "failed",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancelling a run stops its agent, and a turn a person stopped is not tried again", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const cancelled = yield* workflows.start(
          "fix",
          { project: "p1" },
          { idempotencyKey: "x1" },
        );
        yield* agents.started(cancelled.runId, "write/0");
        yield* workflows.waitFor(cancelled.runId, (run) => run.detail === "agent write");
        const { steps } = yield* workflows.get(cancelled.runId);
        yield* workflows.cancel(cancelled.runId, "not needed");
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: steps[0]?.threadId ?? "no thread", turnId: `${cancelled.runId}/write/0` },
        ]);

        const stopped = yield* workflows.start("fix", { project: "p1" }, { idempotencyKey: "x2" });
        yield* agents.started(stopped.runId, "write/0");
        yield* agents.end(stopped.runId, "write/0", { ending: "stopped", detail: "interrupted" });
        const paused = yield* workflows.waitFor(stopped.runId, status("paused"));
        assert.include(paused.detail ?? "", "stopped");
        // Resuming is the person saying go on: the next round starts.
        yield* workflows.resume(stopped.runId);
        yield* agents.started(stopped.runId, "write/1");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher is sent the runs again when one changes", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        assert.deepStrictEqual([first.runs, first.questions], [[], []]);
        // What exists is listed before anything has run, with what starts it.
        assert.deepInclude(first.workflows, {
          name: "inbound",
          version: 1,
          triggers: ["webhook push"],
        });
        const { runId } = yield* workflows.start(
          "review",
          { change: "c9", timeout: "1 hour" },
          { idempotencyKey: "c9" },
        );
        const seen = yield* Workflows.wholeLists(workflows.watch).pipe(
          Stream.filter((snapshot) => snapshot.runs.some((run) => run.status === "waiting")),
          Stream.runHead,
        );
        assert.deepStrictEqual(
          Option.getOrThrow(seen).runs.map((run) => run.runId),
          [runId],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a schedule starts one run when it is due, and one for all the times a restart missed",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      const nightly = (workflows: Workflows.Workflows["Service"]) =>
        Effect.map(workflows.list(), (runs) => runs.filter((run) => run.workflow === "nightly"));
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // The first look only notes when it is next due.
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* nightly(workflows), []);
          // A start that fails is tried again, not passed over for the next time it is due.
          ticks.refused = true;
          yield* TestClock.adjust("61 minutes");
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* nightly(workflows), []);
          ticks.refused = false;
          yield* workflows.sweep;
          yield* workflows.sweep;
          const [run] = yield* nightly(workflows);
          assert.equal((yield* nightly(workflows)).length, 1);
          const done = yield* workflows.waitFor(run!.runId, status("completed"));
          assert.match(String(done.result), /^1970-01-01T01:/);
        }),
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          yield* workflows.sweep;
          assert.equal((yield* nightly(workflows)).length, 2);
        }),
      );
      // Taken out of the file and put back long after it was due: due one interval from then.
      const others = triggered.filter((definition) => definition.name !== "nightly");
      yield* boot(
        Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep),
        others,
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          yield* workflows.sweep;
          assert.equal((yield* nightly(workflows)).length, 2);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue opened after the workflow loaded starts one run, which can comment on it", () =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.andThen(
              Effect.sync(() => starts.push(run.idempotencyKey)),
              real.runStarted(run),
            ),
        }),
      ),
    );
    const { boot, forge } = yield* harness(store);
    const triaged = (workflows: Workflows.Workflows["Service"]) =>
      Effect.map(workflows.list(), (runs) => runs.filter((run) => run.workflow === "triage"));
    forge.open.push(issueAt("1", "1969-12-31T23:00:00.000Z"));
    // Before the mark too, written the way some hosts write a time.
    forge.open.push(issueAt("3", "1970-01-01T00:30:00+01:00"));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The first look only notes the time: what was there already starts nothing.
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        // One the workflow turns down comes first, and does not hold back the one after it.
        forge.open.push({ ...issueAt("bad", "1970-01-01T00:00:30.000Z"), title: 5 } as never);
        forge.open.push(issueAt("2", "1970-01-01T00:01:00.000Z"));
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const [run, ...others] = yield* triaged(workflows);
        assert.deepStrictEqual(others, []);
        const done = yield* workflows.waitFor(run!.runId, status("completed"));
        assert.equal(done.result, "#2");
        assert.deepStrictEqual(forge.comments, ["2: Looking at Issue 2."]);
        // The issue that started the run is the one its step commented on.
        assert.deepStrictEqual(
          (yield* workflows.get(run!.runId)).references.map(
            ({ kind, title, state, steps, origin }) => ({ kind, title, state, steps, origin }),
          ),
          [{ kind: "issue", title: "Issue 2", state: "open", steps: ["thank"], origin: "trigger" }],
        );
        // A later look still lists it, and leaves the run it has alone.
        const before = starts.length;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        assert.deepStrictEqual(starts.slice(before), []);
        assert.deepStrictEqual(forge.asked.at(-1), {
          project: PROJECT,
          state: "all",
          sort: "created",
          limit: 100,
          labels: ["bug"],
          query: undefined,
        });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue trigger's start cut off before the engine got it runs after a restart", () =>
  Effect.gen(function* () {
    let cutOff = true;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) => ({
        ...real,
        runStarted: (run: Parameters<typeof real.runStarted>[0]) =>
          Effect.tap(real.runStarted(run), () => {
            if (run.workflow !== "triage" || !cutOff) return Effect.void;
            cutOff = false;
            return Effect.die("the server stopped before dispatch");
          }),
      })),
    );
    const { boot, forge, clock } = yield* harness(store);
    const trigger = triage.triggers.find((trigger) => trigger.kind === "issues");
    if (trigger?.kind !== "issues") throw new Error("triage watches issues");
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* clock.close;
        yield* workflows.sweep;
        const issue = issueAt("1", DateTime.formatIso(yield* DateTime.now));
        forge.open.push(issue);
        yield* Effect.exit(
          workflows.start("triage", issue, {
            idempotencyKey: `trigger:triage/${trigger.id}:${issue.url}`,
          }),
        );
        const [run] = yield* workflows.list();
        expect(run?.status).toBe("running");
        expect((yield* workflows.get(run!.runId)).steps).toEqual([]);
        yield* clock.open;
      }),
      [triage],
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const [run] = yield* workflows.list();
        yield* workflows.waitFor(run!.runId, status("completed"));
      }),
      [triage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pull request opened behind hundreds of recently updated ones still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const review = workflow(
      "review",
      {
        version: 1,
        payload: PullRequest,
        returns: Schema.Number,
        triggers: [pullRequests.opened({ project: PROJECT, query: "billing" })],
      },
      (pullRequest) => Effect.succeed(pullRequest.number),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        // A newer one is read first; it must not move the mark past the one behind the old ones.
        forge.openPullRequests.push(
          pullRequestAt(4000, "1970-01-01T00:01:50.000Z", "1970-01-01T00:01:50.000Z"),
          {
            ...pullRequestAt(1000, "1970-01-01T00:01:00.000Z", "1970-01-01T00:01:00.000Z"),
            title: "Billing retries",
          },
          {
            ...pullRequestAt(2000, "1970-01-01T00:01:45.000Z", "1970-01-01T00:01:45.000Z"),
            title: "Billing retries",
          },
          decodePullRequest({
            ...pullRequestAt(3000, "1969-12-01T00:00:00.000Z", "1969-12-01T00:00:00.000Z"),
            provider: "gitlab",
            host: "gitlab.com",
            repository: "me/docs",
            url: "https://gitlab.com/me/docs/-/merge_requests/3000",
          }),
        );
        for (let number = 1; number <= 600; number++) {
          forge.openPullRequests.push(
            pullRequestAt(number, "1969-12-01T00:00:00.000Z", "1970-01-01T00:01:30.000Z"),
          );
        }
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), [1000, 2000]);
      }),
      [review],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a cut-off run cancelled while the sweep hands it over is cleaned up after its step",
  () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      const made = workflow(
        "made",
        {
          version: 1,
          payload: Schema.Struct({}),
          onEnd: () => Effect.sync(() => events.push("removed")),
        },
        () =>
          Effect.andThen(
            step(
              "make",
              { returns: Schema.Void },
              Effect.asVoid(Effect.sync(() => events.push("made"))),
            ),
            wait("hold", { returns: Schema.Null }),
          ),
      );
      let cutOff = true;
      // The hand-off's read of the row is held until the test lets it go.
      let gate: "off" | "armed" | "held" = "off";
      const handing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) => ({
          ...real,
          runStarted: (run: Parameters<typeof real.runStarted>[0]) =>
            Effect.tap(real.runStarted(run), () => {
              if (!cutOff) return Effect.void;
              cutOff = false;
              return Effect.die("the server stopped before dispatch");
            }),
          run: (runId: string) => {
            if (gate !== "armed") return real.run(runId);
            gate = "held";
            return Effect.andThen(
              Effect.andThen(Deferred.succeed(handing, undefined), Deferred.await(release)),
              real.run(runId),
            );
          },
          runEnded: (...args: Parameters<typeof real.runEnded>) =>
            Effect.tap(real.runEnded(...args), () => Deferred.succeed(ended, undefined)),
        })),
      );
      const { boot } = yield* harness(store);
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* Effect.exit(workflows.start("made", {}, { idempotencyKey: "made" }));
          const [run] = yield* workflows.list();
          return run!.runId;
        }),
        [made],
      );
      gate = "armed";
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* Deferred.await(handing);
          const cancelled = yield* Effect.forkChild(workflows.cancel(runId));
          // Ended now, the cancel's cleanup could finish before the engine has the run to stop.
          const endedEarly = yield* Deferred.await(ended).pipe(Effect.timeoutOption("5 seconds"));
          expect(Option.isNone(endedEarly)).toBe(true);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(cancelled);
          yield* workflows.watch.pipe(
            Stream.mapEffect(() => workflows.get(runId)),
            Stream.filter((run) =>
              run.steps.some((step) => step.name === "onEnd" && step.status === "completed"),
            ),
            Stream.runHead,
          );
          expect(events.at(-1)).toBe("removed");
        }),
        [made],
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an unrepresentable workflow interval does not block a healthy schedule", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00Z"));
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const swept = yield* Effect.exit(workflows.sweep);
        assert.isTrue(
          Exit.isSuccess(swept),
          Exit.isFailure(swept) ? Cause.pretty(swept.cause) : "",
        );
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        assert.deepStrictEqual(
          new Set((yield* workflows.list()).map((run) => run.workflow)),
          new Set(["healthy"]),
        );
      }),
      (
        [
          ["oversized", every("20000000 weeks")],
          ["healthy", every("1 minute")],
        ] as const
      ).map(([name, trigger]) =>
        workflow(name, { version: 1, payload: Tick, triggers: [trigger] }, () => Effect.void),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an interval workflow that starts late keeps its later times", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    const swept = boot(
      Effect.gen(function* () {
        yield* (yield* Workflows.Workflows).sweep;
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ next_at: string }>`SELECT next_at FROM workflow_triggers`;
        return Date.parse(row!.next_at);
      }).pipe(Effect.provide(database)),
      [
        workflow(
          "tick",
          { version: 1, payload: Tick, triggers: [every("10 minutes")] },
          () => Effect.void,
        ),
      ] as never,
    );
    const first = yield* swept;
    yield* TestClock.setTime(first + 3 * 60_000);
    assert.equal((yield* swept) - first, 10 * 60_000);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pull request in a temporarily unreadable repository still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const review = workflow(
      "review",
      {
        version: 1,
        payload: PullRequest,
        returns: Schema.Number,
        triggers: [pullRequests.opened({ project: PROJECT })],
      },
      (pullRequest) => Effect.succeed(pullRequest.number),
    );
    const older = decodePullRequest({
      ...pullRequestAt(1000, "1970-01-01T00:01:00.000Z", "1970-01-01T00:01:00.000Z"),
      provider: "gitlab",
      host: "gitlab.com",
      repository: "me/docs",
      url: "https://gitlab.com/me/docs/-/merge_requests/1000",
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        forge.unreadablePullRequestRepositories.add(older.repository);
        forge.openPullRequests.push(
          older,
          pullRequestAt(2000, "1970-01-01T00:01:45.000Z", "1970-01-01T00:01:45.000Z"),
        );
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        assert.lengthOf(runs, 1);
        assert.equal((yield* workflows.waitFor(runs[0]!.runId, status("completed"))).result, 2000);
      }),
      [review],
    );

    forge.unreadablePullRequestRepositories.delete(older.repository);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), [1000, 2000]);
      }),
      [review],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue in a temporarily unreadable tracker scope still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const triage = workflow(
      "triage",
      {
        version: 1,
        payload: Issue,
        returns: Schema.String,
        triggers: [issues.opened({ project: PROJECT })],
      },
      (issue) => Effect.succeed(issue.key),
    );
    const older = decodeIssue({
      ...issueAt("1000", "1970-01-01T00:01:00.000Z"),
      tracker: "linear",
      host: "linear.app",
      scope: "ENG",
      url: "https://linear.app/me/issue/ENG-1000",
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        forge.unreadableIssueScopes.add(older.scope);
        forge.open.push(older, issueAt("2000", "1970-01-01T00:01:45.000Z"));
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        assert.lengthOf(runs, 1);
        assert.equal(
          (yield* workflows.waitFor(runs[0]!.runId, status("completed"))).result,
          "2000",
        );
      }),
      [triage],
    );

    forge.unreadableIssueScopes.delete(older.scope);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), ["1000", "2000"]);
      }),
      [triage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait on a pull request ends when its checks have, and says how", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "land",
          { url: forge.pullRequest.url },
          { idempotencyKey: "pr-7" },
        );
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.sweep;
        assert.equal((yield* workflows.waitFor(runId, () => true)).status, "waiting");
        // Not a question for anyone: nothing waits on a person.
        assert.deepStrictEqual(yield* workflows.questions, []);
        forge.pullRequest.checks[0]!.status = "success";
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "passing");
        // Each look kept it on the wait's step, and the replay after the wake added nothing.
        assert.deepStrictEqual(
          (yield* workflows.get(runId)).references.map(({ kind, steps, state }) => ({
            kind,
            steps,
            state,
          })),
          [{ kind: "pullRequest", steps: ["checks"], state: "open" }],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step or sleep with an option it cannot read says which and what it takes", () =>
  Effect.gen(function* () {
    assert.throws(
      () =>
        step(
          "push",
          { returns: Schema.Void, retry: { times: 2, shedule: 1 } as never },
          Effect.void,
        ),
      'step("push")\'s retry does not take `shedule`',
    );
    const slept = yield* Effect.exit(sleep("z", "soon" as never) as unknown as Effect.Effect<void>);
    assert.include(
      String(Exit.isFailure(slept) ? Cause.squash(slept.cause) : ""),
      'sleep("z") cannot read "soon" as a duration. Write one such as "5 minutes".',
    );
  }),
);

it("hooks of different workflows never share an id", () => {
  assert.notEqual(Workflows.hookId("a.b", "c"), Workflows.hookId("a", "b.c"));
  assert.equal(Workflows.hookId("inbound", "push"), "wf-inbound.push");
});

it("every accepts bigint nanoseconds and rejects short or infinite workflow intervals", () => {
  assert.deepStrictEqual(every(60_000_000_000n), every("1 minute"));
  assert.throws(() => every(1_000n), /^every\(1000n\) is shorter than the shortest, one minute\.$/);
  assert.throws(() => every("Infinity"), /^every\("Infinity"\) needs a finite interval\.$/);
});

it("a workflow refuses two daily schedules that fire at the same times", () => {
  const twice = /^workflow\("standup"\) lists the same schedule twice\. List it once\.$/;
  const refused = (...triggers: ReadonlyArray<ReturnType<typeof daily>>) =>
    assert.throws(() => checkTriggers("standup", triggers), twice);
  refused(daily("9:00"), daily("09:00"));
  refused(daily("09:00"), daily("09:00", { weekdays: [] }));
  refused(daily("09:00"), daily("09:00", { weekdays: [6, 5, 4, 3, 2, 1, 0] }));
  refused(daily("09:00", { weekdays: [3, 1, 1] }), daily("09:00", { weekdays: [1, 3] }));
  checkTriggers("standup", [daily("09:00", { weekdays: [1] }), daily("09:00")]);
});

it.effect("a daily workflow summary lists weekdays only when restricted", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const definitions = [
      ["empty", daily("09:00", { weekdays: [] })],
      ["omitted", daily("09:00")],
      ["restricted", daily("09:00", { weekdays: [1, 3] })],
      ["repeated", daily("09:00", { weekdays: [3, 1, 1] })],
      ["everyDay", daily("09:00", { weekdays: [6, 5, 4, 3, 2, 1, 0] })],
    ] as const;
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const snapshot = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        const summaries = Object.fromEntries(
          snapshot.workflows.map(({ name, triggers }) => [name, triggers]),
        );
        assert.deepStrictEqual(summaries, {
          empty: ["daily at 09:00"],
          omitted: ["daily at 09:00"],
          restricted: ["daily at 09:00 on Mon, Wed"],
          repeated: ["daily at 09:00 on Mon, Wed"],
          everyDay: ["daily at 09:00"],
        });
      }),
      definitions.map(([name, trigger]) =>
        workflow(name, { version: 1, payload: Tick, triggers: [trigger] }, () => Effect.void),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("a workflow refuses two issue triggers whose labels differ only by repetition", () => {
  assert.throws(
    () =>
      checkTriggers("triage", [
        issues.opened({ project: "p", labels: ["bug"] }),
        issues.opened({ project: "p", labels: ["bug", "bug"] }),
      ]),
    /^workflow\("triage"\) lists the same trigger twice\. List it once\.$/,
  );
  checkTriggers("triage", [
    issues.opened({ project: "p", labels: ["bug"] }),
    issues.opened({ project: "p", labels: ["bug", "ui"] }),
  ]);
});

it.effect("a daily schedule written another way after a restart keeps its next time and runs", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    const db = <A, E>(query: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
      Effect.flatMap(SqlClient.SqlClient, query).pipe(Effect.provide(database));
    const standup = (...written: Parameters<typeof daily>) =>
      [
        workflow(
          "standup",
          { version: 1, payload: Tick, triggers: [daily(...written)] },
          () => Effect.void,
        ),
      ] as never;
    const swept = Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep).pipe(
      Effect.andThen(
        db((sql) => sql<{ idempotency_key: string }>`SELECT idempotency_key FROM workflow_runs`),
      ),
      Effect.map((runs) => runs.map((run) => run.idempotency_key)),
    );
    const saved = db(
      (sql) => sql<{ trigger_id: string; next_at: string }>`SELECT * FROM workflow_triggers`,
    );
    // Saved by a server from before ids stopped following the spelling.
    assert.deepStrictEqual(yield* boot(swept, standup("09:00")), []);
    const [first] = yield* saved;
    yield* db((sql) => sql`UPDATE workflow_triggers SET trigger_id = 'standup/daily:9:00:all'`);
    // Down until a minute past the time, which is within what a daily schedule catches up on.
    yield* TestClock.setTime(Date.parse(first!.next_at) + 60_000);
    const key = `trigger:standup/daily:9:00:all:${first!.next_at}`;
    assert.deepStrictEqual(yield* boot(swept, standup("09:00")), [key]);
    const [moved, ...others] = yield* saved;
    assert.deepStrictEqual(others, []);
    assert.equal(moved!.trigger_id, "standup/daily:9:00:all");
    assert.isAbove(Date.parse(moved!.next_at), Date.parse(first!.next_at));
    // A crash between the start and moving on left the time it had started: not started again.
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${first!.next_at}`);
    assert.deepStrictEqual(yield* boot(swept, standup(" 9:00", { weekdays: [] })), [key]);
    // Down across the next time and back five minutes into the one after: that one still starts.
    const dayAfter = DateTime.formatIso(
      DateTime.add(DateTime.makeUnsafe(first!.next_at), { days: 2 }),
    );
    yield* TestClock.setTime(Date.parse(dayAfter) + 5 * 60_000);
    assert.sameMembers(yield* boot(swept, standup("09:00")), [
      key,
      `trigger:standup/daily:9:00:all:${dayAfter}`,
    ]);
    // Saved an hour's zone to the east, a time moves to 09:00 here instead of starting early.
    const [upcoming] = yield* saved;
    const early = DateTime.formatIso(
      DateTime.subtract(DateTime.makeUnsafe(upcoming!.next_at), { hours: 1 }),
    );
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${early}`);
    yield* TestClock.setTime(Date.parse(early) + 60_000);
    assert.lengthOf(yield* boot(swept, standup("09:00")), 2);
    assert.deepStrictEqual(yield* saved, [upcoming!]);
    // If its run had started before a crash, 09:00 here is that same run, not a second one.
    const earlyKey = `trigger:standup/daily:9:00:all:${early}`;
    yield* db(
      (sql) => sql`UPDATE workflow_runs SET idempotency_key = ${earlyKey}
        WHERE idempotency_key = ${key}`,
    );
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${early}`);
    assert.lengthOf(yield* boot(swept, standup("09:00")), 2);
    yield* TestClock.setTime(Date.parse(upcoming!.next_at) + 60_000);
    assert.lengthOf(yield* boot(swept, standup("09:00")), 2);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the sweep deletes skipped runs past the number the settings keep", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const [hook] = yield* workflows.hooks;
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (body: string, delivery: string) =>
          Effect.map(
            workflows.deliver({
              hookId: hookId!,
              token: token!,
              request: { method: "POST", headers: { "x-delivery": delivery }, query: "", body },
            }),
            Option.getOrThrow,
          );
        const ping = yield* deliver("ping", "d1");
        yield* workflows.waitFor(ping.runId, status("skipped"));
        const hello = yield* deliver("hello", "d2");
        yield* workflows.waitFor(hello.runId, status("completed"));
        assert.isNull((yield* store.run(ping.runId))?.input_json);

        // Deleted once its engine journal is, which waits an hour after the run ends.
        yield* workflows.sweep;
        assert.isDefined(yield* store.run(ping.runId));
        yield* TestClock.adjust("2 hours");
        yield* workflows.sweep;
        assert.isUndefined(yield* store.run(ping.runId));
        assert.isDefined(yield* store.run(hello.runId));
        // A retry of the deleted run says so and starts nothing.
        const before = (yield* store.runs(undefined)).length;
        const retried = yield* workflows
          .deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers: { "x-delivery": "d1" }, query: "", body: "ping" },
          })
          .pipe(Effect.flip);
        assert.equal(retried._tag, "WorkflowInputError");
        assert.lengthOf(yield* store.runs(undefined), before);
      }),
    ).pipe(
      Effect.provide(
        ServerSettings.ServerSettingsService.layerTest({ workflowSkippedRunsKept: 0 }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("an issue trigger keeps its labels when the caller's array changes", () => {
  const labels = ["bug", "urgent"];
  const trigger = issues.opened({ project: PROJECT, labels });
  labels.splice(0, labels.length, "docs");
  assert.deepStrictEqual(trigger, {
    kind: "issues",
    id: JSON.stringify(["issues", PROJECT, ["bug", "urgent"], ""]),
    project: PROJECT,
    labels: ["bug", "urgent"],
  });
});

it.effect("does not run an issue trigger again after its skipped run is pruned", () =>
  Effect.gen(function* () {
    const definition = workflow(
      "skip-issue",
      { version: 1, payload: Issue, triggers: [issues.opened({ project: PROJECT })] },
      (issue) =>
        Effect.gen(function* () {
          yield* step("comment", { returns: Schema.Void }, issues.comment(issue, "Checking."));
          return yield* skip("does not need work");
        }),
    );
    const { boot, forge } = yield* harness();
    yield* Effect.gen(function* () {
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          forge.open.push(issueAt("1", "1970-01-01T00:01:00Z"));
          yield* TestClock.adjust("2 minutes");
          yield* workflows.sweep;
          const [run] = yield* workflows.list();
          yield* workflows.waitFor(run!.runId, status("skipped"));
          // An empty poll leaves the cursor behind the run, and the sweep prunes it.
          forge.open.length = 0;
          yield* TestClock.adjust("2 hours");
          yield* workflows.sweep;
          assert.lengthOf(yield* workflows.list(), 0);
        }),
        [definition],
      );
      forge.open.push(issueAt("1", "1970-01-01T00:01:00Z"), issueAt("2", "1970-01-01T00:01:00Z"));
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          const runs = yield* workflows.list();
          assert.lengthOf(runs, 1);
          yield* workflows.waitFor(runs[0]!.runId, status("skipped"));
          assert.deepStrictEqual(forge.comments, ["1: Checking.", "2: Checking."]);
        }),
        [definition],
      );
    }).pipe(
      Effect.provide(
        ServerSettings.ServerSettingsService.layerTest({ workflowSkippedRunsKept: 0 }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a request to a hook starts a run, its retry is the same run, and a bad token none", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const request = (body: string, delivery: string) => ({
      method: "POST",
      headers: { "x-delivery": delivery },
      query: "",
      body,
    });
    const token = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [hook] = yield* workflows.hooks;
        assert.equal(hook?.workflow, "inbound");
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (body: string, delivery: string, withToken = token!) =>
          workflows.deliver({
            hookId: hookId!,
            token: withToken,
            request: request(body, delivery),
          });

        assert.isTrue(Option.isNone(yield* deliver("hello", "d1", "not the token")));
        const first = Option.getOrThrow(yield* deliver("hello", "d1"));
        assert.deepStrictEqual(Option.getOrThrow(yield* deliver("hello", "d1")), first);
        const done = yield* workflows.waitFor(first.runId, status("completed"));
        assert.equal(done.result, "hello");

        const ping = Option.getOrThrow(yield* deliver("ping", "d2"));
        const skipped = yield* workflows.waitFor(ping.runId, status("skipped"));
        assert.equal(skipped.detail, "only a ping");

        const send = (headers: Record<string, string>, body: string) =>
          workflows.deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers, query: "", body },
          });
        // With no key from the workflow, the id the sender keeps on its retry makes it one run.
        const github = { "x-github-delivery": "g1" };
        const sent = Option.getOrThrow(yield* send(github, "{}"));
        assert.deepStrictEqual(Option.getOrThrow(yield* send(github, "{}")), sent);
        // A key the workflow cannot read off the request turns the request down.
        const unreadable = yield* send({}, "not json").pipe(Effect.flip);
        assert.equal(unreadable._tag, "WorkflowInputError");
        return token;
      }),
    );
    // The URL a sender was given still works after a restart.
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.isTrue((yield* workflows.hooks)[0]?.path.endsWith(`/${token}`));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a hook starts sixty runs a minute; a retry of one it started still answers", () =>
  Effect.gen(function* () {
    const { boot, clock } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [hook] = yield* workflows.hooks;
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (delivery: string) =>
          workflows.deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers: { "x-delivery": delivery }, query: "", body: "hi" },
          });
        // Time stands still, so every request falls in the same minute.
        yield* clock.close;
        const first = Option.getOrThrow(yield* deliver("d0"));
        for (let sent = 1; sent < 60; sent++) yield* deliver(`d${sent}`);
        const refused = yield* deliver("d60").pipe(Effect.flip);
        assert.equal(refused._tag, "WorkflowHookBusyError");
        assert.deepStrictEqual(Option.getOrThrow(yield* deliver("d0")), first);
        yield* TestClock.adjust("1 minute");
        assert.isTrue(Option.isSome(yield* deliver("d60")));
        yield* clock.open;
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step finds runs by their key, wakes everyone at a key, and cancels another run", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const visit = (key: string, at: string) =>
          workflows.start("gate", { gate: at }, { idempotencyKey: key });
        const keeper = Effect.fn(function* (act: "look" | "page" | "open" | "dismiss" | "leave") {
          const run = yield* workflows.start("keeper", { act }, { idempotencyKey: act });
          return yield* workflows.waitFor(run.runId, status("completed", "paused"));
        });
        const [one, two, three] = yield* Effect.all([
          visit("visit/1", "north"),
          visit("visit/2", "north"),
          visit("visit/3", "south"),
        ]);
        // Not at a gate, and not started as a visit: none of the keeper's business.
        yield* workflows.start("review", { change: "north" }, { idempotencyKey: "other" });
        for (const run of [one, two, three]) yield* workflows.waitFor(run.runId, status("waiting"));

        assert.deepStrictEqual((yield* keeper("look")).result, [
          "visit/1 waiting",
          "visit/2 waiting",
          "visit/3 waiting",
        ]);
        assert.deepStrictEqual((yield* keeper("page")).result, {
          pages: 2,
          keys: ["visit/1", "visit/2", "visit/3"],
        });
        // The server's own list pages the same way.
        const listed = (yield* workflows.list({ limit: 500 })).map((run) => run.runId);
        const firstPage = yield* workflows.list({ limit: 2 });
        const rest = yield* workflows.list({ before: firstPage[1]!.runId, limit: 500 });
        assert.deepStrictEqual(
          [...firstPage, ...rest].map((run) => run.runId),
          listed,
        );
        assert.lengthOf(listed, 6);
        const unknown = yield* workflows
          .list({ before: "no-such-run", limit: 2 })
          .pipe(Effect.flip);
        assert.equal(unknown._tag, "WorkflowInputError");
        // Both at the north gate go through on one signal; the one at the south gate stays.
        assert.equal((yield* keeper("open")).result, 2);
        for (const run of [one, two]) {
          assert.equal((yield* workflows.waitFor(run.runId, status("completed"))).result, "go on");
        }
        assert.equal((yield* workflows.get(three.runId)).run.status, "waiting");

        yield* keeper("dismiss");
        const dismissed = (yield* workflows.get(three.runId)).run;
        assert.deepStrictEqual(
          [dismissed.status, dismissed.detail],
          ["cancelled", "the gate is closed"],
        );
        // A run ends itself with `stop`; cancelling itself would cut the cancel short.
        const left = yield* keeper("leave");
        assert.equal(left.status, "paused");
        assert.include(left.detail ?? "", "cannot cancel itself");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a withdrawn question ends unanswered, and its run goes on and can ask again", () =>
  Effect.gen(function* () {
    const looked = yield* Deferred.make<WorkflowStore.WorkflowStore["Service"]>();
    const release = yield* Deferred.make<void>();
    // Let the answer find the open question, then withdraw it before the answer can claim it.
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.gen(function* () {
        const real = yield* WorkflowStore.make;
        return WorkflowStore.WorkflowStore.of({
          ...real,
          waitAt: Effect.fnUntraced(function* (address) {
            const wait = yield* real.waitAt(address);
            if (wait?.name === "wanted" && (yield* Deferred.succeed(looked, real))) {
              yield* Deferred.await(release);
            }
            return wait;
          }),
        });
      }),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("wanting", {}, { idempotencyKey: "w1" });
        yield* workflows.waitFor(runId, (run) => run.detail === "wanted");
        const withdrawer = Effect.fn(function* (key: string, name: string) {
          const run = yield* workflows.start(
            "withdrawer",
            { run: runId, name },
            { idempotencyKey: key },
          );
          const ended = yield* workflows.waitFor(run.runId, status("completed"));
          return [ended.result, run.runId] as const;
        });
        // A run withdraws it from a step; the step that asked records who and why.
        const answer = yield* Effect.forkChild(
          workflows.answer(runId, "wanted", { choice: "Yes" }),
        );
        const kept = yield* Deferred.await(looked);
        const [withdrawn, by] = yield* withdrawer("x1", "wanted");
        assert.equal(withdrawn, "withdrawn");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(answer);
        assert.isUndefined(yield* kept.mailNext([{ runId, wait: "wanted" }]));
        yield* workflows.waitFor(runId, (run) => run.detail === "again");
        assert.deepStrictEqual(
          (yield* workflows.questions).map((question) => question.name),
          ["again"],
        );
        const asked = (yield* workflows.get(runId)).steps.find((step) => step.name === "wanted");
        assert.deepStrictEqual(
          [asked?.status, asked?.detail, asked?.result],
          [
            "completed",
            `withdrawn by run ${by}: settled elsewhere`,
            { withdrawn: { by: `run ${by}`, reason: "settled elsewhere" } },
          ],
        );
        // Already gone, so nothing to withdraw; a question that is still open is withdrawn once.
        assert.equal((yield* withdrawer("x2", "wanted"))[0], "not_open");
        assert.equal(yield* workflows.withdraw(runId, "again", { by: "t3 CLI" }), "withdrawn");
        assert.equal(yield* workflows.withdraw(runId, "again", { by: "t3 CLI" }), "not_open");
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "never");
        const again = (yield* workflows.get(runId)).steps.find((step) => step.name === "again");
        assert.equal(again?.detail, "withdrawn by t3 CLI");
        assert.deepStrictEqual(again?.result, { withdrawn: { by: "t3 CLI", reason: null } });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher sees a question leave when it is withdrawn while its run is paused", () =>
  Effect.gen(function* () {
    const { failures, latch, boot } = yield* harness();
    yield* Ref.set(failures, 1);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("doubting", {}, { idempotencyKey: "d1" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "sure");
        yield* Deferred.succeed(latch.bad, undefined);
        yield* workflows.waitFor(runId, status("paused"));
        // Subscribed once the run is paused: nothing else about it changes from here on.
        const listed = yield* Deferred.make<ReadonlyArray<string>>();
        const left = yield* Workflows.wholeLists(workflows.watch).pipe(
          Stream.map((list) => list.questions.map((question) => question.name)),
          Stream.tap((names) => Deferred.succeed(listed, names)),
          Stream.drop(1),
          Stream.filter((names) => names.length === 0),
          Stream.runHead,
          Effect.timeoutOption("30 seconds"),
          Effect.forkScoped,
        );
        assert.deepStrictEqual(yield* Deferred.await(listed), ["sure"]);
        assert.equal(yield* workflows.withdraw(runId, "sure", { by: "t3 CLI" }), "withdrawn");
        // The paused run is not woken, so the claim itself has to be what tells the watcher.
        assert.deepStrictEqual(Option.flatten(yield* Fiber.join(left)), Option.some([]));
        assert.equal((yield* workflows.get(runId)).run.status, "paused");
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a run that pauses while an answer is being delivered gets the answer on its resume",
  () =>
    Effect.gen(function* () {
      // Between the wake's look at the run and its delivery, `bad` fails and pauses the run.
      let armed: string | undefined;
      let failBad: Effect.Effect<void> = Effect.void;
      const paused = yield* Deferred.make<void>();
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            waitSignalled: (runId, ...rest) =>
              Effect.tap(real.waitSignalled(runId, ...rest), (taken) =>
                Effect.sync(() => void (taken ? (armed = runId) : undefined)),
              ),
            runPaused: (runId, ...rest) =>
              Effect.andThen(real.runPaused(runId, ...rest), Deferred.succeed(paused, undefined)),
            run: (runId) =>
              Effect.flatMap(real.run(runId), (row) => {
                if (armed !== runId) return Effect.succeed(row);
                armed = undefined;
                return Effect.as(Effect.andThen(failBad, Deferred.await(paused)), row);
              }),
          }),
        ),
      );
      const { failures, latch, boot } = yield* harness(store);
      failBad = Deferred.succeed(latch.bad, undefined).pipe(Effect.asVoid);
      yield* Ref.set(failures, 1);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("doubting", {}, { idempotencyKey: "d1" });
          yield* workflows.waitFor(
            runId,
            (run) => run.status === "waiting" && run.detail === "sure",
          );
          yield* workflows.answer(runId, "sure", { choice: "Yes" });
          assert.equal((yield* workflows.waitFor(runId, status("paused"))).pauses, 1);
          // The engine replays it for the wake, but its failed step waits for the resume.
          // The resume runs `bad` again and delivers the answer the claim kept.
          yield* workflows.resume(runId);
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.deepStrictEqual(done.result, "1 Yes");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step of a paused run waits for the resume, even when the engine replays it", () =>
  Effect.gen(function* () {
    // The row is paused while the engine still runs, as when a wake preempts a failing step.
    let real: WorkflowStore.WorkflowStore["Service"] | undefined;
    let workEnded = false;
    const next = yield* Deferred.make<"looked" | "took">();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (made) => {
        real = made;
        return WorkflowStore.WorkflowStore.of({
          ...made,
          stepEnded: (runId, name, ...rest) =>
            Effect.tap(made.stepEnded(runId, name, ...rest), () =>
              Effect.sync(() => void (name === "work" ? (workEnded = true) : undefined)),
            ),
          run: (runId) =>
            Effect.tap(made.run(runId), () =>
              workEnded ? Deferred.succeed(next, "looked") : Effect.void,
            ),
          stepStarted: (runId, name, ...rest) =>
            Effect.andThen(
              name === "take" ? Deferred.succeed(next, "took") : Effect.void,
              made.stepStarted(runId, name, ...rest),
            ),
        });
      }),
    );
    const { counts, latch, boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "owned",
          { mode: "busy" },
          { idempotencyKey: "p" },
        );
        yield* Deferred.await(latch.entered);
        yield* real!.runPaused(runId, "work: a sibling failed");
        yield* Deferred.succeed(latch.release, undefined);
        // The next step looks at the run before it starts, and finds it paused.
        assert.equal(yield* Deferred.await(next), "looked");
        yield* workflows.resume(runId);
        assert.equal((yield* workflows.waitFor(runId, status("completed"))).status, "completed");
        assert.equal((yield* Ref.get(counts)).take, 1);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("about keeps the waiting run when 500 newer skipped runs are about the same item", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const issue = {
          projectId: "p1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "412",
          title: "Crash on save",
          url: "https://github.com/acme/app/issues/412",
        };
        const target = yield* workflows.start(
          "about",
          { subjects: [issue] },
          { idempotencyKey: "t" },
        );
        yield* workflows.waitFor(target.runId, status("waiting"));
        // Skipped runs about the same issue, all newer than the waiting one.
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
            INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key,
              title, status, pauses, started_at, updated_at, ended_at, held, tags_json,
              subject_kind, subject_key, subject_url, subject_json)
            SELECT 'skip-' || i, workflow, version, engine_tag, 'skip-' || i, title, 'skipped',
              0, '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z',
              '2999-01-01T00:00:00.000Z', 0, tags_json,
              subject_kind, subject_key, subject_url, subject_json
            FROM n, workflow_runs WHERE run_id = ${target.runId}
          `,
        ).pipe(Effect.provide(database));
        const about = yield* workflows.about({ subject: issue.url });
        assert.include(
          about.runs.map((run) => run.runId),
          target.runId,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a list by tag keeps the runs that did something apart from skipped ones", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start("sorter", { tags: ["pr"] }, { idempotencyKey: "kept" });
        yield* workflows.waitFor(run.runId, status("waiting"));
        // A trigger that skips most of what it brings: 500 newer skipped runs with the same tag.
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
            INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key,
              title, status, pauses, started_at, updated_at, ended_at, held, tags_json)
            SELECT 'skip-' || i, workflow, version, engine_tag, 'skip-' || i, title, 'skipped',
              0, '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z',
              '2999-01-01T00:00:00.000Z', 0, tags_json
            FROM n, workflow_runs WHERE run_id = ${run.runId}
          `,
        ).pipe(Effect.provide(database));
        assert.include(
          (yield* workflows.list({ tag: "pr" })).map((listed) => listed.runId),
          run.runId,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a list by tag shows a run once when it turns skipped between the two reads", () =>
  Effect.gen(function* () {
    const skipAfterRead = yield* Ref.make<string | undefined>(undefined);
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.gen(function* () {
        const real = yield* WorkflowStore.make;
        return WorkflowStore.WorkflowStore.of({
          ...real,
          runsWhere: (where) =>
            Effect.tap(real.runsWhere(where), () =>
              where.skippedTopLevel === false
                ? Effect.flatMap(Ref.getAndSet(skipAfterRead, undefined), (runId) =>
                    runId === undefined
                      ? Effect.void
                      : real.runEnded(runId, "skipped", "not applicable", null),
                  )
                : Effect.void,
            ),
        });
      }),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start("sorter", { tags: ["triage"] }, { idempotencyKey: "r" });
        yield* workflows.waitFor(run.runId, status("waiting"));
        yield* Ref.set(skipAfterRead, run.runId);
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "triage" })).map((listed) => [listed.runId, listed.status]),
          [[run.runId, "skipped"]],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("tags refuses a list with a gap in it", () => {
  // The same list `tags([, "pr"])` makes: a first entry that was never set.
  const gapped = new Array<string>(2);
  gapped[1] = "pr";
  assert.throws(() => tags(gapped), /tags takes one list of words/);
});

it.effect("questions carry their kind and runs their tags, and both can be filtered by", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const sort = (key: string, runTags: ReadonlyArray<string>, kind?: string) =>
          workflows.start(
            "sorter",
            { tags: runTags, ...(kind === undefined ? {} : { kind }) },
            { idempotencyKey: key },
          );
        const [feature, intended, plain] = yield* Effect.all([
          sort("a", ["pr", "backlog"], "feature"),
          sort("b", ["pr"], "intended"),
          sort("c", []),
        ]);
        for (const run of [feature, intended, plain]) {
          yield* workflows.waitFor(run.runId, status("waiting"));
        }
        const snapshot = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        // The page reads the labels and their order from what the workflow declares.
        assert.deepStrictEqual(
          snapshot.workflows.find((workflow) => workflow.name === "sorter")?.asks,
          [
            { kind: "feature", label: "Feature wanted?" },
            { kind: "intended", label: "Bug or intended?" },
          ],
        );
        assert.deepStrictEqual(
          snapshot.questions.map((question) => [question.runId, question.kind]),
          [
            [feature.runId, "feature"],
            [intended.runId, "intended"],
            [plain.runId, undefined],
          ],
        );
        assert.deepStrictEqual(
          [feature, intended, plain].map(
            (run) => snapshot.runs.find((listed) => listed.runId === run.runId)?.tags,
          ),
          [["pr", "backlog"], ["pr"], undefined],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "backlog" })).map((run) => run.runId),
          [feature.runId],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "pr", status: "completed" })).map((run) => run.runId),
          [],
        );
        const find = Effect.fn(function* (
          key: string,
          filter: { readonly kind?: string; readonly tag?: string },
        ) {
          const run = yield* workflows.start("finder", filter, { idempotencyKey: key });
          return (yield* workflows.waitFor(run.runId, status("completed", "paused"))).result;
        });
        assert.deepStrictEqual(yield* find("by-tag", { tag: "pr" }), ["a pr+backlog", "b pr"]);
        assert.deepStrictEqual(yield* find("by-kind", { kind: "intended" }), ["b pr"]);
        // Answered, the question is no longer open, so its run is no longer one of that kind.
        yield* workflows.answer(intended.runId, "sort", { choice: "Yes" });
        yield* workflows.waitFor(intended.runId, status("completed"));
        assert.deepStrictEqual(yield* find("by-kind-after", { kind: "intended" }), []);

        // A kind the workflow does not declare is asked all the same, and kept as it was written.
        const typo = yield* sort("d", [], "feture");
        yield* workflows.waitFor(typo.runId, status("waiting"));
        const after = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        assert.equal(
          after.questions.find((question) => question.runId === typo.runId)?.kind,
          "feture",
        );
        assert.deepStrictEqual(yield* find("by-typo", { kind: "feture" }), ["d "]);
        yield* workflows.answer(typo.runId, "sort", { choice: "No" });
        assert.equal(
          (yield* workflows.waitFor(typo.runId, status("completed"))).status,
          "completed",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a question shows what its choices do and its links, wants a reason where asked, and keeps who answered",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("described", {}, { idempotencyKey: "d" });
          yield* workflows.waitFor(runId, status("waiting"));
          const [question] = yield* workflows.questions;
          assert.deepStrictEqual(question?.request, {
            title: "Build this?",
            choices: ["Later", "Yes", "No"],
            choiceDetails: [
              { value: "Yes", description: "Work starts on it" },
              { value: "No", requireReason: true },
            ],
            links: [{ label: "The request", url: "https://example.com/issues/1" }],
          });
          for (const reason of [undefined, "  "]) {
            const refused = yield* workflows
              .answer(runId, "wanted", {
                choice: "No",
                ...(reason === undefined ? {} : { reason }),
              })
              .pipe(Effect.flip);
            assert.include(refused.message, '"No" needs a reason');
          }
          // Who answered is the server's to say, not the sender's.
          const before = yield* DateTime.now;
          yield* workflows.signal(
            { runId, wait: "wanted" },
            {
              choice: "No",
              reason: "Out of scope",
              answeredBy: "someone else",
              answeredBySession: "someone-elses-session",
              answeredAt: "never",
            },
            { id: "d0", answeredBy: "t3 workflow signal" },
          );
          // Sampled before the wait for the run: the clock runs on while that waits.
          const after = yield* DateTime.now;
          const done = yield* workflows.waitFor(runId, status("completed"));
          const { answeredAt, ...answer } = done.result as { readonly answeredAt: string };
          assert.deepStrictEqual(answer, {
            choice: "No",
            reason: "Out of scope",
            answeredBy: "t3 workflow signal",
          });
          // The clock runs beside the test, so the stamp is some instant of the signal's call.
          assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** What the run's `merge` question was answered with. */
const mergeAnswer = (steps: ReadonlyArray<{ readonly name: string; readonly result: unknown }>) =>
  steps.find((step) => step.name === "merge")!.result as { readonly answeredAt: string };

/** What a sender has no say in, each claimed as another client's. */
const claimed = {
  answeredBy: "Laptop",
  answeredBySession: "session-laptop",
  answeredAt: "2020-01-01T00:00:00.000Z",
};

it.effect(
  "a signal kept for a question that has not opened answers as its sender when received, not as the session it claims",
  () =>
    Effect.gen(function* () {
      const { boot, agents } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const start = { project: "p1" };
          const named = yield* workflows.start("fix", start, { idempotencyKey: "named" });
          const nameless = yield* workflows.start("fix", start, { idempotencyKey: "nameless" });
          yield* agents.started(named.runId, "write/0");
          yield* agents.started(nameless.runId, "write/0");
          const before = yield* DateTime.now;
          assert.deepStrictEqual(
            [
              yield* workflows.signal(
                { runId: named.runId, wait: "merge" },
                { choice: "Merge", ...claimed },
                { id: "early-named", answeredBy: "t3 workflow signal" },
              ),
              // A sender the server has no name for stays nameless, whatever it calls itself.
              yield* workflows.signal(
                { runId: nameless.runId, wait: "merge" },
                { choice: "Merge", ...claimed },
                { id: "early-nameless" },
              ),
            ],
            ["buffered", "buffered"],
          );
          const after = yield* DateTime.now;
          // The questions open a good while after their answers were received.
          yield* TestClock.adjust("1 hour");
          const answers: Array<Record<string, unknown>> = [];
          for (const { runId } of [named, nameless]) {
            yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
            yield* agents.started(runId, "land/0");
            const { steps } = yield* workflows.get(runId);
            const { answeredAt, ...answer } = mergeAnswer(steps);
            assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
            answers.push(answer);
          }
          assert.deepStrictEqual(answers, [
            { choice: "Merge", answeredBy: "t3 workflow signal" },
            { choice: "Merge" },
          ]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a signal kept as its question opens answers as its sender, not as the session it claims",
  () =>
    Effect.gen(function* () {
      const looked = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      // Holds the signal between finding no question and keeping it, while the question opens.
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.gen(function* () {
          const real = yield* WorkflowStore.make;
          let first = true;
          return WorkflowStore.WorkflowStore.of({
            ...real,
            waitAt: (address) =>
              Effect.tap(real.waitAt(address), () => {
                if (!("wait" in address) || address.wait !== "merge" || !first) return Effect.void;
                first = false;
                return Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opened));
              }),
            mailNext: (addresses, passed) =>
              Effect.tap(real.mailNext(addresses, passed), (mail) =>
                mail === undefined && !first ? Deferred.succeed(checked, undefined) : Effect.void,
              ),
          });
        }),
      );
      const { boot, agents } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: "raced" },
          );
          yield* agents.started(runId, "write/0");
          const sent = yield* Effect.forkChild(
            workflows.signal(
              { runId, wait: "merge" },
              { choice: "Merge", ...claimed },
              { id: "raced", answeredBy: "t3 workflow signal" },
            ),
          );
          yield* Deferred.await(looked);
          yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
          // Released once the open question has looked for mail and found none.
          yield* Deferred.await(checked);
          yield* Deferred.succeed(opened, undefined);
          assert.equal(yield* Fiber.join(sent), "delivered");
          yield* agents.started(runId, "land/0");
          const { steps } = yield* workflows.get(runId);
          const { answeredAt, ...answer } = mergeAnswer(steps);
          assert.deepStrictEqual(answer, { choice: "Merge", answeredBy: "t3 workflow signal" });
          assert.notEqual(answeredAt, claimed.answeredAt);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A retry meets its kept copy while the question is opening: before it looks for the question,
// when it finds it open, or after, when it finds it only once it has kept itself again.
it.effect.each(["finds the question open", "finds it after keeping itself"] as const)(
  "a kept signal's retry that %s answers as the first arrival, when that was received",
  (window) =>
    Effect.gen(function* () {
      const looked = yield* Deferred.make<void>();
      const opening = yield* Deferred.make<void>();
      const retried = yield* Deferred.make<void>();
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.gen(function* () {
          const real = yield* WorkflowStore.make;
          let looks = 0;
          return WorkflowStore.WorkflowStore.of({
            ...real,
            // The retry's first look, the first arrival's two being done, waits for the question.
            waitAt: (address) =>
              Effect.tap(real.waitAt(address), () =>
                "wait" in address &&
                address.wait === "merge" &&
                ++looks === 3 &&
                window === "finds it after keeping itself"
                  ? Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opening))
                  : Effect.void,
              ),
            // The open question does not take its mail until the retry is through.
            mailNext: (addresses, passed) =>
              addresses.some((address) => "wait" in address && address.wait === "merge")
                ? Effect.andThen(
                    Effect.andThen(Deferred.succeed(opening, undefined), Deferred.await(retried)),
                    real.mailNext(addresses, passed),
                  )
                : real.mailNext(addresses, passed),
          });
        }),
      );
      const { boot, agents } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: window },
          );
          yield* agents.started(runId, "write/0");
          const merge = { runId, wait: "merge" };
          const before = yield* DateTime.now;
          assert.equal(
            yield* workflows.signal(
              merge,
              { choice: "Merge" },
              { id: "again", answeredBy: "Phone", answeredBySession: "session-phone" },
            ),
            "buffered",
          );
          const after = yield* DateTime.now;
          yield* TestClock.adjust("1 hour");
          const retry = workflows.signal(
            merge,
            { choice: "Merge" },
            { id: "again", answeredBy: "Laptop", answeredBySession: "session-laptop" },
          );
          const sent = yield* Effect.forkChild(
            window === "finds the question open"
              ? Effect.andThen(Deferred.await(opening), retry)
              : retry,
          );
          if (window === "finds it after keeping itself") yield* Deferred.await(looked);
          yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
          assert.equal(yield* Fiber.join(sent), "delivered");
          yield* Deferred.succeed(retried, undefined);
          yield* agents.started(runId, "land/0");
          const { steps } = yield* workflows.get(runId);
          const { answeredAt, ...answer } = mergeAnswer(steps);
          assert.deepStrictEqual(answer, {
            choice: "Merge",
            answeredBy: "Phone",
            answeredBySession: "session-phone",
          });
          assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run says what it is about, and is found by it", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const issue = {
          projectId: "p1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "412",
          title: "Crash on save",
          url: "https://github.com/acme/app/issues/412",
        };
        const [onIssue, moved, plain] = yield* Effect.all([
          workflows.start("about", { subjects: [issue] }, { idempotencyKey: "a" }),
          // A later subject replaces the earlier one.
          workflows.start(
            "about",
            { subjects: [issue, { threadId: "thread-1" }] },
            { idempotencyKey: "b" },
          ),
          workflows.start("about", { subjects: [] }, { idempotencyKey: "c" }),
        ]);
        for (const run of [onIssue, moved, plain]) {
          yield* workflows.waitFor(run.runId, status("waiting"));
        }
        const snapshot = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        const subjectOf = (runId: string) =>
          snapshot.runs.find((listed) => listed.runId === runId)?.subject;
        assert.deepStrictEqual(subjectOf(onIssue.runId), {
          kind: "issue",
          key: JSON.stringify(["github", "github.com", "acme/app", "412"]),
          address: {
            projectId: "p1",
            tracker: "github",
            host: "github.com",
            scope: "acme/app",
            key: "412",
          },
          title: "Crash on save",
          url: "https://github.com/acme/app/issues/412",
        });
        assert.deepStrictEqual(subjectOf(moved.runId)?.kind, "thread");
        assert.equal(subjectOf(plain.runId), undefined);
        // It is among what the run touched, so it opens beside the run as those do.
        assert.deepStrictEqual(
          (yield* workflows.get(onIssue.runId)).references.map((reference) => reference.kind),
          ["issue"],
        );
        // The run that moved on from the issue still touched it, so the issue finds it too.
        assert.deepStrictEqual(
          (yield* workflows.list({ subject: issue.url })).map((run) => run.runId),
          [moved.runId, onIssue.runId],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ subject: "thread-1" })).map((run) => run.runId),
          [moved.runId],
        );

        const finder = yield* workflows.start(
          "aboutFinder",
          { threadId: "thread-1", url: issue.url },
          { idempotencyKey: "f" },
        );
        const found = yield* workflows.waitFor(finder.runId, status("completed", "paused"));
        assert.deepStrictEqual(found.result, ["started thread", "b thread", "b thread", "a issue"]);
        assert.throws(() => subject("not an address"), /is not a web address/);
        assert.throws(() => subject({ project: "/x", url: "https://x" } as never), /subject takes/);
        // Nothing can open a bare project, so it is no subject.
        assert.throws(() => subject({ projectId: "p1" } as never), /subject takes/);
        // An item's own view knows its project and host, and could not match one kept without.
        const { projectId: _projectId, ...unowned } = issue;
        const { host: _host, ...unhosted } = issue;
        assert.throws(() => subject(unowned as never), /projectId, tracker, host, scope and key/);
        assert.throws(() => subject(unhosted as never), /projectId, tracker, host, scope and key/);
        assert.throws(
          () => subject({ projectId: "p1", repository: "acme/app", number: 7 } as never),
          /projectId, host, repository and number/,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an item finds its runs past the newest 500 runs of every subject", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot, clock } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const url = "https://github.com/acme/app/issues/412";
        const issue = {
          projectId: "p1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "412",
          url,
        };
        // Time stands still, so every run starts in the same instant as the target: only the
        // order they were started in says which 500 are the newest.
        yield* clock.close;
        const target = yield* workflows.start(
          "about",
          { subjects: [issue] },
          { idempotencyKey: "target" },
        );
        yield* workflows.waitFor(target.runId, status("waiting"));
        for (let n = 0; n < 500; n++) {
          const runId = `other-${n}`;
          yield* store.runStarted({
            runId,
            workflow: "about",
            version: 1,
            engineTag: "about@1",
            idempotencyKey: runId,
            input: { subjects: [] },
          });
          yield* store.runEnded(runId, "completed", null, null);
        }
        yield* clock.open;
        const snapshot = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        assert.equal(snapshot.runs.length, 500);
        assert.isFalse(snapshot.runs.some((run) => run.runId === target.runId));
        const about = yield* workflows.about({ subject: url });
        assert.deepStrictEqual(
          about.runs.map((run) => run.runId),
          [target.runId],
        );
        assert.deepStrictEqual(about.questions, []);

        // Named without its address, the issue is found by what it is, as its own view knows it.
        const { url: _url, ...unaddressed } = { ...issue, key: "413" };
        const quiet = yield* workflows.start(
          "about",
          { subjects: [unaddressed] },
          { idempotencyKey: "unaddressed" },
        );
        yield* workflows.waitFor(quiet.runId, status("waiting"));
        const byItem = yield* workflows.about({
          subject: "https://github.com/acme/app/issues/413/",
          issue: {
            projectId: ProjectId.make("p1"),
            tracker: "github" as never,
            host: "github.com",
            scope: "acme/app",
            key: "413",
          },
        });
        assert.deepStrictEqual(
          byItem.runs.map((run) => run.runId),
          [quiet.runId],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow can take an agent's failure as an answer and go on", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The first agent's turn dies, and so does the one more try it gets.
        const died = yield* workflows.start("fallback", { project: "p1" }, { idempotencyKey: "d" });
        yield* agents.started(died.runId, "first/0");
        yield* agents.end(died.runId, "first/0", { ending: "failed", detail: "failed" });
        yield* agents.started(died.runId, "first/1");
        yield* agents.end(died.runId, "first/1", { ending: "failed", detail: "failed" });
        yield* agents.started(died.runId, "second/0");
        yield* agents.end(died.runId, "second/0", { output: { head: "abc" } });
        const done = yield* workflows.waitFor(died.runId, status("completed", "paused"));
        assert.deepStrictEqual(
          [done.status, done.pauses, done.result],
          ["completed", 0, "abc after: the agent's turn was cut short: failed"],
        );
        const { steps } = yield* workflows.get(died.runId);
        assert.deepStrictEqual(
          steps.map((step) => [step.name, step.status]),
          [
            ["first", "failed"],
            ["second", "completed"],
          ],
        );

        // A usage limit ends a second try the same way: the step fails with it at once.
        const limited = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "limit" },
        );
        yield* agents.started(limited.runId, "first/0");
        yield* agents.end(limited.runId, "first/0", {
          ending: "failed",
          detail: "failed: You've hit your usage limit.",
          usageLimited: true,
        });
        yield* agents.started(limited.runId, "second/0");
        yield* agents.end(limited.runId, "second/0", { output: { head: "xyz" } });
        const waited = yield* workflows.waitFor(limited.runId, status("completed", "paused"));
        assert.equal(
          waited.result,
          "xyz after: the agent's turn was cut short: failed: You've hit your usage limit.",
        );

        // An agent that cannot be started at all is an answer too.
        const lost = yield* workflows.start(
          "fallback",
          { project: "nowhere" },
          { idempotencyKey: "n" },
        );
        yield* agents.started(lost.runId, "second/0");
        yield* agents.end(lost.runId, "second/0", { output: { head: "def" } });
        const found = yield* workflows.waitFor(lost.runId, status("completed", "paused"));
        assert.equal(
          found.result,
          "def after: the agent could not be started: No project is registered there.",
        );

        // A result that cannot be read leaves the turn maybe running: a stop that fails gives up
        // the step, and no second turn starts beside it.
        const stopsBefore = agents.interrupted.length;
        agents.refuseStops(3);
        agents.unreadableResult("first/0");
        const unread = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "u" },
        );
        yield* agents.started(unread.runId, "second/0");
        assert.equal(agents.interrupted.length, stopsBefore);
        yield* agents.end(unread.runId, "second/0", { output: { head: "jkl" } });
        const gaveUp = yield* workflows.waitFor(unread.runId, status("completed", "paused"));
        assert.include(gaveUp.result as string, "its turn could not be stopped");

        // One past its time whose turn cannot be stopped says so, for the workflow to weigh.
        agents.refuseStops(3);
        const stuck = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "s" },
        );
        yield* agents.started(stuck.runId, "second/0");
        yield* agents.end(stuck.runId, "second/0", { output: { head: "ghi" } });
        const weighed = yield* workflows.waitFor(stuck.runId, status("completed", "paused"));
        assert.include(weighed.result as string, "its turn could not be stopped");

        // A stop turned down once gets through on its retry, and the step says it was stopped.
        const before = agents.interrupted.length;
        agents.refuseStops(1);
        const late = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "l" },
        );
        yield* agents.started(late.runId, "second/0");
        assert.equal(agents.interrupted.length, before + 1);
        yield* agents.end(late.runId, "second/0", { output: { head: "mno" } });
        const retried = yield* workflows.waitFor(late.runId, status("completed", "paused"));
        assert.equal(retried.status, "completed");
        assert.notInclude(retried.result as string, "could not be stopped");

        // A result that arrived as its time ran out, before it was read, is still the answer.
        agents.unansweredResult("first/0");
        const lastMinute = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "m" },
        );
        yield* agents.started(lastMinute.runId, "first/0");
        yield* agents.end(lastMinute.runId, "first/0", { output: { head: "pqr" } });
        yield* agents.end(lastMinute.runId, "second/0", { output: { head: "not needed" } });
        const answered = yield* workflows.waitFor(lastMinute.runId, status("completed", "paused"));
        assert.equal(answered.result, "pqr");

        // One whose turn had ended without its result is not said to be stopped: the agent may
        // answer from a later turn nobody stopped.
        agents.unansweredResult("first/0");
        const owing = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "o" },
        );
        yield* agents.started(owing.runId, "first/0");
        yield* agents.end(owing.runId, "first/0", {});
        yield* agents.started(owing.runId, "second/0");
        yield* agents.end(owing.runId, "second/0", { output: { head: "stu" } });
        const owed = yield* workflows.waitFor(owing.runId, status("completed", "paused"));
        assert.include(owed.result as string, "may still be at work");

        // One that did the work and never gave its result is not given the job again: it may
        // have acted on it already.
        const silent = yield* workflows.start(
          "fallback",
          { project: "p1", thread: true },
          { idempotencyKey: "q" },
        );
        for (const key of ["first/0", "first/0/correct/0", "first/0/correct/1"]) {
          yield* agents.started(silent.runId, key);
          yield* agents.end(silent.runId, key, {});
        }
        yield* agents.end(silent.runId, "first/1", { output: { head: "twice" } });
        yield* agents.end(silent.runId, "second/0", { output: { head: "vwx" } });
        const once = yield* workflows.waitFor(silent.runId, status("completed", "paused"));
        assert.match(
          once.result as string,
          /^vwx after: the agent did not return a result: .* in thread-\d+$/,
        );

        // A correction that cannot be sent leaves the failure with the thread the work is in.
        const unasked = yield* workflows.start(
          "fallback",
          { project: "p1", thread: true },
          { idempotencyKey: "c" },
        );
        agents.unstartable(unasked.runId, "first/0/correct/0");
        yield* agents.started(unasked.runId, "first/0");
        yield* agents.end(unasked.runId, "first/0", {});
        yield* agents.end(unasked.runId, "second/0", { output: { head: "yz" } });
        const kept = yield* workflows.waitFor(unasked.runId, status("completed", "paused"));
        assert.match(kept.result as string, /could not be asked again: .* in thread-\d+$/);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("error text cuts at 2,000 units without leaving half an emoji", () => {
  assert.equal(text(`${"a".repeat(1_999)}\u{1F680}tail`), "a".repeat(1_999));
  assert.equal(
    text(new Error("outer", { cause: `${"a".repeat(1_992)}\u{1F680}tail` })),
    `outer: ${"a".repeat(1_992)}`,
  );
});

it.effect(
  "a pool lets in as many as it holds, in the order they came, through cancels and restarts",
  () =>
    Effect.gen(function* () {
      entered.length = 0;
      const { boot, database, clock } = yield* harness();
      const holding = (detail: string) => (run: WorkflowRun) =>
        run.status === "waiting" && run.detail === detail;
      const places = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ readonly state: string; readonly n: number | bigint }>`
        SELECT state, COUNT(*) AS n FROM workflow_pool_places GROUP BY state ORDER BY state
      `,
      ).pipe(
        Effect.map((rows) => rows.map((row) => `${row.state} ${Number(row.n)}`)),
        Effect.provide(database),
      );
      const ids = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const ids: Array<string> = [];
          for (let n = 0; n < 10; n++) {
            const { runId } = yield* workflows.start(
              "pooled",
              { id: `k${n}` },
              { idempotencyKey: `k${n}` },
            );
            yield* workflows.waitFor(runId, (run) => run.status === "waiting");
            ids.push(runId);
          }
          assert.deepStrictEqual(entered, ["k0", "k1"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 8"]);
          // A queued run is active and says where it is in line.
          const last = yield* workflows.get(ids[9]!);
          assert.deepStrictEqual([last.run.status, last.run.detail], ["waiting", "queue p"]);
          const queued = last.steps.find((one) => one.name === `${PLACE}p`);
          assert.deepStrictEqual(
            [queued?.kind, queued?.status, queued?.ahead],
            ["queue", "running", 7],
          );

          // Ending a holder lets in the next, and cancelling one does too, with no sweep.
          yield* clock.close;
          yield* workflows.signal({ runId: ids[0]!, wait: "done" }, null, { id: "done-0" });
          yield* workflows.waitFor(ids[0]!, status("completed"));
          yield* workflows.waitFor(ids[2]!, holding("done"));
          yield* workflows.cancel(ids[1]!, "not needed");
          yield* workflows.waitFor(ids[3]!, holding("done"));
          assert.deepStrictEqual(entered, ["k0", "k1", "k2", "k3"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 6"]);
          yield* clock.open;
          return ids;
        }),
      );

      // After a restart mid-hold the same two hold, and the next in line follows when one ends.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* places, ["held 2", "queued 6"]);
          assert.equal((yield* workflows.get(ids[4]!)).run.detail, "queue p");
          yield* workflows.signal({ runId: ids[2]!, wait: "done" }, null, { id: "done-2" });
          yield* workflows.waitFor(ids[4]!, holding("done"));
          assert.deepStrictEqual(entered, ["k0", "k1", "k2", "k3", "k4"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 5"]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow with a concurrency runs that many at once and queues the rest", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("solo", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        const second = yield* workflows.start("solo", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(second.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue solo");
        assert.deepStrictEqual(entered, ["a"]);
        // Only the pool lets a queued run in; a signal to where it waits is refused.
        const refused = yield* Effect.flip(
          workflows.signal({ runId: second.runId, wait: `${PLACE}solo` }, null, { id: "jump" }),
        );
        assert.equal(refused._tag, "WorkflowInputError");
        assert.equal((yield* workflows.get(second.runId)).run.detail, "queue solo");
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow's concurrency place is held until its cleanup is done", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const gate = yield* Deferred.make<void>();
    cleanupGate.open = Deferred.await(gate);
    const { boot, database } = yield* harness();
    const states = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly state: string }>`
        SELECT state FROM workflow_pool_places ORDER BY seq
      `,
    ).pipe(
      Effect.map((rows) => rows.map((row) => row.state)),
      Effect.provide(database),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("soloEnd", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(first.runId, (run) => run.status === "running");
        const second = yield* workflows.start("soloEnd", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(second.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue soloEnd");
        assert.deepStrictEqual(yield* states, ["held", "queued"]);
        yield* Deferred.succeed(gate, undefined);
        yield* workflows.waitFor(first.runId, status("completed"));
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "end:a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow without pools can still name its steps and waits pool:…", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("poolNamed", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(runId, (run) => run.detail === "pool:release");
        const sent = yield* workflows.signal({ runId, wait: "pool:release" }, null, { id: "go" });
        assert.equal(sent, "delivered");
        yield* workflows.waitFor(runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pool is as big as the smallest limit asked for in it, so a lock stays one", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot, database } = yield* harness();
    const states = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly state: string }>`
        SELECT state FROM workflow_pool_places ORDER BY seq
      `,
    ).pipe(
      Effect.map((rows) => rows.map((row) => row.state)),
      Effect.provide(database),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const lock = yield* workflows.start("narrow", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(lock.runId, (run) => run.detail === "done");
        const other = yield* workflows.start("wide", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(other.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue m");
        // Shown as queued only once its place is settled, given or not.
        assert.deepStrictEqual(yield* states, ["held", "queued"]);
        yield* workflows.signal({ runId: lock.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(other.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a body that fails in a way its run catches gives its place back", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("caught", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        const second = yield* workflows.start("caught", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run that pauses gives its place back, and once resumed queues for it again", () =>
  Effect.gen(function* () {
    entered.length = 0;
    lockFailures.left = 1;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        const queued = yield* workflows.waitFor(first.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue q");
        assert.deepStrictEqual(entered, ["b"]);
        // Its timeline shows it queued again at the step that holds the place, first in line.
        const step = (yield* workflows.get(first.runId)).steps.find(
          (one) => one.name === `${PLACE}q`,
        );
        assert.deepStrictEqual([step?.status, step?.ahead], ["running", 0]);
        yield* workflows.signal({ runId: second.runId, wait: "done" }, null, { id: "done-b" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["b", "a"]);
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(first.runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pool grant committed before a restart preserves a requested resume", () =>
  Effect.gen(function* () {
    lockFailures.left = 1;
    const locked = pooled.find((definition) => definition.name === "locked")!;
    const registered = [{ ...locked, resumeAfter: [] }];
    const { boot, database } = yield* harness();
    const { first, second } = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        yield* workflows.waitFor(first.runId, (run) => run.detail === "queue q");
        return { first, second };
      }),
      registered,
    );
    // Leave exactly the durable writes made when the holder ends and gives out its place,
    // before placesTaken can deliver the grant to the resumed engine.
    yield* Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runEnded(second.runId, "completed", null, null);
      const granted = yield* store.placesGiven;
      assert.deepStrictEqual(
        granted.map((place) => [place.run_id, place.state]),
        [[first.runId, "returning"]],
      );
    }).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provide(database))), Effect.scoped);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const recovered = yield* workflows.waitFor(
          first.runId,
          (run) => run.status === "paused" || run.detail === "done",
        );
        assert.equal(recovered.detail, "done");
      }),
      registered,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a resumed run given its place back just as the server stopped is paused again", () =>
  Effect.gen(function* () {
    entered.length = 0;
    lockFailures.left = 1;
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        yield* workflows.waitFor(first.runId, (run) => run.detail === "queue q");
        // The place is written as given back, and the server stops before it resumes the run.
        const sql = yield* Effect.provide(SqlClient.SqlClient, database);
        yield* sql`UPDATE workflow_pool_places SET state = 'held' WHERE run_id = ${first.runId}`;
        yield* workflows.cancel(second.runId, "not needed");
        assert.equal((yield* workflows.get(first.runId)).run.detail, "queue q");

        // The next sweep finds it: paused as it was, its place free for whoever is next.
        yield* workflows.sweep;
        yield* workflows.waitFor(first.runId, status("paused"));
        assert.deepStrictEqual(
          yield* sql`SELECT state FROM workflow_pool_places WHERE run_id = ${first.runId}`,
          [{ state: "away" }],
        );
        const third = yield* workflows.start("locked", { id: "c" }, { idempotencyKey: "c" });
        yield* workflows.waitFor(third.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        yield* workflows.waitFor(first.runId, (run) => run.detail === "queue q");
        yield* workflows.signal({ runId: third.runId, wait: "done" }, null, { id: "done-c" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["b", "c", "a"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** In its pool and holding there, or paused; a run is also `waiting` for a moment as it queues. */
const settled = (run: WorkflowRun) => run.status === "paused" || run.detail === "done";

it.effect.each(["finds the queue just opened", "was kept as the queue opened"] as const)(
  "a signal that %s does not let the queued step in",
  (how) =>
    Effect.gen(function* () {
      entered.length = 0;
      const atQueue = yield* Deferred.make<void>();
      const open = yield* Deferred.make<void>();
      const atSignal = yield* Deferred.make<void>();
      const send = yield* Deferred.make<void>();
      let armed = false;
      const held = Effect.andThen(Deferred.succeed(atSignal, undefined), Deferred.await(send));
      // Stops the second run before its queue step is written, and the signal either past the
      // check that there is no queue there, or once it found no wait and was kept.
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            stepStarted: (runId, name, kind) =>
              Effect.andThen(
                kind === "queue" && armed
                  ? Effect.andThen(Deferred.succeed(atQueue, undefined), Deferred.await(open))
                  : Effect.void,
                real.stepStarted(runId, name, kind),
              ),
            signalSeen: (id) =>
              Effect.andThen(
                id === "jump" && how === "finds the queue just opened" ? held : Effect.void,
                real.signalSeen(id),
              ),
            mailPut: (mail) =>
              Effect.andThen(
                real.mailPut(mail),
                mail.signalId === "jump" && how === "was kept as the queue opened"
                  ? held
                  : Effect.void,
              ),
          }),
        ),
      );
      const { boot } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const first = yield* workflows.start("solo", { id: "a" }, { idempotencyKey: "a" });
          yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
          armed = true;
          const second = yield* workflows.start("solo", { id: "b" }, { idempotencyKey: "b" });
          yield* Deferred.await(atQueue);
          const sent = yield* Effect.forkChild(
            Effect.exit(
              workflows.signal({ runId: second.runId, wait: `${PLACE}solo` }, null, { id: "jump" }),
            ),
          );
          yield* Deferred.await(atSignal);
          yield* Deferred.succeed(open, undefined);
          yield* workflows.waitFor(second.runId, (run) => run.detail === "queue solo");
          yield* Deferred.succeed(send, undefined);
          const exit = yield* Fiber.join(sent);
          assert.isTrue(Exit.isFailure(exit));
          // Still queued behind the first, which a signal to anything else of it shows.
          yield* workflows.signal({ runId: first.runId, wait: "nothing" }, null, { id: "other" });
          assert.equal((yield* workflows.get(second.runId)).run.detail, "queue solo");
          assert.deepStrictEqual(entered, ["a"]);
          // And a signal kept for that name is not what lets it in later either.
          yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
          yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
          assert.deepStrictEqual(entered, ["a", "b"]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow's own step names never meet the name its pools queue at", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Under a concurrency and inside `within`, with steps named like both.
        const { runId } = yield* workflows.start("soloNamed", { id: "a" }, { idempotencyKey: "a" });
        const held = yield* workflows.waitFor(runId, settled);
        assert.deepStrictEqual([held.status, held.detail], ["waiting", "done"]);
        assert.deepStrictEqual(entered, ["a"]);
        // The names a pool does queue at are refused for a step, saying so.
        const own = yield* workflows.start("placeNamed", { id: "a" }, { idempotencyKey: "a" });
        const paused = yield* workflows.waitFor(own.runId, status("paused"));
        assert.equal(
          paused.detail,
          `Names starting with "${PLACE}" are kept for the steps that queue for a place in a pool. Name "${PLACE}mine" in workflow placeNamed something else.`,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("asking for a place in a pool from inside that pool pauses the run, saying why", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const nested = yield* workflows.start("nested", { id: "a" }, { idempotencyKey: "a" });
        const paused = yield* workflows.waitFor(nested.runId, settled);
        assert.deepStrictEqual(
          [paused.status, paused.detail],
          [
            "paused",
            'within("n") in workflow nested is called inside within("n"). A run cannot wait for a place in a pool it already holds one in: it could wait for itself. Take the inner one out, or name it another pool.',
          ],
        );
        // A workflow's concurrency is a pool named after it, held for the whole body.
        const solo = yield* workflows.start("soloNested", { id: "b" }, { idempotencyKey: "b" });
        const second = yield* workflows.waitFor(solo.runId, settled);
        assert.deepStrictEqual(
          [second.status, second.detail],
          [
            "paused",
            'within("soloNested") in workflow soloNested is called inside its concurrency, which is the pool "soloNested". A run cannot wait for a place in a pool it already holds one in: it could wait for itself. Take the inner one out, or name it another pool.',
          ],
        );
        assert.deepStrictEqual(entered, []);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("two paused runs with different limits in one pool both go on once resumed", () =>
  Effect.gen(function* () {
    entered.length = 0;
    lockFailures.left = 1;
    fanFailures.left = 1;
    const { boot, database } = yield* harness();
    const places = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly state: string; readonly n: number | bigint }>`
        SELECT CASE WHEN state = 'back' THEN 'held' ELSE state END AS state, COUNT(*) AS n
        FROM workflow_pool_places GROUP BY 1 ORDER BY 1
      `,
    ).pipe(
      Effect.map((rows) => rows.map((row) => `${row.state} ${Number(row.n)}`)),
      Effect.provide(database),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // One run holds two places at a limit of two, and pauses.
        const wide = yield* workflows.start("fan", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(
          wide.runId,
          (run) => run.status === "waiting" && entered.length === 2,
        );
        assert.deepStrictEqual(yield* places, ["held 2"]);
        yield* workflows.signal({ runId: wide.runId, wait: "go x" }, null, { id: "go-x" });
        yield* workflows.waitFor(wide.runId, status("paused"));
        // Another takes the emptied pool as a lock, and pauses too.
        const lock = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(lock.runId, status("paused"));
        assert.deepStrictEqual(yield* places, ["away 3"]);

        yield* workflows.resume(wide.runId);
        assert.deepStrictEqual(yield* places, ["away 1", "held 2"]);
        yield* workflows.waitFor(wide.runId, (run) => run.detail === "done x");
        yield* workflows.resume(lock.runId);
        const queued = yield* workflows.waitFor(lock.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue q");
        assert.deepStrictEqual(yield* places, ["held 2", "returning 1"]);
        for (const name of ["go y", "done x", "done y"]) {
          yield* workflows.signal({ runId: wide.runId, wait: name }, null, { id: name });
        }
        yield* workflows.waitFor(wide.runId, status("completed"));
        yield* workflows.waitFor(lock.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered.slice(2), ["b"]);
        assert.deepStrictEqual(yield* places, ["held 1"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("one run moving sends a watcher an update about that run, not the whole list", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Half the other runs wait at a gate, half wait on a question to a person.
        const park = (from: number, to: number) =>
          Effect.forEach(
            Array.from({ length: to - from }, (_, i) => from + i),
            (i) =>
              i % 2 === 0
                ? workflows.start("gate", { gate: "south" }, { idempotencyKey: `visit/${i}` })
                : workflows.start("sorter", { tags: [] }, { idempotencyKey: `asked/${i}` }),
            { discard: true },
          );
        // The size of the first update a watcher gets after `mover` ends, let through a gate or
        // by its question being answered.
        const updateWhen = Effect.fnUntraced(function* (mover: string, by: "signal" | "answer") {
          const { runId } =
            by === "signal"
              ? yield* workflows.start("gate", { gate: mover }, { idempotencyKey: mover })
              : yield* workflows.start("sorter", { tags: [] }, { idempotencyKey: mover });
          yield* workflows.waitFor(runId, status("waiting"));
          const subscribed = yield* Deferred.make<void>();
          const update = yield* workflows.watch.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.drop(1),
            Stream.map((sent) => JSON.stringify(sent)),
            Stream.filter((text) => text.includes(runId) && text.includes('"completed"')),
            Stream.map((text) => text.length),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Deferred.await(subscribed);
          yield* by === "signal"
            ? workflows.signal({ runId, wait: "through" }, "go on", { id: mover })
            : Effect.asVoid(workflows.answer(runId, "sort", { choice: "No" }));
          return Option.getOrThrow(yield* Fiber.join(update));
        });

        yield* park(0, 10);
        const fewOthers = [
          yield* updateWhen("north-1", "signal"),
          yield* updateWhen("asked-1", "answer"),
        ];
        yield* park(10, 300);
        const manyOthers = [
          yield* updateWhen("north-2", "signal"),
          yield* updateWhen("asked-2", "answer"),
        ];
        for (const [index, few] of fewOthers.entries()) {
          const many = manyOthers[index] ?? 0;
          assert.isBelow(many, few * 2, `${few} bytes beside 10 runs, ${many} beside 300`);
        }
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run cancelled while its start is in flight never executes a step", () =>
  Effect.gen(function* () {
    const executed = yield* Ref.make(0);
    const written = yield* Deferred.make<string>();
    const gate = yield* Deferred.make<void>();
    let gated = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.tap(real.runStarted(run), () => {
              if (gated) return Effect.void;
              gated = true;
              return Effect.andThen(Deferred.succeed(written, run.runId), Deferred.await(gate));
            }),
        }),
      ),
    );
    const effects = workflow("effects", { version: 1, payload: Schema.Struct({}) }, () =>
      step(
        "act",
        { returns: Schema.Void, ...once },
        Ref.update(executed, (n) => n + 1),
      ),
    );
    const { boot, database } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const starting = yield* Effect.forkChild(
          workflows.start("effects", {}, { idempotencyKey: "e1" }),
        );
        const runId = yield* Deferred.await(written);
        yield* workflows.cancel(runId, "not wanted");
        assert.equal((yield* workflows.get(runId)).run.status, "cancelled");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(starting);
        // A start hands its run over before it returns, and the engine journals what it is handed.
        const journal = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly n: number | bigint }>`
            SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}
          `,
        ).pipe(Effect.provide(database));
        assert.equal(Number(journal[0]?.n ?? 0), 0, "the cancelled run was handed to the engine");
        assert.equal(yield* Ref.get(executed), 0);
      }),
      [effects],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the cleanup sweep reads no cancelled run whose version has no onEnd", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // `reading` has no `onEnd`, so nothing is left to clean up once it is cancelled.
        const { runId } = yield* workflows.start("reading", {}, { idempotencyKey: "r" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.cancel(runId, "not needed");
        yield* workflows.waitFor(runId, status("cancelled"));
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* workflows.sweep.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const toEnd = statements.filter(([query]) => query.includes("end_attempts"));
        const read = yield* Effect.forEach(toEnd, ([query, params]) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.unsafe<{ run_id: string; engine_tag: string }>(query, params),
          ).pipe(Effect.provide(database)),
        );
        assert.deepStrictEqual(
          read.flat().map((row) => row.engine_tag),
          [],
          "each sweep loads the input of a cancelled run it can never clean up",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("a daily schedule keeps its weekdays when the caller's array changes", () => {
  const weekdays = [3, 1, 1];
  const trigger = daily("09:00", { weekdays });
  weekdays.splice(0, weekdays.length, 0);
  assert.deepStrictEqual(trigger, {
    kind: "schedule",
    id: "daily:09:00:1,3",
    schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
  });
});

// Workflow files are not typechecked, and a body reached the server's own forge with BigInts on.
const forgeInBody = workflow(
  "forgeInBody",
  { version: 1, payload: Schema.Struct({}), returns: Schema.Number },
  () =>
    (issues.list({ project: "project-1" }) as unknown as Effect.Effect<ReadonlyArray<Issue>>).pipe(
      Effect.map((found) => found.length),
    ),
);

it.effect("a forge call in a workflow body reads the server's tables as plain numbers", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("forgeInBody", {}, { idempotencyKey: "body" });
        const ended = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.equal(ended.detail, null);
        assert.equal(ended.status, "completed");
      }),
      [forgeInBody],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
