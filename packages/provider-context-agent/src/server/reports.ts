/**
 * Reads a conversation's redacted evidence bundle and webhook delivery status from the running
 * context-agent app (`/api/reports/*`) for T3's triage context.
 *
 * @module provider-context-agent/server/reports
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { normalizeAppUrl, REQUEST_TIMEOUT } from "./status.ts";

export const ContextAgentBundleText = Schema.Struct({
  text: Schema.String,
  cut: Schema.Boolean,
});
export type ContextAgentBundleText = typeof ContextAgentBundleText.Type;

const ContextAgentBundleSection = <S extends Schema.Top>(item: S) =>
  Schema.Struct({
    status: Schema.String,
    items: Schema.Array(item),
    truncated: Schema.Boolean,
  });

export const ContextAgentBundleSpan = Schema.Struct({
  path: Schema.Array(Schema.String),
  failure: Schema.String,
  endedAt: Schema.String,
  durationMs: Schema.Finite,
});
export type ContextAgentBundleSpan = typeof ContextAgentBundleSpan.Type;

export const ContextAgentBundleSpanTotal = Schema.Struct({
  path: Schema.Array(Schema.String),
  count: Schema.Int,
  failed: Schema.Int,
  totalMs: Schema.Finite,
  maxMs: Schema.Finite,
  firstStartedAt: Schema.String,
});
export type ContextAgentBundleSpanTotal = typeof ContextAgentBundleSpanTotal.Type;

export const ContextAgentBundleRun = Schema.Struct({
  seq: Schema.Int,
  ref: Schema.String,
  status: Schema.String,
  startedAt: Schema.String,
  finishedAt: Schema.NullOr(Schema.String),
  error: Schema.NullOr(
    Schema.Struct({
      code: Schema.NullOr(Schema.String),
      detail: ContextAgentBundleText,
    }),
  ),
  eventsCut: Schema.Boolean,
  failedSpans: Schema.optionalKey(Schema.Array(ContextAgentBundleSpan)),
  spanTotals: Schema.optionalKey(Schema.Array(ContextAgentBundleSpanTotal)),
});
export type ContextAgentBundleRun = typeof ContextAgentBundleRun.Type;

export const ContextAgentBundleIntegration = Schema.Struct({
  kind: Schema.String,
  name: Schema.String,
  scope: Schema.String,
  status: Schema.String,
  code: Schema.NullOr(Schema.String),
});
export type ContextAgentBundleIntegration = typeof ContextAgentBundleIntegration.Type;

export const ContextAgentBundleBoard = Schema.Struct({
  ref: Schema.String,
  status: Schema.String,
  health: Schema.String,
  cards: Schema.Array(
    Schema.Struct({
      card: Schema.String,
      failureStreak: Schema.Int,
      replans: Schema.Int,
      reason: Schema.NullOr(Schema.String),
    }),
  ),
});
export type ContextAgentBundleBoard = typeof ContextAgentBundleBoard.Type;

export const ContextAgentBundleDefect = Schema.Struct({
  tag: Schema.String,
  location: Schema.String,
  count: Schema.Int,
  lastAt: Schema.String,
});
export type ContextAgentBundleDefect = typeof ContextAgentBundleDefect.Type;

export const ContextAgentReportBundle = Schema.Struct({
  version: Schema.Int,
  collectedAt: Schema.String,
  environment: Schema.Struct({
    release: Schema.String,
    platform: Schema.String,
    runtime: Schema.String,
    provider: Schema.NullOr(Schema.String),
    model: Schema.NullOr(Schema.String),
    kanbanConcurrency: Schema.NullOr(Schema.Int),
  }),
  session: Schema.Struct({
    ref: Schema.String,
    title: Schema.NullOr(ContextAgentBundleText),
    runCount: Schema.Int,
  }),
  integrations: ContextAgentBundleSection(ContextAgentBundleIntegration),
  loops: ContextAgentBundleSection(Schema.Struct({ loop: Schema.String, health: Schema.String })),
  boards: ContextAgentBundleSection(ContextAgentBundleBoard),
  defects: ContextAgentBundleSection(ContextAgentBundleDefect),
  timeline: ContextAgentBundleSection(ContextAgentBundleRun),
});
export type ContextAgentReportBundle = typeof ContextAgentReportBundle.Type;

export const ContextAgentReportDeliveryStatus = Schema.Struct({
  configured: Schema.Boolean,
  webhookIdSuffix: Schema.NullOr(Schema.String),
  defectReports: Schema.Boolean,
});
export type ContextAgentReportDeliveryStatus = typeof ContextAgentReportDeliveryStatus.Type;

export interface ContextAgentReportEvidence {
  readonly appUrl: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly rawJson: string;
  readonly bundle: ContextAgentReportBundle;
  readonly delivery: ContextAgentReportDeliveryStatus | null;
}

const EngineProjects = Schema.Array(Schema.Struct({ id: Schema.String }));
const decodeProjects = Schema.decodeUnknownOption(Schema.fromJsonString(EngineProjects));
const decodeReportBundle = Schema.decodeUnknownOption(
  Schema.fromJsonString(ContextAgentReportBundle),
);
const decodeDeliveryStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(ContextAgentReportDeliveryStatus),
);

const getJsonText = (httpClient: HttpClient.HttpClient, url: string) =>
  Effect.scoped(
    httpClient
      .execute(HttpClientRequest.get(url))
      .pipe(
        Effect.flatMap((response) =>
          response.status === 200 ? Effect.asSome(response.text) : Effect.succeedNone,
        ),
      ),
  ).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.catchCause(() => Effect.succeedNone),
  );

/** Reads whether the engine has a developer Discord webhook configured for report delivery. */
export const readContextAgentReportDeliveryStatus = Effect.fn(
  "contextAgent.readReportDeliveryStatus",
)(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
): Effect.fn.Return<Option.Option<ContextAgentReportDeliveryStatus>> {
  const baseUrl = normalizeAppUrl(appUrl);
  const body = yield* getJsonText(httpClient, `${baseUrl}/api/reports/delivery`);
  return Option.flatMap(body, decodeDeliveryStatus);
});

/**
 * Reads the secret-redacted `ReportBundle` for `sessionId` by locating the owning project in the
 * running context-agent app. Returns none when the app or session is unavailable.
 */
export const readContextAgentReportEvidence = Effect.fn("contextAgent.readReportEvidence")(
  function* (
    httpClient: HttpClient.HttpClient,
    appUrl: string,
    sessionId: string,
  ): Effect.fn.Return<Option.Option<ContextAgentReportEvidence>> {
    const baseUrl = normalizeAppUrl(appUrl);
    const [projectsBody, delivery] = yield* Effect.all(
      [
        getJsonText(httpClient, `${baseUrl}/api/projects`),
        readContextAgentReportDeliveryStatus(httpClient, baseUrl),
      ],
      { concurrency: "unbounded" },
    );
    const projects = Option.flatMap(projectsBody, decodeProjects);
    if (Option.isNone(projects) || projects.value.length === 0) return Option.none();

    const encodedSession = encodeURIComponent(sessionId);
    for (const project of projects.value) {
      const url = `${baseUrl}/api/reports/evidence?project=${encodeURIComponent(project.id)}&session=${encodedSession}`;
      const body = yield* getJsonText(httpClient, url);
      if (Option.isNone(body)) continue;
      const bundle = decodeReportBundle(body.value);
      if (Option.isNone(bundle)) continue;
      return Option.some({
        appUrl: baseUrl,
        projectId: project.id,
        sessionId,
        rawJson: body.value,
        bundle: bundle.value,
        delivery: Option.getOrNull(delivery),
      });
    }
    return Option.none();
  },
);
