/* oxlint-disable effecttsgo/node-builtin-import -- checks socket path for push notifications */
/**
 * Push from this server itself, with no relay in between (FORK.md, "Push"): the phones a paired session registered are told
 * of the questions a workflow waits on a person for, of the kinds in ASKED alone, once each, as they are asked, and of the
 * reports a bot posted that it was told to push (REPORTS), once a run. What is sent goes through the one program that has
 * the owner's Apple key (sender.ts); where none is named, the routes answer 404.
 */
import * as NodeCrypto from "node:crypto";

import {
  AuthOrchestrationReadScope,
  type AuthSessionId,
  AuthStandardClientScopes,
  type WorkflowQuestion,
} from "@t3tools/contracts";
import { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Workflows from "../workflows/Workflows.ts";
import {
  askToSend,
  askWhatItTakes,
  PUSH_TOPIC,
  pushSocket,
  pushSocketIsHere,
  type PushMessage,
  type PushOutcome,
  type PushTakes,
} from "./sender.ts";

const KEPT = "own-push";
const MAX_DEVICES = 32;
/**
 * The questions a phone is told of: the PR loop's, the team's, and the bots' (fork/workflows/pr-loop.ts, team.ts,
 * bot.ts): checks that failed, a run that stalled, a merge, a merge that still conflicts, a budget spent, and a bot
 * asking the owner a clarifying question.
 */
const ASKED: ReadonlySet<string> = new Set([
  "checks",
  "merge",
  "conflict",
  "spend",
  "stall",
  "question",
]);
/**
 * Where a bot leaves word of its posted report for the phones, one key a bot (`push/reports/<bot>`), the newest run's in
 * place of the one before (fork/workflows/BOTS.md, "The morning brief"). The word is the run alone: everything told is
 * the server's own, from the bot's record, its room and its run (`verifiedReport`), never from what the key says.
 */
export const REPORTS = "push/reports/";
const Notice = Schema.Struct({ run: Schema.String });
const decodeNotice = Schema.decodeUnknownOption(Notice);
const BOT = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/u;
/** A report is news for an hour from its run's end: one older when first seen isn't pushed, nor one ending ahead. */
const REPORT_FRESH_MS = 60 * 60_000;
const AHEAD_MS = 5 * 60_000;
/** At most a few reports a pass, after its questions: a flood of them never stands in a question's way. */
const REPORTS_PER_PASS = 4;
/** A question the sender refused for rate is tried again soon, and costs it no try. */
const RATED_AGAIN_MS = 30_000;
const LINE = 100;

/** A report the server vouches for: the bot's own room's thread, and its run's answer. */
export interface VerifiedReport {
  readonly thread: string;
  /** Where the room's thread is, when another machine's. */
  readonly environment?: string;
  readonly line: string;
  readonly endedAt: string;
}
/** A bot's report, vouched for; "not yet" while its run goes on or can't be read; null when it isn't one to tell. */
export type VerifyReport = (
  bot: string,
  run: string,
) => Effect.Effect<VerifiedReport | "not yet" | null>;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * A bot's report is told only for a bot whose record asks for it (`notify`), in its project's room, from a run of the
 * bot workflow tagged as that bot's that ended with its report posted.
 */
export const verifiedReport =
  (workflows: Pick<Workflows.Workflows["Service"], "stored" | "get">): VerifyReport =>
  (bot, run) =>
    Effect.gen(function* () {
      const at = (key: string) =>
        Effect.map(
          workflows.stored(key),
          (entries) => entries.find((entry) => entry.key === key)?.value,
        );
      const record = yield* at(`bots/${bot}`);
      if (!isRecord(record) || record.notify !== true || typeof record.project !== "string")
        return null;
      const room = yield* at(`rooms/${record.project}`);
      if (!isRecord(room) || typeof room.threadId !== "string" || room.threadId === "") return null;
      const { run: found } = yield* workflows.get(run);
      if (found.workflow !== "bot" || !(found.tags ?? []).includes(`bot:${bot}`)) return null;
      if (found.endedAt === null) return "not yet" as const;
      const result = found.result;
      if (found.status !== "completed" || !isRecord(result) || result.reported !== true)
        return null;
      return {
        thread: room.threadId,
        ...(typeof room.environment === "string" ? { environment: room.environment } : {}),
        line: typeof result.answer === "string" ? result.answer : "",
        endedAt: found.endedAt,
      };
    }).pipe(Effect.catchCause(() => Effect.succeed("not yet" as const)));
/** A question is remembered past the longest the loop leaves one open (30 days), then forgotten. */
const TOLD_FOR_MS = 31 * 24 * 60 * 60_000;
/** A phone's first send of a question and three more, at least five minutes apart; then it is given up, with a line. */
const ATTEMPTS = 4;
const RETRY_AFTER_MS = 5 * 60_000;
/** How often what is still to be sent is looked at, when no question has changed. */
const PASS_EVERY = "1 minute";
const PUSH_TOKEN = /^[0-9a-fA-F]{64,512}$/;
const TITLE = 120;
// What the program refuses in a title (fork/push/sender.ts): no control, line or direction characters.
// Escapes in a string: the formatter writes a regex literal's escapes out as the characters, which can't be seen.
const NOT_WORDS = new RegExp(
  "[\\p{Cc}\\p{Zl}\\p{Zp}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]+",
  "gu",
);

const Device = Schema.Struct({
  sessionId: Schema.String,
  registration: RelayDeviceRegistrationRequest,
  /** Whether Apple may be told a question's title: only where the phone's owner said so. */
  titles: Schema.optional(Schema.Boolean),
});
type Device = typeof Device.Type;
/** A phone still to be told of a question: how often it was tried, when last, and the token it was owed to. */
const Pending = Schema.Struct({ attempts: Schema.Number, at: Schema.Number, token: Schema.String });
const Told = Schema.Struct({
  askedAt: Schema.String,
  run: Schema.String,
  title: Schema.optional(Schema.String),
  /** A bot's report rather than a question: the bot, its room's thread, and its first line. */
  report: Schema.optional(
    Schema.Struct({
      bot: Schema.String,
      thread: Schema.String,
      environment: Schema.optional(Schema.String),
      line: Schema.optional(Schema.String),
    }),
  ),
  /** The phones that may hear it and haven't yet: one leaves when its send succeeds, or is given up. */
  pending: Schema.Record(Schema.String, Pending),
});
type Told = typeof Told.Type;
const Kept = Schema.fromJsonString(
  Schema.Struct({
    devices: Schema.Array(Device),
    /** The questions seen, by run and name: a restart tells nobody twice, and goes on with what is pending. */
    told: Schema.Record(Schema.String, Told),
  }),
);
const decodeKept = Schema.decodeUnknownOption(Kept);
const encodeKept = Schema.encodeSync(Kept);

const keyOf = (question: WorkflowQuestion) => `${question.runId}/${question.name}`;
/** One notification a run: its newest question takes the place of the one before. */
const collapseOf = (environment: string, run: string) =>
  NodeCrypto.createHash("sha256").update(`${environment}/${run}`).digest("base64url").slice(0, 22);
/** A question is input asked for; a report is work finished, under the phone's own switches for each. */
const wants = (device: Device, report: boolean) =>
  device.registration.preferences.notificationsEnabled &&
  (report
    ? device.registration.preferences.notifyOnCompletion
    : device.registration.preferences.notifyOnInput);
/** One phone, one token, however its case was written. */
const lowered = (registration: RelayDeviceRegistrationRequest): RelayDeviceRegistrationRequest =>
  registration.pushToken === undefined
    ? registration
    : { ...registration, pushToken: registration.pushToken.toLowerCase() };

/** `said` as one line the program takes, at most `most` characters, or nothing. */
function oneLine(said: string, most: number): string | undefined {
  let text = said.replace(NOT_WORDS, " ").replace(/\s+/gu, " ").trim();
  if (text.length > most) text = `${text.slice(0, most - 1).trimEnd()}…`;
  text = text.toWellFormed();
  return text === "" ? undefined : text;
}

/** The question's own title, as the program takes one, or none. */
export function titleOf(question: WorkflowQuestion): { readonly title?: string } {
  const { request } = question;
  const said =
    typeof request === "object" && request !== null && !Array.isArray(request)
      ? (request as { readonly title?: unknown }).title
      : undefined;
  const title = typeof said === "string" ? oneLine(said, TITLE) : undefined;
  return title === undefined ? {} : { title };
}

/** A report's first line, as the program takes one, or none. */
export function lineOf(said: string): { readonly line?: string } {
  const first = said.split(/\r\n|\r|\n/u).find((line) => line.trim() !== "");
  const line = first === undefined ? undefined : oneLine(first, LINE);
  return line === undefined ? {} : { line };
}

export class OwnPush extends Context.Service<
  OwnPush,
  {
    /** Whether what sends is here. */
    readonly configured: Effect.Effect<boolean>;
    /** `unavailable` when the phones can't be read or kept: nothing changed, and it may be asked again. */
    readonly register: (
      sessionId: AuthSessionId,
      registration: RelayDeviceRegistrationRequest,
      titles: boolean,
    ) => Effect.Effect<"ok" | "refused" | "unavailable">;
    readonly unregister: (
      sessionId: AuthSessionId,
      deviceId: string,
    ) => Effect.Effect<"ok" | "unavailable">;
    /**
     * The questions here of the kinds in ASKED that are new, and the reports left under REPORTS that are new and fresh,
     * are each to be told to the phones that may hear them now; then whatever is due goes, to a phone until a send of it
     * is answered as delivered.
     */
    readonly tell: (
      questions: ReadonlyArray<WorkflowQuestion>,
      reports?: ReadonlyArray<{ readonly key: string; readonly value: unknown }>,
    ) => Effect.Effect<{ readonly sent: number; readonly failed: number }>;
  }
>()("t3/ownPush/OwnPush") {}

/** @public */
export const make = Effect.fn("OwnPush.make")(function* (
  sender: {
    readonly isHere: () => boolean;
    readonly send: (message: PushMessage) => Promise<PushOutcome>;
    readonly takes: () => Promise<PushTakes>;
  },
  environmentId: Effect.Effect<string>,
  /** How a bot's report is vouched for; without it, no report is told. */
  verify?: VerifyReport,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const one = yield* Semaphore.make(1);

  const devices = new Map<string, Device>();
  const told = new Map<string, Told>();
  // Reports looked at and not to be told: not looked at again until a restart.
  const refused = new Set<string>();
  // Read before anything is kept: phones that can't be read aren't the same as none, and are never written over.
  let loaded = false;
  // What changed and isn't kept yet: kept on the next pass, so a restart never sends again what went.
  let dirty = false;
  const load = Effect.gen(function* () {
    if (loaded) return true;
    const read = yield* secrets.get(KEPT).pipe(Effect.option);
    if (Option.isNone(read)) {
      yield* Effect.logWarning("own push: could not read the phones");
      return false;
    }
    if (Option.isSome(read.value)) {
      const kept = decodeKept(new TextDecoder().decode(read.value.value));
      if (Option.isNone(kept)) {
        yield* Effect.logWarning("own push: the kept phones are not in a form it reads");
        return false;
      }
      for (const device of kept.value.devices)
        devices.set(device.registration.deviceId, {
          ...device,
          registration: lowered(device.registration),
        });
      for (const [key, question] of Object.entries(kept.value.told)) told.set(key, question);
    }
    loaded = true;
    return true;
  });
  yield* load;
  // Asked before a send until it says it takes questions: one installed again later is asked again.
  let takes: PushTakes = "unknown";

  const save = Effect.suspend(() =>
    secrets.set(
      KEPT,
      new TextEncoder().encode(
        encodeKept({ devices: [...devices.values()], told: Object.fromEntries(told) }),
      ),
    ),
  ).pipe(
    Effect.map(() => {
      dirty = false;
      return true;
    }),
    Effect.catch((cause) =>
      Effect.as(Effect.logWarning("own push: could not keep the phones", { cause }), false),
    ),
  );
  /** Keeps `devices` as they are now, or puts back what they were and says so. */
  const keep = (before: ReadonlyMap<string, Device>) =>
    Effect.flatMap(save, (saved) => {
      if (saved) return Effect.succeed("ok" as const);
      devices.clear();
      for (const [id, device] of before) devices.set(id, device);
      // A write can fail after it went through (the file renamed, then its mode not set): what was answered is what
      // the next pass writes.
      dirty = true;
      return Effect.succeed("unavailable" as const);
    });
  // Asked each time it runs: who is signed in changes. An owner's session holds every scope a phone's own pairing
  // grants; a reader's (a guest's, an MCP token's) holds less, and may only change the phones it registered itself.
  const activeSessions = Effect.suspend(() => auth.listSessions()).pipe(
    Effect.map((sessions) => ({
      active: new Set<string>(sessions.map((session) => session.sessionId)),
      owners: new Set<string>(
        sessions
          .filter((session) =>
            AuthStandardClientScopes.every((scope) => session.scopes.includes(scope)),
          )
          .map((session) => session.sessionId),
      ),
    })),
    Effect.orElseSucceed(() => null),
  );

  const configured = Effect.sync(sender.isHere);

  const register: OwnPush["Service"]["register"] = (sessionId, asked, titles) =>
    one.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* configured) || asked.platform !== "ios") return "refused" as const;
        if (asked.bundleId !== undefined && asked.bundleId !== PUSH_TOPIC)
          return "refused" as const;
        if (asked.pushToken !== undefined && !PUSH_TOKEN.test(asked.pushToken))
          return "refused" as const;
        if (!(yield* load)) return "unavailable" as const;
        const registration = lowered(asked);
        const held = devices.get(registration.deviceId);
        // A phone with no token, or with notifications off, takes no place. This session lets go of its entries under
        // the phone's id or holding its token (an app installed again has a new id); an owner's session, of another
        // session's too, token or not, since stopping a phone is the safe direction.
        if (
          registration.pushToken === undefined ||
          !registration.preferences.notificationsEnabled
        ) {
          const found = [...devices].filter(
            ([id, device]) =>
              id === registration.deviceId ||
              (registration.pushToken !== undefined &&
                device.registration.pushToken === registration.pushToken),
          );
          const gone = found
            .filter(([, device]) => device.sessionId === sessionId)
            .map(([id]) => id);
          const others = found.filter(([, device]) => device.sessionId !== sessionId);
          // A reader's session lets go of another session's only once that session is gone. While one signed in still
          // holds the phone, the answer is 409: the phone isn't stopped, and its code must not count it as settled.
          let stays = false;
          if (others.length > 0) {
            const sessions = yield* activeSessions;
            if (sessions === null) return "unavailable" as const;
            const owner = sessions.owners.has(sessionId);
            for (const [id, device] of others)
              if (owner || !sessions.active.has(device.sessionId)) gone.push(id);
              else stays = true;
          }
          const said = stays ? ("refused" as const) : ("ok" as const);
          if (gone.length === 0) return said;
          const before = new Map(devices);
          for (const id of gone) devices.delete(id);
          const kept = yield* keep(before);
          return kept === "ok" ? said : kept;
        }
        // One Apple token is one phone: an app installed again has a new id and may have the same token.
        const sameToken = [...devices].filter(
          ([id, device]) =>
            id !== registration.deviceId &&
            device.registration.pushToken === registration.pushToken,
        );
        // Moving a phone from a session still signed in takes an owner's session. It outranks a reader's whatever the
        // token; from another owner's, it takes the phone's own id only with the phone's own token.
        if (
          (held !== undefined && held.sessionId !== sessionId) ||
          sameToken.some(([, device]) => device.sessionId !== sessionId)
        ) {
          const sessions = yield* activeSessions;
          if (sessions === null) return "unavailable" as const;
          const owner = sessions.owners.has(sessionId);
          const signedIn = (device: Device) =>
            device.sessionId !== sessionId && sessions.active.has(device.sessionId);
          const outranks = (device: Device) => owner && !sessions.owners.has(device.sessionId);
          if (
            held !== undefined &&
            signedIn(held) &&
            !outranks(held) &&
            !(owner && held.registration.pushToken === registration.pushToken)
          )
            return "refused" as const;
          if (!owner && sameToken.some(([, device]) => signedIn(device))) return "refused" as const;
        }
        const dropped = new Set(sameToken.map(([id]) => id));
        // At the cap, a phone whose session is gone gives up its place.
        if (!devices.has(registration.deviceId) && devices.size - dropped.size >= MAX_DEVICES) {
          const sessions = yield* activeSessions;
          if (sessions === null) return "unavailable" as const;
          for (const [id, device] of devices)
            if (!sessions.active.has(device.sessionId)) dropped.add(id);
          if (devices.size - dropped.size >= MAX_DEVICES) return "refused" as const;
        }
        const before = new Map(devices);
        for (const id of dropped) devices.delete(id);
        devices.set(registration.deviceId, { sessionId, registration, titles });
        return yield* keep(before);
      }),
    );

  const unregister: OwnPush["Service"]["unregister"] = (sessionId, deviceId) =>
    one.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* load)) return "unavailable" as const;
        if (devices.get(deviceId)?.sessionId !== sessionId) return "ok" as const;
        const before = new Map(devices);
        devices.delete(deviceId);
        return yield* keep(before);
      }),
    );

  /** A question is tried on a phone no more than once a pass, the first time at once, then RETRY_AFTER_MS apart. */
  const due = (now: number) =>
    [...told].flatMap(([key, question]) =>
      Object.entries(question.pending)
        .filter(([, pending]) => pending.at === 0 || now - pending.at >= RETRY_AFTER_MS)
        .map(([id]) => ({ key, question, id })),
    );
  const settle = (key: string, id: string, attempted: number | null, now: number) => {
    const question = told.get(key);
    if (question === undefined) return;
    const { [id]: owed, ...rest } = question.pending;
    // null: sent, or the phone can't be told any more. Otherwise one try more, unless that was the last.
    const pending =
      owed === undefined || attempted === null || attempted >= ATTEMPTS
        ? rest
        : { ...rest, [id]: { ...owed, attempts: attempted, at: now } };
    told.set(key, { ...question, pending });
    dirty = true;
  };

  /** A question refused for rate: no try spent, and tried again in RATED_AGAIN_MS. */
  const rated = (key: string, id: string, now: number) => {
    const question = told.get(key);
    const owed = question?.pending[id];
    if (question === undefined || owed === undefined) return;
    const at = now - RETRY_AFTER_MS + RATED_AGAIN_MS;
    told.set(key, { ...question, pending: { ...question.pending, [id]: { ...owed, at } } });
    dirty = true;
  };

  const deliver = Effect.fnUntraced(function* (now: number) {
    const owed = due(now);
    // Questions first, then a few reports; the rest wait for a later pass, untried.
    const questionsDue = owed.filter(({ question }) => question.report === undefined);
    const reportsDue = owed
      .filter(({ question }) => question.report !== undefined)
      .slice(0, REPORTS_PER_PASS);
    const ready = [...questionsDue, ...reportsDue];
    if (ready.length === 0) return { sent: 0, failed: 0 };
    const tried = (attempts: number) => attempts + 1;
    const fail = Effect.fnUntraced(function* (why: string, these: typeof ready = ready) {
      for (const { key, question, id } of these) {
        const attempts = tried(question.pending[id]?.attempts ?? 0);
        settle(key, id, attempts, now);
        if (attempts >= ATTEMPTS)
          yield* Effect.logWarning("own push: a question was given up on a phone", {
            why,
            attempts,
          });
      }
      return { sent: 0, failed: these.length };
    });
    if (!(yield* configured)) return yield* fail("no push program");
    const reporting = reportsDue.length > 0;
    if ((takes !== "question" && takes !== "report") || (reporting && takes !== "report"))
      takes = yield* Effect.promise(() => sender.takes());
    if (takes !== "question" && takes !== "report") {
      yield* Effect.logWarning("own push: the push program sends no questions", { takes });
      return yield* fail("no questions taken");
    }
    // A program from before reports still sends questions: its reports wait, and are given up as a question would be.
    let failed = 0;
    if (reporting && takes !== "report") {
      yield* Effect.logWarning("own push: the push program sends no reports", { takes });
      failed += (yield* fail("no reports taken", reportsDue)).failed;
    }
    const reportsSendable = takes === "report" ? reportsDue : [];
    // Without the list of sessions nobody is known to be allowed still: nothing is sent. Reports held already count once.
    const sessions = yield* activeSessions;
    if (sessions === null) {
      const unread = yield* fail("sessions unread", [...questionsDue, ...reportsSendable]);
      return { sent: 0, failed: failed + unread.failed };
    }
    for (const [id, device] of devices)
      if (!sessions.active.has(device.sessionId)) {
        devices.delete(id);
        dirty = true;
      }
    const environment = yield* environmentId;
    let sent = 0;
    const sendOne = Effect.fnUntraced(function* ({ key, question, id }: (typeof ready)[number]) {
      const device = devices.get(id);
      const token = device?.registration.pushToken;
      // Owed to a token: a phone that took this one's place with another hears only of later questions.
      if (
        device === undefined ||
        token === undefined ||
        token !== question.pending[id]?.token ||
        !wants(device, question.report !== undefined)
      )
        return settle(key, id, null, now);
      const host = device.registration.apsEnvironment ?? "production";
      const { report } = question;
      // Words go to Apple only where the phone's owner said so: a question's title, a report's first line.
      const message: PushMessage =
        report === undefined
          ? {
              kind: "question",
              token,
              host,
              environment,
              run: question.run,
              ...(device.titles === true && question.title !== undefined
                ? { title: question.title }
                : {}),
              collapse: collapseOf(environment, question.run),
            }
          : {
              kind: "report",
              token,
              host,
              environment: report.environment ?? environment,
              thread: report.thread,
              bot: report.bot,
              ...(device.titles === true && report.line !== undefined ? { line: report.line } : {}),
              // A bot's newest report takes the place of its last.
              collapse: collapseOf(environment, `report/${report.bot}`),
            };
      const outcome = yield* Effect.promise(() => sender.send(message));
      if (outcome.ok) {
        sent++;
        return settle(key, id, null, now);
      }
      failed++;
      if (outcome.why === "too many" && report === undefined) return rated(key, id, now);
      if (outcome.why === "no push program" || outcome.why === "no answer") takes = "unknown";
      // A token Apple says no phone has goes with its phone, which registers again when it has one.
      if (outcome.gone) {
        devices.delete(id);
        return settle(key, id, null, now);
      }
      const attempts = tried(question.pending[id]?.attempts ?? 0);
      settle(key, id, attempts, now);
      yield* attempts >= ATTEMPTS
        ? Effect.logWarning("own push: a question was given up on a phone", {
            why: outcome.why,
            attempts,
          })
        : Effect.logWarning("own push: a question wasn't sent, and will be tried again", {
            why: outcome.why,
          });
    });
    yield* Effect.forEach(questionsDue, sendOne, { concurrency: 4, discard: true });
    yield* Effect.forEach(reportsSendable, sendOne, { concurrency: 4, discard: true });
    return { sent, failed };
  });

  const tell: OwnPush["Service"]["tell"] = (questions, reports = []) =>
    one.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* load)) return { sent: 0, failed: 0 };
        const now = yield* Clock.currentTimeMillis;
        // A new question is for the phones that may hear it now: a phone registered later hears of later ones.
        const listening = (report: boolean) =>
          Object.fromEntries(
            [...devices].flatMap(([id, device]) =>
              device.registration.pushToken !== undefined && wants(device, report)
                ? [[id, { attempts: 0, at: 0, token: device.registration.pushToken }] as const]
                : [],
            ),
          );
        for (const question of questions) {
          if (question.kind === undefined || !ASKED.has(question.kind)) continue;
          if (told.has(keyOf(question))) continue;
          told.set(keyOf(question), {
            askedAt: question.askedAt,
            run: question.runId,
            ...titleOf(question),
            pending: listening(false),
          });
          dirty = true;
        }
        // A report is told once a run, while it is news, where the server vouches for it.
        for (const { key, value } of verify === undefined ? [] : reports) {
          const bot = key.startsWith(REPORTS) ? key.slice(REPORTS.length) : "";
          const notice = decodeNotice(value);
          if (!BOT.test(bot) || Option.isNone(notice)) continue;
          const { run } = notice.value;
          const reportKey = `report/${run}`;
          if (told.has(reportKey) || refused.has(reportKey)) continue;
          const found = yield* verify!(bot, run);
          if (found === "not yet") continue;
          const ended = found === null ? Number.NaN : Date.parse(found.endedAt);
          if (
            found === null ||
            !Number.isFinite(ended) ||
            now - ended > REPORT_FRESH_MS ||
            ended - now > AHEAD_MS
          ) {
            refused.add(reportKey);
            continue;
          }
          // A bot's newest report takes the place of any of its own still owed.
          for (const [other, entry] of told)
            if (entry.report?.bot === bot && Object.keys(entry.pending).length > 0)
              told.set(other, { ...entry, pending: {} });
          told.set(reportKey, {
            askedAt: found.endedAt,
            run,
            report: {
              bot,
              thread: found.thread,
              ...(found.environment === undefined ? {} : { environment: found.environment }),
              ...lineOf(found.line),
            },
            pending: listening(true),
          });
          dirty = true;
        }
        for (const [key, question] of told) {
          const at = Date.parse(question.askedAt);
          if (!Number.isFinite(at) || now - at > TOLD_FOR_MS) {
            told.delete(key);
            dirty = true;
          }
        }
        const result = yield* deliver(now);
        if (dirty) yield* save;
        return result;
      }),
    );

  return OwnPush.of({ configured, register, unregister, tell });
});

/**
 * Each question as it is asked, and a pass a minute with all that are open now: one that a failed read kept from being
 * told goes then, and what is still to be sent goes when nothing else changes.
 */
export const asked = (workflows: Workflows.Workflows["Service"]) =>
  Stream.merge(
    workflows.watch.pipe(Stream.map((update) => update.questions)),
    Stream.tick(PASS_EVERY).pipe(
      Stream.mapEffect(() =>
        workflows.questions.pipe(Effect.orElseSucceed((): ReadonlyArray<WorkflowQuestion> => [])),
      ),
    ),
  );

export const layer = Layer.effect(
  OwnPush,
  Effect.gen(function* () {
    const socket = yield* pushSocket;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const push = yield* make(
      {
        isHere: () => pushSocketIsHere(socket),
        send: (message) =>
          socket === null
            ? Promise.resolve({ ok: false, gone: false, why: "no push program" })
            : askToSend(socket, message),
        takes: () => (socket === null ? Promise.resolve("unknown") : askWhatItTakes(socket)),
      },
      environment.getEnvironmentId,
      verifiedReport(yield* Workflows.Workflows),
    );
    if (socket !== null) {
      const workflows = yield* Workflows.Workflows;
      // A failed read of the reports never holds a question back.
      const reports = workflows
        .stored(REPORTS)
        .pipe(
          Effect.catchCause(() =>
            Effect.succeed<ReadonlyArray<{ readonly key: string; readonly value: unknown }>>([]),
          ),
        );
      yield* asked(workflows).pipe(
        Stream.runForEach((questions) =>
          Effect.flatMap(reports, (left) => push.tell(questions, left)),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("own push: stopped following questions", {
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.forkScoped,
      );
    }
    return push;
  }),
);

const NO_STORE = { "cache-control": "no-store" };
const refuse = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });
const OK = HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE });
const decodeDevice = Schema.decodeUnknownEffect(RelayDeviceRegistrationRequest);
const decodeTitles = Schema.decodeUnknownOption(
  Schema.Struct({ titles: Schema.optional(Schema.Boolean) }),
);

type Auth = EnvironmentAuth.EnvironmentAuth["Service"];

/** A paired client that may read its threads may register its phone; nobody else may ask for anything here. */
const admit = Effect.fnUntraced(function* (push: OwnPush["Service"], auth: Auth) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refuse(401, "unauthorized");
  if (!session.value.scopes.includes(AuthOrchestrationReadScope))
    return refuse(403, "scope_required");
  if (!(yield* push.configured)) return refuse(404, "push_not_configured");
  return { request, sessionId: session.value.sessionId };
});

const routes = (push: OwnPush["Service"], auth: Auth) =>
  Layer.mergeAll(
    HttpRouter.add(
      "POST",
      "/api/push/devices",
      Effect.gen(function* () {
        const admitted = yield* admit(push, auth);
        if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
        const asked = yield* admitted.request.json.pipe(
          Effect.flatMap((value) =>
            Effect.map(decodeDevice(value), (device) => ({ device, titles: decodeTitles(value) })),
          ),
          Effect.option,
        );
        if (Option.isNone(asked)) return refuse(400, "invalid_request");
        const { device, titles } = asked.value;
        // Apple sees a title: only an explicit yes sends one.
        const said = yield* push.register(
          admitted.sessionId,
          device,
          Option.match(titles, { onNone: () => false, onSome: (found) => found.titles === true }),
        );
        return said === "ok"
          ? OK
          : said === "unavailable"
            ? refuse(503, "push_unavailable")
            : refuse(409, "refused");
      }),
    ),
    HttpRouter.add(
      "DELETE",
      "/api/push/devices/:deviceId",
      Effect.gen(function* () {
        const admitted = yield* admit(push, auth);
        if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
        const { deviceId } = yield* HttpRouter.params;
        if (!deviceId) return OK;
        const said = yield* push.unregister(admitted.sessionId, deviceId);
        return said === "ok" ? OK : refuse(503, "push_unavailable");
      }),
    ),
  );

export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    return routes(yield* OwnPush, yield* EnvironmentAuth.EnvironmentAuth);
  }),
);
