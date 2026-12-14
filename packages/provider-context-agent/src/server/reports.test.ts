import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readContextAgentReportDeliveryStatus, readContextAgentReportEvidence } from "./reports.ts";

const APP_URL = "http://127.0.0.1:4123/";

const sampleBundle = {
  version: 3,
  collectedAt: "2026-12-14T02:00:00.000Z",
  limits: { runs: 10, eventsPerRun: 50, textChars: 2000, failureChars: 2000 },
  environment: {
    release: "0.4.1",
    platform: "darwin",
    runtime: "node 22.12.0",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    kanbanConcurrency: 2,
  },
  session: {
    ref: "ab12cd34",
    title: { text: "Broken goal board", cut: false },
    runCount: 3,
  },
  integrations: {
    status: "available",
    items: [{ kind: "mcp", name: "t3-code", scope: "user", status: "failed", code: "timeout" }],
    truncated: false,
  },
  loops: {
    status: "available",
    items: [{ loop: "imports.watch", health: "Healthy" }],
    truncated: false,
  },
  boards: {
    status: "available",
    items: [
      {
        ref: "goal-1",
        status: "running",
        health: "Retrying(2)",
        cards: [{ card: "card-1", failureStreak: 2, replans: 1, reason: "Verification failed" }],
      },
    ],
    truncated: false,
  },
  defects: {
    status: "available",
    items: [
      { tag: "DefectA", location: "board.ts:42", count: 2, lastAt: "2026-12-14T01:59:00.000Z" },
    ],
    truncated: false,
  },
  timeline: {
    status: "available",
    items: [
      {
        seq: 3,
        ref: "run-3",
        status: "failed",
        startedAt: "2026-12-14T01:58:00.000Z",
        finishedAt: "2026-12-14T01:59:00.000Z",
        error: { code: "tool_failed", detail: { text: "Command timed out", cut: false } },
        events: [],
        eventsCut: false,
        failedSpans: [
          {
            path: ["AgentChat.run", "Tool.exec"],
            failure: "TimeoutError",
            endedAt: "2026-12-14T01:59:00.000Z",
            durationMs: 30000,
          },
        ],
        spanTotals: [
          {
            path: ["AgentChat.run"],
            count: 1,
            failed: 1,
            totalMs: 31000,
            maxMs: 31000,
            firstStartedAt: "2026-12-14T01:58:00.000Z",
          },
        ],
        spanTotalsCut: false,
      },
    ],
    truncated: false,
  },
  unlinked: { status: "empty", items: [], truncated: false },
};

describe("context-agent reports bridge", () => {
  it.effect("reads delivery status and returns none when unreachable", () =>
    Effect.gen(function* () {
      const okClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ configured: true, webhookIdSuffix: "9876", defectReports: false }),
          ),
        ),
      );
      const status = yield* readContextAgentReportDeliveryStatus(okClient, APP_URL);
      assert.deepEqual(
        status,
        Option.some({ configured: true, webhookIdSuffix: "9876", defectReports: false }),
      );

      const failingClient = HttpClient.make(() => Effect.die(new Error("connection refused")));
      const missing = yield* readContextAgentReportDeliveryStatus(failingClient, APP_URL);
      assert.isTrue(Option.isNone(missing));
    }),
  );

  it.effect("locates the owning project and returns the evidence bundle and delivery status", () =>
    Effect.gen(function* () {
      const visited: string[] = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const url = new URL(request.url);
          visited.push(`${url.pathname}${url.search}`);
          if (url.pathname === "/api/projects") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json([{ id: "proj-1" }, { id: "proj-2" }]),
            );
          }
          if (url.pathname === "/api/reports/delivery") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ configured: true, webhookIdSuffix: "4321", defectReports: true }),
            );
          }
          if (
            url.pathname === "/api/reports/evidence" &&
            url.searchParams.get("project") === "proj-2" &&
            url.searchParams.get("session") === "sess-9"
          ) {
            return HttpClientResponse.fromWeb(request, Response.json(sampleBundle));
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "session_not_found" }, { status: 404 }),
          );
        }),
      );

      const evidence = yield* readContextAgentReportEvidence(client, APP_URL, "sess-9");
      assert.isTrue(Option.isSome(evidence));
      if (Option.isSome(evidence)) {
        assert.equal(evidence.value.appUrl, "http://127.0.0.1:4123");
        assert.equal(evidence.value.projectId, "proj-2");
        assert.equal(evidence.value.sessionId, "sess-9");
        assert.equal(evidence.value.bundle.environment.release, "0.4.1");
        assert.equal(evidence.value.bundle.defects.items.length, 1);
        assert.deepEqual(evidence.value.delivery, {
          configured: true,
          webhookIdSuffix: "4321",
          defectReports: true,
        });
        assert.deepEqual(JSON.parse(evidence.value.rawJson), sampleBundle);
      }
      assert.include(visited, "/api/reports/evidence?project=proj-1&session=sess-9");
      assert.include(visited, "/api/reports/evidence?project=proj-2&session=sess-9");
    }),
  );

  it.effect("returns none when no project owns the session", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const url = new URL(request.url);
          if (url.pathname === "/api/projects") {
            return HttpClientResponse.fromWeb(request, Response.json([{ id: "proj-1" }]));
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "session_not_found" }, { status: 404 }),
          );
        }),
      );

      const evidence = yield* readContextAgentReportEvidence(client, APP_URL, "missing");
      assert.isTrue(Option.isNone(evidence));
    }),
  );
});
