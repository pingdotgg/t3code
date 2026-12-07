import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFleetGraph,
  FLEET_CLIENT_NODE_ID,
  fleetEnvironmentNodeId,
  FLEET_STACK_SHOWN_MAX,
  fleetLinkAction,
  fleetLinkOffer,
  fleetSearch,
  fleetTextLines,
  fleetTextWidth,
  fleetStacks,
  isRouteEdge,
  layoutFleetGraph,
  withFleetText,
  type FleetConnectMachineInput,
  type FleetEnvironmentInput,
  type FleetLayout,
  type FleetRect,
} from "./environmentsMap.logic";

const now = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const id = (value: string) => EnvironmentId.make(value);
const node = (value: string) => fleetEnvironmentNodeId(id(value));

const link = (target: string, overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: id(target),
  label: target,
  urls: [`https://${target}.example.ts.net`],
  access: "approval-required",
  linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
  ...overrides,
});

const environment = (
  name: string,
  links: ReadonlyArray<PeerLinkSummary> | FleetEnvironmentInput["outgoing"]["state"] = [],
  overrides: Partial<FleetEnvironmentInput> = {},
): FleetEnvironmentInput => ({
  environmentId: id(name),
  label: name,
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [{ id: "tailnet", kind: "tailnet" }],
  activeRouteId: "tailnet",
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing:
    typeof links !== "string"
      ? { state: "loaded", links }
      : links === "error"
        ? { state: "error", message: "boom" }
        : links === "loaded"
          ? { state: "loaded", links: [] }
          : { state: links },
  ...overrides,
});

const connectMachine = (name: string): FleetConnectMachineInput => ({
  environmentId: id(name),
  label: name,
  machine: "server",
  availability: "online",
});

const build = (
  environments: ReadonlyArray<FleetEnvironmentInput>,
  connectMachines: ReadonlyArray<FleetConnectMachineInput> = [],
) => buildFleetGraph({ clientLabel: "This browser", environments, connectMachines, now });

const vms = (count: number, prefix = "vm", overrides: Partial<PeerLinkSummary> = {}) =>
  Array.from({ length: count }, (_, index) => link(`${prefix}-${index + 1}`, overrides));

const routeStates = (graph: ReturnType<typeof build>, name: string) =>
  Object.fromEntries(
    graph.edges
      .filter(isRouteEdge)
      .filter((edge) => edge.to === node(name))
      .map((edge) => [edge.routeId, edge.state]),
  );

/** Six environments in every state, 45 link targets, 40 of them under one host. */
const largeSetup = () =>
  build(
    [
      environment(
        "nucbox",
        [...vms(40, "fs", { access: "full-access" }), link("ci"), link("cups", { access: "auto" })],
        {
          routes: [
            { id: "tailnet", kind: "tailnet" },
            { id: "lan", kind: "lan" },
            { id: "relay", kind: "relay" },
          ],
        },
      ),
      environment("cups", [link("nucbox"), link("staging", { access: "read-only" }), link("ci")]),
      environment("mbp", "unknown", { phase: "offline" }),
      environment("win", "unknown", { phase: "error" }),
      environment("vps", [
        link("db-1"),
        link("db-2"),
        link("db-3"),
        link("ci", { access: "read-only" }),
        link("staging", { access: "auto" }),
        link("cups", { access: "full-access" }),
      ]),
      environment("old", "unknown", { enabled: false, phase: "available" }),
    ],
    [connectMachine("gpu")],
  );

const overlaps = (a: FleetRect, b: FleetRect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Every box the layout draws that must not sit on another. */
const solidRects = (layout: FleetLayout) => [
  ...[...layout.nodes].map(([key, rect]) => ({ key, rect, within: null as string | null })),
  ...[...layout.routes].map(([key, geometry]) => ({ key, rect: geometry.pill, within: null })),
  ...[...layout.stacks].map(([key, geometry]) => ({ key, rect: geometry.rect, within: key })),
];

function expectNoOverlap(layout: FleetLayout, members: ReadonlyMap<string, string>) {
  const rects = solidRects(layout);
  for (const [index, left] of rects.entries()) {
    for (const right of rects.slice(index + 1)) {
      // An open stack's frame holds its own machines.
      if (members.get(left.key) === right.within || members.get(right.key) === left.within) {
        if (left.within !== null || right.within !== null) continue;
      }
      expect(overlaps(left.rect, right.rect), `${left.key} overlaps ${right.key}`).toBe(false);
    }
    expect(left.rect.x).toBeGreaterThanOrEqual(0);
    expect(left.rect.y).toBeGreaterThanOrEqual(0);
    expect(left.rect.x + left.rect.width).toBeLessThanOrEqual(layout.width);
    expect(left.rect.y + left.rect.height).toBeLessThanOrEqual(layout.height);
  }
}

describe("buildFleetGraph", () => {
  it("draws each saved route as its own edge and reads its state from what the client knows", () => {
    const routes = [
      { id: "tailnet", kind: "tailnet" as const },
      { id: "lan", kind: "lan" as const },
      { id: "relay", kind: "relay" as const },
    ];
    const graph = build([
      environment("up", [], { routes, activeRouteId: "lan", refusedRouteIds: ["relay"] }),
      environment("dialling", "unknown", { routes, phase: "connecting", activeRouteId: null }),
      environment("gone", "unknown", { routes, phase: "error", activeRouteId: null }),
      environment("off", "unknown", { routes, enabled: false, phase: "available" }),
      environment("old", "unknown", { routes, phase: "unsupported" }),
    ]);
    expect(routeStates(graph, "up")).toEqual({
      tailnet: "standby",
      lan: "in-use",
      relay: "refused",
    });
    expect(routeStates(graph, "dialling")).toEqual({
      tailnet: "trying",
      lan: "trying",
      relay: "trying",
    });
    expect(routeStates(graph, "gone")).toEqual({ tailnet: "down", lan: "down", relay: "down" });
    expect(routeStates(graph, "off")).toEqual({ tailnet: "idle", lan: "idle", relay: "idle" });
    expect(routeStates(graph, "old")).toEqual({ tailnet: "idle", lan: "idle", relay: "idle" });
  });

  it("keeps unknown, off, loading and failed link lists apart from an empty one", () => {
    const graph = build([
      environment("a", "loaded"),
      environment("b", "loading"),
      environment("c", "error"),
      environment("d", "off", { offersLinks: false }),
      environment("e", "unknown", { phase: "offline" }),
      environment("f", [], { canWriteAccess: false }),
    ]);
    const states = graph.nodes.flatMap((entry) =>
      entry.kind === "environment"
        ? [[entry.label, entry.outgoing, entry.linking, entry.outgoingError]]
        : [],
    );
    expect(states).toEqual([
      ["a", "loaded", "ready", null],
      ["b", "loading", "ready", null],
      ["c", "error", "ready", "boom"],
      ["d", "off", "off", null],
      ["e", "unknown", "disconnected", null],
      ["f", "loaded", "forbidden", null],
    ]);
  });
});

describe("fleetStacks", () => {
  it("collapses many machines under one host and one access level, and nothing smaller", () => {
    const graph = build([
      environment("nucbox", [
        ...vms(40, "fs", { access: "full-access" }),
        ...vms(4, "few"),
        link("fs-41", { access: "full-access", status: "unreachable" }),
      ]),
    ]);
    const stacks = fleetStacks(graph, new Set());
    expect(
      stacks.map((stack) => [
        stack.id,
        stack.memberIds.length,
        stack.reachable,
        stack.firstLabel,
        stack.lastLabel,
        stack.expanded,
      ]),
    ).toEqual([[`stack:${node("nucbox")}:full-access`, 41, 40, "fs-1", "fs-41", false]]);
    const [open] = fleetStacks(graph, new Set([stacks[0]!.id]));
    expect(open!.expanded).toBe(true);
    // An open stack draws its first machines; the rest stay in the details.
    expect(open!.shownIds).toEqual(open!.memberIds.slice(0, FLEET_STACK_SHOWN_MAX));
  });
});

describe("fleetLinkOffer", () => {
  const graph = build(
    [
      environment("cups", [link("vm"), link("old", { status: "expired" }), link("nucbox")]),
      environment("nucbox"),
      environment("guest", [], { canWriteAccess: false }),
      environment("nolabs", "off", { offersLinks: false }),
      environment("ssh-only", [], { hasLinkAddress: false }),
      environment("asleep", "unknown", { phase: "offline" }),
    ],
    [connectMachine("gpu")],
  );
  const offer = (source: string, target: string) =>
    fleetLinkOffer(graph, node(source), target === "client" ? FLEET_CLIENT_NODE_ID : node(target));

  it("links without a code only where the client can mint one on the target", () => {
    expect(offer("nucbox", "cups")).toEqual({
      kind: "link",
      sourceEnvironmentId: id("nucbox"),
      path: "code-less",
      renews: false,
      target: { kind: "machine", environmentId: id("cups") },
    });
    expect(offer("cups", "nucbox")).toMatchObject({ path: "code-less", renews: true });
    for (const target of ["guest", "ssh-only", "asleep", "gpu"]) {
      expect(offer("cups", target), target).toMatchObject({
        path: "pairing-code",
        target: { kind: "machine", environmentId: id(target) },
      });
    }
  });

  it("links again at every address the source saved, not one another host reports", () => {
    const own = ["https://vm.example.ts.net", "https://vm.lan"];
    const target = (cups: Partial<PeerLinkSummary>) => {
      const result = fleetLinkOffer(
        build([
          environment("nucbox", [link("vm", { urls: ["https://vm.other.example"] })]),
          environment("cups", [link("vm", { urls: own, ...cups })]),
        ]),
        node("cups"),
        node("vm"),
      );
      return result.kind === "link" ? [result.renews, result.target] : result.kind;
    };
    expect(target({})).toEqual([
      true,
      {
        kind: "address",
        addresses: own,
        saved: true,
        expected: { environmentId: id("vm"), label: "vm" },
      },
    ]);
    // The client's clock can run ahead of the source's: a link it thinks expired keeps its addresses.
    expect(target({ status: "expired" })).toMatchObject([false, { addresses: own, saved: true }]);
    // A link with no address of its own links again only at an address the user gives.
    const [, empty] = target({ urls: [] }) as [boolean, object];
    expect(empty).toMatchObject({ addresses: [], saved: false });
    expect(empty).not.toHaveProperty("expected");
  });

  it("names no machine at another host's address while the source's links are unknown", () => {
    for (const state of ["loading", "error", "unknown"] as const) {
      const result = fleetLinkOffer(
        build([
          environment("nucbox", [link("vm", { access: "full-access" })]),
          environment("cups", state),
        ]),
        node("cups"),
        node("vm"),
      );
      expect(result, state).toMatchObject({
        path: "pairing-code",
        target: { addresses: ["https://vm.example.ts.net"], saved: false },
      });
      expect(result.kind === "link" && result.target, state).not.toHaveProperty("expected");
    }
  });

  it("links through a machine that holds a full-access link there and whose access the client manages", () => {
    const through = (hosts: ReadonlyArray<FleetEnvironmentInput>) => {
      const result = fleetLinkOffer(build(hosts), node("mbp"), node("vm"));
      return result.kind === "link" ? [result.path, result.target] : result.kind;
    };
    const full = link("vm", { access: "full-access" });
    expect(through([environment("mbp"), environment("nucbox", [full])])).toEqual([
      "through-link",
      {
        kind: "address",
        addresses: ["https://vm.example.ts.net"],
        saved: false,
        expected: { environmentId: id("vm"), label: "vm" },
        through: { viaEnvironmentId: id("nucbox"), environmentId: id("vm"), label: "vm" },
      },
    ]);
    for (const [why, nucbox] of [
      ["a lower link", environment("nucbox", [link("vm")])],
      ["an expired link", environment("nucbox", [{ ...full, status: "expired" }])],
      ["a link that does not answer", environment("nucbox", [{ ...full, status: "unreachable" }])],
      ["no access management", environment("nucbox", [full], { canWriteAccess: false })],
    ] as const) {
      expect(through([environment("mbp"), nucbox]), why).toMatchObject(["pairing-code", {}]);
    }
    // Its own link is not a way to a new one.
    expect(through([environment("mbp", [full])])).toMatchObject(["pairing-code", {}]);
    // A link it has gets its code through the other machine, and stays at its own address.
    const own = link("vm", { urls: ["https://vm.lan"] });
    expect(
      through([
        environment("nucbox", [{ ...full, urls: ["https://vm.other.example"] }]),
        environment("mbp", [own]),
      ]),
    ).toMatchObject(["through-link", { addresses: ["https://vm.lan"], saved: true }]);
  });
});

describe("fleetLinkAction", () => {
  const graph = build([
    environment("nucbox", [...vms(6, "fs")]),
    environment("cups"),
    environment("mbp", "unknown", { phase: "offline" }),
    environment("vps", [], { canWriteAccess: false }),
  ]);
  const stacks = fleetStacks(graph, new Set());
  const batch = (environmentIds: ReadonlyArray<string>) => ({
    kind: "batch",
    sourceEnvironmentId: id("nucbox"),
    environmentIds: environmentIds.map(id),
  });

  it("links to the selection when the drop lands on it, or the handle is pressed with one", () => {
    const selected = new Set([node("cups"), node("mbp"), node("nucbox"), FLEET_CLIENT_NODE_ID]);
    // The source and the client are never among the machines to link.
    expect(fleetLinkAction(graph, stacks, selected, node("nucbox"), node("cups"))).toEqual(
      batch(["cups", "mbp"]),
    );
    expect(fleetLinkAction(graph, stacks, selected, node("nucbox"), null)).toEqual(
      batch(["cups", "mbp"]),
    );
  });
});

describe("selecting and finding machines", () => {
  it("finds machines by name wherever they are drawn, in name order", () => {
    const graph = largeSetup();
    expect(fleetSearch(graph, " FS-1 ").slice(0, 3)).toEqual(["fs-1", "fs-10", "fs-11"].map(node));
    expect(fleetSearch(graph, "")).toEqual([]);
    expect(fleetSearch(graph, "this browser")).toEqual([]);
  });
});

describe("forwarded routes", () => {
  it("carries the forwarding environment onto the route edge", () => {
    const graph = build([
      environment("pc0", "hidden", {
        routes: [{ id: "forward", kind: "loopback", label: "Through nasx0", via: "nasx0" }],
        activeRouteId: "forward",
      }),
    ]);
    const [route] = graph.edges.filter(isRouteEdge);
    expect(route).toMatchObject({ routeLabel: "Through nasx0", via: "nasx0", state: "in-use" });
    expect(graph.nodes.find((entry) => entry.id === node("pc0"))).toMatchObject({
      outgoing: "hidden",
    });
  });
});

describe("fleet text sizing", () => {
  it("wraps at spaces and breaks a word wider than a line", () => {
    expect(fleetTextLines("", 11, 88)).toBe(1);
    expect(fleetTextLines("2 links out", 11, 88)).toBe(1);
    expect(fleetTextLines("Links not shared through nasx0", 11, 88)).toBe(3);
    expect(fleetTextLines("x".repeat(40), 11, 88)).toBe(
      Math.ceil(fleetTextWidth("x".repeat(40), 11) / 88),
    );
  });
});

describe("layoutFleetGraph", () => {
  const membersOf = (stacks: ReturnType<typeof fleetStacks>) =>
    new Map(stacks.flatMap((stack) => stack.memberIds.map((member) => [member, stack.id])));

  it("places one environment, and a large setup, with nothing overlapping or out of bounds", () => {
    const one = build([environment("cups")]);
    expectNoOverlap(layoutFleetGraph(one), new Map());
    const large = largeSetup();
    const closed = fleetStacks(large, new Set());
    const layout = layoutFleetGraph(large, closed);
    expectNoOverlap(layout, membersOf(closed));
    // Forty machines cost one node: 6 environments, the client, the Connect machine, 5 targets.
    expect(layout.nodes.size).toBe(13);
    expect(layout.stacks.size).toBe(1);
    expect(layout.routes.size).toBe(9);
    expect(layout.columns.map((column) => column.id)).toEqual([
      "client",
      "environments",
      "targets",
    ]);
  });

  it("sizes cards, route names and link names to their words, at every width", () => {
    const access = "Auto-accept edits";
    const graph = withFleetText(
      build([
        environment("nasx0", [link("pc0"), link("lwenb4004 WSL", { access: "auto-accept-edits" })]),
        environment("lwenb4004 WSL", [link("nasx0", { access: "auto-accept-edits" })]),
        environment("pc0", "hidden", {
          routes: [{ id: "forward", kind: "loopback", label: "Through lwenb4004 WSL", via: "x" }],
          activeRouteId: "forward",
        }),
      ]),
      {
        status: (entry) =>
          entry.label === "pc0" ? "Links not shared through lwenb4004 WSL" : "2 links out",
        access: () => access,
      },
    );
    for (const width of [390, 1100, 1680]) {
      const layout = layoutFleetGraph(graph, [], width);
      expectNoOverlap(layout, new Map());
      const pc0 = layout.nodes.get(node("pc0"))!;
      const short = layout.nodes.get(node("nasx0"))!;
      // The status takes three lines or more under a one-line name.
      expect(pc0.height).toBeGreaterThanOrEqual(20 + 4 * 16);
      expect(short.height).toBe(56);
      for (const geometry of layout.routes.values()) {
        expect(geometry.pill.width).toBeGreaterThanOrEqual(
          fleetTextWidth("Through lwenb4004 WSL", 11) + 12,
        );
      }
      for (const geometry of layout.links.values()) {
        if (geometry.badge === null) continue;
        expect(geometry.badge.width).toBeGreaterThanOrEqual(fleetTextWidth(access, 11) + 31);
      }
    }
  });
});
