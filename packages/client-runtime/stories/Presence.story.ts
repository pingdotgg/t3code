import type { RelayPresenceState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { RelayEnvironmentDiscoveryState } from "../src/relay/discovery.ts";
import * as Story from "../testkit/story/Story.ts";

describe("Spec: Presence", () => {
  const box = Story.Host.define("env-presence", {
    label: "Box",
    httpBaseUrl: "https://presence.example.test",
    dpopEnabled: true,
  });
  const added = Story.Host.define("env-presence-new", {
    label: "New box",
    httpBaseUrl: "https://presence-new.example.test",
    dpopEnabled: true,
  });
  const story = (name: string) =>
    Story.make({ name, initialCloudAccount: { accountId: "account-1" }, hosts: [box, added] });

  let presence: RelayPresenceState = {
    type: "state",
    environments: 1,
    hostRequests: 0,
    online: [box.environmentId],
    offline: [],
  };
  const says = (label: string, change: Partial<RelayPresenceState>) =>
    Story.do(`T3 Connect says ${label}`, (state) => {
      presence = { ...presence, ...change };
      state.relay.presence.set(presence);
    });
  const awaitDiscovery = (
    label: string,
    until: (state: RelayEnvironmentDiscoveryState) => boolean,
  ) =>
    Story.do(`await: ${label}`, (state) =>
      SubscriptionRef.changes(state.discovery().state).pipe(
        Stream.filter(until),
        Stream.runHead,
        Effect.asVoid,
      ),
    );
  const boxIs = (availability: string) =>
    awaitDiscovery(
      `the box is ${availability}`,
      (state) =>
        !state.refreshing &&
        state.environments.get(box.environmentId)?.availability === availability,
    );
  /** What the app asked T3 Connect since the previous call. */
  const expectAsked = (label: string, expected: { lists: number; statuses: number }) =>
    Story.do(`expect: ${label}`, ({ relay }) => {
      expect({
        lists: relay.listCalls.splice(0).length,
        statuses: relay.statusCalls.splice(0).length,
      }).toEqual(expected);
    });
  const focusFor = (minutes: number) =>
    Array.from({ length: minutes }, () => [
      Story.Network.wakeup("application-focused"),
      // Before the clock moves on, or requests time out while they are answered.
      Story.settle(50),
      Story.advance("1 minute"),
    ]).flat();

  it.effect("hears when machines come and go instead of asking", () =>
    story("presence-events")(
      Story.Relay.linkHost(box),
      says("the box is online", { online: [box.environmentId], offline: [] }),
      // The app started before the relay had presence, and tries again.
      Story.advance("1 minute"),
      Story.Relay.refreshDiscovery(),
      boxIs("online"),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      expectAsked("once at startup, before the link, and once after it", { lists: 2, statuses: 1 }),
      ...focusFor(14),
      expectAsked("focus asks nothing while presence agrees", { lists: 0, statuses: 0 }),
      ...focusFor(20),
      expectAsked("but looks again once in a while", { lists: 1, statuses: 1 }),

      // The box goes away. Its retries are minutes apart by the time it returns.
      Story.Host.setSilent(box, true),
      Story.Host.dropSockets(box),
      Story.Relay.setStatus(box, { status: "offline", checkedAt: "2026-06-06T01:00:00.000Z" }),
      says("the box left", { online: [], offline: [box.environmentId] }),
      boxIs("offline"),
      expectAsked("one question about the box that left", { lists: 0, statuses: 1 }),
      Story.advance("1 hour"),
      Story.Client.awaitPhase(box, "backoff"),
      Story.Host.setSilent(box, false),
      says("the box is back", { online: [box.environmentId], offline: [] }),
      // It connects to presence a moment before its tunnel is up.
      Story.settle(20),
      Story.Relay.setStatus(box, { status: "online", checkedAt: "2026-06-06T02:00:00.000Z" }),
      Story.advance("10 seconds"),
      boxIs("online"),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),

      ...focusFor(1),
      Story.Relay.linkHost(added),
      Story.do("the relay can't list for a moment", ({ relay }) => {
        relay.listFails = true;
      }),
      says("the list changed", { environments: 2 }),
      Story.settle(50),
      Story.do("the relay recovers", ({ relay }) => {
        relay.listFails = false;
      }),
      Story.advance("1 minute"),
      ...focusFor(1),
      awaitDiscovery("the new box is listed", (state) => state.environments.size === 2),
    ),
  );

  it.effect("goes back to asking when presence stops, and listens again later", () =>
    story("presence-lost")(
      Story.Relay.linkHost(box),
      says("the box is online", { online: [box.environmentId], offline: [] }),
      // The app started before the relay had presence, and tries again.
      Story.advance("1 minute"),
      Story.Relay.refreshDiscovery(),
      boxIs("online"),
      expectAsked("once at startup, before the link, and once after it", { lists: 2, statuses: 1 }),
      Story.do("the connection dies without a word", ({ relay }) => {
        relay.presence.silent = true;
      }),
      Story.advance("3 minutes"),
      ...focusFor(1),
      expectAsked("focus asks again", { lists: 1, statuses: 1 }),
      Story.do("the relay answers again", ({ relay }) => {
        relay.presence.silent = false;
      }),
      Story.advance("10 minutes"),
      ...focusFor(3),
      expectAsked("and presence takes over again", { lists: 0, statuses: 0 }),

      Story.do("expect: one socket at a time, opened with the account token", ({ relay }) => {
        const { sockets } = relay.presence;
        expect(sockets.filter(({ socket }) => socket.readyState === 1)).toHaveLength(1);
        expect(sockets.at(-1)!.options).toEqual(["t3-presence", "clerk-token-1"]);
      }),
      Story.Relay.signOut(),
      Story.Network.wakeup("credentials-changed"),
      Story.settle(20),
      Story.do("expect: signing out hangs up", ({ relay }) => {
        expect(relay.presence.sockets.some(({ socket }) => socket.readyState === 1)).toBe(false);
      }),
    ),
  );
});
