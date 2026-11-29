import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { optionValue, positionalArgs } from "./commandLine.ts";
import type { CommandInvocation, CommandViewDefinition, RecallView } from "./types.ts";

const VALUE_FLAGS = new Set(["--format", "--jq", "--fields"]);
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Coverage = Schema.Struct({ sessions_searched: Count });

const TurnsJson = Schema.Struct({
  hits: Count,
  matched_turns: Count,
  passages: Schema.Array(
    Schema.Struct({
      session: Schema.String,
      ts: Schema.String,
      repo: Schema.optional(Schema.NullOr(Schema.String)),
      branch: Schema.optional(Schema.NullOr(Schema.String)),
      text: Schema.String,
      truncated: Schema.Boolean,
    }),
  ),
  coverage: Coverage,
});

const FindJson = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      hits: Count,
      last: Schema.String,
      shown: Schema.Array(Schema.Struct({ snippet: Schema.String })),
    }),
  ),
  coverage: Coverage,
});

const decodeTurns = Schema.decodeUnknownOption(TurnsJson);
const decodeFind = Schema.decodeUnknownOption(FindJson);

function matchRecall(
  invocation: CommandInvocation,
  subcommand: "turns" | "find",
  view: RecallView["view"],
) {
  const [action, subject] = positionalArgs(invocation.args, VALUE_FLAGS);
  if (action !== subcommand) return null;
  return subject === undefined ? { view } : { view, subject };
}

function requestsJson({ args }: CommandInvocation): boolean {
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  return options.includes("--json") || optionValue(options, ["--format"])?.toLowerCase() === "json";
}

const turnsView: CommandViewDefinition<Extract<RecallView, { view: "recall.turns" }>> = {
  program: "recall",
  match: (invocation) => matchRecall(invocation, "turns", "recall.turns"),
  acceptsOutput: requestsJson,
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodeTurns(json), (output) => ({
        view: "recall.turns" as const,
        hits: output.hits,
        matchedTurns: output.matched_turns,
        sessionsSearched: output.coverage.sessions_searched,
        passages: output.passages.map((passage) => ({
          ...passage,
          repo: passage.repo ?? undefined,
          branch: passage.branch ?? undefined,
        })),
      })),
    );
  },
  chips(view) {
    return [
      { fact: "passages", count: view.passages.length },
      { fact: "sessions", count: new Set(view.passages.map((passage) => passage.session)).size },
    ];
  },
};

const findView: CommandViewDefinition<Extract<RecallView, { view: "recall.find" }>> = {
  program: "recall",
  match: (invocation) => matchRecall(invocation, "find", "recall.find"),
  acceptsOutput: requestsJson,
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodeFind(json), (output) => ({
        view: "recall.find" as const,
        sessionsSearched: output.coverage.sessions_searched,
        sessions: output.sessions,
      })),
    );
  },
  chips(view) {
    return [
      {
        fact: "passages",
        count: view.sessions.reduce((count, session) => count + session.shown.length, 0),
      },
      { fact: "sessions", count: view.sessions.length },
    ];
  },
};

export const recallDefinitions: ReadonlyArray<CommandViewDefinition> = [turnsView, findView];
