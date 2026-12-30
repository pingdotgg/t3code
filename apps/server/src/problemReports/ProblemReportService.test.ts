import { assert, it } from "@effect/vitest";
import { SignedHttpError } from "@t3tools/extension-api";
import type { SignedHttpRequest } from "@t3tools/extension-api/server";
import type { ProblemReportSubmitInput } from "@t3tools/contracts/problemReports";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import { reportIdOf } from "./problemReportLogs.ts";
import * as ProblemReportService from "./ProblemReportService.ts";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
const REPORT_ID = "01970000-0000-7000-8000-000000000001";
const reply = {
  success: true,
  data: { itemKey: "HUB-1", itemUrl: "https://ts/work/HUB/1", created: true, duplicate: false },
};

const traceLine = (ms: number, fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "effect-span",
    name: "Thread.send",
    startTimeUnixNano: `${BigInt(ms) * 1_000_000n}`,
    durationMs: 500,
    exit: { _tag: "Failure", cause: "Boom: failed at /Users/alex/repo/file.ts" },
    ...fields,
  });

const setup = (
  answer: () => Effect.Effect<unknown, SignedHttpError>,
  options: { readonly enabled?: boolean } = {},
) => {
  const sent: SignedHttpRequest[] = [];
  const client = SignedHttpClient.SignedHttpClient.of({
    baseUrl: Effect.succeedSome("https://trusphere.example.test"),
    execute: () => Effect.die("unused"),
    json: (request, schema) =>
      Effect.gen(function* () {
        sent.push(request);
        const body = yield* answer();
        return yield* Schema.decodeUnknownEffect(schema)(body).pipe(Effect.orDie);
      }),
  });
  const service = ProblemReportService.makeWith({
    client,
    enabled: Effect.succeed(options.enabled ?? true),
    now: Effect.succeed(NOW),
    readLog: (file) =>
      Effect.succeed(
        file === "server.trace.ndjson"
          ? `${traceLine(NOW - 60_000)}\n${traceLine(NOW - 60 * 60_000)}`
          : "",
      ),
    tandemTimeline: Effect.succeed('{"event":"tandem.stop","how":"escape"}'),
    facts: {
      version: "0.4.10",
      platform: "darwin",
      release: "25.6.0",
      arch: "arm64",
      sensitive: ["alex"],
    },
  });
  return Effect.succeed({ service, sent });
};

const crashInput: ProblemReportSubmitInput = {
  reportId: REPORT_ID,
  note: "It crashed when I opened /Users/alex/secret-project with key sk-abcdefghijklmnopqr",
  detected: {
    id: REPORT_ID,
    kind: "crash",
    occurredAt: DateTime.formatIso(DateTime.makeUnsafe(NOW - 30_000)),
    crash: { process: "renderer", reason: "oom", exitCode: null, frames: [] },
  },
};

it.effect("sends a scrubbed crash report with a signature and recent logs only", () =>
  Effect.gen(function* () {
    const { service, sent } = yield* setup(() => Effect.succeed(reply));
    const result = yield* service.submit(crashInput);
    assert.deepStrictEqual(result, reply.data);
    assert.strictEqual(sent.length, 1);
    const request = sent[0]!;
    assert.strictEqual(request.method, "POST");
    assert.strictEqual(request.path, "/api/v1/trucode/problem-reports");
    const body = request.json as Record<string, any>;
    assert.strictEqual(body.reportId, REPORT_ID);
    assert.strictEqual(body.kind, "crash");
    assert.match(body.signature, /^[0-9a-f]{32}$/);
    assert.strictEqual(body.title, "Window crashed (oom)");
    assert.deepStrictEqual(body.app, { version: "0.4.10", commit: null, channel: "stable" });
    assert.deepStrictEqual(body.os, { platform: "darwin", release: "25.6.0", arch: "arm64" });
    assert.notInclude(body.note, "/Users/alex");
    assert.notInclude(body.note, "sk-abcdefghijklmnopqr");
    const serverLog = body.logs.find((log: { name: string }) => log.name === "server.trace.ndjson");
    const [summary, ...lines] = serverLog.text.split("\n");
    assert.deepStrictEqual(JSON.parse(summary), {
      file: "server.trace.ndjson",
      quickSuccessfulOmitted: 0,
      olderCut: false,
    });
    assert.strictEqual(lines.length, 1);
    assert.notInclude(JSON.stringify(body), "alex");
  }),
);

it.effect("a manual report has no signature and is titled from its note", () =>
  Effect.gen(function* () {
    const { service, sent } = yield* setup(() => Effect.succeed(reply));
    yield* service.submit({
      reportId: REPORT_ID,
      note: "Sidebar is blank\nmore detail",
      detected: null,
    });
    const body = sent[0]!.json as Record<string, any>;
    assert.strictEqual(body.kind, "manual");
    assert.strictEqual(body.signature, null);
    assert.strictEqual(body.crash, null);
    assert.strictEqual(body.title, "Problem report: Sidebar is blank");
  }),
);

it.effect("refuses while the setting is off without calling TruSphere", () =>
  Effect.gen(function* () {
    const { service, sent } = yield* setup(() => Effect.succeed(reply), { enabled: false });
    const error = yield* service.submit(crashInput).pipe(Effect.flip);
    assert.strictEqual(error.reason, "off");
    assert.strictEqual(sent.length, 0);
  }),
);

it.effect("maps TruSphere's answers to reasons", () =>
  Effect.gen(function* () {
    const cases = [
      [new SignedHttpError({ reason: "not-configured", message: "x" }), "not-connected"],
      [
        new SignedHttpError({ reason: "sign-in-required", message: "x", status: 401 }),
        "not-connected",
      ],
      [
        new SignedHttpError({
          reason: "refused",
          message: "x",
          status: 503,
          code: "PROBLEM_REPORTS_DISABLED",
        }),
        "disabled",
      ],
      [
        new SignedHttpError({
          reason: "refused",
          message: "x",
          status: 503,
          code: "PROBLEM_REPORTS_NOT_CONFIGURED",
        }),
        "not-configured",
      ],
      [
        new SignedHttpError({ reason: "refused", message: "x", status: 400, code: "VALIDATION" }),
        "refused",
      ],
      [new SignedHttpError({ reason: "unreachable", message: "x" }), "unreachable"],
    ] as const;
    for (const [failure, reason] of cases) {
      const { service } = yield* setup(() => Effect.fail(failure));
      const error = yield* service.submit(crashInput).pipe(Effect.flip);
      assert.strictEqual(error.reason, reason);
    }
  }),
);

it.effect("adds Tandem's timeline to a report about Tandem, and to no other", () =>
  Effect.gen(function* () {
    const { service, sent } = yield* setup(() => Effect.succeed(reply));
    const manual = { reportId: REPORT_ID, note: "It never answered", detected: null };
    yield* service.submit({ ...manual, area: "tandem" });
    yield* service.submit(manual);
    const [tandem, other] = sent.map(
      ({ json }) =>
        json as { title: string; logs: ReadonlyArray<{ readonly name: string; text: string }> },
    );
    assert.equal(tandem!.title, "Tandem problem: It never answered");
    assert.deepEqual(tandem!.logs.at(-1), {
      name: "tandem-timeline.ndjson",
      text: '{"event":"tandem.stop","how":"escape"}',
    });
    assert.equal(other!.title, "Problem report: It never answered");
    assert.isFalse(other!.logs.some(({ name }) => name === "tandem-timeline.ndjson"));
  }),
);

it("a spoken report keeps its id when it is sent again, and only then", () => {
  const spoken = ["thread-1", "tandem", "It keeps missing my first word"];
  const id = reportIdOf(spoken);
  assert.isTrue(Schema.is(Schema.String.check(Schema.isUUID()))(id));
  assert.strictEqual(reportIdOf(spoken), id);
  assert.notStrictEqual(reportIdOf(["thread-2", ...spoken.slice(1)]), id);
  assert.notStrictEqual(reportIdOf([...spoken.slice(0, 2), "It clicked the wrong button"]), id);
});
