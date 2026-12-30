/**
 * Tandem's usage and health events, for the TruSphere this server is signed in to. Recording never
 * fails, never waits for the network and never changes what Tandem does. Nothing is queued before
 * TruSphere says collection is on for the person bound here. The last minutes are also kept in
 * memory for a problem report. Design: docs/internals/27_tandem-telemetry.md.
 */
import type { SignedHttpError } from "@t3tools/extension-api";
import { sendingTelemetryTier, type ServerTelemetryStatus } from "@t3tools/contracts/server";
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
import * as Stream from "effect/Stream";

import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import {
  projectTandemEvent,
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

export class TandemTelemetry extends Context.Service<
  TandemTelemetry,
  {
    readonly record: RecordTandemEvent;
    /** The last 15 minutes as NDJSON, at every telemetry level. It leaves only inside a report. */
    readonly timeline: Effect.Effect<string>;
    readonly flush: Effect.Effect<void>;
    /** The telemetry level as it applies to these events. */
    readonly level: Pick<
      AnalyticsService.AnalyticsService["Service"],
      "status" | "statusChanges" | "setTier"
    >;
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

/** The service over the account it sends as, so tests can sign people in and out. */
export const makeWith = Effect.fn("TandemTelemetry.makeWith")(function* (
  binding: Pick<KevBinding.KevBinding["Service"], "account" | "onAccountChange">,
) {
  const client = yield* SignedHttpClient.SignedHttpClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const boot = yield* (yield* SecureRandom.SecureRandom).uuidV4();

  // TruSphere's last answer, and the account it was about.
  let account = Option.none<string>();
  let enabled = false;

  const analytics = yield* AnalyticsService.makeWith({
    available: () => enabled,
    project: projectTandemEvent,
    post: ({ tier, installId, context, events }) =>
      client
        .json(
          {
            method: "POST",
            path: PATH,
            label: LABEL,
            json: {
              schemaVersion: 1,
              tier,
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

  /** Asks whether collection is on for whoever is bound now. False when nobody could say. */
  const ask = Effect.gen(function* () {
    const bound = yield* binding.account;
    if (!Equal.equals(bound, account)) {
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

  let timeline: ReadonlyArray<{ readonly at: number; readonly line: string }> = [];
  const recent = (now: number) => timeline.filter(({ at }) => now - at < TIMELINE_MS);

  const record: RecordTandemEvent = Effect.fn("TandemTelemetry.record")(
    function* (event: TandemEvent, properties: Readonly<Record<string, unknown>>) {
      const projected = projectTandemEvent("minimal", event, properties);
      if (projected === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      timeline = [
        ...recent(now),
        { at: now, line: timelineLine(now, event, projected.properties) },
      ];
      yield* analytics.record(event, properties);
    },
    Effect.catchCause((cause) => Effect.logDebug("a Tandem event was not recorded", { cause })),
  );

  // Once per server start, when collection is first allowed: TruSphere's answer and the login
  // shell's opt-out can both come well after the start.
  yield* analytics.statusChanges.pipe(
    Stream.filter((status) => sendingTelemetryTier(status) !== "off"),
    Stream.take(1),
    Stream.runForEach(() =>
      settings.getSettings.pipe(
        Effect.flatMap((current) =>
          record("tandem.started", {
            enabled: current.enableDesktopControl,
            liveSession: current.tandemLiveSession,
            spokenReplies: current.tandemVoiceReplies,
          }),
        ),
        Effect.ignore,
      ),
    ),
    Effect.forkScoped,
  );

  return TandemTelemetry.of({
    record,
    timeline: Effect.map(Clock.currentTimeMillis, (now) =>
      recent(now)
        .map(({ line }) => line)
        .join("\n"),
    ),
    flush: analytics.flush,
    level: analytics,
  });
});

export const layer = Layer.effect(TandemTelemetry, Effect.flatMap(KevBinding.KevBinding, makeWith));

const OFF: ServerTelemetryStatus = { effectiveTier: "off", configuredTier: "off" };

/** Collects what is recorded, for tests of the code that records it. */
export const layerTest = (
  events: Array<{ readonly event: string; readonly properties: Readonly<Record<string, unknown>> }>,
) =>
  Layer.succeed(TandemTelemetry, {
    record: Effect.fnUntraced(function* (event, properties) {
      const projected = projectTandemEvent("minimal", event, properties);
      if (projected === undefined) return;
      yield* Effect.sync(() => void events.push({ event, properties: projected.properties }));
    }),
    timeline: Effect.succeed(""),
    flush: Effect.void,
    level: {
      status: Effect.succeed(OFF),
      statusChanges: Stream.empty,
      setTier: () => Effect.succeed(OFF),
    },
  });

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

/**
 * The telemetry level Settings shows and saves: Tandem's while this build sends nothing to T3's
 * ingest, else the ingest's. Both save the same choice.
 */
export const settingsLevel = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  if (yield* AnalyticsService.hasIngestKey) return analytics;
  return Option.match(yield* Effect.serviceOption(TandemTelemetry), {
    onNone: () => analytics,
    onSome: (telemetry) => telemetry.level,
  });
});
