import {
  DesktopControlUnavailableError,
  TandemTask,
  type TandemTaskAddInput,
  type TandemTaskAddResult,
  type TandemTaskListInput,
  type TandemTaskListResult,
  type TandemTaskUpdateInput,
  type TandemTaskUpdateResult,
} from "@t3tools/contracts/desktopControl";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const FILE_NAME = "tandem-tasks.json";
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;
const SUMMARY_LINES = 8;
const SUMMARY_TEXT_CHARS = 80;

const Ledger = Schema.Struct({
  nextId: Schema.Int,
  tasks: Schema.Array(TandemTask),
  idempotencyKeys: Schema.Record(Schema.String, Schema.String),
});
type Ledger = typeof Ledger.Type;
const EMPTY: Ledger = { nextId: 1, tasks: [], idempotencyKeys: {} };

const decodeLedger = Schema.decodeUnknownEffect(Schema.fromJsonString(Ledger));
const encodeLedger = Schema.encodeEffect(Schema.fromJsonString(Ledger));

const refuse = (reason: string) => new DesktopControlUnavailableError({ reason });

const unknownTask = (id: string) =>
  refuse(`No Tandem task has id '${id}'. Call tandem_list_tasks to see existing task ids.`);

const emptyTitle = () =>
  refuse(
    "A Tandem task needs a title. Call tandem_create_task or tandem_update_task again with a short, non-empty title.",
  );

/** Waiting tasks first, then the rest, finished last; each group oldest first. */
const rank = (task: TandemTask) =>
  task.status === "waiting-on-user" || task.status === "waiting-on-thread"
    ? 0
    : task.status === "done"
      ? 2
      : 1;

const ordered = (tasks: ReadonlyArray<TandemTask>) =>
  tasks.toSorted((a, b) => rank(a) - rank(b) || a.updatedAt.localeCompare(b.updatedAt));

const oneLine = (text: string) => {
  const flat = text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return flat.length <= SUMMARY_TEXT_CHARS ? flat : `${flat.slice(0, SUMMARY_TEXT_CHARS - 1)}…`;
};

const summaryOf = (tasks: ReadonlyArray<TandemTask>) => {
  const open = ordered(tasks.filter((task) => task.status !== "done"));
  if (open.length === 0) return undefined;
  const shown = open.length > SUMMARY_LINES ? SUMMARY_LINES - 1 : open.length;
  const lines = open
    .slice(0, shown)
    .map(
      (task) =>
        `${task.id} (${task.status}) ${oneLine(task.title)}${
          task.note === undefined ? "" : `: ${oneLine(task.note)}`
        }`,
    );
  if (open.length > shown) lines.push(`${open.length - shown} more: call tandem_list_tasks.`);
  return lines.join("\n");
};

const samePrUrl = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();

const union = (current: ReadonlyArray<string>, added: ReadonlyArray<string> | undefined) => [
  ...new Set([...current, ...(added ?? [])]),
];

export class TandemTaskLedger extends Context.Service<
  TandemTaskLedger,
  {
    readonly add: (
      input: TandemTaskAddInput,
    ) => Effect.Effect<TandemTaskAddResult, DesktopControlUnavailableError>;
    readonly update: (
      input: TandemTaskUpdateInput,
    ) => Effect.Effect<TandemTaskUpdateResult, DesktopControlUnavailableError>;
    readonly list: (
      input: TandemTaskListInput,
    ) => Effect.Effect<TandemTaskListResult, DesktopControlUnavailableError>;
    /** Unfinished tasks in at most eight lines; undefined when there are none or the ledger is off. */
    readonly summaryForPrompt: Effect.Effect<string | undefined>;
    /** Unfinished tasks watching this thread; none while the ledger is off. */
    readonly tasksForThread: (threadId: string) => Effect.Effect<ReadonlyArray<TandemTask>>;
    /** Unfinished tasks linked to this pull request; none while the ledger is off. */
    readonly tasksForPrUrl: (url: string) => Effect.Effect<ReadonlyArray<TandemTask>>;
  }
>()("t3/desktopControl/TandemTaskLedger") {}

/** One log line per tool call: what ran, how it ended and how long it took, never its words. */
export const logged =
  (tool: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      return yield* effect.pipe(
        Effect.onExit((exit) =>
          Effect.flatMap(Clock.currentTimeMillis, (endedAt) =>
            Effect.logInfo("Tandem tool call").pipe(
              Effect.annotateLogs({
                tool,
                outcome: Exit.isSuccess(exit) ? "ok" : "error",
                durationMs: endedAt - startedAt,
              }),
            ),
          ),
        ),
      );
    });

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const file = path.join(config.stateDir, FILE_NAME);
  const lock = yield* Semaphore.make(1);

  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.tandemTaskLedgerEnabled),
    Effect.orElseSucceed(() => false),
  );
  const requireOn = Effect.flatMap(enabled, (on) =>
    on
      ? Effect.void
      : Effect.fail(
          refuse(
            "The Tandem task ledger is turned off. Ask the user to turn it on in The Hub's Settings → Tandem, and carry on without it.",
          ),
        ),
  );

  const unreadable = () =>
    refuse("The Hub could not read the Tandem task ledger. Tell the user; do not retry.");
  // A file that exists but does not read is left alone: writing over it would lose every task.
  const read: Effect.Effect<Ledger, DesktopControlUnavailableError> = fs.exists(file).pipe(
    Effect.mapError(unreadable),
    Effect.flatMap((exists) =>
      exists
        ? fs.readFileString(file).pipe(Effect.flatMap(decodeLedger), Effect.mapError(unreadable))
        : Effect.succeed(EMPTY),
    ),
  );
  const write = (ledger: Ledger) =>
    encodeLedger(ledger).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.mapError(() =>
        refuse(
          "The Hub could not save the Tandem task ledger. Call tandem_list_tasks, then retry.",
        ),
      ),
    );

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const add: TandemTaskLedger["Service"]["add"] = Effect.fn("TandemTaskLedger.add")(
    function* (input) {
      yield* requireOn;
      const title = input.title.trim();
      if (title === "") return yield* emptyTitle();
      const ledger = yield* read;
      const key = input.idempotencyKey;
      if (key !== undefined && Object.hasOwn(ledger.idempotencyKeys, key)) {
        const existing = ledger.tasks.find((task) => task.id === ledger.idempotencyKeys[key]);
        if (existing !== undefined) return { task: existing, deduplicated: true };
      }
      const now = yield* nowIso;
      const task: TandemTask = {
        id: `t-${ledger.nextId}`,
        title,
        status: input.status ?? "open",
        revision: 1,
        ...(input.note ? { note: input.note } : {}),
        threadIds: union([], input.threadIds),
        prLinks: union([], input.prLinks),
        createdAt: now,
        updatedAt: now,
      };
      yield* write({
        nextId: ledger.nextId + 1,
        tasks: [...ledger.tasks, task],
        idempotencyKeys:
          key === undefined
            ? ledger.idempotencyKeys
            : { ...ledger.idempotencyKeys, [key]: task.id },
      });
      return { task };
    },
    lock.withPermits(1),
    logged("tandem_create_task"),
  );

  const update: TandemTaskLedger["Service"]["update"] = Effect.fn("TandemTaskLedger.update")(
    function* (input) {
      yield* requireOn;
      const ledger = yield* read;
      const task = ledger.tasks.find((candidate) => candidate.id === input.id);
      if (task === undefined) return yield* unknownTask(input.id);
      if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
        return yield* refuse(
          `Revision conflict on Tandem task '${task.id}': expected revision ${input.expectedRevision}, current revision is ${task.revision}. Call tandem_list_tasks to read the latest state and retry with expectedRevision: ${task.revision}.`,
        );
      }
      if (input.remove === true) {
        yield* write({
          nextId: ledger.nextId,
          tasks: ledger.tasks.filter((candidate) => candidate.id !== task.id),
          idempotencyKeys: Object.fromEntries(
            Object.entries(ledger.idempotencyKeys).filter(([, id]) => id !== task.id),
          ),
        });
        return { removed: true };
      }
      const title = input.title?.trim() ?? task.title;
      if (title === "") return yield* emptyTitle();
      const { note: previousNote, ...rest } = task;
      const note = input.note === undefined ? previousNote : input.note;
      const next: TandemTask = {
        ...rest,
        title,
        status: input.status ?? task.status,
        revision: task.revision + 1,
        ...(note ? { note } : {}),
        threadIds: union(input.threadIds ?? task.threadIds, input.addThreadIds),
        prLinks: union(input.prLinks ?? task.prLinks, input.addPrLinks),
        updatedAt: yield* nowIso,
      };
      yield* write({
        ...ledger,
        tasks: ledger.tasks.map((candidate) => (candidate.id === next.id ? next : candidate)),
      });
      return { task: next, removed: false };
    },
    lock.withPermits(1),
    logged("tandem_update_task"),
  );

  const list: TandemTaskLedger["Service"]["list"] = Effect.fn("TandemTaskLedger.list")(function* (
    input,
  ) {
    yield* requireOn;
    const { tasks } = yield* read;
    const matching = ordered(
      tasks.filter((task) =>
        input.status === undefined
          ? input.includeDone === true || task.status !== "done"
          : task.status === input.status,
      ),
    );
    const limit = Math.min(MAX_LIMIT, Math.max(1, input.limit ?? DEFAULT_LIMIT));
    return {
      tasks: matching.slice(0, limit),
      total: matching.length,
      truncated: matching.length > limit,
    };
  }, logged("tandem_list_tasks"));

  const unfinished: Effect.Effect<ReadonlyArray<TandemTask>> = Effect.flatMap(enabled, (on) =>
    on
      ? read.pipe(
          Effect.map(({ tasks }) => tasks.filter((task) => task.status !== "done")),
          Effect.catch((error) =>
            Effect.as(Effect.logWarning(error.reason), [] as ReadonlyArray<TandemTask>),
          ),
        )
      : Effect.succeed([]),
  );

  return TandemTaskLedger.of({
    add,
    update,
    list,
    summaryForPrompt: Effect.map(unfinished, summaryOf),
    tasksForThread: Effect.fn("TandemTaskLedger.tasksForThread")(function* (threadId) {
      return (yield* unfinished).filter((task) => task.threadIds.includes(threadId));
    }),
    tasksForPrUrl: Effect.fn("TandemTaskLedger.tasksForPrUrl")(function* (url) {
      return (yield* unfinished).filter((task) =>
        task.prLinks.some((link) => samePrUrl(link) === samePrUrl(url)),
      );
    }),
  });
});

export const layer = Layer.effect(TandemTaskLedger, make);

/** Runs against the ledger; a server built without it (tests, the CLI) answers that it is off. */
export const fromOption = <A>(
  ledger: Option.Option<TandemTaskLedger["Service"]>,
  run: (found: TandemTaskLedger["Service"]) => Effect.Effect<A, DesktopControlUnavailableError>,
) =>
  Option.match(ledger, {
    onNone: () => Effect.fail(refuse("The Tandem task ledger is not available on this server.")),
    onSome: run,
  });
