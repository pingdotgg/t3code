import { ROUTINE_ATTRIBUTE } from "@t3tools/shared/routineSpan";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";

import * as Story from "../testkit/story/Story.ts";

const { Rpc } = Story;
const { Activity } = Rpc;

describe("Spec: Background Activity Reporting, Cadence, and Reconnect Races", () => {
  it.effect(
    "ref-counts retained VCS scopes with delimiter safety and throwing-listener resilience",
    () =>
      Story.make({ name: "background-activity-scopes" })(
        Activity.mount({ clientKind: "mobile", clientId: "counting" }),
        Activity.observeVcs("a", { as: "passive", cwd: "/ws", includeRemote: false }),
        Activity.expectRetainedScopes("a", []),
        Activity.addThrowingListener(),
        Activity.observeVcs("a", { as: "r1", cwd: "b:vcs-status:c" }),
        Activity.observeVcs("a:vcs-status:b", { as: "r2", cwd: "c" }),
        Activity.expectRetainedScopes("a", [{ type: "vcs-status", cwd: "b:vcs-status:c" }]),
        Activity.expectRetainedScopes("a:vcs-status:b", [{ type: "vcs-status", cwd: "c" }]),
        Activity.releaseVcs("passive"),
        Activity.expectRetainedScopes("a", [{ type: "vcs-status", cwd: "b:vcs-status:c" }]),
        Activity.releaseVcs("r1", "r2"),
        Activity.expectRetainedScopes("a", []),
        Activity.expectRetainedScopes("a:vcs-status:b", []),
      ),
  );

  it.effect(
    "resolves clientId lazily, reports per-environment VCS edits, and renews on a 75s cadence",
    () => {
      const hostA = Rpc.box("activity-env-a");
      const hostB = Rpc.box("activity-env-b");

      return Story.make({ name: "background-activity-cadence", hosts: [hostA, hostB] })(
        Activity.mount({ clientKind: "mobile", clientId: "counting" }),
        Story.advance("1 second"),
        Activity.expectClientIdCalls(0),

        Story.Client.registerBearer(hostB, { bearerToken: "tok-b" }),
        Story.Client.setEnabled(hostB, false),
        Story.advance("1 second"),
        Activity.expectClientIdCalls(0),
        Activity.expectReports(hostB, "disabled host receives no reports", (reports) => {
          expect(reports).toHaveLength(0);
        }),

        Story.Client.registerBearer(hostA, { bearerToken: "tok-a" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.advance("1 second"),
        Activity.expectClientIdCalls(1),
        Activity.expectReports(hostA, "initial active report on hostA", (reports) => {
          expect(reports).toHaveLength(1);
          expect(reports[0]).toMatchObject({
            environmentId: hostA.environmentId,
            clientId: "mobile-device-1",
            visible: true,
            ttlMs: 120_000,
          });
        }),

        Story.Client.setEnabled(hostB, true),
        Story.Client.awaitConnected(hostB, { minGeneration: 1 }),
        Story.advance("1 second"),
        Activity.expectClientIdCalls(1),
        Activity.expectReports(hostB, "initial active report on hostB", (reports) => {
          expect(reports).toHaveLength(1);
        }),

        Activity.markReports(hostA),
        Activity.markReports(hostB),
        Activity.observeVcs(hostA, { as: "repo-a", cwd: "/repo-a" }),
        Story.advance("1 second"),
        Activity.expectReports(hostA, "scope edit reported to hostA", (reports, { mark }) => {
          expect(reports).toHaveLength(mark + 1);
          expect(reports.at(-1)?.scopes).toEqual([
            { type: "provider-status" },
            { type: "vcs-status", cwd: "/repo-a" },
          ]);
        }),
        Activity.expectReports(hostB, "unchanged hostB skipped", (reports, { mark }) => {
          expect(reports).toHaveLength(mark);
        }),
        Activity.releaseVcs("repo-a"),
        Story.advance("1 second"),

        Activity.markReports(hostB),
        Story.advance("300 seconds"),
        Activity.expectReports(
          hostB,
          "4 reports in 300s with every interval under 120s TTL",
          (_reports, { sinceMark, gapsMsSinceMark }) => {
            expect(sinceMark).toHaveLength(4);
            for (const { gapMs, prevTtlMs } of gapsMsSinceMark) {
              expect(gapMs).toBeLessThan(prevTtlMs);
            }
          },
        ),
        Activity.close(),
      );
    },
  );

  it.effect(
    "reports inactive on cadence, backgrounds immediately without a timer, stays silent in unknown, and re-reports on reconnect",
    () => {
      const hostA = Rpc.box("activity-state-a");

      return Story.make({ name: "background-activity-app-states", hosts: [hostA] })(
        Activity.mount({ clientKind: "mobile", clientId: "mobile-state" }),
        Story.Client.registerBearer(hostA, { bearerToken: "tok-state" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.advance("1 second"),

        Activity.setAppState("inactive"),
        Story.advance("75 seconds"),
        Activity.expectReports(hostA, "inactive reported on 75s cadence", (reports) => {
          expect(reports.at(-1)).toMatchObject({
            appState: "inactive",
            visible: true,
            focused: true,
            recentlyInteracted: true,
          });
        }),
        Activity.markReports(hostA),
        Activity.setAppState("active"),
        Story.advance("1 second"),
        Activity.expectReports(hostA, "inactive -> active is a no-op", (reports, { mark }) => {
          expect(reports).toHaveLength(mark);
        }),

        Activity.markReports(hostA),
        Activity.setAppState("background"),
        Activity.awaitReport(hostA, "zero-timer immediate background report", {
          check: (report) => {
            expect(report).toMatchObject({
              appState: "background",
              visible: false,
              focused: false,
            });
          },
        }),
        Activity.markReports(hostA),
        Story.advance("150 seconds"),
        Activity.expectReports(hostA, "silent while backgrounded", (reports, { mark }) => {
          expect(reports).toHaveLength(mark);
        }),
        Activity.setAppState("unknown"),
        Story.advance("90 seconds"),
        Activity.expectReports(hostA, "silent while appState is unknown", (reports, { mark }) => {
          expect(reports).toHaveLength(mark);
        }),

        Activity.setAppState("active"),
        Story.advance("1 second"),
        Activity.markReports(hostA),
        Story.Host.configure(hostA, "hold sockets closed during disconnect", (h) => {
          h.endpointBehavior(h.httpBaseUrl).failSocketOpen = true;
        }),
        Story.Host.dropSockets(hostA),
        Story.Client.awaitPhase(hostA, "backoff"),
        Activity.setAppState("background"),
        Story.advance("1 second"),
        Activity.setAppState("active"),
        Story.advance("2 seconds"),
        Activity.expectReports(hostA, "no reports while disconnected", (reports, { mark }) => {
          expect(reports).toHaveLength(mark);
        }),
        Story.Host.configure(hostA, "allow sockets open", (h) => {
          h.endpointBehavior(h.httpBaseUrl).failSocketOpen = false;
        }),
        Story.Client.retryNow(hostA),
        Story.Client.awaitConnected(hostA, { minGeneration: 2 }),
        Story.advance("1 second"),
        Activity.expectReports(
          hostA,
          "re-reported immediately after reconnect",
          (reports, { mark }) => {
            expect(reports.length).toBeGreaterThan(mark);
          },
        ),
        Activity.close(),
      );
    },
  );

  it.effect(
    "re-asserts foreground once after late background acks without ping-ponging on slow links",
    () => {
      const hostA = Rpc.box("race-env-a");
      const hostB = Rpc.box("race-env-b");

      return Story.make({ name: "background-activity-late-ack", hosts: [hostA, hostB] })(
        Story.Client.registerBearer(hostA, { bearerToken: "tok-race-a" }),
        Story.Client.registerBearer(hostB, { bearerToken: "tok-race-b" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.Client.awaitConnected(hostB, { minGeneration: 1 }),
        Activity.setDeliveryMode(hostA, "delay-bg-2s"),
        Activity.setDeliveryMode(hostB, "normal"),
        Activity.mount({ clientKind: "mobile", clientId: "mobile-race" }),
        Story.advance("1 second"),
        Activity.expectReports(hostA, "initial foreground report", (_r, { allVisible }) => {
          expect(allVisible).toEqual([true]);
        }),

        Activity.setAppState("background"),
        Story.advance("500 millis"),
        Activity.setAppState("active"),
        Story.advance("500 millis"),
        Activity.expectReports(
          hostA,
          "foreground resume delivered while bg RPC still in flight",
          (_r, { allVisible }) => {
            expect(allVisible).toEqual([true, true]);
          },
        ),

        Story.advance("1000 millis"),
        Story.advance("500 millis"),
        Activity.expectReports(
          hostA,
          "late bg ack triggers single foreground re-assertion",
          (_r, { allVisible }) => {
            expect(allVisible).toEqual([true, true, false, true]);
          },
        ),
        Activity.expectReports(
          hostB,
          "fast hostB had no extra re-assertion",
          (_r, { allVisible }) => {
            expect(allVisible).toEqual([true, false, true]);
          },
        ),

        Activity.markReports(hostA),
        Activity.observeVcs(hostB, { as: "ws-b", cwd: "/ws-b" }),
        Story.advance("1 second"),
        Activity.expectReports(hostA, "hostB scope edit skips hostA", (reports, { mark }) => {
          expect(reports).toHaveLength(mark);
        }),
        Activity.releaseVcs("ws-b"),

        Activity.setDeliveryMode(hostA, "slow-500ms"),
        Activity.markReports(hostA),
        Activity.setAppState("background"),
        Story.advance("100 millis"),
        Activity.setAppState("active"),
        Story.advance("10 seconds"),
        Activity.expectReports(
          hostA,
          "single re-assertion without ping-pong",
          (_r, { visibleSinceMark }) => {
            expect(visibleSinceMark).toEqual([false, true, true]);
          },
        ),
        Activity.close(),
      );
    },
  );

  it.effect(
    "keeps foreground resume and oscillation unblocked when a reconnect-while-backgrounded RPC stalls",
    () => {
      const hostA = Rpc.box("stall-env-a");

      return Story.make({ name: "background-activity-stalled-reconnect", hosts: [hostA] })(
        Story.Client.registerBearer(hostA, { bearerToken: "tok-stall" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Activity.mount({ clientKind: "mobile", clientId: "mobile-stall" }),
        Story.advance("1 second"),

        Activity.setAppState("background"),
        Story.advance("500 millis"),
        Activity.markReports(hostA),
        Activity.setDeliveryMode(hostA, "hang-once"),
        Story.Client.reconnect(hostA, { minGeneration: 2 }),
        Activity.awaitReport(hostA, "stalled reconnect RPC consumes hang-once", {
          check: (report, info) => {
            expect(report.visible).toBe(false);
            expect(info.modeAfter).toBe("normal");
          },
        }),

        Activity.markReports(hostA),
        Activity.setAppState("active"),
        Story.advance("500 millis"),
        Activity.expectReports(hostA, "foreground resume unblocked", (_r, { visibleSinceMark }) => {
          expect(visibleSinceMark).toEqual([true]);
        }),
        Activity.setAppState("background"),
        Story.advance("100 millis"),
        Activity.expectReports(hostA, "re-background unblocked", (_r, { visibleSinceMark }) => {
          expect(visibleSinceMark).toEqual([true, false]);
        }),
        Activity.setAppState("active"),
        Story.advance("500 millis"),
        Activity.expectReports(hostA, "second resume delivered", (_r, { visibleSinceMark }) => {
          expect(visibleSinceMark).toEqual([true, false, true]);
        }),
        Story.advance("15 seconds"),
        Story.advance("500 millis"),
        Activity.expectReports(
          hostA,
          "15s stalled reconnect timeout triggers single re-assertion",
          (_r, { visibleSinceMark }) => {
            expect(visibleSinceMark).toEqual([true, false, true, true]);
          },
        ),
        Activity.close(),
      );
    },
  );

  it.effect(
    "retries failed or hung renewals once after 2s, cancels retries on background, and stops cleanly on close",
    () => {
      const hostA = Rpc.box("retry-env-a");

      return Story.make({ name: "background-activity-renewal-retries", hosts: [hostA] })(
        Story.Client.registerBearer(hostA, { bearerToken: "tok-retry" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Activity.mount({ clientKind: "mobile", clientId: "mobile-retry" }),
        Story.advance("1 second"),

        Activity.observeVcs(hostA, { as: "ws-retry", cwd: "/ws-retry" }),
        Story.advance("1 second"),
        Activity.markReports(hostA),

        Activity.setDeliveryMode(hostA, "fail-once"),
        Story.advance("80 seconds"),
        Activity.expectReports(
          hostA,
          "failed renewal retries after 2s within 120s TTL",
          (_r, { entriesSinceMark, lastAtMs }) => {
            expect(entriesSinceMark).toHaveLength(2);
            expect(entriesSinceMark[1]!.atMs - entriesSinceMark[0]!.atMs).toBe(2_000);
            expect(entriesSinceMark[1]!.atMs - lastAtMs!).toBeLessThan(120_000);
          },
        ),

        Activity.markReports(hostA),
        Activity.setDeliveryMode(hostA, "fail-always"),
        Story.advance("74 seconds"),
        Activity.expectReports(
          hostA,
          "renewal retry capped at 1 attempt",
          (_r, { entriesSinceMark }) => {
            expect(entriesSinceMark).toHaveLength(2);
          },
        ),

        Activity.markReports(hostA),
        Activity.setDeliveryMode(hostA, "fail-once"),
        Activity.awaitReport(hostA, "next renewal fails", { maxAdvanceSeconds: 80 }),
        Activity.setAppState("background"),
        Story.advance("5 seconds"),
        Activity.expectReports(
          hostA,
          "pending retry cancelled when backgrounded",
          (_r, { visibleSinceMark }) => {
            expect(visibleSinceMark).toEqual([true, false]);
          },
        ),

        Activity.setDeliveryMode(hostA, "normal"),
        Activity.setAppState("active"),
        Story.advance("1 second"),
        Activity.markReports(hostA),
        Activity.setDeliveryMode(hostA, "hang-once"),
        Story.advance("95 seconds"),
        Activity.expectReports(
          hostA,
          "15s hung renewal retries after +2s (17s gap) within 120s TTL",
          (_r, { entriesSinceMark, lastAtMs }) => {
            expect(entriesSinceMark).toHaveLength(2);
            expect(entriesSinceMark[1]!.atMs - entriesSinceMark[0]!.atMs).toBe(17_000);
            expect(entriesSinceMark[1]!.atMs - lastAtMs!).toBeLessThan(120_000);
          },
        ),

        Activity.releaseVcs("ws-retry"),
        Activity.markReports(),
        Activity.close(),
        Story.advance("300 seconds"),
        Activity.expectReports(
          undefined,
          "zero further reports emitted after clean shutdown",
          (reports, { mark }) => {
            expect(reports).toHaveLength(mark);
          },
        ),
      );
    },
  );

  it.effect(
    "marks routine background activity spans and skips reporting while disconnected",
    () => {
      const hostA = Rpc.box("activity-disconnected-env");
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });

      return Story.make({
        name: "background-activity-routine-spans-and-disconnected",
        hosts: [hostA],
      })(
        Story.Host.configure(hostA, "hold sockets closed initially", (h) => {
          h.endpointBehavior(h.httpBaseUrl).failSocketOpen = true;
        }),
        Story.Client.registerBearer(hostA, { bearerToken: "tok-disc" }),
        Story.Client.awaitPhase(hostA, "backoff"),
        Activity.mount({ clientKind: "mobile", clientId: "mobile-disc" }),

        Story.advance("1 second"),
        Story.advance("80 seconds"),
        Activity.expectReports(hostA, "no reports while starting disconnected", (reports) => {
          expect(reports).toHaveLength(0);
        }),

        Story.Host.configure(hostA, "allow sockets open", (h) => {
          h.endpointBehavior(h.httpBaseUrl).failSocketOpen = false;
        }),
        Story.Client.retryNow(hostA),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.advance("1 second"),
        Activity.expectReports(hostA, "reports immediately once connected", (reports) => {
          expect(reports).toHaveLength(1);
        }),
        Story.do("verify routine span attributes", () => {
          expect(
            spans
              .find((span) => span.name === "client.backgroundActivity.report")
              ?.attributes.get(ROUTINE_ATTRIBUTE),
          ).toBe(true);
          expect(
            spans
              .find((span) => span.name === "BackgroundActivity.forkEnvironmentReport")
              ?.attributes.get(ROUTINE_ATTRIBUTE),
          ).toBe(true);
        }),
        Activity.close(),
      ).pipe(Effect.withTracer(tracer));
    },
  );
});
