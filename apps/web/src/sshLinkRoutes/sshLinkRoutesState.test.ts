import { EnvironmentId, type SshLinkRoute, type SshLinkRoutesState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  bumpSshLinkRouteRevisions,
  connectSshLinkRoutesState,
  pruneSshLinkFailures,
  scheduleSshLinkActions,
  settleSshLinkAction,
  type SshLinkCoordinatorState,
} from "./sshLinkRoutesState";
import { pairKey, type SshLinkAction, type SshLinkPair } from "./sshLinkRoutes.logic";

const LOCAL = EnvironmentId.make("environment-local");
const REMOTE = EnvironmentId.make("environment-remote");
const TARGET = { alias: "box", hostname: "box.example.com", username: null, port: null };

const localPair: SshLinkPair = {
  routeKey: "route-box",
  holder: LOCAL,
  peer: REMOTE,
  url: "http://127.0.0.1:20001",
};
const remotePair: SshLinkPair = {
  routeKey: "route-box",
  holder: REMOTE,
  peer: LOCAL,
  url: "http://127.0.0.1:30001",
};
const localKey = pairKey(localPair);
const remoteKey = pairKey(remotePair);

const empty: SshLinkCoordinatorState = {
  inFlight: new Map(),
  failures: new Map(),
  routeRevisions: new Map(),
};

const running = (pair: SshLinkPair, revision = 0) =>
  [pairKey(pair), { holder: pair.holder, routeKey: pair.routeKey, revision }] as const;

describe("scheduleSshLinkActions", () => {
  const linkLocal: SshLinkAction = { _tag: "Link", pair: localPair };
  const linkRemote: SshLinkAction = { _tag: "Link", pair: remotePair };

  it("starts each action and marks its pair in flight", () => {
    const { start, next } = scheduleSshLinkActions([linkLocal, linkRemote], empty);
    expect(start).toEqual([linkLocal, linkRemote]);
    expect([...next.inFlight.keys()].toSorted()).toEqual([localKey, remoteKey].toSorted());
  });

  it("does not start an action whose pair is already in flight", () => {
    const busy = { ...empty, inFlight: new Map([running(localPair)]) };
    const { start, next } = scheduleSshLinkActions([linkLocal, linkRemote], busy);
    expect(start).toEqual([linkRemote]);
    expect([...next.inFlight.keys()].toSorted()).toEqual([localKey, remoteKey].toSorted());
  });

  it("starts a pair once when it is offered twice in one call", () => {
    const replaceLocal: SshLinkAction = { _tag: "Replace", pair: localPair, access: "full-access" };
    const { start } = scheduleSshLinkActions([replaceLocal, linkLocal], empty);
    expect(start).toEqual([{ _tag: "Replace", pair: localPair, access: "full-access" }]);
  });

  it("starts one action per holder and leaves the other for a later pass", () => {
    const otherPeer = { ...localPair, peer: EnvironmentId.make("environment-other") };
    const second: SshLinkAction = { _tag: "Link", pair: otherPeer };
    const { start, next } = scheduleSshLinkActions([linkLocal, second, linkRemote], empty);
    expect(start).toEqual([linkLocal, linkRemote]);
    expect(next.inFlight.has(pairKey(otherPeer))).toBe(false);
  });

  it("starts the held-back action once the holder's running one has settled", () => {
    const otherPeer = { ...localPair, peer: EnvironmentId.make("environment-other") };
    const second: SshLinkAction = { _tag: "Link", pair: otherPeer };
    const first = scheduleSshLinkActions([linkLocal, second], empty);
    const held = scheduleSshLinkActions([second], first.next);
    expect(held.start).toEqual([]);
    const settled = settleSshLinkAction(held.next, localKey, { ok: true });
    expect(scheduleSshLinkActions([second], settled).start).toEqual([second]);
  });

  it("stamps an action with its route's current revision", () => {
    const stamped = { ...empty, routeRevisions: new Map([["route-box", 3]]) };
    const { next } = scheduleSshLinkActions([linkLocal], stamped);
    expect(next.inFlight.get(localKey)?.revision).toBe(3);
  });

  it("leaves the coordinator it was given unchanged", () => {
    scheduleSshLinkActions([linkLocal], empty);
    expect(empty.inFlight.size).toBe(0);
  });

  it("starts nothing when there is nothing to do", () => {
    const { start, next } = scheduleSshLinkActions([], empty);
    expect(start).toEqual([]);
    expect(next.inFlight.size).toBe(0);
  });
});

describe("settleSshLinkAction", () => {
  const busy = { ...empty, inFlight: new Map([running(localPair), running(remotePair)]) };

  it("clears the pair's in-flight mark and records no failure on success", () => {
    const next = settleSshLinkAction(busy, localKey, { ok: true });
    expect([...next.inFlight.keys()]).toEqual([remoteKey]);
    expect(next.failures.size).toBe(0);
  });

  it("clears the pair's in-flight mark and records its message on failure", () => {
    const next = settleSshLinkAction(busy, localKey, { ok: false, message: "refused" });
    expect([...next.inFlight.keys()]).toEqual([remoteKey]);
    expect([...next.failures]).toEqual([[localKey, "refused"]]);
  });

  it("drops a failure from an action that started before its route changed", () => {
    const changed = { ...busy, routeRevisions: new Map([["route-box", 1]]) };
    const next = settleSshLinkAction(changed, localKey, { ok: false, message: "refused" });
    expect([...next.inFlight.keys()]).toEqual([remoteKey]);
    expect(next.failures.size).toBe(0);
  });

  it("drops a failure that settles after the route went ready, starting, ready on the same ports", () => {
    const started = scheduleSshLinkActions([{ _tag: "Link", pair: localPair }], empty).next;
    const down = bumpSshLinkRouteRevisions(
      started.routeRevisions,
      [route()],
      [route({ status: "starting" })],
    );
    const up = bumpSshLinkRouteRevisions(down, [route({ status: "starting" })], [route()]);
    const next = settleSshLinkAction({ ...started, routeRevisions: up }, localKey, {
      ok: false,
      message: "refused",
    });
    expect(next.failures.size).toBe(0);
    expect(next.inFlight.size).toBe(0);
  });

  it("still records a failure when only another route changed", () => {
    const changed = { ...busy, routeRevisions: new Map([["route-other", 1]]) };
    const next = settleSshLinkAction(changed, localKey, { ok: false, message: "refused" });
    expect([...next.failures]).toEqual([[localKey, "refused"]]);
  });
});

const route = (overrides: Partial<SshLinkRoute> = {}): SshLinkRoute =>
  ({
    key: "route-box",
    target: TARGET,
    status: "ready",
    localPort: 20001,
    remotePort: 30001,
    previousLocalPorts: [],
    previousRemotePorts: [],
    ...overrides,
  }) as SshLinkRoute;

describe("pruneSshLinkFailures", () => {
  const failures = new Map([[localKey, "refused"]]);

  it("keeps a failure while its route is unchanged", () => {
    expect(pruneSshLinkFailures(failures, [route()], [route()])).toEqual(failures);
  });

  it("drops a failure when its route's status changes", () => {
    expect(pruneSshLinkFailures(failures, [route()], [route({ status: "starting" })]).size).toBe(0);
  });

  it("drops a failure when its route's local port changes", () => {
    expect(pruneSshLinkFailures(failures, [route()], [route({ localPort: 20002 })]).size).toBe(0);
  });

  it("drops a failure when its route's remote port changes", () => {
    expect(pruneSshLinkFailures(failures, [route()], [route({ remotePort: 30002 })]).size).toBe(0);
  });

  it("drops a failure whose route is gone", () => {
    expect(pruneSshLinkFailures(failures, [route()], []).size).toBe(0);
  });

  it("drops only the failures whose route changed", () => {
    const otherRoute = { ...localPair, routeKey: "route-other" };
    const otherKey = pairKey(otherRoute);
    const both = new Map([
      [localKey, "a"],
      [otherKey, "b"],
    ]);
    const previous = [route(), route({ key: "route-other" })];
    const next = [route(), route({ key: "route-other", status: "starting" })];
    expect([...pruneSshLinkFailures(both, previous, next)]).toEqual([[localKey, "a"]]);
  });
});

describe("bumpSshLinkRouteRevisions", () => {
  const revisions = new Map([["route-box", 2]]);

  it("keeps the same map while no route changed", () => {
    expect(bumpSshLinkRouteRevisions(revisions, [route()], [route()])).toBe(revisions);
  });

  it.each([
    { name: "status", next: [route({ status: "starting" })] },
    { name: "local port", next: [route({ localPort: 20002 })] },
    { name: "remote port", next: [route({ remotePort: 30002 })] },
    { name: "disappearance", next: [] },
  ])("bumps the route's revision when its $name changes", ({ next }) => {
    expect(bumpSshLinkRouteRevisions(revisions, [route()], next).get("route-box")).toBe(3);
  });

  it("bumps a route that appears and leaves other routes alone", () => {
    const next = [route(), route({ key: "route-new" })];
    const bumped = bumpSshLinkRouteRevisions(revisions, [route()], next);
    expect([...bumped]).toEqual([
      ["route-box", 2],
      ["route-new", 1],
    ]);
  });
});

const READY: SshLinkRoutesState = { enabled: true, routes: [route()] };
const DISABLED: SshLinkRoutesState = { enabled: false, routes: [] };

function fakeBridge() {
  const getState = Promise.withResolvers<SshLinkRoutesState>();
  const listeners = new Set<(state: unknown) => void>();
  return {
    getState,
    listeners,
    push: (state: unknown) => {
      for (const listener of listeners) listener(state);
    },
    bridge: {
      getState: () => getState.promise,
      setEnabled: async () => DISABLED,
      onState: (listener: (state: unknown) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}

describe("connectSshLinkRoutesState", () => {
  it("keeps a state pushed before getState answers", async () => {
    const fake = fakeBridge();
    const applied: Array<SshLinkRoutesState> = [];
    connectSshLinkRoutesState(fake.bridge, (state) => applied.push(state));
    fake.push(READY);
    fake.getState.resolve(DISABLED);
    await fake.getState.promise;
    await Promise.resolve();
    expect(applied).toEqual([READY]);
  });

  it("applies the getState answer when nothing was pushed", async () => {
    const fake = fakeBridge();
    const applied: Array<SshLinkRoutesState> = [];
    connectSshLinkRoutesState(fake.bridge, (state) => applied.push(state));
    expect(fake.listeners.size).toBe(1);
    fake.getState.resolve(READY);
    await fake.getState.promise;
    await Promise.resolve();
    expect(applied).toEqual([READY]);
  });

  it("applies pushes that follow the getState answer", async () => {
    const fake = fakeBridge();
    const applied: Array<SshLinkRoutesState> = [];
    connectSshLinkRoutesState(fake.bridge, (state) => applied.push(state));
    fake.getState.resolve(READY);
    await fake.getState.promise;
    await Promise.resolve();
    fake.push(DISABLED);
    expect(applied).toEqual([READY, DISABLED]);
  });

  it("stops applying anything once the returned function is called", async () => {
    const fake = fakeBridge();
    const applied: Array<SshLinkRoutesState> = [];
    const disconnect = connectSshLinkRoutesState(fake.bridge, (state) => applied.push(state));
    disconnect();
    expect(fake.listeners.size).toBe(0);
    fake.getState.resolve(READY);
    await fake.getState.promise;
    await Promise.resolve();
    fake.push(DISABLED);
    expect(applied).toEqual([]);
  });

  it("leaves the state unapplied when getState rejects, and still applies pushes", async () => {
    const fake = fakeBridge();
    const applied: Array<SshLinkRoutesState> = [];
    connectSshLinkRoutesState(fake.bridge, (state) => applied.push(state));
    fake.getState.reject(new Error("ipc closed"));
    await fake.getState.promise.catch(() => {});
    await Promise.resolve();
    fake.push(READY);
    expect(applied).toEqual([READY]);
  });

  it("drops pushes that fail validation and applies the valid ones", () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = fakeBridge();
    const applied: Array<SshLinkRoutesState> = [];
    connectSshLinkRoutesState(fake.bridge, (state) => applied.push(state));

    fake.push(DISABLED);
    fake.push({ enabled: "yes", routes: [] });
    fake.push({ enabled: true, routes: [{ key: "x", status: "ready" }] });
    fake.push({ enabled: true, routes: [{ ...route(), reason: "auth" }] });
    fake.push(null);
    fake.push(READY);

    expect(applied).toEqual([DISABLED, READY]);
  });

  it("warns once per connection and never logs the payload", () => {
    using warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = fakeBridge();
    connectSshLinkRoutesState(fake.bridge, () => undefined);

    fake.push({ secret: "payload-marker" });
    fake.push({ secret: "payload-marker" });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.join(" ")).not.toContain("payload-marker");
  });
});
