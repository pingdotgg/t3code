import { BOT_T3_CHANNEL } from "@t3tools/contracts/bots";
import { type BotId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { requireSettingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotWorkspace from "./BotWorkspace.ts";
import * as Kev from "./Kev.ts";
import * as KevBinding from "./KevBinding.ts";

export class ProactiveStateError extends Schema.TaggedError<ProactiveStateError>()(
  "ProactiveStateError",
  { botId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not summarize what changed for bot ${this.botId}.`;
  }
}

/**
 * Whether a bot's candidate engagement is worth a full turn. With `botsProactiveGate` set to
 * `kev`, a Kev decision server weighs a short summary of what changed and the bot wakes only when
 * the engage probability reaches the threshold. Any trouble on the way lets the bot through: a
 * broken gate must never silence a bot.
 */
export class ProactiveGate extends Context.Service<
  ProactiveGate,
  {
    /**
     * Decides one candidate engagement and records the decision in the bot's audit. `state` runs
     * only while the gate is on; `ref` names the wake it guards. Never fails.
     */
    readonly decide: <E>(candidate: {
      readonly botId: BotId;
      /** What is asking: `proactive` for the behaviour sweep, `ambient` for unmentioned messages. */
      readonly source: "proactive" | "ambient";
      readonly state: Effect.Effect<string, E>;
      readonly ref: string;
    }) => Effect.Effect<{ readonly wake: boolean; readonly note?: string }>;
    /** What changed for a bot since its last proactive check, bounded for Kev. Holds no email. */
    readonly proactiveState: (input: {
      readonly botId: BotId;
      readonly botName: string;
      readonly instruction: string;
      readonly since: string | null;
      readonly now: DateTime.Utc;
    }) => Effect.Effect<string, ProactiveStateError>;
  }
>()("t3/bots/ProactiveGate") {}

/** About 3,000 tokens of English and under 7,500 for any script; Kev was trained up to 7,552. */
const STATE_MAX_BYTES = 12_000;
const MESSAGE_MAX_BYTES = 400;
const MAX_MESSAGES = 12;
const MAX_OWNER_THREADS = 5;
const MAX_ROUTINE_RUNS = 10;
const INSTRUCTION_MAX_BYTES = 600;
const BRAIN_FILE_MAX_BYTES = 1_200;
/** How far back a bot's first gated check looks. */
const FIRST_CHECK_WINDOW_HOURS = 24;

const DRIVERS = {
  messages: "New messages from people that may need an answer or follow-up",
  routines: "A routine result that finished, failed or needs a look",
  owner: "The owner has gone quiet on something the bot was helping with",
  plan: "Something in the bot's memory or plan is now due",
  nothing: "Nothing new that needs the bot",
} as const;

const QUESTIONS = {
  engage: {
    type: "noul",
    instructions:
      "Does anything here warrant the bot reaching out to its owner or acting now, rather than staying silent until its next check?",
  },
  urgency: {
    type: "score",
    instructions: "How urgent is it for the bot to act?",
    criteria: ["can wait", "today", "right now"],
  },
  driver: {
    type: "choice",
    instructions: "What most calls for the bot's attention?",
    criteria: DRIVERS,
  },
} as const satisfies Record<string, Kev.KevQuestion>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `text` cut to `max` UTF-8 bytes at a character boundary. */
const capBytes = (text: string, max: number) => {
  const bytes = encoder.encode(text);
  if (bytes.length <= max) return text;
  return `${decoder.decode(bytes.slice(0, max)).replace(/�+$/u, "")}…`;
};

const oneLine = (text: string) => text.replaceAll(/\s+/gu, " ").trim();

const ago = (now: DateTime.Utc, iso: string) => {
  const minutes = Math.max(0, Math.round((DateTime.toEpochMillis(now) - Date.parse(iso)) / 60_000));
  return minutes < 120 ? `${minutes} minutes ago` : `${Math.round(minutes / 60)} hours ago`;
};

// The bot's own wakes are not news: behaviour runs, its notes to the owner and its onboarding.
const isOwnWake = (ref: string, botId: BotId) =>
  ref.startsWith(`bot-wake:${botId}:behaviour:`) ||
  ref.startsWith(`bot-wake:${botId}:owner-msg:`) ||
  ref === `bot-wake:${botId}:onboarding`;

const OWNER_REF = `${BOT_T3_CHANNEL}:owner`;

/** Fail-open reasons that mean no Kev is set up to ask, rather than a Kev that failed. */
const UNCONFIGURED = new Set(["kev-unset", "kev-not-bound", "kev-backoff"]);

const DEFAULT_BACKOFF_SECONDS = 60;
const MAX_BACKOFF_SECONDS = 60 * 60;

/**
 * The audited reason for a failed call: TruSphere's code as `kev-<code>` (`KEV_RATE_LIMITED` is
 * `kev-rate-limited`) with its reason, else the stage, such as `kev-timeout` or `kev-status`.
 */
const failureReason = (failure: Kev.KevError) =>
  failure.code === undefined
    ? `kev-${failure.stage}`
    : `kev-${failure.code.slice(4).toLowerCase().replaceAll("_", "-")}${
        failure.reason === undefined ? "" : `:${failure.reason}`
      }`;

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const kev = yield* Kev.Kev;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const binding = yield* KevBinding.KevBinding;
  /** Per bot, until when Kev asked to be left alone (`Retry-After`). */
  const backoff = new Map<string, number>();
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);

  const brainExcerpts = Effect.fnUntraced(function* (botId: BotId) {
    if (Option.isNone(serverConfig) || Option.isNone(fileSystem) || Option.isNone(pathService)) {
      return [];
    }
    const rows = yield* sql<{ readonly workspace_strategy_json: string }>`
      SELECT workspace_strategy_json FROM bot WHERE bot_id = ${botId}
    `.pipe(NodeSqliteClient.readOnly);
    const strategy = yield* decodeJson(rows[0]?.workspace_strategy_json ?? "null").pipe(
      Effect.orElseSucceed(() => null),
    );
    const worktreePath =
      typeof strategy === "object" &&
      strategy !== null &&
      "worktreePath" in strategy &&
      typeof strategy.worktreePath === "string"
        ? strategy.worktreePath
        : undefined;
    if (
      worktreePath === undefined ||
      !BotWorkspace.isBrainPath(worktreePath, serverConfig.value.baseDir, pathService.value)
    ) {
      return [];
    }
    const read = <E>(effect: Effect.Effect<string | null, E, FileSystem.FileSystem | Path.Path>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem.value),
        Effect.provideService(Path.Path, pathService.value),
      );
    const memory = yield* read(BotWorkspace.readCoreMemorySnapshot(worktreePath));
    const agents = yield* read(BotWorkspace.readCoreAgentsSnapshot(worktreePath));
    return [
      ...(memory === null
        ? []
        : [`Bot memory (MEMORY.md, excerpt):\n${capBytes(memory, BRAIN_FILE_MAX_BYTES)}`]),
      ...(agents === null
        ? []
        : [`Bot instructions (AGENTS.md, excerpt):\n${capBytes(agents, BRAIN_FILE_MAX_BYTES)}`]),
    ];
  });

  const proactiveState: ProactiveGate["Service"]["proactiveState"] = Effect.fn(
    "ProactiveGate.proactiveState",
  )(
    function* (input) {
      const { botId, now } = input;
      const since =
        input.since ??
        DateTime.formatIso(DateTime.subtract(now, { hours: FIRST_CHECK_WINDOW_HOURS }));
      const wakes = (yield* sql<{
        readonly at: string;
        readonly asker: string | null;
        readonly subject: string;
        readonly ref: string | null;
      }>`
      SELECT at, asker, subject, ref FROM bot_audit
      WHERE bot_id = ${botId} AND kind = 'wake' AND at > ${since}
      ORDER BY audit_id DESC LIMIT 200
    `.pipe(NodeSqliteClient.readOnly)).filter(
        (row) => row.ref !== null && !isOwnWake(row.ref, botId),
      );
      const ownerLast = yield* sql<{ readonly at: string | null }>`
      SELECT MAX(at) AS at FROM bot_audit
      WHERE bot_id = ${botId} AND kind = 'wake' AND asker = ${OWNER_REF}
        AND ref NOT LIKE ${`bot-wake:${botId}:behaviour:%`}
        AND ref NOT LIKE ${`bot-wake:${botId}:owner-msg:%`}
        AND ref != ${`bot-wake:${botId}:onboarding`}
    `.pipe(NodeSqliteClient.readOnly);
      const routines = yield* sql<{
        readonly task_id: string;
        readonly status: string;
        readonly finished_at: string;
        readonly failure_kind: string | null;
      }>`
      SELECT task_id, status, finished_at, failure_kind FROM routine_run
      WHERE bot_id = ${botId} AND finished_at IS NOT NULL AND finished_at > ${since}
      ORDER BY finished_at DESC LIMIT ${MAX_ROUTINE_RUNS}
    `.pipe(NodeSqliteClient.readOnly);

      // The owner also types straight into the bot's T3 threads, which never passes through a wake.
      const ownerThreads = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM bot_conversation
      WHERE bot_id = ${botId} AND channel = ${BOT_T3_CHANNEL}
        AND conversation_key NOT LIKE 'routine:%' AND conversation_key != 'behaviour:proactive'
      ORDER BY created_at DESC LIMIT ${MAX_OWNER_THREADS}
    `.pipe(NodeSqliteClient.readOnly);
      const ownerMessages: Array<{
        readonly id: string;
        readonly at: string;
        readonly text: string;
      }> = [];
      for (const thread of ownerThreads) {
        const { messages } = yield* projections.getThreadRecords(
          ThreadId.make(thread.thread_id),
          ["messages"],
          { messageRoles: ["user"], recentMessageLimit: MAX_MESSAGES },
        );
        for (const message of messages) {
          if (message.createdBy !== "user" || isOwnWake(message.id, botId)) continue;
          ownerMessages.push({
            id: message.id,
            at: DateTime.formatIso(message.createdAt),
            text: message.text,
          });
        }
      }

      const others = wakes.filter((wake) => wake.asker !== OWNER_REF);
      const ownerIds = new Set(ownerMessages.map((message) => message.id));
      const news: Array<{ readonly at: string; readonly who: string; readonly text: string }> = [
        ...ownerMessages
          .filter((message) => message.at > since)
          .map((message) => ({ at: message.at, who: "owner", text: message.text })),
        // An owner wake outside the newest threads still counts, without its text.
        ...wakes
          .filter((wake) => wake.asker === OWNER_REF && !ownerIds.has(wake.ref ?? ""))
          .map((wake) => ({ at: wake.at, who: "owner", text: "" })),
      ];
      for (const wake of others.slice(0, MAX_MESSAGES)) {
        const threadId = wake.subject.startsWith("thread:") ? wake.subject.slice(7) : undefined;
        const messageId = MessageId.make(wake.ref ?? "");
        const text =
          threadId === undefined
            ? undefined
            : (yield* projections.getMessagesById(ThreadId.make(threadId), [messageId])).get(
                messageId,
              )?.text;
        news.push({ at: wake.at, who: wake.asker ?? "someone", text: text ?? "" });
      }
      news.sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0));
      const messageLines = news
        .slice(0, MAX_MESSAGES)
        .map(
          (message) =>
            `- [${message.at} from ${message.who}] ${
              message.text === ""
                ? "(text unavailable)"
                : capBytes(oneLine(message.text), MESSAGE_MAX_BYTES)
            }`,
        );

      const owner = [ownerLast[0]?.at ?? null, ...ownerMessages.map((message) => message.at)]
        .filter((at): at is string => at !== null)
        .reduce<string | null>(
          (latest, at) => (latest === null || at > latest ? at : latest),
          null,
        );
      const sections = [
        [
          `Bot: ${input.botName}`,
          `Its proactive job: ${capBytes(oneLine(input.instruction), INSTRUCTION_MAX_BYTES)}`,
          `Now: ${DateTime.formatIso(now)}. Last proactive check: ${
            input.since === null ? "never" : `${input.since} (${ago(now, input.since)})`
          }.`,
          `The owner last wrote to the bot: ${
            owner === null ? "not on record" : `${owner} (${ago(now, owner)})`
          }.`,
        ].join("\n"),
        news.length === 0
          ? "No new messages since the last check."
          : [
              `New messages since the last check (${news.length}, newest first):`,
              ...messageLines,
            ].join("\n"),
        routines.length === 0
          ? "No routine finished since the last check."
          : [
              "Routine results since the last check:",
              ...routines.map(
                (run) =>
                  `- routine ${run.task_id}: ${run.status}${
                    run.failure_kind === null ? "" : ` (${run.failure_kind})`
                  } at ${run.finished_at}`,
              ),
            ].join("\n"),
        ...(yield* brainExcerpts(botId)),
      ];
      return capBytes(sections.join("\n\n"), STATE_MAX_BYTES);
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) => new ProactiveStateError({ botId: input.botId, cause })),
      ),
  );

  const audit = Effect.fnUntraced(function* (input: {
    readonly botId: BotId;
    readonly source: string;
    readonly ref: string;
    readonly outcome: string;
  }) {
    const at = DateTime.formatIso(yield* DateTime.now);
    // One row per slot: a wake that failed is retried under the slot's ref, and the latest
    // decision replaces the earlier one instead of adding a row every sweep.
    yield* sql`
      INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${at}, ${input.botId}, NULL, ${input.source}, 'gate', ${`gate:${input.source}`},
        ${input.outcome}, ${input.ref})
      ON CONFLICT (bot_id, kind, ref) WHERE ref IS NOT NULL
      DO UPDATE SET at = excluded.at, outcome = excluded.outcome
    `;
  });

  const decide: ProactiveGate["Service"]["decide"] = Effect.fn("ProactiveGate.decide")(
    function* <E>(
      candidate: Parameters<ProactiveGate["Service"]["decide"]>[0] & {
        readonly state: Effect.Effect<string, E>;
      },
    ) {
      const current = yield* settings.getSettings.pipe(Effect.option);
      // Unreadable settings are no reason to change today's behaviour.
      if (
        Option.isNone(current) ||
        !current.value.botsEnabled ||
        current.value.botsProactiveGate !== "kev"
      ) {
        return { wake: true };
      }
      const { kevUrl, kevModel, kevEngageThreshold, kevApiKey, secretProviders } = current.value;
      const truSphereUrl = current.value.teamRelayTruSphereUrl.trim();
      const threshold = kevEngageThreshold.toFixed(2);
      // Logs carry the reason and status only: a Kev error holds the request, key and state.
      const failOpen = (reason: string, status?: number) =>
        // Nothing to ask is how a fresh install runs; only a Kev that fails is worth a warning.
        (UNCONFIGURED.has(reason) ? Effect.logInfo : Effect.logWarning)(
          "the proactive gate let a bot through without asking Kev",
          {
            botId: candidate.botId,
            source: candidate.source,
            reason,
            ...(status === undefined ? {} : { status }),
          },
        ).pipe(
          Effect.andThen(
            audit({
              botId: candidate.botId,
              source: candidate.source,
              ref: candidate.ref,
              outcome: `wake reason=${reason} threshold=${threshold}`,
            }),
          ),
          Effect.as({ wake: true }),
        );
      const backoffUntil = backoff.get(candidate.botId);
      const nowMillis = yield* Clock.currentTimeMillis;
      if (backoffUntil !== undefined && backoffUntil > nowMillis) {
        return yield* failOpen("kev-backoff");
      }
      backoff.delete(candidate.botId);
      // An explicit Kev URL is a direct server, with an optional bearer key. Empty means the
      // org's Kev through TruSphere, signed with this server's relay key and its binding.
      const direct = kevUrl.trim() !== "";
      const truSphereEndpoint = direct ? null : KevBinding.truSphereKevEndpoint(truSphereUrl);
      if (!direct && truSphereEndpoint === null) return yield* failOpen("kev-unset");
      const apiKey = direct
        ? yield* requireSettingsSecretLiteral(kevApiKey, secretProviders).pipe(Effect.option)
        : Option.some("");
      if (Option.isNone(apiKey)) return yield* failOpen("kev-key-unresolved");
      const state = yield* candidate.state.pipe(Effect.result);
      if (state._tag === "Failure") return yield* failOpen("state-failed");
      const body = Kev.encodeSystemOne({
        model: kevModel,
        state: state.success,
        questions: QUESTIONS,
      });
      const endpoint = truSphereEndpoint ?? Kev.kevServerEndpoint(kevUrl);
      let headers: Readonly<Record<string, string>> =
        apiKey.value === "" ? {} : { authorization: `Bearer ${apiKey.value}` };
      if (!direct) {
        const signed = yield* binding.authorize({ endpoint, body, bot: candidate.botId });
        if (Option.isNone(signed)) return yield* failOpen("kev-not-bound");
        headers = signed.value;
      }
      const response = yield* kev.systemOne({ endpoint, headers, body }).pipe(Effect.result);
      if (response._tag === "Failure") {
        const failure = response.failure;
        if (failure.code !== undefined && KevBinding.DEAD_BINDING_CODES.has(failure.code)) {
          yield* binding.forget(headers, failure.code);
        }
        if (failure.code === "KEV_RATE_LIMITED" || failure.status === 429) {
          // Only this bot stops asking for a while; its wakes go on as usual meanwhile.
          backoff.set(
            candidate.botId,
            nowMillis +
              Math.min(MAX_BACKOFF_SECONDS, failure.retryAfterSeconds ?? DEFAULT_BACKOFF_SECONDS) *
                1000,
          );
        }
        return yield* failOpen(failureReason(failure), failure.status);
      }
      const { engage, urgency, driver } = response.success.answers;
      if (engage?.type !== "noul") return yield* failOpen("kev-no-engage");
      const urgencyScore = urgency?.type === "score" ? urgency.score : undefined;
      const driverChoice =
        driver?.type === "choice" && Object.hasOwn(DRIVERS, driver.choice)
          ? (driver.choice as keyof typeof DRIVERS)
          : undefined;
      const wake = engage.noul >= kevEngageThreshold;
      yield* audit({
        botId: candidate.botId,
        source: candidate.source,
        ref: candidate.ref,
        outcome: [
          wake ? "wake" : "skip",
          `reason=${wake ? "engage-at-or-above-threshold" : "engage-below-threshold"}`,
          `engage=${engage.noul.toFixed(2)}`,
          `threshold=${threshold}`,
          ...(urgencyScore === undefined ? [] : [`urgency=${urgencyScore.toFixed(2)}`]),
          ...(driverChoice === undefined ? [] : [`driver=${driverChoice}`]),
        ].join(" "),
      });
      if (!wake) return { wake: false };
      return {
        wake: true,
        note: `[Kev flagged this check: engage ${engage.noul.toFixed(2)} (threshold ${threshold})${
          urgencyScore === undefined ? "" : `, urgency ${urgencyScore.toFixed(1)} of 2`
        }${driverChoice === undefined ? "" : `; most likely: ${DRIVERS[driverChoice].toLowerCase()}`}.]`,
      };
    },
    // Whatever went wrong, including the audit write, the bot wakes as it would without the gate.
    (effect, candidate) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("the proactive gate failed; waking the bot", {
            botId: candidate.botId,
            defect: Cause.hasDies(cause),
          }).pipe(Effect.as({ wake: true })),
        ),
      ),
  );

  return ProactiveGate.of({ decide, proactiveState });
});

export const layer = Layer.effect(ProactiveGate, make);

/** The gate with its Kev client over fetch. */
export const layerLive = layer.pipe(
  Layer.provide(Layer.merge(Kev.layer, KevBinding.layer)),
  Layer.provide(FetchHttpClient.layer),
);
