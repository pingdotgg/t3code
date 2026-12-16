// The bots (fork/workflows/BOTS.md), installed with lib/: a project's room, whose keeper passes messages on; the room
// workflow, which decides in plain code which bots a message reaches; and the bot, which takes one in a worktree of
// its own, under its task's ceiling, delivers an answer, a branch or a pull request, and reports. A room opens once:
//   invapp workflow start room-open --key room-open/<n> --input '{"project":"/…","model":{"instanceId":"…","model":"…"}}'
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ANY_SERVER,
  addSpent,
  addressed,
  agentDriverProblems,
  applyMemory,
  botBranch,
  botBrief,
  botPrRefusal,
  botTitle,
  capNote,
  ceilingLeft,
  ceilingReachedReason,
  claimRoom,
  dayOf,
  dayQuestion,
  dayReached,
  deliveryNote,
  effectiveChain,
  handoffNote,
  handoffTargetProblem,
  keeperBrief,
  keeperDriverProblem,
  MAX_HOPS,
  MAX_QUESTIONS,
  memoryNotes,
  memoryOf,
  newTerminator,
  normalizeProjectPath,
  normalizeQuestion,
  openerBrief,
  ownerMemoryItems,
  ownerMemoryNotes,
  parseStop,
  peersOf,
  planHandoff,
  prBrief,
  projectBotTag,
  projectTag,
  pushReportKey,
  questionAsk,
  placeBot,
  readBot,
  releaseClaim,
  replyBrief,
  reportLine,
  roomNotice,
  roomReport,
  roomThread,
  rosterOf,
  sameProject,
  selectRunsToStop,
  settleRoom,
  stopNotice,
  taskCeiling,
  validateHandoffPayload,
} from "./lib/bot.mjs";
import { repositoryOf } from "./lib/loop.mjs";
import { ceilingStop, isCodex, modelFor, spentOf } from "./lib/team.mjs";
import {
  addWorktree,
  originOf,
  pruneWorktrees,
  pushBranch,
  removeEmptyBranch,
  removeWorktree,
  worktreePool,
} from "./lib/worktree.mjs";

const {
  workflow,
  step,
  agent,
  ask,
  title,
  tags,
  stop,
  start,
  runs,
  cancel,
  store,
  threads,
  subject,
  pullRequests,
  within,
} = T3;

const Thread = Schema.Struct({
  threadId: Schema.String,
  environment: Schema.optional(Schema.String),
  keeper: Schema.optional(Schema.Boolean),
});
const Options = Schema.optional(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      value: Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
    }),
  ),
);
const Model = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Options,
});
const Bot = Schema.Struct({
  name: Schema.String,
  project: Schema.String,
  // `ceiling`: whether the agent holds a spend ceiling (BOTS.md, "Agents and the task's cap").
  agent: Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    options: Options,
    ceiling: Schema.optional(Schema.Boolean),
  }),
  instructions: Schema.String,
  base: Schema.String,
  deliver: Schema.Literals(["answer", "branch", "pr"]),
  budget: Schema.Struct({
    taskUsd: Schema.Union([Schema.Number, Schema.Literal("none")]),
    dayUsd: Schema.Number,
  }),
  listen: Schema.Boolean,
  // Whether a posted answer pushes to the owner's phone (OwnPush, FORK.md "Push").
  notify: Schema.optionalKey(Schema.Boolean),
  // The MCP servers its tasks get, by name; absent, the project's own (BOTS.md, "Tools").
  tools: Schema.optionalKey(Schema.Struct({ mcp: Schema.Array(Schema.String) })),
});
const Spent = Schema.Struct({ pricedUsd: Schema.Number, unpriced: Schema.Boolean });
const Day = Schema.Struct({
  pricedUsd: Schema.Number,
  unpriced: Schema.Boolean,
  runs: Schema.Array(Schema.String),
});
// A task's thread, listed with the day its spend goes to, from before its work starts until onEnd has counted it.
const Listed = Schema.Struct({ day: Schema.String, thread: Thread });
// Where a run goes: a machine ("here", or a linked one's environment id) and why, or why it can't go anywhere.
const Placement = Schema.Struct({
  machine: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  refused: Schema.optional(Schema.String),
  projectPath: Schema.optional(Schema.NullOr(Schema.String)),
});
const Memory = Schema.Array(Schema.String);
/** What a task left in the owner's memory, as its step journals it: keys and counts, never the text. */
const Recorded = Schema.Struct({
  keys: Schema.Array(Schema.String),
  redacted: Schema.Number,
  dropped: Schema.Number,
  skipped: Schema.Boolean,
  failed: Schema.NullOr(Schema.String),
  /** How many of the task's MCP calls were offered as seen items, and why they couldn't be read, if not. */
  seen: Schema.optionalKey(Schema.Number),
  unseen: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const Merged = Schema.Struct({
  added: Schema.Number,
  forgotten: Schema.Number,
  dropped: Schema.Array(Schema.String),
  refused: Schema.Array(Schema.String),
});
const Question = Schema.Struct({
  text: Schema.String,
  choices: Schema.Array(Schema.String),
});
const Handoff = Schema.Struct({
  to: Schema.String,
  text: Schema.String,
});
const Work = Schema.Struct({
  answer: Schema.String,
  remember: Schema.Array(Schema.String),
  forget: Schema.Array(Schema.String),
  question: Schema.NullOr(Question),
  handoff: Schema.NullOr(Handoff),
});
const Repository = Schema.Struct({ host: Schema.String, repository: Schema.String });
// The run's subject and the host take only a web address, as the PR loop's delivery has it.
const WebAddress = Schema.String.check(
  Schema.makeFilter((url) => URL.canParse(url) && /^https?:$/u.test(new URL(url).protocol), {
    expected: "the pull request's web address",
  }),
);
const BotName = Schema.String.check(Schema.isPattern(/^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/));
const BranchName = Schema.String.check(
  Schema.makeFilter(
    (branch) =>
      /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/u.test(branch) &&
      !branch.includes("..") &&
      !branch.includes("//") &&
      !branch.endsWith("/") &&
      !branch.endsWith(".lock"),
    { expected: "a valid git branch name" },
  ),
);
const Project = Schema.String.check(
  Schema.isPattern(/^(?:\/|[A-Za-z]:[/\\]|\\\\[^\\/]+[/\\][^\\/]+)/u),
);
const Text = Schema.String.check(Schema.isPattern(/\S/));
const HandoffRef = Schema.Struct({
  branch: Schema.optional(BranchName),
  pr: Schema.optional(WebAddress),
});
const HandoffResult = Schema.Struct({
  to: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  refused: Schema.NullOr(Schema.String),
});

const roomKey = (project: string) => `rooms/${project}`;
// A room's thread, or while its room-open run opens it, that run's claim (`{ claimedBy }`): read it with roomThread.
const roomEntry = (project: string) => store.entry(roomKey(project), Schema.Unknown);
const botKey = (name: string) => `bots/${name}`;
const memoryKey = (name: string) => `bots/${name}/memory`;
// Set by the server when it creates a bot and kept across edits: a recreated bot of the same name is a new generation.
const generationKey = (name: string) => `bots/${name}/generation`;
const readGeneration = (raw: Option.Option<unknown>) => {
  const value = Option.getOrNull(raw);
  return typeof value === "string" ? value : null;
};
const dayKey = (name: string, day: string) => `bots/${name}/spent/${day}`;
const listedKey = (name: string, runId: string) => `bots/${name}/threads/${runId}`;
// A task's worktree, beside the workflows folder as the PR loop's and the team's are: in the home, by default.
/** Where the bot's run goes, from the machines it could go to (BOTS.md, "Placement"): never here by default. */
const placementOf = (bot: Parameters<typeof placeBot>[0], project: string) =>
  (typeof threads.machines === "function"
    ? threads.machines({ project, instanceId: bot.agent.instanceId })
    : Effect.fail({ reason: "this server can't read its machines" })
  ).pipe(
    Effect.map((candidates) => {
      // A pull request goes from a linked machine only pinned, unwalled and acknowledged (`pushFrom`).
      const placed = placeBot(bot, candidates, { linkedDelivery: true });
      if (placed.refused !== undefined) return { refused: placed.refused };
      return {
        machine: placed.machine,
        label: placed.label,
        reason: placed.reason,
        projectPath:
          candidates.find((candidate) => candidate.machine === placed.machine)?.projectPath ?? null,
      };
    }),
    Effect.catch((error: { readonly reason: string }) =>
      Effect.succeed({ refused: `@${bot.name}'s run has nowhere to go: ${error.reason}` }),
    ),
  );

const botFolder = (runId: string) => NodePath.join(import.meta.dirname, "..", "bots", runId);
// A thread whose usage can't be read is counted as unpriced, never as $0.
const UNREAD = { pricedUsd: 0, costUsd: null };

/** What the listed thread has spent, added to its day once for the run: from the body as it ends, or from onEnd. */
const countSpent = (name: string, runId: string, listed: typeof Listed.Type) =>
  Effect.gen(function* () {
    const used = yield* threads.usage(listed.thread).pipe(Effect.orElseSucceed(() => UNREAD));
    const spent = spentOf([used]);
    yield* store
      .entry(dayKey(name, listed.day), Day)
      .update((current: Option.Option<typeof Day.Type>) =>
        addSpent(Option.getOrNull(current), { run: runId, spent }),
      );
    return spent;
  });

const BotPayload = Schema.Struct({
  name: BotName,
  project: Project,
  text: Text,
  from: Schema.optional(BotName),
  hop: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  chain: Schema.optional(Schema.Array(BotName)),
  ref: Schema.optional(HandoffRef),
});
const BotResult = Schema.Struct({
  status: Schema.Literals(["answered", "refused", "stopped", "failed"]),
  answer: Schema.NullOr(Schema.String),
  reason: Schema.String,
  /** What the task's thread cost: unpriced usage marked so, never $0. */
  cost: Schema.NullOr(Spent),
  /** The spend ceiling its thread held; null for none. */
  ceiling: Schema.NullOr(Schema.Number),
  memory: Schema.NullOr(Merged),
  /** The branch pushed to origin, and the pull request opened from it. */
  branch: Schema.NullOr(Schema.String),
  pr: Schema.NullOr(Schema.String),
  /** How many clarifying questions this task asked the owner. */
  questions: Schema.Number,
  /** Hand-off started or refused at the end of the task; null when none was requested. */
  handoff: Schema.NullOr(HandoffResult),
  /** Where a pull request opened on a linked machine was pushed from, and by whom; absent in a result from before. */
  pushedFrom: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        machine: Schema.String,
        forgeHost: Schema.String,
        author: Schema.NullOr(Schema.String),
      }),
    ),
  ),
  /** Whether its report reached the room. */
  reported: Schema.Boolean,
});
type Status = typeof BotResult.Type.status;
type Pushed = { head: string | null } | { failed: string };
type Opened = { url: string } | { failed: string };

/** One task of one bot: in a worktree of its own, from origin's base, under its spend ceiling, reported to the room. */
const bot = workflow(
  "bot",
  {
    version: 4,
    payload: BotPayload,
    returns: BotResult,
    asks: {
      spend: "Bots at their day's cap",
      question: "Bots asking a question",
    },
    // However the run ends, a cancel too, its thread's spend goes to its day once. Then its worktree goes, and its
    // branch with it when origin holds all of it. Cleanup never fails the run: what it can't remove, it names in the
    // server's log.
    onEnd: (payload, end) =>
      Effect.gen(function* () {
        const listed = store.entry(listedKey(payload.name, end.id), Listed);
        const thread = Option.getOrNull(yield* listed.get);
        if (thread !== null) {
          yield* countSpent(payload.name, end.id, thread);
          yield* listed.delete;
        }
        const left = yield* Effect.promise(async () => {
          const left: Array<string> = [];
          const path = botFolder(end.id);
          await removeWorktree({ project: payload.project, path }).catch(() => {
            try {
              NodeFS.rmSync(path, { recursive: true, force: true });
            } catch {
              left.push(path);
            }
          });
          await pruneWorktrees(payload.project).catch(() => left.push("git worktree prune"));
          const branch = botBranch(payload.name, end.id);
          await removeEmptyBranch({ project: payload.project, branch }).catch(() =>
            left.push(`the branch ${branch}`),
          );
          return left;
        });
        if (left.length > 0) yield* Effect.logWarning(`bot ${end.id} left: ${left.join(", ")}`);
      }),
  },
  Effect.fn(function* (payload, run) {
    const name = payload.name;
    const hop = payload.hop ?? 0;
    const chain = effectiveChain({ from: payload.from, chain: payload.chain ?? [] });
    const fromNote = payload.from === undefined ? null : `Handed off from @${payload.from}.`;
    yield* title(botTitle(name, payload.text, payload.from));
    // The record, peers, and canonical project tag are read once in a step so replay never touches the filesystem.
    const read = yield* step(
      "record",
      {
        returns: Schema.Struct({
          bot: Schema.NullOr(Bot),
          problems: Schema.Array(Schema.String),
          room: Schema.NullOr(Thread),
          projectTag: Schema.String,
          peers: Schema.Array(Schema.String),
          // Absent in a run recorded before generations; its memory then checks the project alone.
          generation: Schema.optionalKey(Schema.NullOr(Schema.String)),
          // Where the run goes (BOTS.md, "Placement"), decided here once; absent in a run recorded before, which is here.
          placement: Schema.optionalKey(Schema.NullOr(Placement)),
        }),
      },
      Effect.gen(function* () {
        // Capture the bot record and generation together before awaiting provider lookup so a concurrent delete/recreate
        // cannot pair the old configuration with the replacement bot's generation.
        const snapshot = yield* store.transaction(
          Effect.gen(function* () {
            const raw = Option.getOrNull(yield* store.entry(botKey(name), Schema.Unknown).get);
            const generation = readGeneration(
              yield* store.entry(generationKey(name), Schema.Unknown).get,
            );
            const room = roomThread(Option.getOrNull(yield* roomEntry(payload.project).get));
            const entries = yield* store.entries("bots/", Schema.Unknown);
            return { raw, generation, room, entries };
          }),
        );
        const parsed = readBot(name, snapshot.raw);
        let botRecord = parsed.bot;
        const problems = [...parsed.problems];
        if (botRecord !== null) {
          const checked =
            typeof threads.provider === "function"
              ? yield* threads.provider(botRecord.agent.instanceId).pipe(
                  Effect.map((provider) => agentDriverProblems(botRecord!, provider)),
                  Effect.catch((error: unknown) =>
                    Effect.succeed([
                      `Could not verify agent instance ${JSON.stringify(botRecord!.agent.instanceId)}: ${error instanceof Error ? error.message : String(error)}`,
                    ]),
                  ),
                )
              : [
                  `Could not verify agent instance ${JSON.stringify(botRecord.agent.instanceId)}: this server cannot look up provider drivers for workflows.`,
                ];
          if (checked.length > 0) {
            problems.push(...checked);
            botRecord = null;
          }
        }
        return {
          bot: botRecord,
          problems,
          room: snapshot.room,
          projectTag: projectTag(payload.project),
          peers: peersOf(snapshot.entries, payload.project, name, chain),
          generation: snapshot.generation,
          placement: botRecord === null ? null : yield* placementOf(botRecord, payload.project),
        };
      }),
    );
    yield* tags([
      "bot",
      `bot:${name}`,
      read.projectTag,
      projectBotTag(read.projectTag, name),
      // Where it went (BOTS.md, "Placement"): "machine:here", or a linked machine's environment id.
      ...(read.placement?.machine === undefined ? [] : [`machine:${read.placement.machine}`]),
    ]);
    const report = (text: string) =>
      read.room === null
        ? Effect.succeed(false)
        : read.room.keeper === false
          ? Effect.map(
              step.try(
                "report",
                { returns: Schema.Boolean },
                Effect.as(
                  threads.post({
                    thread: read.room,
                    key: `${run.id}/report`,
                    text,
                    role: "assistant",
                  }),
                  true,
                ),
              ),
              (posted: { outcome: string }) => posted.outcome === "done",
            )
          : Effect.map(
              agent.try("report", { thread: read.room, brief: text, timeout: "30 minutes" }),
              (posted: { outcome: string }) => posted.outcome === "done",
            );
    // The task's thread once listed, and what it spent once counted: once, after its last turn.
    let listed: typeof Listed.Type | null = null;
    let cost: typeof Spent.Type | null = null;
    let ceiling: number | null = null;
    // Where the run went, when that's a linked machine: said in every report it makes.
    let placedNote: string | null = null;
    const counted = Effect.gen(function* () {
      if (listed === null || cost !== null) return cost;
      cost = yield* step("spent", { returns: Spent }, countSpent(name, run.id, listed));
      return cost;
    });
    const finish = (
      status: Status,
      reason: string,
      more: {
        answer?: string;
        memory?: typeof Merged.Type | null;
        notes?: ReadonlyArray<string | null>;
        branch?: string | null;
        pr?: string | null;
        questions?: number;
        handoff?: typeof HandoffResult.Type | null;
        pushedFrom?: { machine: string; forgeHost: string; author: string | null } | null;
      } = {},
    ) =>
      Effect.gen(function* () {
        yield* counted;
        const answer = more.answer ?? null;
        const memory = more.memory ?? null;
        const notes = [
          ...(placedNote === null ? [] : [placedNote]),
          ...(more.notes ?? []).filter((note): note is string => note !== null),
          ...(memory === null ? [] : memoryNotes(memory)),
        ];
        const reported = yield* report(
          reportLine({ name, answer: answer ?? `${status}: ${reason}`, runId: run.id, notes }),
        );
        // A bot asked to push its report leaves its run id for OwnPush (FORK.md, "Push"): never its text,
        // and only once an answer posted to the room. Re-check live project, generation and notify inside
        // the write transaction so a run of a deleted/recreated bot cannot notify the replacement.
        if (reported && status === "answered" && read.bot?.notify === true) {
          yield* step.try(
            "notify",
            { returns: Schema.Boolean },
            store.transaction(
              Effect.gen(function* () {
                const liveRaw = Option.getOrNull(
                  yield* store.entry(botKey(name), Schema.Unknown).get,
                );
                const live = readBot(name, liveRaw).bot;
                if (
                  live === null ||
                  live.notify !== true ||
                  !sameProject(live.project, payload.project)
                ) {
                  return false;
                }
                if (
                  read.generation !== undefined &&
                  readGeneration(yield* store.entry(generationKey(name), Schema.Unknown).get) !==
                    read.generation
                ) {
                  return false;
                }
                yield* store.entry(pushReportKey(name), Schema.Unknown).set({ run: run.id });
                return true;
              }),
            ),
          );
        }
        return {
          status,
          answer,
          reason,
          cost,
          ceiling,
          memory,
          branch: more.branch ?? null,
          pr: more.pr ?? null,
          questions: more.questions ?? 0,
          handoff: more.handoff ?? null,
          pushedFrom: more.pushedFrom ?? null,
          reported,
        };
      });

    const own = read.bot;
    if (own === null)
      return yield* finish("refused", read.problems.join("; "), { notes: [fromNote] });
    if (!sameProject(own.project, payload.project)) {
      return yield* finish("refused", `@${name} belongs to another project`, { notes: [fromNote] });
    }
    const lineageProblem = validateHandoffPayload({ name, from: payload.from, hop, chain });
    if (lineageProblem !== null) {
      return yield* finish("refused", lineageProblem, { notes: [fromNote] });
    }
    // Where it runs (BOTS.md, "Placement"); a run recorded before placement has none, and runs here.
    const placement = read.placement ?? null;
    if (placement?.refused !== undefined) {
      return yield* finish("refused", placement.refused, { notes: [fromNote] });
    }
    const elsewhere =
      placement?.machine !== undefined && placement.machine !== "here" ? placement : null;
    if (elsewhere !== null) {
      placedNote = `Ran on ${elsewhere.label}: ${elsewhere.reason}.`;
      yield* title(`${botTitle(name, payload.text, payload.from)} · on ${elsewhere.label}`);
    }

    // The day's cap (BOTS.md, "Spend"): at or past it, or not known to be under it, the bot asks and waits.
    const today = yield* step(
      "day",
      { returns: Schema.Struct({ day: Schema.String, spent: Schema.NullOr(Day) }) },
      Effect.gen(function* () {
        const day = dayOf(Date.now());
        return { day, spent: Option.getOrNull(yield* store.entry(dayKey(name, day), Day).get) };
      }),
    );
    const reached = dayReached(today.spent, own.budget.dayUsd);
    if (reached !== null) {
      const answer = yield* ask("spend", {
        kind: "spend",
        title: dayQuestion({ name, text: payload.text, reached }),
        choices: ["go on", "stop"],
      });
      if (Option.isNone(answer) || answer.value.choice !== "go on") {
        return yield* finish("stopped", "a person stopped it at its day's cap", {
          notes: [fromNote],
        });
      }
    }
    // The task's cap, held inside the task by its agent (BOTS.md, "Agents and the task's cap").
    ceiling = taskCeiling({ budget: own.budget, spent: today.spent });
    const capped = ceiling === null ? {} : { retry: false };
    const noCap = capNote(own.budget);

    const branch = botBranch(name, run.id);
    const path = botFolder(run.id);
    // A message reaching several bots makes their worktrees at once: untracked, no branch writes the repository's
    // config, whose lock two of them would collide on; and one at a time a project, in the pool the PR loop's and the
    // team's worktrees are made in too, so neither fetches nor git's `worktree add` (which another git process can meet
    // half-made) race.
    const made =
      // On a linked machine, the task's thread makes its worktree there.
      elsewhere !== null
        ? ({ outcome: "done" } as const)
        : yield* within(
            worktreePool(own.project),
            { limit: 1 },
            step.try(
              "worktree",
              { returns: Schema.Boolean },
              Effect.promise(() =>
                addWorktree({
                  project: own.project,
                  path,
                  branch,
                  base: own.base,
                  track: false,
                }).then(() => true),
              ),
            ),
          );
    if (made.outcome === "failed") {
      return yield* finish("failed", `the worktree couldn't be made: ${made.reason}`, {
        notes: [fromNote, noCap],
      });
    }
    // The repository origin names, read before any agent runs: a pull request anywhere else isn't the task's.
    let origin: typeof Repository.Type | null = null;
    if (own.deliver === "pr") {
      const named = yield* step.try(
        "origin",
        { returns: Repository },
        Effect.promise(async () => {
          // On a linked machine there's no worktree here: origin is the project's own.
          const named = repositoryOf(await originOf(elsewhere === null ? path : own.project));
          if (named === null) throw new Error("its address names no repository on a host");
          return named;
        }),
      );
      if (named.outcome === "failed") {
        return yield* finish("failed", `origin can't be read for a pull request: ${named.reason}`, {
          notes: [fromNote, noCap],
        });
      }
      origin = named.value;
    }
    const memory = yield* step(
      "memory",
      { returns: Memory },
      Effect.map(
        store.entry(memoryKey(name), Schema.Unknown).get,
        (kept) => memoryOf(Option.getOrNull(kept)).lines,
      ),
    );

    // The task's thread opens with a short turn, and is listed before its work starts, so its spend reaches the day
    // however the run ends, a cancel included (onEnd). It is tried once: a retry would be a thread nothing lists.
    const opened = yield* agent.try("thread", {
      ...(elsewhere === null
        ? {
            project: own.project,
            workspace: { type: "existing_worktree" as const, worktreePath: path, branch },
          }
        : {
            project: elsewhere.projectPath ?? own.project,
            environment: elsewhere.machine,
            workspace: {
              type: "worktree" as const,
              baseRef: own.base,
              branch,
              startFromOrigin: true,
            },
          }),
      model: modelFor(own.agent, ceiling ?? undefined),
      ...(own.tools === undefined ? {} : { mcpServers: own.tools.mcp }),
      retry: false,
      title: botTitle(name, payload.text, payload.from),
      brief: openerBrief(name),
      timeout: "10 minutes",
    });
    if (opened.thread !== undefined) {
      const thread = { day: today.day, thread: opened.thread };
      yield* step(
        "thread/listed",
        { returns: Schema.Boolean },
        Effect.as(store.entry(listedKey(name, run.id), Listed).set(thread), true),
      );
      listed = thread;
    }
    if (opened.outcome === "failed") {
      return yield* finish("failed", `the agent couldn't take the task: ${opened.reason}`, {
        notes: [fromNote, noCap],
      });
    }
    // Why a turn failed: on a thread with a ceiling, maybe at it (an agent stopped there fails its turn), with its spend.
    const failedTurn = (reason: string) =>
      Effect.map(counted, (spent) =>
        ceiling === null || spent === null ? reason : `${ceilingStop(spent, ceiling)} (${reason})`,
      );
    // Its turns go on in that thread, with up to MAX_QUESTIONS clarifying rounds pushed to the owner via T3.ask.
    const thread = opened.thread;
    let questionsAsked = 0;
    let limitNote: string | null = null;
    let finalWork: typeof Work.Type | null = null;
    const briefOf = (owner: {
      recalled?: ReadonlyArray<{ kind: string; bot: string; at: string; text: string }>;
      unrecalled?: string;
    }) =>
      botBrief({
        bot: own,
        memory,
        ...owner,
        text: payload.text,
        branch,
        ceiling,
        from: payload.from ?? null,
        ref: payload.ref ?? null,
        peers: read.peers,
        canHandoff: hop < MAX_HOPS && read.peers.length > 0,
        hop,
        maxQuestions: MAX_QUESTIONS,
      });
    // The owner's memory is read as work/0's turn starts (BOTS.md, "The owner's memory"), so no journal holds it, and a
    // start a restart cut off reads it again. A walled bot is given only what came wholly from inside its wall.
    const firstBrief = threads
      .recallMemory({
        project: normalizeProjectPath(own.project),
        wall: own.tools === undefined ? null : own.tools.mcp,
      })
      .pipe(
        Effect.map((recalled) => briefOf({ recalled })),
        Effect.catch((error: { readonly reason?: string }) =>
          Effect.succeed(
            briefOf({ unrecalled: error.reason ?? "the owner's memory can't be read" }),
          ),
        ),
      );
    let nextBrief: string | typeof firstBrief = firstBrief;
    for (let round = 0; round <= MAX_QUESTIONS; round += 1) {
      if (round > 0 && ceiling !== null) {
        const soFar = yield* step(
          `budget/${round}`,
          { returns: Spent },
          Effect.map(threads.usage(thread).pipe(Effect.orElseSucceed(() => UNREAD)), (used) =>
            spentOf([used]),
          ),
        );
        if (ceilingLeft({ ceiling, spent: soFar }) === 0) {
          return yield* finish("stopped", ceilingReachedReason({ ceiling, spent: soFar }), {
            notes: [fromNote, noCap],
            questions: questionsAsked,
          });
        }
      }
      const turn = yield* agent.try(`work/${round}`, {
        thread,
        ...capped,
        brief: nextBrief,
        returns: Work,
        timeout: "2 hours",
      });
      if (turn.outcome === "failed") {
        return yield* finish(
          "failed",
          yield* failedTurn(`the agent couldn't take the task: ${turn.reason}`),
          { notes: [fromNote, noCap], questions: questionsAsked },
        );
      }
      const pendingQuestion = normalizeQuestion(turn.value.question);
      // Precedence: while round < MAX_QUESTIONS, ask and ignore answer/remember/forget/handoff; at MAX_QUESTIONS, finish cleanly.
      if (pendingQuestion === null || round >= MAX_QUESTIONS) {
        if (pendingQuestion !== null && turn.value.answer.trim() === "") {
          return yield* finish(
            "stopped",
            `reached the maximum of ${MAX_QUESTIONS} questions without an answer`,
            { notes: [fromNote, noCap], questions: questionsAsked },
          );
        }
        if (pendingQuestion !== null) {
          limitNote = `Reached the ${MAX_QUESTIONS}-question limit; ignored a further question.`;
        }
        finalWork = turn.value;
        break;
      }
      const prompt = questionAsk({ name, task: payload.text, question: pendingQuestion });
      const reply = yield* ask(`ask/${round}`, {
        kind: "question",
        title: prompt.title,
        data: prompt.data,
        choices: prompt.choices,
        timeout: "3 days",
      });
      questionsAsked += 1;
      if (Option.isNone(reply)) {
        return yield* finish("stopped", "the question went unanswered", {
          notes: [fromNote, noCap],
          questions: questionsAsked,
        });
      }
      if (reply.value.choice === "stop") {
        const detail = reply.value.reason?.trim();
        return yield* finish(
          "stopped",
          detail ? `a person stopped it: ${detail}` : "a person stopped it",
          { notes: [fromNote, noCap], questions: questionsAsked },
        );
      }
      nextBrief = replyBrief({
        question: pendingQuestion.text,
        choice: reply.value.choice,
        reason: reply.value.reason,
        remaining: MAX_QUESTIONS - questionsAsked,
      });
    }
    const work = finalWork!;

    const merged = yield* step(
      "remember",
      { returns: Merged },
      store.transaction(
        Effect.gen(function* () {
          // Re-verify the bot registration still belongs to this project so a deleted/recreated bot cannot inherit stale
          // memory, in the transaction that writes it: a delete between the two would otherwise be undone.
          const liveRaw = Option.getOrNull(yield* store.entry(botKey(name), Schema.Unknown).get);
          const liveProject =
            liveRaw !== null &&
            typeof liveRaw === "object" &&
            "project" in liveRaw &&
            typeof (liveRaw as { readonly project?: unknown }).project === "string"
              ? (liveRaw as { readonly project: string }).project
              : null;
          if (liveProject === null || !sameProject(liveProject, payload.project)) {
            return { added: 0, forgotten: 0, dropped: [], refused: [] };
          }
          // A bot deleted and recreated under the same name and project is another bot: its generation differs.
          if (
            read.generation !== undefined &&
            readGeneration(yield* store.entry(generationKey(name), Schema.Unknown).get) !==
              read.generation
          ) {
            return { added: 0, forgotten: 0, dropped: [], refused: [] };
          }
          // Applied once for the run: a step run again finds its run among those the memory applied (BOTS.md, "Memory").
          const task = { run: run.id, remember: work.remember, forget: work.forget };
          let done = applyMemory(null, { ...task, remember: [] });
          yield* store
            .entry(memoryKey(name), Schema.Unknown)
            .update((current: Option.Option<unknown>) => {
              done = applyMemory(Option.getOrNull(current), task);
              return done.next;
            });
          return {
            added: done.added.length,
            forgotten: done.forgotten.length,
            dropped: done.dropped,
            refused: done.refused,
          };
        }),
      ),
    );

    let delivery: string | null = null;
    let deliveryFailed = false;
    let deliveredBranch: string | null = null;
    let deliveredPr: string | null = null;
    let pushedFrom: { machine: string; forgeHost: string; author: string | null } | null = null;
    if (own.deliver === "pr" && elsewhere !== null) {
      // On a linked machine (BOTS.md, "Placement"): pull_request_create on its thread pushes the branch and opens the
      // pull request there, with that machine's accounts, as its record's pushFrom says; it's checked here, as ever.
      const asked = yield* agent.try("open", {
        thread,
        ...capped,
        brief: prBrief({ name, branch, base: own.base, head: null, answer: work.answer }),
        returns: Schema.Struct({ url: WebAddress }),
        timeout: "1 hour",
      });
      let opened: { url: string } | { failed: string };
      if (asked.outcome === "failed") {
        opened = { failed: yield* failedTurn(`the agent couldn't open it: ${asked.reason}`) };
      } else {
        const url = asked.value.url;
        const checked = yield* step.try(
          "open/check",
          {
            returns: Schema.Struct({
              refusal: Schema.NullOr(Schema.String),
              author: Schema.NullOr(Schema.String),
            }),
          },
          Effect.map(pullRequests.read({ project: own.project, url }), (detail) => ({
            // Its head is what that machine pushed; its repository, branch, base and state are checked as here.
            refusal: botPrRefusal(detail, {
              branch,
              base: own.base,
              head: detail.headSha ?? "unknown",
              origin: origin!,
            }),
            author: detail.author?.login ?? null,
          })),
        );
        opened =
          checked.outcome === "failed"
            ? { failed: `${url} couldn't be read: ${checked.reason}` }
            : checked.value.refusal !== null
              ? { failed: `${url} isn't the task's: ${checked.value.refusal}` }
              : { url };
        if ("url" in opened) {
          yield* subject(opened.url);
          pushedFrom = {
            machine: elsewhere.label ?? elsewhere.machine!,
            forgeHost: origin!.host,
            author: checked.outcome === "done" ? checked.value.author : null,
          };
        }
      }
      delivery =
        "url" in opened
          ? `Pushed ${branch} from ${pushedFrom!.machine} to ${origin!.host}/${origin!.repository}, with that machine's accounts, and ${pushedFrom!.author === null ? "opened" : `${pushedFrom!.author} opened`} ${opened.url} into ${own.base}, for a person to merge.`
          : `Its pull request wasn't opened from ${elsewhere.label}: ${opened.failed}.`;
      deliveryFailed = "failed" in opened;
      deliveredBranch = "url" in opened ? branch : null;
      deliveredPr = "url" in opened ? opened.url : null;
    } else if (own.deliver !== "answer") {
      // A code task (BOTS.md, "Deliver"): the agent has ended, and the workflow pushes its branch, never forced, when it
      // holds a commit of its own. Nothing else is written outside the worktree, and nothing is ever merged.
      const push = yield* step.try(
        "push",
        { returns: Schema.NullOr(Schema.String) },
        Effect.promise(() => pushBranch({ project: own.project, branch })),
      );
      const pushed: Pushed =
        push.outcome === "done" ? { head: push.value } : { failed: push.reason };
      let pr: Opened | undefined;
      if (own.deliver === "pr" && "head" in pushed && pushed.head !== null) {
        const head = pushed.head;
        // Opened as the PR loop's agent opens one, on the task's thread, with pull_request_create; then checked.
        const asked = yield* agent.try("open", {
          thread,
          ...capped,
          brief: prBrief({ name, branch, base: own.base, head, answer: work.answer }),
          returns: Schema.Struct({ url: WebAddress }),
          timeout: "1 hour",
        });
        if (asked.outcome === "failed") {
          pr = { failed: yield* failedTurn(`the agent couldn't open it: ${asked.reason}`) };
        } else {
          const url = asked.value.url;
          const checked = yield* step.try(
            "open/check",
            { returns: Schema.NullOr(Schema.String) },
            Effect.map(pullRequests.read({ project: own.project, url }), (detail) =>
              botPrRefusal(detail, { branch, base: own.base, head, origin: origin! }),
            ),
          );
          pr =
            checked.outcome === "failed"
              ? { failed: `${url} couldn't be read: ${checked.reason}` }
              : checked.value !== null
                ? { failed: `${url} isn't the task's: ${checked.value}` }
                : { url };
          if ("url" in pr) yield* subject(pr.url);
        }
      }
      delivery = deliveryNote({ deliver: own.deliver, branch, base: own.base, pushed, opened: pr });
      deliveryFailed = "failed" in pushed || (pr !== undefined && "failed" in pr);
      deliveredBranch = "head" in pushed && pushed.head !== null ? branch : null;
      deliveredPr = pr !== undefined && "url" in pr ? pr.url : null;
    }

    const planned = planHandoff({
      name,
      from: payload.from,
      hop,
      chain,
      handoff: work.handoff,
      deliveryFailed,
    });
    let handoffOutcome: typeof HandoffResult.Type | null = null;
    if (planned.action === "refused") {
      handoffOutcome = { to: planned.to, runId: null, refused: planned.reason };
    } else if (planned.action === "start") {
      const ref =
        deliveredBranch === null && deliveredPr === null
          ? undefined
          : {
              ...(deliveredBranch === null ? {} : { branch: deliveredBranch }),
              ...(deliveredPr === null ? {} : { pr: deliveredPr }),
            };
      // Validate the target record in its own step before starting the child run so a crash after `start` replays idempotently.
      const targetProblem = yield* step(
        "handoff/check",
        { returns: Schema.NullOr(Schema.String) },
        Effect.map(store.entry(botKey(planned.to), Schema.Unknown).get, (rawTarget) =>
          handoffTargetProblem({
            to: planned.to,
            raw: Option.getOrNull(rawTarget),
            project: own.project,
          }),
        ),
      );
      handoffOutcome =
        targetProblem !== null
          ? { to: planned.to, runId: null, refused: targetProblem }
          : yield* step(
              "handoff/start",
              { returns: HandoffResult },
              start(
                bot,
                {
                  name: planned.to,
                  project: own.project,
                  text: planned.text,
                  from: name,
                  hop: planned.nextHop,
                  chain: planned.nextChain,
                  ...(ref === undefined ? {} : { ref }),
                },
                { key: `${run.id}/handoff/${planned.to}` },
              ).pipe(
                Effect.map((begun: { runId: string }) => ({
                  to: planned.to,
                  runId: begun.runId,
                  refused: null,
                })),
                Effect.catch((error: unknown) =>
                  Effect.succeed({
                    to: planned.to,
                    runId: null,
                    refused: `couldn't start @${planned.to}: ${error instanceof Error ? error.message : String(error)}`,
                  }),
                ),
              ),
            );
    }

    // What the task saw, asked and answered goes to the owner's memory (BOTS.md, "The owner's memory"), scanned for
    // secrets there; its step keeps only keys and counts. A failure to record never fails the task.
    const recorded = yield* step(
      "memory/record",
      { returns: Recorded },
      threads
        .recordMemory(
          ownerMemoryItems({
            name,
            project: own.project,
            run: run.id,
            sources: own.tools === undefined ? [ANY_SERVER] : own.tools.mcp,
            text: payload.text,
            from: payload.from ?? null,
            answer: work.answer,
            delivered:
              deliveredPr ??
              deliveredBranch ??
              (deliveryFailed ? "nothing, its delivery failed" : "the answer"),
            remember: work.remember,
          }),
          // What it saw through MCP servers, read from its thread, here or on the linked machine.
          {
            thread,
            wall: own.tools === undefined ? null : own.tools.mcp,
            bot: name,
            project: normalizeProjectPath(own.project),
            run: run.id,
          },
        )
        .pipe(
          Effect.map(({ keys, redacted, dropped, skipped, seen, unseen }) => ({
            keys,
            redacted,
            dropped,
            skipped,
            failed: null,
            seen,
            unseen,
          })),
          Effect.catch((error: { readonly reason?: string }) =>
            Effect.succeed({
              keys: [],
              redacted: 0,
              dropped: 0,
              skipped: false,
              failed: error.reason ?? "the owner's memory can't be written",
            }),
          ),
        ),
    );

    return yield* finish(
      deliveryFailed ? "failed" : "answered",
      deliveryFailed ? (delivery ?? "") : "",
      {
        answer: work.answer,
        memory: merged,
        notes: [
          fromNote,
          delivery,
          handoffNote(handoffOutcome),
          limitNote,
          noCap,
          ...ownerMemoryNotes(recorded),
        ],
        branch: deliveredBranch,
        pr: deliveredPr,
        questions: questionsAsked,
        handoff: handoffOutcome,
        pushedFrom,
      },
    );
  }),
);

const ACTIVE_STATUSES = ["running", "waiting", "paused"] as const;
const RUNS_QUERY_LIMIT = 500;
const RoomPayload = Schema.Struct({ project: Project, text: Text });
const RoomRun = Schema.Struct({ name: Schema.String, runId: Schema.String });
const StopFailure = Schema.Struct({
  name: Schema.String,
  runId: Schema.String,
  reason: Schema.String,
});
const RoomResult = Schema.Struct({
  started: Schema.Array(RoomRun),
  stopped: Schema.Array(RoomRun),
  unknown: Schema.Array(Schema.String),
  reported: Schema.Boolean,
});

/** One message of the room: stops matching active bots on a stop command, or starts each bot the message reaches. */
workflow(
  "room",
  { version: 2, payload: RoomPayload, returns: RoomResult },
  Effect.fn(function* (payload, run) {
    yield* title(`Room: ${payload.text.trim().split("\n")[0].trim().slice(0, 60)}`);
    yield* tags(["room"]);
    // A report passed back in would start the bots again: never.
    const refused = addressed(payload.text, []).refused;
    if (refused !== null) return yield* stop(refused);
    const read = yield* step(
      "roster",
      {
        returns: Schema.Struct({
          room: Schema.NullOr(Thread),
          roster: Schema.Array(Schema.Struct({ name: Schema.String, listen: Schema.Boolean })),
        }),
      },
      Effect.gen(function* () {
        const room = roomThread(Option.getOrNull(yield* roomEntry(payload.project).get));
        const entries = yield* store.entries("bots/", Schema.Unknown);
        return { room, roster: rosterOf(entries, payload.project) };
      }),
    );
    const postRoom = (text: string) => {
      if (read.room === null) return Effect.succeed(false);
      const formatted = roomReport({ text, runId: run.id });
      return read.room.keeper === false
        ? Effect.map(
            step.try(
              "report",
              { returns: Schema.Boolean },
              Effect.as(
                threads.post({
                  thread: read.room,
                  key: `${run.id}/report`,
                  text: formatted,
                  role: "assistant",
                }),
                true,
              ),
            ),
            (posted: { outcome: string }) => posted.outcome === "done",
          )
        : Effect.map(
            agent.try("report", {
              thread: read.room,
              brief: formatted,
              timeout: "30 minutes",
            }),
            (posted: { outcome: string }) => posted.outcome === "done",
          );
    };
    const stopCommand = parseStop(payload.text, read.roster);
    if (stopCommand !== null) {
      const found =
        stopCommand.kind === "usage" || (!stopCommand.all && stopCommand.names.length === 0)
          ? { targets: [] as Array<typeof RoomRun.Type>, truncated: false }
          : yield* step(
              "stop/find",
              {
                returns: Schema.Struct({
                  targets: Schema.Array(RoomRun),
                  truncated: Schema.Boolean,
                }),
              },
              Effect.gen(function* () {
                const project = projectTag(payload.project);
                // Query active statuses explicitly with project-scoped tags so neither completed history nor other projects crowd the 500-row cap.
                const queryTags = stopCommand.all
                  ? [project]
                  : stopCommand.names.map((name: string) => projectBotTag(project, name));
                let truncated = false;
                const listed = [];
                for (const tag of queryTags) {
                  for (const status of ACTIVE_STATUSES) {
                    const batch = yield* runs({ workflow: bot, status, tag });
                    if (batch.length >= RUNS_QUERY_LIMIT) truncated = true;
                    listed.push(...batch);
                  }
                }
                return {
                  targets: selectRunsToStop({
                    runs: listed,
                    project,
                    target: stopCommand,
                  }),
                  truncated,
                };
              }),
            );
      // Cancel in a separate journaled step over the snapshot from `stop/find` so a retry never sweeps replacement runs.
      const cancelled =
        found.targets.length === 0
          ? {
              stopped: [] as Array<typeof RoomRun.Type>,
              failed: [] as Array<typeof StopFailure.Type>,
            }
          : yield* step(
              "stop/cancel",
              {
                returns: Schema.Struct({
                  stopped: Schema.Array(RoomRun),
                  failed: Schema.Array(StopFailure),
                }),
              },
              Effect.map(
                Effect.forEach(
                  found.targets,
                  (target: { name: string; runId: string }) =>
                    cancel(target.runId, "stopped from the room").pipe(
                      Effect.as({ ok: true as const, ...target }),
                      Effect.catch((error: unknown) =>
                        Effect.succeed({
                          ok: false as const,
                          ...target,
                          reason: error instanceof Error ? error.message : String(error),
                        }),
                      ),
                    ),
                  { concurrency: 4 },
                ),
                (results) => ({
                  stopped: results
                    .filter((entry: { ok: boolean }) => entry.ok)
                    .map(({ name, runId }: { name: string; runId: string }) => ({ name, runId })),
                  failed: results
                    .filter((entry: { ok: boolean }) => !entry.ok)
                    .map(
                      ({
                        name,
                        runId,
                        reason,
                      }: {
                        name: string;
                        runId: string;
                        reason: string;
                      }) => ({ name, runId, reason }),
                    ),
                }),
              ),
            );
      const reported = yield* postRoom(
        stopNotice({
          ...stopCommand,
          roster: read.roster,
          stopped: cancelled.stopped,
          failed: cancelled.failed,
          truncated: found.truncated,
        }),
      );
      return { started: [], stopped: cancelled.stopped, unknown: stopCommand.unknown, reported };
    }
    const said = addressed(payload.text, read.roster);
    const started = yield* step(
      "start",
      {
        returns: Schema.Array(RoomRun),
      },
      Effect.forEach(said.names, (name: string) =>
        Effect.map(
          start(
            bot,
            { name, project: payload.project, text: payload.text },
            { key: `${run.id}/${name}` },
          ),
          (begun: { runId: string }) => ({ name, runId: begun.runId }),
        ),
      ),
    );
    const notice = roomNotice({ names: said.names, unknown: said.unknown, roster: read.roster });
    const reported = notice === null ? false : yield* postRoom(notice);
    return { started, stopped: [], unknown: said.unknown, reported };
  }),
);

const RoomOpenPayload = Schema.Struct({
  project: Project,
  /** The keeper's agent, named: a cheap model does, as it only passes messages on. The project's default could be Codex. */
  model: Model,
  /** The command the keeper runs, a name or a path: `invapp` when left out, `invapp-<zone>` in a zone on Ultra. */
  command: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._/-]+$/))),
});

/** A project's room: a thread whose keeper passes each message on, stored as `rooms/<project>`. */
workflow(
  "room-open",
  {
    version: 1,
    payload: RoomOpenPayload,
    returns: Thread,
    // A run that ends with no room, its keeper failed or the run cancelled, clears its claim, so another can open it.
    onEnd: (payload, end) =>
      Effect.asVoid(
        roomEntry(payload.project).update((current: Option.Option<unknown>) =>
          releaseClaim(Option.getOrNull(current), end.id),
        ),
      ),
  },
  Effect.fn(function* (payload, run) {
    yield* title(`Room: ${payload.project}`);
    if (isCodex(payload.model)) {
      return yield* stop("Codex isn't the keeper's agent: name another instance");
    }
    const keeperProblem = yield* step(
      "provider",
      { returns: Schema.NullOr(Schema.String) },
      typeof threads.provider === "function"
        ? threads.provider(payload.model.instanceId).pipe(
            Effect.map((provider) => keeperDriverProblem(payload.model.instanceId, provider)),
            Effect.catch((error: unknown) =>
              Effect.succeed(
                `Could not verify keeper agent instance ${JSON.stringify(payload.model.instanceId)}: ${error instanceof Error ? error.message : String(error)}`,
              ),
            ),
          )
        : Effect.succeed(
            `Could not verify keeper agent instance ${JSON.stringify(payload.model.instanceId)}: this server cannot look up provider drivers for workflows.`,
          ),
    );
    if (keeperProblem !== null) {
      return yield* stop(keeperProblem);
    }
    // One room a project: the run claims its entry in one store update, only where nothing is, before any keeper starts.
    const claim = yield* step(
      "claim",
      { returns: Schema.Struct({ go: Schema.Boolean, held: Schema.NullOr(Schema.String) }) },
      Effect.gen(function* () {
        let said = { go: false, held: null as string | null };
        const nowMs = Date.now();
        yield* roomEntry(payload.project).update((current: Option.Option<unknown>) => {
          const claimed = claimRoom(Option.getOrNull(current), run.id, { nowMs });
          said = { go: claimed.go, held: claimed.held };
          return claimed.next;
        });
        return said;
      }),
    );
    if (!claim.go) {
      return yield* stop(
        `${claim.held}: to open another, end that run, or delete the room's thread and use Open room in the Bots panel`,
      );
    }
    // The room's own heredoc terminator, made once: a replay keeps it, so the brief stays the one the keeper was given.
    const end = yield* step("terminator", { returns: Schema.String }, Effect.sync(newTerminator));
    const keeper = yield* agent.try("room", {
      project: payload.project,
      title: "Room",
      runtimeMode: "full-access",
      model: payload.model,
      brief: keeperBrief({ project: payload.project, command: payload.command, end }),
      timeout: "30 minutes",
    });
    if (keeper.outcome === "failed") return yield* stop(`the room couldn't open: ${keeper.reason}`);
    const settled = yield* step(
      "store",
      { returns: Schema.Boolean },
      Effect.gen(function* () {
        let ours = false;
        yield* roomEntry(payload.project).update((current: Option.Option<unknown>) => {
          const room = settleRoom(Option.getOrNull(current), run.id, keeper.thread);
          ours = room.ours;
          return room.next;
        });
        return ours;
      }),
    );
    if (!settled) {
      return yield* stop(
        `another room took ${roomKey(payload.project)} while this one opened: thread ${keeper.thread.threadId} isn't the room`,
      );
    }
    return keeper.thread;
  }),
);
