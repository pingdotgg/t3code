import { assert, describe, it } from "@effect/vitest";
import {
  ContextAgentImprovements,
  ContextAgentImprovementScanCommand,
  ContextAgentImprovementScanState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readImprovements, runImprovementScan } from "./engineImprovements.ts";

const APP_URL = "http://127.0.0.1:5173/";

/** The app answering every request with `status` and `body`, keeping what it was sent. */
const app = (status: number, body: object) => {
  const sent: Array<{ readonly method: string; readonly path: string; readonly body: string }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      sent.push({
        method: request.method,
        path: new URL(request.url).pathname,
        body: Predicate.isTagged(request.body, "Uint8Array")
          ? new TextDecoder().decode(request.body.body)
          : "",
      });
      return HttpClientResponse.fromWeb(request, Response.json(body, { status }));
    }),
  );
  return { client, sent };
};

const evidence = {
  evidence: ["node-1"],
  excerpts: ["Do not run the whole suite."],
  latestAt: "2026-12-01T10:00:00.000Z",
};

describe("context-agent app improvements", () => {
  it.effect("reads a running scan and the last result, without the evidence", () =>
    Effect.gen(function* () {
      const { client, sent } = app(200, {
        state: {
          type: "running",
          startedAt: "2026-12-07T09:00:00.000Z",
          repositories: { done: 1, total: 2 },
          items: { done: 3, total: 5 },
        },
        scan: {
          generatedAt: "2026-12-06T09:00:00.000Z",
          reports: [
            {
              repository: "/Users/me/work/web",
              file: "/Users/me/.context-agent/improvements/web.md",
              markdown: "# web",
              items: [
                {
                  id: "correction-1",
                  repository: "/Users/me/work/web",
                  source: "correction",
                  title: "Do not run the whole suite",
                  count: 3,
                  ...evidence,
                  interpretation: {
                    type: "interpreted",
                    title: "Tests run too widely",
                    problem: "The agent ran every test.",
                    rule: "Run only the tests of the files you changed.",
                    change: "Add a script for one file's tests.",
                    acceptance: "The script runs one file's tests.",
                  },
                },
                {
                  id: "tool-1",
                  repository: "/Users/me/work/web",
                  source: "tool_failure",
                  title: "pnpm test kept failing",
                  count: 2,
                  ...evidence,
                  interpretation: { type: "failed", reason: "invalid_answer" },
                },
                {
                  id: "goal-1/card-2",
                  repository: "/Users/me/work/web",
                  source: "card_failure",
                  title: "Card failed",
                  count: 1,
                  ...evidence,
                  interpretation: { type: "failed", reason: "model_failed" },
                },
              ],
            },
          ],
        },
      });
      const improvements = yield* readImprovements(client, APP_URL);
      assert.deepEqual(sent, [{ method: "GET", path: "/api/settings/improvements", body: "" }]);
      assert.deepEqual(
        improvements,
        ContextAgentImprovements.cases.Read.make({
          state: {
            _tag: "Running",
            startedAt: "2026-12-07T09:00:00.000Z",
            repositories: { done: 1, total: 2 },
            items: { done: 3, total: 5 },
          },
          scan: {
            generatedAt: "2026-12-06T09:00:00.000Z",
            reports: [
              {
                repository: "/Users/me/work/web",
                file: "/Users/me/.context-agent/improvements/web.md",
                markdown: "# web",
                items: [
                  {
                    id: "correction-1",
                    source: "correction",
                    count: 3,
                    title: "Tests run too widely",
                    reading: {
                      _tag: "Interpreted",
                      rule: "Run only the tests of the files you changed.",
                      change: "Add a script for one file's tests.",
                      acceptance: "The script runs one file's tests.",
                    },
                  },
                  {
                    id: "tool-1",
                    source: "toolFailure",
                    count: 2,
                    title: "pnpm test kept failing",
                    reading: { _tag: "NotInterpreted" },
                  },
                  {
                    id: "goal-1/card-2",
                    source: "cardFailure",
                    count: 1,
                    title: "Card failed",
                    reading: { _tag: "NotInterpreted" },
                  },
                ],
              },
            ],
          },
        }),
      );
    }),
  );

  it.effect("names why a scan stopped short, and a cause it does not know as other", () =>
    Effect.gen(function* () {
      const states = yield* Effect.forEach(
        [
          { type: "idle" },
          { type: "failed", reason: "model_unreachable", at: "2026-12-07T09:00:00.000Z" },
          { type: "failed", reason: "disk_full", at: "2026-12-07T09:00:00.000Z" },
          { type: "stopped", at: "2026-12-07T09:01:00.000Z" },
        ],
        (state) => readImprovements(app(200, { state, scan: null }).client, APP_URL),
      );
      assert.deepEqual(states, [
        ContextAgentImprovements.cases.Read.make({
          state: ContextAgentImprovementScanState.cases.Idle.make({}),
          scan: null,
        }),
        ContextAgentImprovements.cases.Read.make({
          state: ContextAgentImprovementScanState.cases.Failed.make({
            failure: "modelUnreachable",
            at: "2026-12-07T09:00:00.000Z",
          }),
          scan: null,
        }),
        ContextAgentImprovements.cases.Read.make({
          state: ContextAgentImprovementScanState.cases.Failed.make({
            failure: "other",
            at: "2026-12-07T09:00:00.000Z",
          }),
          scan: null,
        }),
        ContextAgentImprovements.cases.Read.make({
          state: ContextAgentImprovementScanState.cases.Stopped.make({
            at: "2026-12-07T09:01:00.000Z",
          }),
          scan: null,
        }),
      ]);
    }),
  );

  it.effect("reads the app's failure to read its records as what it could not read", () =>
    Effect.gen(function* () {
      const unreadable = yield* Effect.forEach(
        [
          { error: "improvement_failed", reason: "storage" },
          { error: "improvement_failed", reason: "report" },
          { error: "improvement_failed" },
        ],
        (body) => readImprovements(app(500, body).client, APP_URL),
      );
      assert.deepEqual(unreadable, [
        ContextAgentImprovements.cases.Unreadable.make({ failure: "storage" }),
        ContextAgentImprovements.cases.Unreadable.make({ failure: "report" }),
        ContextAgentImprovements.cases.Unreadable.make({ failure: "other" }),
      ]);

      const refusal = yield* Effect.flip(
        readImprovements(app(403, { error: "cross_site" }).client, APP_URL),
      );
      assert.strictEqual(refusal.reason, "refused");
      const unreadableAnswer = yield* Effect.flip(
        readImprovements(app(200, { state: { type: "paused" }, scan: null }).client, APP_URL),
      );
      assert.strictEqual(
        unreadableAnswer.message,
        "The context-agent app's answer was unreadable.",
      );
    }),
  );

  it.effect("starts and stops the scan", () =>
    Effect.gen(function* () {
      const { client, sent } = app(200, { state: { type: "idle" } });
      yield* runImprovementScan(
        client,
        APP_URL,
        ContextAgentImprovementScanCommand.cases.Start.make({}),
      );
      yield* runImprovementScan(
        client,
        APP_URL,
        ContextAgentImprovementScanCommand.cases.Stop.make({}),
      );
      assert.deepEqual(sent, [
        { method: "POST", path: "/api/settings/improvements", body: '{"type":"start"}' },
        { method: "POST", path: "/api/settings/improvements", body: '{"type":"stop"}' },
      ]);
    }),
  );
});
