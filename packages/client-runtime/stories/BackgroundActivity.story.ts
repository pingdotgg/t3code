import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Rpc } = Story;

const { Activity } = Rpc;

describe("Spec: Background Activity Reporting, Cadence, and Reconnect Races", () => {
  it.effect(
    "drives mobile background activity over real EnvironmentRegistry and RpcSession: VCS scopes, lazy clientId, cadence, zero-timer backgrounding, and reconnect re-report",
    () => {
      const hostA = Rpc.box("activity-env-a", {
        label: "Activity A",
        httpBaseUrl: "https://activity-a.example.test",
      });
      const hostB = Rpc.box("activity-env-b", {
        label: "Activity B",
        httpBaseUrl: "https://activity-b.example.test",
      });

      return Story.make({ name: "background-activity-real-runtime", hosts: [hostA, hostB] })(
        Activity.mount({ clientKind: "mobile", clientId: "counting" }),

        // 1. Scope ref-counting, delimiter safety, and throwing listener resilience.
        Activity.observeVcs("a", { as: "passive", cwd: "/ws", includeRemote: false }),
        Activity.expectRetainedScopes("a", []),
        Activity.addThrowingListener("thrower"),
        Activity.observeVcs("a", { as: "r1", cwd: "b:vcs-status:c" }),
        Activity.observeVcs("a:vcs-status:b", { as: "r2", cwd: "c" }),
        Activity.expectRetainedScopes("a", [{ type: "vcs-status", cwd: "b:vcs-status:c" }]),
        Activity.expectRetainedScopes("a:vcs-status:b", [{ type: "vcs-status", cwd: "c" }]),
        Activity.releaseVcs("passive"),
        Activity.expectRetainedScopes("a", [{ type: "vcs-status", cwd: "b:vcs-status:c" }]),
        Activity.releaseVcs("r1", "r2"),
        Activity.expectRetainedScopes("a", []),
        Activity.expectRetainedScopes("a:vcs-status:b", []),
        Activity.removeListener("thrower"),

        // 2. Lazy clientId: 0 calls with no envs or disabled-only env; cached at 1 once connected.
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

        // 3. Per-env VCS scope edit reports only to hostA (skips unchanged hostB).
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

        // 4. Steady-state 75s cadence stays under 120s TTL (4 reports in 300s).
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

        // 5. inactive reports on 75s cadence; inactive -> active is no-op; background sends with 0 timer.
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

        Activity.expectImmediateBackgroundReport(hostA, {
          appState: "background",
          visible: false,
          focused: false,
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

        // 6. Reconnect re-reports immediately inside the 15s unchanged-skip window.
        Activity.setAppState("active"),
        Story.advance("1 second"),
        Activity.markReports(hostA),
        Activity.dropAndReconnect(hostA, {
          minGeneration: 2,
          whileDisconnected: [
            Activity.setAppState("background"),
            Story.advance("1 second"),
            Activity.setAppState("active"),
            Story.advance("2 seconds"),
            Activity.expectReports(hostA, "no reports while disconnected", (reports, { mark }) => {
              expect(reports).toHaveLength(mark);
            }),
          ],
        }),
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
    "handles slow background RPC races, late-ack re-assertion, bounded +2s renewal retry, and clean shutdown over real RpcSession",
    () => {
      const hostA = Rpc.box("race-env-a", {
        label: "Race A",
        httpBaseUrl: "https://race-a.example.test",
      });
      const hostB = Rpc.box("race-env-b", {
        label: "Race B",
        httpBaseUrl: "https://race-b.example.test",
      });

      return Story.make({
        name: "background-activity-races-and-retries",
        hosts: [hostA, hostB],
      })(
        Story.Client.registerBearer(hostA, { bearerToken: "tok-race-a" }),
        Story.Client.registerBearer(hostB, { bearerToken: "tok-race-b" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.Client.awaitConnected(hostB, { minGeneration: 1 }),

        Activity.recordDeliveries(hostA, "delay-bg-2s"),
        Activity.recordDeliveries(hostB, "normal"),
        Activity.mount({ clientKind: "mobile", clientId: "mobile-race" }),
        Story.advance("1 second"),
        Activity.expectDeliveries(hostA, "initial foreground report", (_ev, { allVisible }) => {
          expect(allVisible).toEqual([true]);
        }),

        // 1. Slow 2s background RPC on hostA while quickly resuming foreground re-asserts once for hostA only.
        Activity.setAppState("background"),
        Story.advance("500 millis"),
        Activity.setAppState("active"),
        Story.advance("500 millis"),
        Activity.expectDeliveries(
          hostA,
          "foreground resume delivered while bg RPC still in flight",
          (_ev, { allVisible }) => {
            expect(allVisible).toEqual([true, true]);
          },
        ),

        Story.advance("1000 millis"),
        Story.advance("500 millis"),
        Activity.expectDeliveries(
          hostA,
          "late bg ack triggers single foreground re-assertion",
          (_ev, { allVisible }) => {
            expect(allVisible).toEqual([true, true, false, true]);
          },
        ),
        Activity.expectDeliveries(
          hostB,
          "fast hostB had no extra re-assertion",
          (_ev, { allVisible }) => {
            expect(allVisible).toEqual([true, false, true]);
          },
        ),

        // Scope edit on hostB skips hostA (proves late bg ack didn't clobber hostA).
        Activity.markDeliveries(hostA),
        Activity.observeVcs(hostB, { as: "ws-b", cwd: "/ws-b" }),
        Story.advance("1 second"),
        Activity.expectDeliveries(hostA, "hostB scope edit skips hostA", (events, { mark }) => {
          expect(events).toHaveLength(mark);
        }),
        Activity.releaseVcs("ws-b"),

        // 2. Slow-link (500ms): rapid background -> active re-asserts once without ping-pong.
        Activity.setDeliveryMode(hostA, "slow-500ms"),
        Activity.markDeliveries(hostA),
        Activity.setAppState("background"),
        Story.advance("100 millis"),
        Activity.setAppState("active"),
        Story.advance("10 seconds"),
        Activity.expectDeliveries(
          hostA,
          "single re-assertion without ping-pong",
          (_ev, { visibleSinceMark }) => {
            expect(visibleSinceMark).toEqual([false, true, true]);
          },
        ),

        // 3. Stalled reconnect-while-backgrounded RPC does not block foreground resume or oscillation.
        Activity.setDeliveryMode(hostA, "normal"),
        Activity.setAppState("background"),
        Story.advance("500 millis"),
        Activity.dropAndReconnect(hostA, {
          minGeneration: 2,
          whileDisconnected: [Activity.setDeliveryMode(hostA, "hang-once")],
        }),
        Activity.awaitWireActivityRequest(hostA, { index: 1, expectModeAfter: "normal" }),

        Activity.markDeliveries(hostA),
        Activity.setAppState("active"),
        Story.advance("500 millis"),
        Activity.expectDeliveries(
          hostA,
          "foreground resume unblocked",
          (_ev, { visibleSinceMark }) => {
            expect(visibleSinceMark).toEqual([true]);
          },
        ),
        Activity.setAppState("background"),
        Story.advance("100 millis"),
        Activity.expectDeliveries(hostA, "re-background unblocked", (_ev, { visibleSinceMark }) => {
          expect(visibleSinceMark).toEqual([true, false]);
        }),
        // Resume foreground and let the stalled reconnect RPC time out (15s), triggering a single re-assertion.
        Activity.setAppState("active"),
        Story.advance("500 millis"),
        Activity.expectDeliveries(hostA, "second resume delivered", (_ev, { visibleSinceMark }) => {
          expect(visibleSinceMark).toEqual([true, false, true]);
        }),
        Story.advance("15 seconds"),
        Story.advance("500 millis"),
        Activity.expectDeliveries(
          hostA,
          "15s stalled reconnect timeout triggers single re-assertion",
          (_ev, { visibleSinceMark }) => {
            expect(visibleSinceMark).toEqual([true, false, true, true]);
          },
        ),

        // 4. Bounded +2s retry on failed renewal, capped at 1 retry, cancelled on background, 15s timeout fits TTL.
        Activity.setDeliveryMode(hostA, "normal"),
        Story.advance("1 second"),
        Activity.observeVcs(hostA, { as: "ws-retry", cwd: "/ws-retry" }),
        Story.advance("1 second"),
        Activity.markDeliveries(hostA),

        Activity.setDeliveryMode(hostA, "fail-once"),
        Story.advance("80 seconds"),
        Activity.expectDeliveries(
          hostA,
          "failed renewal retries after 2s within 120s TTL",
          (_ev, { sinceMark, lastGoodAtMs }) => {
            expect(sinceMark).toHaveLength(2);
            expect(sinceMark[1]!.atMs - sinceMark[0]!.atMs).toBe(2_000);
            expect(sinceMark[1]!.atMs - lastGoodAtMs!).toBeLessThan(120_000);
          },
        ),

        Activity.markDeliveries(hostA),
        Activity.setDeliveryMode(hostA, "fail-always"),
        Story.advance("74 seconds"),
        Activity.expectDeliveries(
          hostA,
          "renewal retry capped at 1 attempt",
          (_ev, { sinceMark }) => {
            expect(sinceMark).toHaveLength(2);
          },
        ),

        Activity.markDeliveries(hostA),
        Activity.setDeliveryMode(hostA, "fail-once"),
        Activity.advanceUntilNextDelivery(hostA, { maxSeconds: 80 }),
        Activity.setAppState("background"),
        Story.advance("5 seconds"),
        Activity.expectDeliveries(
          hostA,
          "pending retry cancelled when backgrounded",
          (_ev, { visibleSinceMark }) => {
            expect(visibleSinceMark).toEqual([true, false]);
          },
        ),

        Activity.setDeliveryMode(hostA, "normal"),
        Activity.setAppState("active"),
        Story.advance("1 second"),
        Activity.markDeliveries(hostA),
        Activity.setDeliveryMode(hostA, "hang-once"),
        Story.advance("95 seconds"),
        Activity.expectDeliveries(
          hostA,
          "15s hung renewal retries after +2s (17s gap) within 120s TTL",
          (_ev, { sinceMark, lastGoodAtMs }) => {
            expect(sinceMark).toHaveLength(2);
            expect(sinceMark[1]!.atMs - sinceMark[0]!.atMs).toBe(17_000);
            expect(sinceMark[1]!.atMs - lastGoodAtMs!).toBeLessThan(120_000);
          },
        ),

        // 5. Clean shutdown emits zero further reports over 300s.
        Activity.releaseVcs("ws-retry"),
        Activity.markDeliveries(),
        Activity.close(),
        Story.advance("300 seconds"),
        Activity.expectTotalDeliveriesUnchanged(),
      );
    },
  );
});
