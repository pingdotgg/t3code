// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { parseCommandView, summarizeCommandExecution } from "./registry.ts";

const fixtureText = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const turnsOutput = fixtureText("recall-turns.json");
const turnsFixture = JSON.parse(turnsOutput);
const findOutput = fixtureText("recall-find.json");
const findFixture = JSON.parse(findOutput);
const TURNS_COMMAND = 'recall turns "example topic" --json';
const FIND_COMMAND = 'recall find "example topic" --json';
const settled = (command: string, output: string | undefined, exitCode = 0, running = false) =>
  summarizeCommandExecution({ command, output, exitCode, running });

const turnsTitle = { view: "recall.turns", subject: "example topic", chips: [] };

describe("recall turns", () => {
  it("uses captured passages rather than total hits and counts their shared session once", () => {
    const [first, second, third] = turnsFixture.passages;
    expect(parseCommandView(TURNS_COMMAND, turnsOutput)).toEqual({
      view: "recall.turns",
      hits: turnsFixture.hits,
      matchedTurns: turnsFixture.matched_turns,
      sessionsSearched: turnsFixture.coverage.sessions_searched,
      passages: [first, second, third].map(({ session, ts, repo, branch, text, truncated }) => ({
        session,
        ts,
        repo,
        branch,
        text,
        truncated,
      })),
    });
    expect(settled(TURNS_COMMAND, turnsOutput)).toEqual({
      ...turnsTitle,
      chips: [
        { fact: "passages", count: turnsFixture.passages.length },
        { fact: "sessions", count: 1 },
      ],
    });
  });

  it.each([
    ["no passages", [], 0, 0],
    ["one passage", [turnsFixture.passages[0]], 1, 1],
    [
      "several passages across two sessions",
      [...turnsFixture.passages, { ...turnsFixture.passages[0], session: "other-session" }],
      4,
      2,
    ],
  ])(
    "counts %s independently of matched turns and coverage",
    (_name, passages, count, sessions) => {
      const output = JSON.stringify({ ...turnsFixture, passages });
      expect(settled(TURNS_COMMAND, output)).toEqual({
        ...turnsTitle,
        chips: [
          { fact: "passages", count },
          { fact: "sessions", count: sessions },
        ],
      });
    },
  );

  it.each([
    ["missing output", undefined],
    ["empty output", ""],
    ["truncated JSON", '{"passages":['],
    ["missing passages", JSON.stringify({ ...turnsFixture, passages: undefined })],
    ["invalid passages", JSON.stringify({ ...turnsFixture, passages: [null] })],
    ["negative hits", JSON.stringify({ ...turnsFixture, hits: -1 })],
    ["negative matched turns", JSON.stringify({ ...turnsFixture, matched_turns: -1 })],
    ["invalid coverage", JSON.stringify({ ...turnsFixture, coverage: { sessions_searched: -1 } })],
  ])("keeps only the title for %s", (_name, output) => {
    expect(settled(TURNS_COMMAND, output)).toEqual(turnsTitle);
    if (output !== undefined) expect(parseCommandView(TURNS_COMMAND, output)).toBeUndefined();
  });

  it.each([
    ["default human-readable output", "recall turns q"],
    ["an unrelated JSON selector", "recall turns q -F json"],
    ["JSON Lines", "recall turns q --format jsonl"],
    ["a reshaping filter", "recall turns q --json --jq ."],
  ])("keeps only the title for %s even if given complete JSON", (_name, command) => {
    expect(settled(command, turnsOutput)).toEqual({ ...turnsTitle, subject: "q" });
    expect(parseCommandView(command, turnsOutput)).toBeUndefined();
  });

  it("uses the query after a format flag before the subcommand", () => {
    const command = 'recall --format json turns "example topic"';
    expect(settled(command, turnsOutput)).toEqual({
      ...turnsTitle,
      chips: [
        { fact: "passages", count: turnsFixture.passages.length },
        { fact: "sessions", count: 1 },
      ],
    });
  });

  it("does not use passages from running or failed invocations", () => {
    expect(settled(TURNS_COMMAND, turnsOutput, 0, true)).toEqual(turnsTitle);
    expect(settled(TURNS_COMMAND, turnsOutput, -1)).toEqual(turnsTitle);
    expect(settled(TURNS_COMMAND, turnsOutput)?.chips[0]).toEqual({
      fact: "passages",
      count: turnsFixture.passages.length,
    });
  });
});

describe("recall find", () => {
  it("reads the captured sessions and counts shown snippets separately from hits", () => {
    const [session] = findFixture.sessions;
    const [first, second, third] = session.shown;
    expect(parseCommandView(FIND_COMMAND, findOutput)).toEqual({
      view: "recall.find",
      sessionsSearched: findFixture.coverage.sessions_searched,
      sessions: [
        {
          id: session.id,
          hits: session.hits,
          last: session.last,
          shown: [
            { snippet: first.snippet },
            { snippet: second.snippet },
            { snippet: third.snippet },
          ],
        },
      ],
    });
    expect(settled(FIND_COMMAND, findOutput)).toEqual({
      view: "recall.find",
      subject: findFixture.query,
      chips: [
        { fact: "passages", count: session.shown.length },
        { fact: "sessions", count: findFixture.sessions.length },
      ],
    });
  });
});
