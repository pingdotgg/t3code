/**
 * Tandem's usage and health events. Recording never fails, never waits for the network and never
 * changes what Tandem does. Nothing is queued before TruSphere says collection is on here, and The
 * Hub's own telemetry level does not apply. Design: docs/internals/27_tandem-telemetry.md.
 */
import type { SignedHttpError } from "@t3tools/extension-api";
import { sendingTelemetryTier } from "@t3tools/contracts/server";
import {
  type ServerSettingsError,
  TANDEM_TELEMETRY_SNOOZE_MS,
  tandemTelemetrySnoozeEnd,
} from "@t3tools/contracts/settings";
import { resolveTelemetryStatus } from "@t3tools/shared/otelEnvironment";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import {
  projectTandemEvent,
  TANDEM_EVENTS,
  type TandemEvent,
  type TandemEventProperties,
} from "./tandemEvents.ts";

const PATH = "/api/v1/trucode/tandem-telemetry";
const LABEL = "tandem-telemetry";
const TIMELINE_MS = 15 * 60_000;
const ASK_AGAIN = "1 hour";
/** A server that starts before the network is up would otherwise wait the hour. */
const ASK_AGAIN_UNANSWERED = "5 minutes";

const EnabledReply = Schema.Struct({
  success: Schema.Literal(true),
  data: Schema.Struct({ enabled: Schema.Boolean }),
});
const StoredReply = Schema.Struct({ success: Schema.Literal(true) });

export type RecordTandemEvent = <E extends TandemEvent>(
  event: E,
  properties: TandemEventProperties<E>,
) => Effect.Effect<void>;

export type CountTandemEvents = (event: TandemEvent, outcome?: string) => number;

export class TandemTelemetry extends Context.Service<
  TandemTelemetry,
  {
    readonly record: RecordTandemEvent;
    /** The microphone opened: events recorded from now on carry the session's new id. */
    readonly beginSession: Effect.Effect<string>;
    /** It closed. Gives how many events of a kind, and of an outcome, the session had. */
    readonly endSession: Effect.Effect<CountTandemEvents>;
    /** The last 15 minutes as NDJSON, also while snoozed or off. It leaves only inside a report. */
    readonly timeline: Effect.Effect<string>;
    readonly flush: Effect.Effect<void>;
    /** Whether TruSphere collects from this machine, snoozed or not: now, and after each change. */
    readonly collecting: Effect.Effect<boolean>;
    readonly collectingChanges: Stream.Stream<boolean>;
    /**
     * Pauses collection for 24 hours from now, or ends the pause. Snoozing again does not extend
     * it, and nothing turns collection off for longer.
     */
    readonly setSnoozed: (snoozed: boolean) => Effect.Effect<void, ServerSettingsError>;
  }
>()("t3/telemetry/TandemTelemetry") {}

const sendFailure = (error: SignedHttpError): AnalyticsService.AnalyticsSendFailure => ({
  rejected: error.status === 400 || error.status === 413,
  cause: { reason: error.reason, status: error.status, code: error.code },
});

const timelineLine = (
  now: number,
  event: TandemEvent,
  properties: Readonly<Record<string, unknown>>,
) => JSON.stringify({ at: DateTime.formatIso(DateTime.makeUnsafe(now)), event, ...properties });

/** The live session events belong to, so whoever records one need not know it. */
const makeSessions = (newId: Effect.Effect<string>) => {
  let current: { readonly id: string; readonly counts: Map<string, number> } | undefined;
  return {
    begin: Effect.map(newId, (id) => {
      current = { id, counts: new Map() };
      return id;
    }),
    end: Effect.sync((): CountTandemEvents => {
      const counts = current?.counts;
      current = undefined;
      return (event, outcome) =>
        counts?.get(outcome === undefined ? event : `${event}/${outcome}`) ?? 0;
    }),
    /** An event that names its session, also as none, keeps it. */
    withSession: (event: TandemEvent, properties: Readonly<Record<string, unknown>>) => {
      if (current === undefined || !Object.hasOwn(TANDEM_EVENTS[event], "session")) {
        return properties;
      }
      const { id, counts } = current;
      const own = Object.hasOwn(properties, "session")
        ? properties
        : { ...properties, session: id };
      if (own["session"] === id) {
        for (const key of [event, `${event}/${String(own["outcome"])}`]) {
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      return own;
    },
  };
};

const isCollecting = (status: Parameters<typeof sendingTelemetryTier>[0]) =>
  sendingTelemetryTier(status) !== "off";

/** The service over the account it sends as, so tests can sign people in and out. */
export const makeWith = Effect.fn("TandemTelemetry.makeWith")(function* (
  binding: Pick<KevBinding.KevBinding["Service"], "account" | "onAccountChange">,
) {
  const client = yield* SignedHttpClient.SignedHttpClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const boot = yield* random.uuidV4();
  const sessions = makeSessions(Effect.orDie(random.uuidV4()));

  // TruSphere's last answer, and the account it was about.
  let account = Option.none<string>();
  let enabled = false;

  const analytics = yield* AnalyticsService.makeWith({
    // Tandem's own rule: a snooze is the person's only control, so the saved level, The Hub's level
    // variables and DO_NOT_TRACK do not count, which Settings says. A policy and CI still stop it.
    resolveStatus: ({ env, deniedByPolicy }) =>
      enabled
        ? resolveTelemetryStatus({
            env: {
              ...env,
              DO_NOT_TRACK: undefined,
              T3CODE_TELEMETRY_ENABLED: undefined,
              T3CODE_TELEMETRY_TIER: undefined,
            },
            configuredTier: "minimal",
            deniedByPolicy,
          })
        : { effectiveTier: "off", configuredTier: "minimal" },
    project: projectTandemEvent,
    post: ({ installId, context, events }) =>
      client
        .json(
          {
            method: "POST",
            path: PATH,
            label: LABEL,
            json: {
              schemaVersion: 1,
              installId,
              context: {
                appVersion: context.appVersion,
                channel: context.channel,
                platform: context.platform,
                arch: context.arch,
                serverMode: context.serverMode,
              },
              events: events.map((event) => ({
                id: event.uuid,
                event: event.event,
                at: event.capturedAt,
                boot,
                seq: event.seq,
                properties: event.properties,
              })),
            },
          },
          StoredReply,
        )
        .pipe(
          // One person's events are never signed as the next person to sign in.
          Effect.provideService(SignedHttpClient.SigningAccount, Option.getOrUndefined(account)),
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (error.code === "TANDEM_TELEMETRY_DISABLED") enabled = false;
            }),
          ),
          Effect.asVoid,
          Effect.mapError(sendFailure),
        ),
  });

  // Read from the settings once: a file that turns malformed later reads as the defaults, which
  // would end the snooze. Only `setSnoozed` changes it.
  let snoozedUntil: string | null | undefined;
  const readSnoozed = Effect.gen(function* () {
    if (snoozedUntil === undefined) {
      snoozedUntil = (yield* settings.getSettings).tandemTelemetrySnoozedUntil;
    }
    return tandemTelemetrySnoozeEnd(snoozedUntil, yield* Clock.currentTimeMillis) !== null;
  });
  // Settings that cannot be read may hold a snooze. With Tandem off nothing is sent, because the
  // notice and the snooze are in its settings.
  const paused = Effect.gen(function* () {
    return (yield* readSnoozed) || !(yield* settings.getSettings).enableDesktopControl;
  }).pipe(Effect.orElseSucceed(() => true));

  // Queueing can wait for the disk (the install id), and a click must not wait for it.
  const scope = yield* Scope.Scope;
  const queueing = yield* Semaphore.make(1);
  const queued = queueing.withPermit(Effect.void);

  let timeline: ReadonlyArray<{ readonly at: number; readonly line: string }> = [];
  const recent = (now: number) => timeline.filter(({ at }) => now - at < TIMELINE_MS);

  const record: RecordTandemEvent = Effect.fn("TandemTelemetry.record")(
    function* (event: TandemEvent, given: Readonly<Record<string, unknown>>) {
      const properties = sessions.withSession(event, given);
      const projected = projectTandemEvent("minimal", event, properties);
      if (projected === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      timeline = [
        ...recent(now),
        { at: now, line: timelineLine(now, event, projected.properties) },
      ];
      yield* paused.pipe(
        Effect.flatMap((quiet) => (quiet ? Effect.void : analytics.record(event, properties))),
        queueing.withPermit,
        Effect.forkIn(scope, { startImmediately: true }),
      );
    },
    Effect.catchCause((cause) => Effect.logDebug("a Tandem event was not recorded", { cause })),
  );

  // `tandem.started` goes once per server start, when collection is first allowed: TruSphere's
  // answer, turning Tandem on and the end of a snooze can all come well after the start.
  let started = false;
  const announceStart = Effect.gen(function* () {
    if (started || sendingTelemetryTier(yield* analytics.status) === "off") return;
    if (yield* paused) return;
    const current = yield* settings.getSettings;
    if (started) return;
    started = true;
    yield* record("tandem.started", {
      enabled: current.enableDesktopControl,
      liveSession: current.tandemLiveSession,
      spokenReplies: current.tandemVoiceReplies,
    });
  }).pipe(Effect.ignore);

  /** Asks whether collection is on for whoever is bound now. False when nobody could say. */
  const ask = Effect.gen(function* () {
    const bound = yield* binding.account;
    if (!Equal.equals(bound, account)) {
      // The next person's report must not carry what the last one did.
      if (Option.isSome(account)) timeline = [];
      account = bound;
      enabled = false;
      // Drops what the last person's session queued.
      yield* analytics.status;
    }
    if (Option.isNone(bound)) return true;
    const answer = yield* client
      .json({ method: "GET", path: PATH, label: LABEL }, EnabledReply)
      .pipe(Effect.provideService(SignedHttpClient.SigningAccount, bound.value), Effect.option);
    if (Option.isNone(answer)) return false;
    enabled = answer.value.data.enabled;
    yield* analytics.status;
    yield* announceStart;
    return true;
  });

  const wake = yield* Queue.sliding<void>(1);
  yield* binding.onAccountChange(() => Queue.offer(wake, undefined).pipe(Effect.asVoid));
  yield* ask.pipe(
    Effect.flatMap((answered) =>
      Queue.take(wake).pipe(Effect.timeoutOption(answered ? ASK_AGAIN : ASK_AGAIN_UNANSWERED)),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* Stream.merge(analytics.statusChanges, settings.streamChanges).pipe(
    Stream.runForEach(() => announceStart),
    Effect.forkScoped,
  );

  // One at a time, or two clients that snooze together would each set an end.
  const setting = yield* Semaphore.make(1);
  const setSnoozed = Effect.fn("TandemTelemetry.setSnoozed")(function* (snooze: boolean) {
    if (snooze === (yield* readSnoozed)) return;
    // What happened before the snooze still counts.
    yield* queued;
    const now = yield* Clock.currentTimeMillis;
    const until = snooze
      ? DateTime.formatIso(DateTime.makeUnsafe(now + TANDEM_TELEMETRY_SNOOZE_MS))
      : null;
    yield* settings.updateSettings({ tandemTelemetrySnoozedUntil: until });
    snoozedUntil = until;
    // Past the snooze it announces, so the silence that follows is not read as a fault.
    if (snooze) yield* queueing.withPermit(analytics.record("tandem.snoozed", {}));
    else yield* announceStart;
  }, setting.withPermit);

  return TandemTelemetry.of({
    record,
    beginSession: sessions.begin,
    endSession: sessions.end,
    timeline: Effect.map(Clock.currentTimeMillis, (now) =>
      recent(now)
        .map(({ line }) => line)
        .join("\n"),
    ),
    flush: Effect.andThen(queued, analytics.flush),
    collecting: Effect.map(analytics.status, isCollecting),
    collectingChanges: analytics.statusChanges.pipe(Stream.map(isCollecting), Stream.changes),
    setSnoozed,
  });
});

export const layer = Layer.effect(TandemTelemetry, Effect.flatMap(KevBinding.KevBinding, makeWith));

/** Collects what is recorded, for tests of the code that records it. */
export const layerTest = (
  events: Array<{ readonly event: string; readonly properties: Readonly<Record<string, unknown>> }>,
) => {
  let count = 0;
  const sessions = makeSessions(
    Effect.sync(() => `00000000-0000-4000-8000-${String(++count).padStart(12, "0")}`),
  );
  return Layer.succeed(TandemTelemetry, {
    beginSession: sessions.begin,
    endSession: sessions.end,
    record: Effect.fnUntraced(function* (event, given) {
      const properties = sessions.withSession(event, given);
      const projected = projectTandemEvent("minimal", event, properties);
      if (projected === undefined) return;
      yield* Effect.sync(() => void events.push({ event, properties: projected.properties }));
    }),
    timeline: Effect.succeed(""),
    flush: Effect.void,
    collecting: Effect.succeed(false),
    collectingChanges: Stream.empty,
    setSnoozed: Effect.fnUntraced(function* () {}),
  });
};

/** Records when the server has Tandem telemetry, and does nothing in one built without it. */
export const recorder: Effect.Effect<RecordTandemEvent> = Effect.serviceOption(
  TandemTelemetry,
).pipe(
  Effect.map(
    Option.match({
      onNone: (): RecordTandemEvent => () => Effect.void,
      onSome: (telemetry) => telemetry.record,
    }),
  ),
);
