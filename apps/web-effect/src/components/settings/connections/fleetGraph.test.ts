import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import type { EnvironmentEntry } from "../../../services/Environments.ts";
import { fleetGraphOf } from "./fleetGraph.ts";
import { isLinkEdge } from "@t3tools/client-runtime/environments-map";

const laptop = EnvironmentId.make("laptop");
const vps = EnvironmentId.make("vps");

const entry = (environmentId: EnvironmentId, primary: boolean): EnvironmentEntry => ({
  environmentId,
  label: primary ? "Laptop" : "VPS",
  primary,
  phase: "connected",
  connectionPhase: "connected",
  error: null,
  address: null,
  routes: [
    {
      routeId: `${environmentId}:lan`,
      label: "LAN",
      address: null,
      learned: false,
      inUse: true,
      refused: false,
      removable: false,
      kind: "lan",
    },
  ],
});

const link: PeerLinkSummary = {
  environmentId: vps,
  label: "VPS",
  urls: ["https://vps.example.com"],
  access: "approval-required",
  status: "reachable",
  linkedAt: DateTime.makeUnsafe(0),
  expiresAt: DateTime.makeUnsafe(Date.UTC(2100, 0, 1)),
  lastReachedAt: null,
  lastError: null,
};

describe("fleetGraphOf", () => {
  it("draws the links each host reports, and none from a host whose links are unknown", () => {
    const graph = fleetGraphOf({
      clientLabel: "This browser",
      environments: [entry(laptop, true), entry(vps, false)],
      machines: [],
      machineOf: () => null,
      factsOf: (environmentId) => ({
        config: null,
        grants: null,
        links: environmentId === laptop ? { _tag: "loaded", links: [link] } : undefined,
      }),
      connectMachines: [],
      now: 0,
      m: mFallback,
    });
    const links = graph.edges.filter(isLinkEdge);
    assert.strictEqual(links.length, 1);
    assert.strictEqual(links[0]?.sourceEnvironmentId, laptop);
    // Both machines are wired from the client through their route in use.
    assert.strictEqual(graph.edges.filter((edge) => edge.kind === "route").length, 2);
  });
});
