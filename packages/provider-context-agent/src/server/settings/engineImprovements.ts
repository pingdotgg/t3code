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
  ContextAgentImprovementScanCommand,
  ContextAgentImprovementScanState,
  type ContextAgentImprovementSource,
  ContextAgentImprovements,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";

import { JsonTaggedUnion } from "../engineUnion.ts";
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

const ScanStateView = JsonTaggedUnion({
  idle: {},
  running: { startedAt: Schema.String, repositories: ProgressView, items: ProgressView },
  failed: { reason: Schema.String, at: Schema.String },
  stopped: { at: Schema.String },
});
const InterpretationView = JsonTaggedUnion({
  interpreted: {
    title: Schema.String,
    rule: Schema.String,
    change: Schema.optionalKey(Schema.String),
    acceptance: Schema.optionalKey(Schema.String),
  },
  failed: {},
});
/** `POST` to the improvements route: what the scan should do. */
const ScanCommandBody = JsonTaggedUnion({ start: {}, stop: {} });
const encodeScanCommand = Schema.encodeEffect(ScanCommandBody);

/** What T3 shows of the app's answer; the evidence stays in the app and its documents. */
const ImprovementsView = Schema.Struct({
  state: ScanStateView,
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
              interpretation: InterpretationView,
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
    state: ScanStateView.match(view.state, {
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
                ...InterpretationView.match(interpretation, {
                  interpreted: (reading) => ({
                    title: reading.title,
                    reading: readings.Interpreted.make({
                      rule: reading.rule,
                      ...(reading.change === undefined ? {} : { change: reading.change }),
                      ...(reading.acceptance === undefined
                        ? {}
                        : { acceptance: reading.acceptance }),
                    }),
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
  encodeScanCommand(
    ContextAgentImprovementScanCommand.match(command, {
      Start: () => ScanCommandBody.cases.start.make({}),
      Stop: () => ScanCommandBody.cases.stop.make({}),
    }),
  ).pipe(
    Effect.orDie,
    Effect.flatMap((body) => postAppSetting(httpClient, appUrl, IMPROVEMENTS_PATH, body)),
  );
