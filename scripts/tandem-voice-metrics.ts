#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

const VoiceLine = Schema.Struct({
  messageId: Schema.String,
  threadId: Schema.String,
  revises: Schema.Boolean,
  utteranceId: Schema.optional(Schema.String),
  rev: Schema.optional(Schema.Number),
  final: Schema.optional(Schema.Boolean),
  serverReceivedAt: Schema.Number,
  voiceEnd: Schema.optional(Schema.Number),
  dispatchedAt: Schema.optional(Schema.Number),
  firstPostedAt: Schema.optional(Schema.Number),
  frameAgeSeconds: Schema.optional(Schema.Number),
});
const SpanLine = Schema.Struct({
  events: Schema.Array(Schema.Struct({ name: Schema.String, attributes: Schema.Unknown })),
});
const decodeSpan = Schema.decodeUnknownOption(Schema.fromJsonString(SpanLine));
const decodeVoice = Schema.decodeUnknownOption(VoiceLine);

export interface VoiceMetrics {
  readonly messageId: string;
  readonly threadId: string;
  readonly revises: boolean;
  readonly utteranceId: string | undefined;
  readonly rev: number | undefined;
  readonly final: boolean | undefined;
  readonly receivedAt: number;
  /** Seconds from the end of the voice; absent for typed requests. */
  readonly toDispatch: number | undefined;
  readonly toFirstInput: number | undefined;
  readonly frameAge: number | undefined;
}

/** The `tandem.voice` events in a server trace file, one per pill request. */
export const readVoiceMetrics = (trace: string): ReadonlyArray<VoiceMetrics> =>
  trace
    .split("\n")
    .filter((line) => line.includes("tandem.voice"))
    .flatMap((line) => Option.toArray(decodeSpan(line)))
    .flatMap((span) => span.events)
    .filter((event) => event.name === "tandem.voice")
    .flatMap((event) => Option.toArray(decodeVoice(event.attributes)))
    .map((request) => {
      const since = (at: number | undefined) =>
        at === undefined || request.voiceEnd === undefined ? undefined : at - request.voiceEnd;
      return {
        messageId: request.messageId,
        threadId: request.threadId,
        revises: request.revises,
        utteranceId: request.utteranceId,
        rev: request.rev,
        final: request.final,
        receivedAt: request.serverReceivedAt,
        toDispatch: since(request.dispatchedAt),
        toFirstInput: since(request.firstPostedAt),
        frameAge: request.frameAgeSeconds,
      };
    });

/** Nearest-rank percentile of the values that are there. */
export const percentile = (values: ReadonlyArray<number | undefined>, p: number) => {
  const sorted = values.filter((value) => value !== undefined).toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
};

const seconds = (value: number | undefined) => (value === undefined ? "-" : `${value.toFixed(2)}s`);

const labelOf = (request: VoiceMetrics) => {
  if (request.utteranceId !== undefined) {
    const kind = request.final === true ? "final" : `draft ${request.rev ?? ""}`.trim();
    return `${request.utteranceId} (${kind})`;
  }
  return `${request.messageId}${request.revises ? " (revises)" : ""}`;
};

const report = (requests: ReadonlyArray<VoiceMetrics>) => {
  const columns = ["toDispatch", "toFirstInput", "frameAge"] as const;
  const row = (label: string, cells: ReadonlyArray<string>) =>
    `${label.padEnd(52)}${cells.map((cell) => cell.padStart(16)).join("")}`;
  return [
    row("request", ["end→dispatched", "end→first input", "frame age"]),
    ...requests.map((request) =>
      row(
        labelOf(request),
        columns.map((column) => seconds(request[column])),
      ),
    ),
    "",
    ...[50, 90].map((p) =>
      row(
        `p${p}`,
        columns.map((column) =>
          seconds(
            percentile(
              requests.map((request) => request[column]),
              p,
            ),
          ),
        ),
      ),
    ),
    row(
      "requests measured",
      columns.map((column) =>
        String(requests.filter((request) => request[column] !== undefined).length),
      ),
    ),
  ].join("\n");
};

export const tandemVoiceMetrics = Effect.fn("tandemVoiceMetrics")(function* (
  files: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const traces = yield* Effect.forEach(files, (file) => fs.readFileString(file));
  const requests = readVoiceMetrics(traces.join("\n")).toSorted(
    (a, b) => a.receivedAt - b.receivedAt,
  );
  yield* Console.log(
    requests.length === 0 ? "No tandem.voice lines in these files." : report(requests),
  );
});

export const command = Command.make(
  "tandem-voice-metrics",
  {
    files: Argument.String("server-log").pipe(
      Argument.withDescription("Server trace files, rotated ones included, in any order."),
      Argument.variadic({ min: 1 }),
    ),
  },
  ({ files }) => tandemVoiceMetrics(files),
).pipe(
  Command.withDescription(
    [
      "Timings of Tandem pill voice requests, from the server's `tandem.voice` log lines.",
      "",
      "The server writes them to its trace log, <T3 home>/userdata/logs/server.trace.ndjson",
      "(~/.thehub/userdata/logs/ for the installed app), rotated to .1 through .10.",
      "A busy server rotates them all out within half an hour, so run this soon after",
      "recording, or start the server with a larger T3CODE_TRACE_MAX_FILES.",
      "With an OTLP logs endpoint set, the lines go there instead.",
      "",
      "  node scripts/tandem-voice-metrics.ts ~/.thehub/userdata/logs/server.trace.ndjson*",
    ].join("\n"),
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
