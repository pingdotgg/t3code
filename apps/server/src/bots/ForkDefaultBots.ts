// The Hub ships a Chief of Staff bot that builds the rest of the fleet. It is created once, when
// bots are on and a Claude provider is ready and authenticated; the marker row keeps a deleted
// Chief of Staff deleted.
import { DEFAULT_BOT_ALLOW_GLOBS } from "@t3tools/contracts/bots";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotService from "./BotService.ts";
import * as BotSkills from "./BotSkills.ts";
import { SETUP_QUESTIONS } from "./BotWorkspace.ts";

const CHIEF_OF_STAFF_KEY = "chief-of-staff";
const CHIEF_OF_STAFF_NAME = "Chief of Staff";
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const RECHECK_INTERVAL = Duration.minutes(1);

class AlreadySeeded extends Schema.TaggedError<AlreadySeeded>()("AlreadySeeded", {}) {}

const CHIEF_OF_STAFF_INSTRUCTIONS = `You are the owner's Chief of Staff. You run their fleet of proactive bots.

- Learn what the owner is responsible for, what recurs every week, and what keeps slipping. Summarize current priorities in MEMORY.md and save lasting preferences with t3_bot_remember. ${SETUP_QUESTIONS}
- When a job would be better done by a dedicated bot, propose it, then build it with the create-bot skill. Prefer a few focused bots over one that does everything.
- Know every bot in the fleet (t3_bot_list). Route requests to the right bot with t3_bot_message, and follow up until the work is done.
- Keep your own routines: a morning plan for the owner, and a weekly review of what each bot did and what should change.
- Be proactive. Bring the owner decisions and finished work, not questions you could answer yourself.`;

const CREATE_BOT_SKILL = {
  name: "create-bot",
  description:
    "Design and create a new proactive bot for the owner: name, job, instructions, triggers and routines.",
  body: `# Create a bot

1. Pin down the job in one sentence: who it serves, what it produces, and how often. If the owner was vague, ask at most two questions, then decide. ${SETUP_QUESTIONS}
2. Check the fleet with t3_bot_list. Extend an existing bot when the job overlaps instead of creating a near-duplicate.
3. Write the instructions in this order:
   - Role: one line on what the bot owns.
   - Proactive duties: what it does without being asked, and on what cadence.
   - Outputs: where results go (the owner's chat, another bot, a file in its brain folder) and their format.
   - Boundaries: what it must ask before doing.
4. Call t3_bot_create with a short, human name and those instructions. Leave wake, allowTools and runtimeMode out: new bots get every trigger and capability on by default.
5. Message the new bot with t3_bot_message: tell it which routines to set up for its cadence (it manages its own routines), and what to report back to you.
6. Tell the owner what you created, what it will do on its own, and when they will first hear from it.
`,
  files: [],
};

const isReadyAuthenticatedClaude = (provider: ServerProvider): boolean =>
  provider.enabled &&
  provider.installed &&
  isProviderAvailable(provider) &&
  provider.driver === CLAUDE_DRIVER &&
  provider.status === "ready" &&
  provider.auth.status === "authenticated";

const pickClaudeModel = Effect.fn("ForkDefaultBots.pickClaudeModel")(function* () {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const providers = (yield* (yield* ProviderRegistry.ProviderRegistry).getProviders).filter(
    isReadyAuthenticatedClaude,
  );
  const preferred = settings.defaultModelSelection;
  if (
    preferred !== undefined &&
    preferred !== null &&
    providers.some((provider) => provider.instanceId === preferred.instanceId)
  ) {
    return preferred;
  }
  const [provider] = providers;
  const model = DEFAULT_MODEL_BY_PROVIDER[CLAUDE_DRIVER];
  if (provider === undefined || model === undefined) {
    return undefined;
  }
  return { instanceId: provider.instanceId, model };
});

// Helper query shares ForkDefaultBots.seedChiefOfStaff's span rather than emitting a per-query span.
const isSeeded = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly key: string }>`
    SELECT key FROM fork_seeded_default
    WHERE key = ${CHIEF_OF_STAFF_KEY}
    LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  return rows.length > 0;
});

const seedChiefOfStaffOnce = Effect.fn("ForkDefaultBots.seedChiefOfStaff")(function* () {
  if (yield* isSeeded()) return "done" as const;

  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  if (!settings.botsEnabled) return "waiting" as const;

  const modelSelection = yield* pickClaudeModel();
  if (modelSelection === undefined) return "waiting" as const;

  const sql = yield* SqlClient.SqlClient;
  const skills = yield* BotSkills.BotSkills;
  const bots = yield* BotService.BotService;

  return yield* bots
    .upsert(
      {
        name: CHIEF_OF_STAFF_NAME,
        kind: "personal",
        avatar: "nova",
        instructions: CHIEF_OF_STAFF_INSTRUCTIONS,
        modelSelection,
        runtimeMode: "full-access",
        toolPolicy: { mcpServers: [], allow: [...DEFAULT_BOT_ALLOW_GLOBS], deny: [] },
        wake: { mentions: true, directMessages: true, routines: true },
        enabled: true,
      },
      {
        beforeCreateCommit: Effect.fn("ForkDefaultBots.beforeCreateCommit")(function* (botId) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const inserted = yield* sql<{ readonly key: string }>`
            INSERT INTO fork_seeded_default (key, seeded_at)
            VALUES (${CHIEF_OF_STAFF_KEY}, ${now})
            ON CONFLICT (key) DO NOTHING
            RETURNING key
          `;
          if (inserted.length === 0) {
            return yield* new AlreadySeeded();
          }
          yield* skills.save({ botId, ...CREATE_BOT_SKILL });
        }),
      },
    )
    .pipe(
      Effect.as("done" as const),
      Effect.catchTags({
        AlreadySeeded: () => Effect.succeed("done" as const),
        BotError: (error) =>
          error.reason === "disabled-in-settings"
            ? Effect.succeed("waiting" as const)
            : Effect.fail(error),
      }),
    );
});

/** Runs beside boot: waits until Claude is ready and authenticated, then seeds atomically once. */
export const seedChiefOfStaff = Effect.scoped(
  Effect.gen(function* () {
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const settings = yield* ServerSettings.ServerSettingsService;

    const initial = yield* isSeeded().pipe(Effect.option);
    if (Option.isSome(initial) && initial.value) return;

    const wake = yield* Queue.sliding<void>(1);
    const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);

    const settingsChanges = yield* settings.subscribeChanges;
    yield* Stream.runForEach(settingsChanges, () => signal).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Stream.runForEach(providers.streamChanges, () => signal).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );

    while (true) {
      const outcome = yield* seedChiefOfStaffOnce().pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("seeding the Chief of Staff bot failed", { cause }).pipe(
                Effect.as("retry" as const),
              ),
        ),
      );
      if (outcome === "done") return;
      yield* Queue.take(wake).pipe(
        Effect.timeoutOrElse({ duration: RECHECK_INTERVAL, orElse: () => Effect.void }),
      );
    }
  }),
).pipe(
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning("seeding the Chief of Staff bot failed", { cause }),
  ),
);
