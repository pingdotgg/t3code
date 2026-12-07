/**
 * The context-agent app's improvements over its HTTP API, read into T3's contract: where its scan
 * of the open projects' history stands, the work specifications it last recorded, and starting or
 * stopping a scan. Read only when a client asks; the settings feed does not carry them.
 *
 * @module provider-context-agent/server/settings/engineImprovements
 */
import {
  type ContextAgentAppSettingsError,
  type ContextAgentImprovementFailure,
  ContextAgentImprovementReading,
  type ContextAgentImprovementScanCommand,
  ContextAgentImprovementScanState,
  type ContextAgentImprovementSource,
  ContextAgentImprovements,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";

import { getAppSettingAnswer, postAppSetting, readAppSettingAnswer } from "./appSettingsHttp.ts";

export const IMPROVEMENTS_PATH = "/api/settings/improvements";

/** The app's names for why a scan stopped short. */
const ScanFailureView = Schema.Literals([
  "storage",
  "report",
  "embedding",
  "model_unavailable",
  "model_unreachable",
  "internal",
]);
const scanFailures = {
  storage: "storage",
  report: "report",
  embedding: "embedding",
  model_unavailable: "modelUnavailable",
  model_unreachable: "modelUnreachable",
  internal: "internal",
} satisfies Record<typeof ScanFailureView.Type, ContextAgentImprovementFailure>;
const isScanFailure = Schema.is(ScanFailureView);

const ProgressView = Schema.Struct({ done: Schema.Int, total: Schema.Int });

const SourceView = Schema.Literals(["correction", "tool_failure", "card_failure"]);
const sources = {
  correction: "correction",
  tool_failure: "toolFailure",
  card_failure: "cardFailure",
} satisfies Record<typeof SourceView.Type, ContextAgentImprovementSource>;

/** What T3 shows of the app's answer; the evidence stays in the app and its documents. */
const ImprovementsView = Schema.Struct({
  state: Schema.TaggedUnion({
    idle: {},
    running: { startedAt: Schema.String, repositories: ProgressView, items: ProgressView },
    failed: { reason: Schema.String, at: Schema.String },
    stopped: { at: Schema.String },
  }),
  scan: Schema.NullOr(
    Schema.Struct({
      generatedAt: Schema.String,
      reports: Schema.Array(
        Schema.Struct({
          repository: Schema.String,
          file: Schema.String,
          markdown: Schema.String,
          items: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              source: SourceView,
              title: Schema.String,
              count: Schema.Int,
              interpretation: Schema.TaggedUnion({
                interpreted: { title: Schema.String, rule: Schema.String },
                failed: {},
              }),
            }),
          ),
        }),
      ),
    }),
  ),
});
type ImprovementsView = typeof ImprovementsView.Type;

/** The app could not read the projects' history (`storage`) or its documents (`report`). */
const decodeImprovementRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Literal("improvement_failed"),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
);

const states = ContextAgentImprovementScanState.cases;
const readings = ContextAgentImprovementReading.cases;
const improvements = ContextAgentImprovements.cases;

const toImprovements = (view: ImprovementsView): ContextAgentImprovements =>
  improvements.Read.make({
    state: Match.valueTags(view.state, {
      idle: () => states.Idle.make({}),
      running: ({ startedAt, repositories, items }) =>
        states.Running.make({ startedAt, repositories, items }),
      failed: ({ reason, at }) =>
        states.Failed.make({ failure: isScanFailure(reason) ? scanFailures[reason] : "other", at }),
      stopped: ({ at }) => states.Stopped.make({ at }),
    }),
    scan:
      view.scan === null
        ? null
        : {
            generatedAt: view.scan.generatedAt,
            reports: view.scan.reports.map(({ repository, file, markdown, items }) => ({
              repository,
              file,
              markdown,
              items: items.map(({ id, source, title, count, interpretation }) => ({
                id,
                source: sources[source],
                count,
                ...Match.valueTags(interpretation, {
                  interpreted: (reading) => ({
                    title: reading.title,
                    reading: readings.Interpreted.make({ rule: reading.rule }),
                  }),
                  failed: () => ({ title, reading: readings.NotInterpreted.make({}) }),
                }),
              })),
            })),
          },
  });

export const readImprovements = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
): Effect.Effect<ContextAgentImprovements, ContextAgentAppSettingsError> =>
  Effect.flatMap(getAppSettingAnswer(httpClient, appUrl, IMPROVEMENTS_PATH), (answer) =>
    Option.match(answer.status === 200 ? Option.none() : decodeImprovementRefusal(answer.body), {
      onNone: () => Effect.map(readAppSettingAnswer(ImprovementsView)(answer), toImprovements),
      onSome: ({ reason }) =>
        Effect.succeed(
          improvements.Unreadable.make({
            failure: reason === "storage" || reason === "report" ? reason : "other",
          }),
        ),
    }),
  );

/** Starts or stops the scan; clients read where it stands again. */
export const runImprovementScan = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  command: ContextAgentImprovementScanCommand,
) =>
  postAppSetting(httpClient, appUrl, IMPROVEMENTS_PATH, {
    _tag: Match.valueTags(command, { Start: () => "start", Stop: () => "stop" }),
  });
