import { sshTargetKey } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type SshLinkRoute } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pairKey, planSshLinks, routeLinkUrl, type SshLinkPair } from "./sshLinkRoutes.logic";

type SshLinkPlanInput = Parameters<typeof planSshLinks>[0];
type SshLinkPlanEnvironment = SshLinkPlanInput["environments"][number];
type LinkList = SshLinkPlanInput["links"] extends ReadonlyMap<EnvironmentId, infer V> ? V : never;
type SshLinkPlanLink = Exclude<LinkList, "loading">[number];

const LOCAL = EnvironmentId.make("environment-local");
const REMOTE = EnvironmentId.make("environment-remote");
const TARGET = { alias: "box", hostname: "box.example.com", username: null, port: null };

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

const local = (overrides: Partial<SshLinkPlanEnvironment> = {}): SshLinkPlanEnvironment => ({
  environmentId: LOCAL,
  label: "This Mac",
  connected: true,
  offersLinkedEnvironments: true,
  sshTargetKey: null,
  canLink: true,
  ...overrides,
});

const remote = (overrides: Partial<SshLinkPlanEnvironment> = {}): SshLinkPlanEnvironment => ({
  environmentId: REMOTE,
  label: "Box",
  connected: true,
  offersLinkedEnvironments: true,
  sshTargetKey: sshTargetKey(TARGET),
  canLink: true,
  ...overrides,
});

const link = (
  environmentId: EnvironmentId,
  urls: ReadonlyArray<string>,
  overrides: Partial<Pick<SshLinkPlanLink, "status" | "access">> = {},
): SshLinkPlanLink => ({
  environmentId,
  urls,
  status: "reachable",
  access: "approval-required",
  ...overrides,
});

const input = (overrides: Partial<SshLinkPlanInput> = {}): SshLinkPlanInput => ({
  enabled: true,
  routes: [route()],
  localEnvironmentId: LOCAL,
  environments: [local(), remote()],
  links: new Map([
    [LOCAL, []],
    [REMOTE, []],
  ]),
  inFlight: new Set(),
  failures: new Map(),
  ...overrides,
});

const linksOf = (localLinks: LinkList, remoteLinks: LinkList): SshLinkPlanInput["links"] =>
  new Map([
    [LOCAL, localLinks],
    [REMOTE, remoteLinks],
  ]);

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

describe("routeLinkUrl and pairKey", () => {
  it("builds the loopback url and a key that differs in any part", () => {
    expect(routeLinkUrl(20001)).toBe("http://127.0.0.1:20001");
    const keys = [
      pairKey(localPair),
      pairKey({ ...localPair, routeKey: "other" }),
      pairKey({ ...localPair, holder: REMOTE }),
      pairKey({ ...localPair, peer: LOCAL }),
      pairKey({ ...localPair, url: "http://127.0.0.1:20002" }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("planSshLinks: which links to make", () => {
  it("plans a link each way at the route's own ports when neither server is linked", () => {
    const plan = planSshLinks(input());
    expect(plan.actions).toEqual([
      { _tag: "Link", pair: localPair },
      { _tag: "Link", pair: remotePair },
    ]);
    expect(plan.machines).toEqual([
      { routeKey: "route-box", environmentId: REMOTE, label: "Box", state: "linking" },
    ]);
  });

  it("plans nothing for a pair already linked at the route url, and reports linked when both are", () => {
    const oneWay = planSshLinks(
      input({ links: linksOf([link(REMOTE, ["http://127.0.0.1:20001"])], []) }),
    );
    expect(oneWay.actions).toEqual([{ _tag: "Link", pair: remotePair }]);

    const both = planSshLinks(
      input({
        links: linksOf(
          [link(REMOTE, ["https://elsewhere.example", "http://127.0.0.1:20001"])],
          [link(LOCAL, ["http://127.0.0.1:30001"])],
        ),
      }),
    );
    expect(both.actions).toEqual([]);
    expect(both.machines[0]?.state).toBe("linked");
  });

  it("replaces links at previous ports with each direction's own access", () => {
    const plan = planSshLinks(
      input({
        routes: [route({ previousLocalPorts: [20000, 19999], previousRemotePorts: [30000] })],
        links: linksOf(
          [
            link(REMOTE, ["http://127.0.0.1:20000", "http://127.0.0.1:19999"], {
              access: "full-access",
              status: "unreachable",
            }),
          ],
          [link(LOCAL, ["http://127.0.0.1:30000"], { access: "auto-accept-edits" })],
        ),
      }),
    );
    expect(plan.actions).toEqual([
      { _tag: "Replace", pair: localPair, access: "full-access" },
      { _tag: "Replace", pair: remotePair, access: "auto-accept-edits" },
    ]);
  });

  it.each([
    ["read-only", "full-access"],
    ["full-access", "read-only"],
    ["full-access", "full-access"],
  ] as const)("preserves %s from the first live link when the next grants %s", (first, second) => {
    const plan = planSshLinks(
      input({
        routes: [route({ previousLocalPorts: [20000, 19999] })],
        links: linksOf(
          [
            link(REMOTE, ["http://127.0.0.1:20000"], { access: "auto", status: "expired" }),
            link(REMOTE, ["http://127.0.0.1:20000"], { access: first }),
            link(REMOTE, ["http://127.0.0.1:19999"], { access: second }),
          ],
          [link(LOCAL, ["http://127.0.0.1:30001"])],
        ),
      }),
    );
    expect(plan.actions).toEqual([{ _tag: "Replace", pair: localPair, access: first }]);
  });

  it("leaves a link alone when a previous port belongs to the other direction", () => {
    const plan = planSshLinks(
      input({
        routes: [route({ previousLocalPorts: [], previousRemotePorts: [30000] })],
        links: linksOf([link(REMOTE, ["http://127.0.0.1:30000"])], []),
      }),
    );
    expect(plan.actions.map((action) => action.pair.holder)).toEqual([REMOTE]);
    expect(plan.machines[0]?.state).toBe("linking");
  });

  it.each([
    { urls: [] },
    { urls: ["http://127.0.0.1:41234"] },
    { urls: ["http://127.0.0.1:20000", "http://127.0.0.1:41234"] },
  ])("leaves a live link alone when its URLs are $urls", ({ urls }) => {
    const plan = planSshLinks(
      input({
        routes: [route({ previousLocalPorts: [20000] })],
        links: linksOf(
          [link(REMOTE, urls, { access: "full-access" })],
          [link(LOCAL, ["http://127.0.0.1:30001"])],
        ),
      }),
    );
    expect(plan.actions).toEqual([]);
    expect(plan.machines[0]?.state).toBe("linked");
  });

  it("leaves Tailscale and https links alone", () => {
    const plan = planSshLinks(
      input({
        links: linksOf(
          [link(REMOTE, ["https://box.tailnet.ts.net"])],
          [link(LOCAL, ["http://100.64.0.2:3773"])],
        ),
      }),
    );
    expect(plan.actions).toEqual([]);
    expect(plan.machines[0]?.state).toBe("linked");
  });

  it.each([20000, 20001])(
    "plans a fresh link when a full-access link at port %i has expired",
    (port) => {
      const plan = planSshLinks(
        input({
          routes: [route({ previousLocalPorts: [20000] })],
          links: linksOf(
            [
              link(REMOTE, [`http://127.0.0.1:${port}`], {
                access: "full-access",
                status: "expired",
              }),
            ],
            [link(LOCAL, ["http://127.0.0.1:30001"])],
          ),
        }),
      );
      expect(plan.actions).toEqual([{ _tag: "Link", pair: localPair }]);
    },
  );

  it("ignores links to other environments", () => {
    const other = EnvironmentId.make("environment-other");
    const plan = planSshLinks(
      input({
        routes: [route({ previousLocalPorts: [20000] })],
        links: linksOf([link(other, ["http://127.0.0.1:20000"], { access: "full-access" })], []),
      }),
    );
    expect(plan.actions).toEqual([
      { _tag: "Link", pair: localPair },
      { _tag: "Link", pair: remotePair },
    ]);
  });

  it("plans nothing and reports linking while a link list is loading", () => {
    const plan = planSshLinks(input({ links: linksOf("loading", []) }));
    expect(plan.actions).toEqual([{ _tag: "Link", pair: remotePair }]);
    expect(plan.machines[0]?.state).toBe("linking");

    const both = planSshLinks(input({ links: linksOf("loading", "loading") }));
    expect(both.actions).toEqual([]);
    expect(both.machines[0]?.state).toBe("linking");
  });

  it("plans no action for a pair in flight and reports linking", () => {
    const plan = planSshLinks(
      input({
        inFlight: new Set([pairKey(localPair), pairKey(remotePair)]),
      }),
    );
    expect(plan.actions).toEqual([]);
    expect(plan.machines[0]?.state).toBe("linking");
  });

  it("does not retry a failed pair and reports failed with its message", () => {
    const plan = planSshLinks(input({ failures: new Map([[pairKey(localPair), "no good"]]) }));
    expect(plan.actions).toEqual([{ _tag: "Link", pair: remotePair }]);
    expect(plan.machines[0]).toMatchObject({ state: "failed", failedMessage: "no good" });
  });
});

describe("planSshLinks: what each machine reports", () => {
  it("plans nothing when Linked environments is off on either server", () => {
    for (const environments of [
      [local({ offersLinkedEnvironments: false }), remote()],
      [local(), remote({ offersLinkedEnvironments: false })],
    ]) {
      const plan = planSshLinks(input({ environments }));
      expect(plan.actions).toEqual([]);
      expect(plan.machines[0]?.state).toBe("linked-environments-off");
    }
  });

  it("plans nothing when the client cannot link on either server", () => {
    for (const environments of [
      [local({ canLink: false }), remote()],
      [local(), remote({ canLink: false })],
    ]) {
      const plan = planSshLinks(input({ environments }));
      expect(plan.actions).toEqual([]);
      expect(plan.machines[0]?.state).toBe("no-permission");
    }
  });

  it("reports off before no-permission, and failed before linking", () => {
    const plan = planSshLinks(
      input({
        environments: [local({ canLink: false, offersLinkedEnvironments: false }), remote()],
      }),
    );
    expect(plan.machines[0]?.state).toBe("linked-environments-off");
  });

  it("reports route-unavailable with the route's reason, and route-starting with none", () => {
    const unavailable = planSshLinks(
      input({ routes: [route({ status: "unavailable", reason: "auth" })] }),
    );
    expect(unavailable.actions).toEqual([]);
    expect(unavailable.machines[0]).toEqual({
      routeKey: "route-box",
      environmentId: REMOTE,
      label: "Box",
      state: "route-unavailable",
      reason: "auth",
    });

    const starting = planSshLinks(input({ routes: [route({ status: "starting" })] }));
    expect(starting.actions).toEqual([]);
    expect(starting.machines[0]).toEqual({
      routeKey: "route-box",
      environmentId: REMOTE,
      label: "Box",
      state: "route-starting",
    });
  });

  it("reports disabled for every machine, with no actions, including one without a route", () => {
    const other = { alias: "other", hostname: "other.example.com", username: null, port: null };
    const plan = planSshLinks(
      input({
        enabled: false,
        environments: [
          local(),
          remote(),
          remote({
            environmentId: EnvironmentId.make("environment-other"),
            label: "Other",
            sshTargetKey: sshTargetKey(other),
          }),
        ],
      }),
    );
    expect(plan.actions).toEqual([]);
    expect(plan.machines.map(({ state, reason }) => [state, reason])).toEqual([
      ["route-unavailable", "disabled"],
      ["route-unavailable", "disabled"],
    ]);
  });

  it("reports no-local-server for every machine when there is no local environment id", () => {
    const plan = planSshLinks(input({ localEnvironmentId: null }));
    expect(plan.actions).toEqual([]);
    expect(plan.machines.map(({ state, reason }) => [state, reason])).toEqual([
      ["route-unavailable", "no-local-server"],
    ]);
  });

  it("reports not-connected when no connected environment matches the route", () => {
    const missing = planSshLinks(input({ environments: [local()] }));
    expect(missing.actions).toEqual([]);
    expect(missing.machines).toEqual([
      { routeKey: "route-box", environmentId: null, label: "box", state: "not-connected" },
    ]);

    const offline = planSshLinks(input({ environments: [local(), remote({ connected: false })] }));
    expect(offline.machines[0]).toMatchObject({ environmentId: REMOTE, state: "not-connected" });
  });

  it("reports not-connected when this Mac's environment is not connected", () => {
    const plan = planSshLinks(input({ environments: [local({ connected: false }), remote()] }));
    expect(plan.actions).toEqual([]);
    expect(plan.machines[0]?.state).toBe("not-connected");
  });

  it("lists a connected SSH environment with no route as no-route, never an empty machine list", () => {
    const plan = planSshLinks(input({ routes: [] }));
    expect(plan.actions).toEqual([]);
    expect(plan.machines).toEqual([
      {
        routeKey: sshTargetKey(TARGET),
        environmentId: REMOTE,
        label: "Box",
        state: "no-route",
      },
    ]);
  });

  it("does not list a disconnected SSH environment that has no route", () => {
    const plan = planSshLinks(
      input({ routes: [], environments: [local(), remote({ connected: false })] }),
    );
    expect(plan.machines).toEqual([]);
  });
});
