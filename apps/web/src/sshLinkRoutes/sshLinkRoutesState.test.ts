import { sshTargetKey } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type SshLinkRoute, type SshLinkRoutesState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  connectSshLinkRoutesState,
  pruneSshLinkFailures,
  scheduleSshLinkActions,
  settleSshLinkAction,
  type SshLinkCoordinatorState,
} from "./sshLinkRoutesState";
import {
  pairKey,
  type planSshLinks,
  type SshLinkAction,
  type SshLinkPair,
} from "./sshLinkRoutes.logic";

type SshLinkPlanInput = Parameters<typeof planSshLinks>[0];
type LinkList = SshLinkPlanInput["links"] extends ReadonlyMap<EnvironmentId, infer V> ? V : never;
type SshLinkPlanLink = Exclude<LinkList, "loading">[number];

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

const empty: SshLinkCoordinatorState = { inFlight: new Set(), failures: new Map() };

describe("scheduleSshLinkActions", () => {
  const linkLocal: SshLinkAction = { _tag: "Link", pair: localPair };
  const linkRemote: SshLinkAction = { _tag: "Link", pair: remotePair };

  it("starts each action and marks its pair in flight", () => {
    const { start, next } = scheduleSshLinkActions([linkLocal, linkRemote], empty);
    expect(start).toEqual([linkLocal, linkRemote]);
    expect([...next.inFlight].toSorted()).toEqual([localKey, remoteKey].toSorted());
  });

  it("does not start an action whose pair is already in flight", () => {
    const busy = { ...empty, inFlight: new Set([localKey]) };
    const { start, next } = scheduleSshLinkActions([linkLocal, linkRemote], busy);
    expect(start).toEqual([linkRemote]);
    expect([...next.inFlight].toSorted()).toEqual([localKey, remoteKey].toSorted());
  });

  it("starts a pair once when it is offered twice in one call", () => {
    const { start } = scheduleSshLinkActions(
      [linkLocal, { _tag: "Replace", pair: localPair }],
      empty,
    );
    expect(start).toEqual([linkLocal]);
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
  const running = { ...empty, inFlight: new Set([localKey, remoteKey]) };

  it("clears the pair's in-flight mark and records no failure on success", () => {
    const next = settleSshLinkAction(running, localKey, { ok: true });
    expect([...next.inFlight]).toEqual([remoteKey]);
    expect(next.failures.size).toBe(0);
  });

  it("clears the pair's in-flight mark and records its message on failure", () => {
    const next = settleSshLinkAction(running, localKey, { ok: false, message: "refused" });
    expect([...next.inFlight]).toEqual([remoteKey]);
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

const link = (
  environmentId: EnvironmentId,
  urls: ReadonlyArray<string>,
  status: SshLinkPlanLink["status"] = "reachable",
): SshLinkPlanLink => ({ environmentId, urls, status });

const planInput = (overrides: Partial<SshLinkPlanInput> = {}): SshLinkPlanInput => ({
  enabled: true,
  routes: [route()],
  localEnvironmentId: LOCAL,
  environments: [
    {
      environmentId: LOCAL,
      label: "This Mac",
      connected: true,
      offersLinkedEnvironments: true,
      sshTargetKey: null,
      canLink: true,
    },
    {
      environmentId: REMOTE,
      label: "Box",
      connected: true,
      offersLinkedEnvironments: true,
      sshTargetKey: sshTargetKey(TARGET),
      canLink: true,
    },
  ],
  links: new Map<EnvironmentId, ReadonlyArray<SshLinkPlanLink> | "loading">([
    [LOCAL, [link(REMOTE, ["https://a.example"])]],
    [REMOTE, []],
  ]),
  inFlight: new Set(),
  failures: new Map(),
  ...overrides,
});

describe("pruneSshLinkFailures", () => {
  const failures = new Map([[localKey, "refused"]]);

  it("keeps a failure across an unchanged input, even when the link lists are new objects", () => {
    const next = planInput({
      links: new Map([
        [LOCAL, [link(REMOTE, ["https://a.example"])]],
        [REMOTE, []],
      ]),
    });
    expect(pruneSshLinkFailures(failures, planInput(), next)).toEqual(failures);
  });

  it("drops a failure when its route's status changes", () => {
    const next = planInput({ routes: [route({ status: "starting" })] });
    expect(pruneSshLinkFailures(failures, planInput(), next).size).toBe(0);
  });

  it("drops a failure when its route's local port changes", () => {
    const next = planInput({ routes: [route({ localPort: 20002 })] });
    expect(pruneSshLinkFailures(failures, planInput(), next).size).toBe(0);
  });

  it("drops a failure when its route's remote port changes", () => {
    const next = planInput({ routes: [route({ remotePort: 30002 })] });
    expect(pruneSshLinkFailures(failures, planInput(), next).size).toBe(0);
  });

  it("keeps a failure when its holder's link list changes", () => {
    const next = planInput({
      links: new Map([
        [LOCAL, []],
        [REMOTE, []],
      ]),
    });
    expect(pruneSshLinkFailures(failures, planInput(), next)).toEqual(failures);
  });

  it("keeps a failure when its holder's link list starts loading again", () => {
    const next = planInput({
      links: new Map<EnvironmentId, ReadonlyArray<SshLinkPlanLink> | "loading">([
        [LOCAL, "loading"],
        [REMOTE, []],
      ]),
    });
    expect(pruneSshLinkFailures(failures, planInput(), next)).toEqual(failures);
  });

  it("keeps a failure when its holder's list comes back from loading", () => {
    const loading = planInput({
      links: new Map<EnvironmentId, ReadonlyArray<SshLinkPlanLink> | "loading">([
        [LOCAL, "loading"],
        [REMOTE, []],
      ]),
    });
    expect(pruneSshLinkFailures(failures, loading, planInput())).toEqual(failures);
  });

  it("keeps a failure when the cleanup unlink of a wrong-environment link changes the list", () => {
    const wrongEnvironment = planInput({
      links: new Map([
        [LOCAL, [link(REMOTE, ["http://127.0.0.1:20001"])]],
        [REMOTE, []],
      ]),
    });
    const afterUnlink = planInput({
      links: new Map([
        [LOCAL, []],
        [REMOTE, []],
      ]),
    });
    expect(pruneSshLinkFailures(failures, wrongEnvironment, afterUnlink)).toEqual(failures);
  });

  it("keeps a failure when only the other holder's link list changes", () => {
    const next = planInput({
      links: new Map([
        [LOCAL, [link(REMOTE, ["https://a.example"])]],
        [REMOTE, [link(LOCAL, ["http://127.0.0.1:30001"])]],
      ]),
    });
    expect(pruneSshLinkFailures(failures, planInput(), next)).toEqual(failures);
  });

  it("drops a failure whose route is gone", () => {
    const next = planInput({ routes: [] });
    expect(pruneSshLinkFailures(failures, planInput(), next).size).toBe(0);
  });

  it("drops only the failures whose route changed", () => {
    const otherRoute = { ...localPair, routeKey: "route-other" };
    const otherKey = pairKey(otherRoute);
    const both = new Map([
      [localKey, "a"],
      [otherKey, "b"],
    ]);
    const previous = planInput({ routes: [route(), route({ key: "route-other" })] });
    const next = planInput({
      routes: [route(), route({ key: "route-other", status: "starting" })],
    });
    expect([...pruneSshLinkFailures(both, previous, next)]).toEqual([[localKey, "a"]]);
  });
});

const READY: SshLinkRoutesState = { enabled: true, routes: [route()] };
const DISABLED: SshLinkRoutesState = { enabled: false, routes: [] };

function fakeBridge() {
  const getState = Promise.withResolvers<SshLinkRoutesState>();
  const listeners = new Set<(state: SshLinkRoutesState) => void>();
  return {
    getState,
    listeners,
    push: (state: SshLinkRoutesState) => {
      for (const listener of listeners) listener(state);
    },
    bridge: {
      getState: () => getState.promise,
      setEnabled: async () => DISABLED,
      onState: (listener: (state: SshLinkRoutesState) => void) => {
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
});
