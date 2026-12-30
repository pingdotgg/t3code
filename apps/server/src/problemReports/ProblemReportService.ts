/**
 * Sends problem reports to TruSphere Work, signed with this server's binding. The server is the
 * only sender: it holds the binding, and it outlives a renderer crash. Design:
 * docs/internals/25_problem-reports.md.
 */

import type { SignedHttpError } from "@t3tools/extension-api";
import {
  type DetectedProblem,
  PROBLEM_NOTE_MAX_CHARS,
  ProblemReportError,
  type ProblemReportSubmitInput,
  ProblemReportSubmitResult,
} from "@t3tools/contracts/problemReports";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { scrubFeedbackText } from "@t3tools/shared/telemetryScrub";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as KevBinding from "../bots/KevBinding.ts";
import { ServerConfig } from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import { TandemTelemetry } from "../telemetry/TandemTelemetry.ts";
import {
  encodedBytes,
  LOG_WINDOW_MS,
  LOGS_MAX_BYTES,
  logExcerptText,
  problemSignature,
  projectLogFile,
  REPORT_LOG_FILES,
  type ReportLogFile,
} from "./problemReportLogs.ts";

const INTAKE_PATH = "/api/v1/trucode/problem-reports";
/** Signed into the request's label header, so TruSphere can tell these calls apart. */
const LABEL = "problem-reports";
/** TruSphere files a report that has this log under Tandem. */
const TANDEM_LOG = "tandem-timeline.ndjson";

const IntakeReply = Schema.Struct({
  success: Schema.Literal(true),
  data: ProblemReportSubmitResult,
});

export interface ProblemReportFacts {
  readonly version: string;
  readonly platform: string;
  readonly release: string;
  readonly arch: string;
  /** Values private to this machine, removed from the note and log causes. */
  readonly sensitive: ReadonlyArray<string>;
}

export class ProblemReportService extends Context.Service<
  ProblemReportService,
  {
    /** Sends one report; retrying with the same `reportId` never makes a second item or comment. */
    readonly submit: (
      input: ProblemReportSubmitInput,
    ) => Effect.Effect<ProblemReportSubmitResult, ProblemReportError>;
  }
>()("t3/problemReports/ProblemReportService") {}

const titleOf = (
  detected: DetectedProblem | null,
  note: string,
  area: ProblemReportSubmitInput["area"],
): string => {
  if (detected === null) {
    const what = area === "tandem" ? "Tandem problem" : "Problem report";
    const firstLine = note.split("\n", 1)[0]?.trim() ?? "";
    return firstLine === "" ? what : `${what}: ${firstLine.slice(0, 120)}`;
  }
  const crash = detected.crash;
  switch (detected.kind) {
    case "crash":
      return crash?.process === "main"
        ? "The Hub crashed"
        : `Window crashed${crash?.reason == null ? "" : ` (${crash.reason})`}`;
    case "hang":
      return "Window stopped responding";
    case "backend-exit":
      return `Server stopped unexpectedly${
        crash?.reason != null
          ? ` (${crash.reason})`
          : crash?.exitCode != null
            ? ` (exit ${crash.exitCode})`
            : ""
      }`;
    case "unclean-exit":
      return "The Hub quit unexpectedly";
    case "manual":
      return "Problem report";
  }
};

const toError = (error: SignedHttpError): ProblemReportError => {
  switch (error.reason) {
    case "not-configured":
    case "sign-in-required":
      return new ProblemReportError({ reason: "not-connected" });
    case "unreachable":
      return new ProblemReportError({ reason: "unreachable" });
    case "invalid-response":
      return new ProblemReportError({ reason: "refused", code: "INVALID_RESPONSE" });
    case "refused":
      if (error.code === "PROBLEM_REPORTS_DISABLED") {
        return new ProblemReportError({ reason: "disabled", code: error.code });
      }
      if (error.code === "PROBLEM_REPORTS_NOT_CONFIGURED") {
        return new ProblemReportError({ reason: "not-configured", code: error.code });
      }
      return new ProblemReportError({
        reason: "refused",
        code: error.code ?? `HTTP ${error.status ?? "error"}`,
      });
  }
};

/** The service over its inputs, so tests can fake TruSphere, the clock and the log files. */
export const makeWith = (input: {
  readonly client: SignedHttpClient.SignedHttpClient["Service"];
  readonly enabled: Effect.Effect<boolean>;
  readonly now: Effect.Effect<number>;
  /** A log file's recent text; empty when it is missing. */
  readonly readLog: (file: ReportLogFile) => Effect.Effect<string>;
  /** Tandem's recent events, for a report about Tandem. They hold no words. */
  readonly tandemTimeline: Effect.Effect<string>;
  readonly facts: ProblemReportFacts;
}): ProblemReportService["Service"] => {
  const { facts } = input;

  const collectLogs = Effect.fn("ProblemReportService.collectLogs")(function* (
    from: number,
    to: number,
    area: ProblemReportSubmitInput["area"],
  ) {
    const share = Math.floor(LOGS_MAX_BYTES / (REPORT_LOG_FILES.length + 1));
    const logs: Array<{ name: string; text: string }> = [];
    for (const file of REPORT_LOG_FILES) {
      const projected = projectLogFile(
        file,
        yield* input.readLog(file),
        { from, to },
        facts.sensitive,
        share,
      );
      if (projected.lines.length === 0 && projected.droppedQuick === 0) continue;
      logs.push({ name: file, text: logExcerptText(file, projected) });
    }
    if (area === "tandem") {
      const kept: Array<string> = [];
      let bytes = 0;
      for (const line of (yield* input.tandemTimeline).split("\n").toReversed()) {
        bytes += encodedBytes(line);
        if (bytes > share) break;
        kept.unshift(line);
      }
      // Sent even when empty: the name is what files the report under Tandem.
      logs.push({ name: TANDEM_LOG, text: kept.join("\n") });
    }
    return logs;
  });

  const submit = Effect.fn("ProblemReportService.submit")(function* (
    report: ProblemReportSubmitInput,
  ) {
    if (!(yield* input.enabled)) return yield* new ProblemReportError({ reason: "off" });
    const now = yield* input.now;
    const detected = report.detected;
    const occurredAt = detected === null ? now : Date.parse(detected.occurredAt);
    const occurred = Number.isFinite(occurredAt) ? Math.min(occurredAt, now) : now;
    const kind = detected?.kind ?? "manual";
    const crash = detected?.crash ?? null;
    const note = scrubFeedbackText(
      report.note,
      facts.sensitive,
      PROBLEM_NOTE_MAX_CHARS,
    ).text.trim();
    const body = {
      reportId: report.reportId,
      kind,
      signature: problemSignature(kind, crash),
      title: titleOf(detected, note, report.area),
      occurredAt: DateTime.formatIso(DateTime.makeUnsafe(occurred)),
      app: {
        version: facts.version,
        commit: null,
        channel: facts.version.includes("-") ? "prerelease" : "stable",
      },
      os: { platform: facts.platform, release: facts.release, arch: facts.arch },
      crash,
      note: note === "" ? null : note,
      logs: yield* collectLogs(occurred - LOG_WINDOW_MS, now, report.area),
    };
    const reply = yield* input.client
      .json({ method: "POST", path: INTAKE_PATH, json: body, label: LABEL }, IntakeReply)
      .pipe(
        Effect.tapError((error) =>
          Effect.logWarning("problem report was not sent", {
            reportId: report.reportId,
            reason: error.reason,
            status: error.status,
            code: error.code,
          }),
        ),
        Effect.mapError(toError),
      );
    yield* Effect.logInfo("problem report sent", {
      reportId: report.reportId,
      itemKey: reply.data.itemKey,
      created: reply.data.created,
      duplicate: reply.data.duplicate,
    });
    return reply.data;
  });

  return ProblemReportService.of({ submit });
};

const make = Effect.gen(function* () {
  const client = yield* SignedHttpClient.SignedHttpClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const username = yield* HostProcess.Username;
  const tandem = yield* Effect.serviceOption(TandemTelemetry);
  // The newest rotated file and the one before it, so the window can span a rotation.
  const readLog = (file: ReportLogFile) =>
    Effect.forEach(
      [`${file}.1`, file],
      (name) =>
        fs.readFileString(path.join(config.logsDir, name)).pipe(Effect.orElseSucceed(() => "")),
      { concurrency: 2 },
    ).pipe(Effect.map((parts) => parts.join("\n")));
  return makeWith({
    client,
    enabled: settings.getSettings.pipe(
      Effect.map((current) => current.problemReportsEnabled),
      Effect.orElseSucceed(() => false),
    ),
    now: Clock.currentTimeMillis,
    readLog,
    tandemTimeline: Option.match(tandem, {
      onNone: () => Effect.succeed(""),
      onSome: (telemetry) => telemetry.timeline,
    }),
    facts: {
      version: packageJson.version,
      platform: yield* HostProcess.Platform,
      release: yield* HostProcess.KernelRelease,
      arch: yield* HostProcess.Architecture,
      sensitive: [
        yield* HostProcess.HomeDirectory,
        username ?? "",
        yield* HostProcess.Hostname,
        config.stateDir,
      ],
    },
  });
});

const layer = Layer.effect(ProblemReportService, make);

/** Signed with the server's TruSphere binding, as StudioFigcraftSession is. */
export const layerLive = layer.pipe(
  Layer.provide(
    SignedHttpClient.layerLive.pipe(
      Layer.provideMerge(
        KevBinding.layerSignedHttpCredential.pipe(Layer.provideMerge(KevBinding.layerLive)),
      ),
    ),
  ),
);
