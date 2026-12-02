import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthDiagnosticsReadScope,
  AuthKinChatScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { IsoDateTime, KinText, KinTrimmedText, NonNegativeInt } from "./baseSchemas.ts";
import { KinAgentId, KinChatError, KinOrgId, KinWidgetId } from "./kinChat.ts";

/**
 * Why an agent's turn could not run, read by the server from the error itself, never from a
 * model's words. `signin`, `access`, `model` and `program` are `setupFailure`'s; `backup` is no
 * recent good backup.
 */
export const KinTroubleCause = Schema.Literals([
  "space",
  "signin",
  "access",
  "model",
  "program",
  "usage_limit",
  "daily_limit",
  "unreachable",
  "connection",
  "restart",
  "backup",
  "unknown",
  "memory",
]);
export type KinTroubleCause = typeof KinTroubleCause.Type;

/** What a person can do about it from the app; each is a fixed operation or a place to open. */
export const KinTroubleAction = Schema.Literals([
  "free_space",
  "retry",
  "sign_in",
  "open_agent",
  "open_daily_limit",
  "open_connection",
  "back_up",
  "copy_details",
]);
export type KinTroubleAction = typeof KinTroubleAction.Type;

/** Kin's own widget type for an open trouble: one card per cause, in the owner's chat. */
export const KIN_HOST_TROUBLE_CARD = "host_trouble";

/** The agents a trouble stopped, by name when it opened. */
const KinTroubleAgent = Schema.Struct({
  agentId: KinAgentId,
  name: KinTrimmedText.check(Schema.isMaxLength(200)),
  /** The AI account it runs on, for Sign in again to open that account's own settings. */
  instanceId: Schema.optionalKey(KinTrimmedText.check(Schema.isMaxLength(200))),
});

/**
 * One cause's open notice. `count` is how many turns it holds; `closed` is set once the cause
 * cleared, with how many held turns then ran. `using` is what fills the disk, measured cheaply,
 * on a space card when clearing old files was not enough. `detail` is the error's short line.
 */
export const KinHostTroubleCard = Schema.Struct({
  cause: KinTroubleCause,
  agents: Schema.Array(KinTroubleAgent).check(Schema.isMaxLength(50)),
  count: NonNegativeInt,
  openedAt: IsoDateTime,
  resetAt: Schema.optionalKey(IsoDateTime),
  using: Schema.optionalKey(KinText.check(Schema.isMaxLength(400))),
  connection: Schema.optionalKey(
    Schema.Struct({
      connectionId: KinTrimmedText.check(Schema.isMaxLength(200)),
      name: KinTrimmedText.check(Schema.isMaxLength(200)),
      since: Schema.optionalKey(IsoDateTime),
      more: Schema.optionalKey(NonNegativeInt),
    }),
  ),
  /** Backups only: whether this computer has a nightly backup set up, so Back up now can run. */
  backupConfigured: Schema.optionalKey(Schema.Boolean),
  /** Backups only: when the last good one ran; absent when none ever did. */
  lastGoodAt: Schema.optionalKey(IsoDateTime),
  detail: Schema.optionalKey(KinText.check(Schema.isMaxLength(600))),
  /** Of the held turns, those with a time (a reminder, a scheduled run) that pass it unrun. */
  expiring: Schema.optionalKey(NonNegativeInt),
  /** Turns Kin stopped retrying by itself: only Try again runs them now. */
  stopped: Schema.optionalKey(NonNegativeInt),
  stranded: Schema.optionalKey(NonNegativeInt),
  /** The held turns' events, so Try again and the cause clearing run exactly those. */
  held: Schema.optionalKey(
    Schema.Array(KinTrimmedText.check(Schema.isMaxLength(200))).check(Schema.isMaxLength(500)),
  ),
  closed: Schema.NullOr(Schema.Struct({ at: IsoDateTime, ran: NonNegativeInt })),
});
export type KinHostTroubleCard = typeof KinHostTroubleCard.Type;

const names = (agents: ReadonlyArray<{ readonly name: string }>) => {
  const list = [...new Set(agents.map((agent) => agent.name))];
  if (list.length === 0) return "your agents";
  if (list.length === 1) return list[0]!;
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list[0]} and ${list.length - 1} other agents`;
};
const turns = (count: number) => (count === 1 ? "the held turn" : `the ${count} held turns`);
const them = (count: number) => (count === 1 ? "it" : "them");

/** The table's short form, for the line in the chat where the turn was asked: "<agent> couldn't start: …". */
export const KIN_TROUBLE_WHY: Readonly<Record<KinTroubleCause, string>> = {
  space: "Avalon Flow's computer ran out of space",
  signin: "its AI account is signed out",
  access: "its AI account can't use the model it's set to use",
  model: "its AI account doesn't offer the model it's set to use",
  program: "Avalon Flow couldn't run its AI program",
  usage_limit: "its AI account reached its usage limit",
  daily_limit: "today's Daily limit is used up",
  unreachable: "Avalon Flow couldn't reach the AI provider",
  connection: "a connection it needed needs signing in again",
  restart: "Avalon Flow restarted",
  backup: "Avalon Flow's computer has no recent backup",
  unknown: "something went wrong that Avalon Flow doesn't recognise",
  memory: "Avalon Flow couldn't load its saved memory",
};

/**
 * The one table: for each cause, what a person reads, what Kin is doing about it, and what they
 * can do from the app. Server notices, pushes, the agents' read tool and every client use it.
 * `at` formats a time on the reader's clock; the server passes its own.
 */
export function kinTroubleWords(
  card: TroubleFacts & Pick<KinHostTroubleCard, "expiring" | "stopped" | "stranded">,
  at: (iso: string) => string,
): TroubleWords {
  const words = wordsByCause(card, at);
  const expiring = card.expiring ?? 0;
  const stranded = card.stranded ?? 0;
  const stopped = Math.max(0, (card.stopped ?? 0) - stranded);
  const more = [
    expiring === 0
      ? null
      : expiring === card.count
        ? `${card.count === 1 ? "It has a set time" : "They have set times"} and won't run if this lasts past ${card.count === 1 ? "it" : "them"}.`
        : `${expiring === 1 ? "One of them has a set time" : `${expiring} of them have set times`} and won't run if this lasts past ${expiring === 1 ? "it" : "them"}.`,
    stopped === 0
      ? null
      : `Avalon Flow stopped retrying ${stopped === 1 ? "one turn" : `${stopped} turns`} by itself after too many tries. Try again runs ${them(stopped)}.`,
    stranded === 0
      ? null
      : `${stranded === 1 ? "One turn stopped" : `${stranded} turns stopped`} after starting work. Check what was already done before tapping Try again.`,
  ].filter((line) => line !== null);
  if (more.length === 0) return words;
  return {
    ...words,
    doing: [card.count === 0 && stranded > 0 ? null : words.doing, ...more]
      .filter((line) => line !== null)
      .join(" "),
    actions:
      stopped + stranded > 0 && !words.actions.includes("retry")
        ? [...words.actions, "retry"]
        : words.actions,
  };
}

type TroubleFacts = Pick<
  KinHostTroubleCard,
  "cause" | "count" | "resetAt" | "using" | "connection" | "backupConfigured" | "lastGoodAt"
> & { readonly agents: ReadonlyArray<{ readonly name: string }> };
interface TroubleWords {
  readonly what: string;
  readonly doing: string | null;
  readonly actions: ReadonlyArray<KinTroubleAction>;
  readonly actionLabels?: Readonly<Partial<Record<KinTroubleAction, string>>>;
}

function wordsByCause(card: TroubleFacts, at: (iso: string) => string): TroubleWords {
  const who = names(card.agents);
  switch (card.cause) {
    case "space":
      return {
        what:
          card.using === undefined
            ? `Avalon Flow's computer ran out of space, so ${who} couldn't work.`
            : `Avalon Flow's computer ran out of space, so ${who} couldn't work. ${card.using}`,
        doing: `Avalon Flow keeps ${turns(card.count)} and runs ${them(card.count)} as soon as there is space.`,
        actions: ["free_space", "retry"],
      };
    case "signin":
      return {
        what: `The AI account behind ${who} is signed out, so ${card.agents.length > 1 ? "they" : "it"} couldn't work.`,
        doing: `Avalon Flow keeps ${turns(card.count)} and runs ${them(card.count)} once the account is signed in again. If Avalon Flow's settings can't sign it in, whoever set up its computer can.`,
        actions: ["sign_in", "retry"],
      };
    case "access":
      return {
        what: `The AI account behind ${who} can't use the model it's set to use.`,
        doing: `Avalon Flow keeps ${turns(card.count)} until the account or the model changes.`,
        actions: ["open_agent", "retry"],
      };
    case "model":
      return {
        what: `The AI account behind ${who} doesn't offer the model it's set to use.`,
        doing: `Avalon Flow keeps ${turns(card.count)} until another model is chosen.`,
        actions: ["open_agent", "retry"],
      };
    case "program":
      return {
        what: `Avalon Flow couldn't run the AI program behind ${who}.`,
        doing: `Avalon Flow keeps ${turns(card.count)} and runs ${them(card.count)} when the program starts again. Whoever set up Avalon Flow's computer can check why it won't start.`,
        actions: ["retry", "copy_details"],
      };
    case "usage_limit":
      return {
        what:
          card.resetAt === undefined
            ? `The AI account behind ${who} reached its usage limit.`
            : `The AI account behind ${who} reached its usage limit. It resets at ${at(card.resetAt)}.`,
        doing: `Avalon Flow keeps ${turns(card.count)} and runs ${them(card.count)} when the limit resets.`,
        actions: ["retry"],
      };
    case "daily_limit":
      return {
        what: "Today's Daily limit for your agents is used up.",
        doing: "Their other work waits until midnight in the company's time zone.",
        actions: ["open_daily_limit"],
      };
    case "unreachable":
      return {
        what: `Avalon Flow couldn't reach the AI provider, so ${who} couldn't work.`,
        doing: card.count === 0 ? null : "Avalon Flow keeps trying by itself.",
        actions: ["retry"],
      };
    case "connection": {
      const connection = card.connection;
      if (card.agents.length === 0 && connection?.since !== undefined) {
        const { name, since, more = 0 } = connection;
        return {
          what:
            more === 0
              ? `${name} stopped being read at ${at(since)}. New mail there isn't reaching Avalon Flow; signing it in again usually fixes it.`
              : `${name} and ${more} other mailbox${more === 1 ? "" : "es"} stopped being read at ${at(since)}. New mail there isn't reaching Avalon Flow; signing them in again usually fixes it.`,
          doing: null,
          actions: ["open_connection"],
          actionLabels: { open_connection: KIN_TROUBLE_ACTION_LABELS.sign_in },
        };
      }
      return {
        what: `${card.connection?.name ?? "A connection"} needs signing in again, and ${who} needed it.`,
        doing: null,
        actions: ["open_connection"],
      };
    }
    case "restart":
      return {
        what: `Avalon Flow restarted while ${who} was working.`,
        doing: "Avalon Flow picks it up again by itself.",
        actions: [],
      };
    case "backup":
      return {
        what:
          card.lastGoodAt === undefined
            ? "Avalon Flow's computer has no good backup yet, so a failed disk could lose the company's data."
            : `Avalon Flow's last good backup was at ${at(card.lastGoodAt)}, so a failed disk could lose what changed since.`,
        doing:
          card.backupConfigured === true
            ? "Avalon Flow closes this by itself once a backup succeeds."
            : "Nightly backups aren't set up on this computer yet. Whoever set up Avalon Flow's computer can turn them on.",
        actions: card.backupConfigured === true ? ["back_up"] : [],
      };
    case "memory":
      return {
        what: `Avalon Flow couldn't load saved memory, so ${who} couldn't work.`,
        doing: `Avalon Flow keeps ${turns(card.count)} and tries again by itself. If this keeps happening, whoever set up Avalon Flow's computer can check why its memory won't load.`,
        actions: ["retry", "copy_details"],
      };
    case "unknown":
      return {
        what: "Something went wrong that Avalon Flow doesn't recognise.",
        doing:
          card.count === 0
            ? null
            : `Avalon Flow keeps ${turns(card.count)} and tries again by itself.`,
        actions: ["retry", "copy_details"],
      };
  }
}

/** The line a closed card ends on; `at` formats the time on the reader's clock. */
export const kinTroubleClosedLine = (
  closed: NonNullable<KinHostTroubleCard["closed"]>,
  at: (iso: string) => string,
) =>
  closed.ran === 0
    ? `Fixed at ${at(closed.at)}.`
    : `Fixed at ${at(closed.at)}. ${closed.ran === 1 ? "The held turn ran" : `${closed.ran} held turns ran`}.`;

export const KIN_TROUBLE_ACTION_LABELS: Readonly<Record<KinTroubleAction, string>> = {
  free_space: "Free up space now",
  retry: "Try again",
  sign_in: "Sign in again",
  open_agent: "Open agent",
  open_daily_limit: "Open Daily limit",
  open_connection: "Open connection",
  back_up: "Back up now",
  copy_details: "Copy details",
};

export const KinHostInput = Schema.Struct({ orgId: KinOrgId });
export type KinHostInput = typeof KinHostInput.Type;

/** One trouble open now, as Settings › Kin's computer lists it. */
export const KinHostTrouble = Schema.Struct({
  widgetId: KinWidgetId,
  card: KinHostTroubleCard,
});
export type KinHostTrouble = typeof KinHostTrouble.Type;

/**
 * What a measure of the disk found, in bytes; null where it couldn't be measured. Measured in the
 * background and cached, never on a request.
 */
export const KinHostUsage = Schema.Struct({
  temporary: Schema.NullOr(NonNegativeInt),
  builds: Schema.NullOr(NonNegativeInt),
  backups: Schema.NullOr(NonNegativeInt),
  data: Schema.NullOr(NonNegativeInt),
  measuredAt: IsoDateTime,
});
export type KinHostUsage = typeof KinHostUsage.Type;

/**
 * Settings › Kin's computer. `host` is false on a dev or desktop server (no `KIN_CHECKOUT`): it has
 * no nightly backup and no hourly clean, so those parts are absent.
 */
export const KinHostStatus = Schema.Struct({
  host: Schema.Boolean,
  space: Schema.NullOr(
    Schema.Struct({
      freeBytes: NonNegativeInt,
      totalBytes: NonNegativeInt,
      level: Schema.Literals(["ok", "low", "out"]),
      usage: Schema.NullOr(KinHostUsage),
    }),
  ),
  backup: Schema.NullOr(
    Schema.Struct({
      configured: Schema.Boolean,
      lastGoodAt: Schema.NullOr(IsoDateTime),
      lastTriedAt: Schema.NullOr(IsoDateTime),
      failed: Schema.NullOr(KinText),
    }),
  ),
  agents: Schema.Struct({
    running: NonNegativeInt,
    held: NonNegativeInt,
    troubles: Schema.Array(KinHostTrouble),
  }),
  version: KinTrimmedText,
  startedAt: IsoDateTime,
});
export type KinHostStatus = typeof KinHostStatus.Type;

export const KinHostFreeSpaceResult = Schema.Struct({
  /** False on a server with no clean to run (not a Kin host). */
  ran: Schema.Boolean,
  removed: NonNegativeInt,
  freedBytes: NonNegativeInt,
  failed: NonNegativeInt,
  /** Old versions of Kin and old update backups of its database that went too. */
  builds: Schema.optionalKey(NonNegativeInt),
  backups: Schema.optionalKey(NonNegativeInt),
});
export type KinHostFreeSpaceResult = typeof KinHostFreeSpaceResult.Type;

export const KinHostBackUpResult = Schema.Struct({
  started: Schema.Boolean,
  /** Why it couldn't start: no backup set up, no backup service, or the service refused. */
  reason: Schema.optionalKey(Schema.Literals(["not_set_up", "unit_missing", "failed"])),
});
export type KinHostBackUpResult = typeof KinHostBackUpResult.Type;

export const KinHostRetryResult = Schema.Struct({ requeued: NonNegativeInt });
export type KinHostRetryResult = typeof KinHostRetryResult.Type;

const CacheLocalDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((day: string) => {
    const at = DateTime.make(`${day}T00:00:00Z`);
    return Option.isSome(at) && DateTime.formatIsoDate(at.value) === day;
  }),
);

export const KinCacheDailyInput = Schema.Struct({ localDate: Schema.optionalKey(CacheLocalDate) });
export type KinCacheDailyInput = typeof KinCacheDailyInput.Type;

const CacheTokens = Schema.Struct({
  input: NonNegativeInt,
  cacheRead: NonNegativeInt,
  cacheWrite: NonNegativeInt,
  output: NonNegativeInt,
});
const CacheAmount = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));
const CacheUpkeep = {
  count: NonNegativeInt,
  failedOrWithoutUsage: NonNegativeInt,
  tokens: CacheTokens,
  budgetUnits: CacheAmount,
  costUsd: Schema.NullOr(CacheAmount),
};
export const KinCacheDailyResult = Schema.Struct({
  localDate: CacheLocalDate,
  turns: NonNegativeInt,
  turnsWithoutUsage: NonNegativeInt,
  tokens: CacheTokens,
  readShare: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  carried: NonNegativeInt,
  fresh: NonNegativeInt,
  freshByReason: Schema.Record(Schema.String, NonNegativeInt),
  forked: Schema.optionalKey(NonNegativeInt),
  forkMissed: Schema.optionalKey(NonNegativeInt),
  throwaway: Schema.optionalKey(NonNegativeInt),
  turnBudgetUnits: CacheAmount,
  // Ledger-based USD estimate; null means that some turn usage could not be priced.
  turnCostUsd: Schema.NullOr(CacheAmount),
  costPerTurnUsd: Schema.NullOr(CacheAmount),
  upkeep: Schema.Struct({
    ...CacheUpkeep,
    byKind: Schema.Array(Schema.Struct({ kind: Schema.String, ...CacheUpkeep })),
  }),
  byWake: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        turns: NonNegativeInt,
        carried: NonNegativeInt,
        forkMissed: Schema.optionalKey(NonNegativeInt),
        fresh: NonNegativeInt,
        postedNothing: NonNegativeInt,
        tokens: CacheTokens,
        costUsd: Schema.NullOr(CacheAmount),
      }),
    ),
  ),
  otherRoads: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["helpers", "dream"]),
        threads: NonNegativeInt,
        tokens: CacheTokens,
        costUsd: Schema.NullOr(CacheAmount),
      }),
    ),
  ),
});
export type KinCacheDailyResult = typeof KinCacheDailyResult.Type;

const KIN_HOST_WS_METHODS = {
  status: "kin.host.status",
  freeSpace: "kin.host.freeSpace",
  backUpNow: "kin.host.backUpNow",
  retry: "kin.host.retry",
  cacheDaily: "kin.host.cacheDaily",
} as const;

const error = Schema.Union([KinChatError, EnvironmentAuthorizationError]);

export const KinHostRpcs = [
  Rpc.make(KIN_HOST_WS_METHODS.status, { payload: KinHostInput, success: KinHostStatus, error }),
  Rpc.make(KIN_HOST_WS_METHODS.freeSpace, {
    payload: KinHostInput,
    success: KinHostFreeSpaceResult,
    error,
  }),
  Rpc.make(KIN_HOST_WS_METHODS.backUpNow, {
    payload: KinHostInput,
    success: KinHostBackUpResult,
    error,
  }),
  Rpc.make(KIN_HOST_WS_METHODS.retry, {
    payload: KinHostInput,
    success: KinHostRetryResult,
    error,
  }),
  Rpc.make(KIN_HOST_WS_METHODS.cacheDaily, {
    payload: KinCacheDailyInput,
    success: KinCacheDailyResult,
    error,
  }),
] as const;

export const KIN_HOST_RPC_SCOPES = {
  [KIN_HOST_WS_METHODS.status]: AuthKinChatScope,
  [KIN_HOST_WS_METHODS.freeSpace]: AuthKinChatScope,
  [KIN_HOST_WS_METHODS.backUpNow]: AuthKinChatScope,
  [KIN_HOST_WS_METHODS.retry]: AuthKinChatScope,
  [KIN_HOST_WS_METHODS.cacheDaily]: AuthDiagnosticsReadScope,
} as const;

const GB = 1024 ** 3;
const MB = 1024 ** 2;
/** Bytes in a person's words: "1.2 GB", "14 GB", "340 MB". */
export const kinBytesText = (bytes: number) =>
  bytes >= GB
    ? `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1)} GB`
    : `${Math.max(1, Math.round(bytes / MB))} MB`;

/** What uses the space, in the order Settings lists it. */
export const KIN_HOST_USAGE_PARTS = [
  { key: "data", name: "Avalon Flow's data" },
  { key: "builds", name: "Old builds" },
  { key: "backups", name: "Backups" },
  { key: "temporary", name: "Temporary files" },
] as const satisfies ReadonlyArray<{
  readonly key: Exclude<keyof KinHostUsage, "measuredAt">;
  readonly name: string;
}>;
