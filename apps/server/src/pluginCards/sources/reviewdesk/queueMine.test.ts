import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";

import * as ProcessRunner from "../../../processRunner.ts";
import { readQueueMine } from "./queueMine.ts";

const AT = "2026-11-21T09:00:00Z";
const NOW = "2026-11-21T10:00:00.000Z";

const AUTHOR = {
  projectId: 42,
  iid: 51,
  ref: "group/app!51",
  title: "Retry card auth on timeout",
  url: "https://gitlab.example.com/group/app/-/merge_requests/51",
  role: "author",
  section: "needs-you",
  turn: { who: "you", name: "Biruk", username: "biruk", extra: true },
  why: {
    kind: "thread-reply",
    text: "Tove replied on your thread",
    at: AT,
    count: 0,
    people: [
      { name: "Tove", username: "tove", extra: true },
      { name: "Ana", username: "ana" },
      { name: "Ben", username: "ben" },
      { name: "Cam", username: "cam" },
      { name: "Dee", username: "dee" },
    ],
    extra: true,
  },
  ballSince: AT,
  extra: true,
};

const REVIEWER = {
  projectId: 42,
  iid: 12,
  ref: "group/app!12",
  title: "Update the review pipeline",
  url: "http://gitlab.example.com/group/app/-/merge_requests/12",
  role: "reviewer",
  section: "needs-you",
  turn: null,
  why: null,
  ballSince: "2026-11-21T08:00:00.123456+01:00",
};

const output = (
  stdout: string,
  code: number | null = 0,
  overrides: Partial<ProcessRunner.ProcessRunOutput> = {},
): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...overrides,
});

type Run = ProcessRunner.ProcessRunner["Service"]["run"];

const runRead = (run: Run) =>
  readQueueMine.pipe(Effect.provideService(ProcessRunner.ProcessRunner, { run }));

const readOutput = (reply: ProcessRunner.ProcessRunOutput) => runRead(() => Effect.succeed(reply));
const queue = (...rows: ReadonlyArray<unknown>) => JSON.stringify({ schemaVersion: 1, rows });

const spawnFailure: Run = ({ command, args }) =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command,
      argumentCount: args.length,
      cause: new Error("private spawn detail"),
    }),
  );

it.effect(
  "warns once for each absent outcome and warns on every failed read with safe metadata",
  () =>
    Effect.gen(function* () {
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });
      const unsupported = readOutput(output(queue({ ...AUTHOR, url: "javascript:alert(1)" })));
      const failed = readOutput(output(AUTHOR.title, 1, { stderr: AUTHOR.why.text }));
      const unpaired = readOutput(output("", 3, { stderr: "private pairing detail" }));

      yield* Effect.gen(function* () {
        yield* Effect.all([runRead(spawnFailure), runRead(spawnFailure)], {
          concurrency: 2,
        });
        yield* Effect.all([unsupported, unsupported], { concurrency: 2 });
        yield* unpaired;
        yield* failed;
        yield* failed;
      }).pipe(Effect.withLogger(logger));

      expect(warnings).toStrictEqual([
        [{ program: "reviewdesk", outcome: "missing", exitCode: null }],
        [{ program: "reviewdesk", outcome: "unsupported", exitCode: 0 }],
        [{ program: "reviewdesk", outcome: "failed", exitCode: 1 }],
        [{ program: "reviewdesk", outcome: "failed", exitCode: 1 }],
      ]);
    }),
);

it.effect(
  "keeps the two CLI rows in order with exactly the card fields and the original reason",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const result = yield* readOutput(
        output(JSON.stringify({ schemaVersion: 1, rows: [AUTHOR, REVIEWER], extra: true })),
      );

      expect(result).toStrictEqual({
        _tag: "ok",
        readAt: NOW,
        rows: [
          {
            ref: "group/app!51",
            title: "Retry card auth on timeout",
            url: "https://gitlab.example.com/group/app/-/merge_requests/51",
            role: "author",
            turn: { who: "you", name: "Biruk" },
            why: { text: "Tove replied on your thread", at: "2026-11-21T09:00:00Z" },
            ballSince: "2026-11-21T09:00:00Z",
          },
          {
            ref: "group/app!12",
            title: "Update the review pipeline",
            url: "http://gitlab.example.com/group/app/-/merge_requests/12",
            role: "reviewer",
            turn: null,
            why: null,
            ballSince: "2026-11-21T08:00:00.123456+01:00",
          },
        ],
      });
    }),
);

it.effect(
  "runs the fixed bounded command in the server home and timestamps the settled empty read",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const calls: Array<ProcessRunner.ProcessRunInput> = [];
      const read = runRead((input) =>
        Effect.gen(function* () {
          calls.push(input);
          yield* TestClock.adjust("2 seconds");
          return output('{"schemaVersion":1,"rows":[]}\n');
        }),
      );

      expect(yield* read).toStrictEqual({
        _tag: "ok",
        rows: [],
        readAt: "2026-11-21T10:00:02.000Z",
      });
      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call).toMatchObject({
        command: "reviewdesk",
        args: ["queue", "--mine", "--json"],
        cwd: NodeOS.homedir(),
        maxOutputBytes: 262144,
        outputMode: "truncate",
      });
      expect(Duration.toMillis(Duration.fromInputUnsafe(call!.timeout!))).toBe(15000);
    }),
);

it.effect("keeps empty unconstrained strings and null reason details", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const row = {
      ...AUTHOR,
      iid: 1.5,
      projectId: -1,
      ref: "x",
      title: "",
      section: "",
      role: "reviewer",
      turn: { who: "them", name: "", username: "x" },
      why: { kind: "", text: "x", at: null, count: null, people: [] },
    };

    expect(yield* readOutput(output(queue(row)))).toStrictEqual({
      _tag: "ok",
      readAt: NOW,
      rows: [
        {
          ref: "x",
          title: "",
          url: "https://gitlab.example.com/group/app/-/merge_requests/51",
          role: "reviewer",
          turn: { who: "them", name: "" },
          why: { text: "x", at: null },
          ballSince: "2026-11-21T09:00:00Z",
        },
      ],
    });
  }),
);

it.effect.each([
  ["old bare array", JSON.stringify([AUTHOR])],
  ["empty output", ""],
  ["incomplete JSON", '{"schemaVersion":1,"rows":['],
  ["multiple documents", queue() + queue()],
  ["missing version", '{"rows":[]}'],
  ["old schema version", '{"schemaVersion":0,"rows":[]}'],
  ["new schema version", '{"schemaVersion":2,"rows":[]}'],
  ["string schema version", '{"schemaVersion":"1","rows":[]}'],
  ["missing rows", '{"schemaVersion":1}'],
  ["non-array rows", '{"schemaVersion":1,"rows":{}}'],
  ["null row", queue(null)],
  ["missing project ID", queue({ ...AUTHOR, projectId: undefined })],
  ["string project ID", queue({ ...AUTHOR, projectId: "42" })],
  ["string merge request ID", queue({ ...AUTHOR, iid: "51" })],
  ["empty ref", queue({ ...AUTHOR, ref: "" })],
  ["missing title", queue({ ...AUTHOR, title: undefined })],
  ["unknown role", queue({ ...AUTHOR, role: "owner" })],
  ["missing section", queue({ ...AUTHOR, section: undefined })],
  ["unsafe URL in one of two rows", queue(AUTHOR, { ...REVIEWER, url: "javascript:alert(1)" })],
  ["relative URL", queue({ ...AUTHOR, url: "/merge_requests/51" })],
  ["invalid HTTPS URL", queue({ ...AUTHOR, url: "https://" })],
  ["missing turn", queue({ ...AUTHOR, turn: undefined })],
  ["unknown turn owner", queue({ ...AUTHOR, turn: { ...AUTHOR.turn, who: "anyone" } })],
  ["non-string turn name", queue({ ...AUTHOR, turn: { ...AUTHOR.turn, name: 1 } })],
  ["empty turn username", queue({ ...AUTHOR, turn: { ...AUTHOR.turn, username: "" } })],
  ["missing reason", queue({ ...AUTHOR, why: undefined })],
  ["non-string reason kind", queue({ ...AUTHOR, why: { ...AUTHOR.why, kind: 1 } })],
  ["empty reason text", queue({ ...AUTHOR, why: { ...AUTHOR.why, text: "" } })],
  ["invalid reason date", queue({ ...AUTHOR, why: { ...AUTHOR.why, at: "2026-02-30T09:00:00Z" } })],
  ["missing reason count", queue({ ...AUTHOR, why: { ...AUTHOR.why, count: undefined } })],
  ["negative reason count", queue({ ...AUTHOR, why: { ...AUTHOR.why, count: -1 } })],
  ["fractional reason count", queue({ ...AUTHOR, why: { ...AUTHOR.why, count: 1.5 } })],
  [
    "six people",
    queue({
      ...AUTHOR,
      why: { ...AUTHOR.why, people: [...AUTHOR.why.people, AUTHOR.why.people[0]] },
    }),
  ],
  [
    "person without a username",
    queue({ ...AUTHOR, why: { ...AUTHOR.why, people: [{ name: "Tove" }] } }),
  ],
  [
    "person without a name",
    queue({ ...AUTHOR, why: { ...AUTHOR.why, people: [{ username: "tove" }] } }),
  ],
  ["date-only ballSince", queue({ ...AUTHOR, ballSince: "2026-11-21" })],
] as const)("returns unsupported for %s", ([, stdout]) =>
  Effect.gen(function* () {
    expect(yield* readOutput(output(stdout))).toStrictEqual({
      _tag: "absent",
      reason: "unsupported",
    });
  }),
);

it.effect.each([
  ["truncated", { stdoutTruncated: true }],
  ["invalid UTF-8", { stdoutInvalidUtf8: true }],
] as const)("rejects %s stdout even if the buffered text parses", ([, overrides]) =>
  Effect.gen(function* () {
    expect(yield* readOutput(output(queue(), 0, overrides))).toStrictEqual({
      _tag: "absent",
      reason: "unsupported",
    });
  }),
);

it.effect("treats exit 3 as not paired", () =>
  Effect.gen(function* () {
    expect(yield* readOutput(output(queue(AUTHOR), 3))).toStrictEqual({
      _tag: "absent",
      reason: "not-paired",
    });
  }),
);

it.effect("treats a spawn error as missing", () =>
  Effect.gen(function* () {
    expect(yield* runRead(spawnFailure)).toStrictEqual({ _tag: "absent", reason: "missing" });
  }),
);

it.effect.each([
  ["exit 1", output("", 1)],
  ["exit 2", output("", 2)],
  ["exit 4", output("", 4)],
  ["exit 5", output("", 5)],
  ["exit 255", output("", 255)],
  ["timeout before exit", output("", null, { timedOut: true })],
  ["timeout with exit 0", output(queue(), 0, { timedOut: true })],
  ["timeout with exit 3", output("", 3, { timedOut: true })],
  ["no exit code without a timeout", output(queue(), null)],
] as const)("returns failed for %s", ([, reply]) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    expect(yield* readOutput(reply)).toStrictEqual({ _tag: "failed", readAt: NOW });
  }),
);

it.effect("treats a typed timeout as failed", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const read = runRead(({ command, args }) =>
      Effect.fail(
        new ProcessRunner.ProcessTimeoutError({
          command,
          argumentCount: args.length,
          timeoutMs: 15000,
        }),
      ),
    );
    expect(yield* read).toStrictEqual({ _tag: "failed", readAt: NOW });
  }),
);
