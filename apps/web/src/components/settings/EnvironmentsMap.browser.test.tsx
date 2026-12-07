import {
  AuthAccessReadScope,
  EnvironmentId,
  type AuthEnvironmentScope,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import { Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import type { EnvironmentPresentation } from "~/state/environments";
import { render } from "../../../test/render";
import { EnvironmentsMap } from "./EnvironmentsMap";
import { FleetDetails } from "./EnvironmentsMapDetails";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "./environmentsMap.logic";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
// A browser on the hub's page, through a tunnel to localhost: the hub, a laptop it reaches
// directly, and pc0, which the hub forwards with threads-only access.
const HUB = EnvironmentId.make("nasx0");
const LAPTOP = EnvironmentId.make("lwenb4004");
const PC0 = EnvironmentId.make("pc0");
const HUB_URL = "http://localhost:3773/";

function bearer(environmentId: EnvironmentId, label: string, httpBaseUrl: string) {
  const target = new BearerConnectionTarget({ environmentId, label, connectionId: label });
  const profile = new BearerConnectionProfile({
    connectionId: label,
    environmentId,
    label,
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
  });
  return { target, profile: Option.some(profile) };
}

function saved(
  environmentId: EnvironmentId,
  label: string,
  route: { readonly target: ConnectionTarget; readonly profile: Option.Option<never> },
): EnvironmentPresentation {
  return {
    environmentId,
    label,
    displayUrl: null,
    relayManaged: false,
    pinned: false,
    entry: { ...route, enabled: true },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: {
      environment: { capabilities: { peerLinks: true }, platform: {} },
      settings: { linkedEnvironmentsEnabled: true },
    } as never,
  };
}

const environments = [
  saved(HUB, "nasx0", {
    target: new PrimaryConnectionTarget({
      environmentId: HUB,
      label: "nasx0",
      httpBaseUrl: HUB_URL,
      wsBaseUrl: "ws://localhost:3773/ws",
    }),
    profile: Option.none(),
  }),
  saved(
    LAPTOP,
    "lwenb4004 WSL",
    bearer(LAPTOP, "lwenb4004 WSL", "http://localhost:3774/") as never,
  ),
  saved(PC0, "pc0", bearer(PC0, "pc0", `${HUB_URL}peers/pc0/`) as never),
];

vi.mock(import("~/cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => false,
}));
vi.mock(import("~/hooks/useLiveRefresh"), async (original) => ({
  ...(await original()),
  useLiveRefresh: () => {},
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
}));
// Mock factories run while the imports load, before this module's constants exist, so the
// atoms are made on first use.
function lazyAtom<A>(make: () => A) {
  let atom: Atom.Writable<A> | undefined;
  return () => (atom ??= Atom.make(make()));
}
vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  usePeerLinkHosts: () => environments.slice(0, 2),
  peerLinkListsAtom: lazyAtom(() => [
    AsyncResult.success({
      links: [
        { ...hubLinks[0]!, environmentId: PC0, label: "pc0" },
        {
          ...hubLinks[0]!,
          environmentId: LAPTOP,
          label: "lwenb4004 WSL",
          access: "auto-accept-edits",
        },
        // Known only through the hub's links: one card of its own, and a stack of runners.
        {
          ...hubLinks[0]!,
          environmentId: EnvironmentId.make("lwenb4004-ubuntu"),
          label: "lwenb4004 WSL Ubuntu-24.04",
          access: "auto-accept-edits",
          // Soon to expire, so its card says so beside the access: its longest line.
          expiresAt: DateTime.makeUnsafe(Date.now() + 2 * 24 * 60 * 60 * 1000),
        },
        ...Array.from({ length: 6 }, (_, index) => ({
          ...hubLinks[0]!,
          environmentId: EnvironmentId.make(`runner-${index + 1}`),
          label: `nasx1-ci-runner-wsl-0${index + 1}`,
          access: "full-access" as const,
        })),
      ],
    }),
    AsyncResult.success({
      links: [{ ...hubLinks[0]!, environmentId: HUB, label: "nasx0", access: "auto-accept-edits" }],
    }),
  ]) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  preparedConnectionsAtom: lazyAtom(() =>
    environments.map((environment) => Option.some({ target: environment.entry.target })),
  ) as never,
  useEnvironmentsWithScope: () => new Set([HUB, LAPTOP]),
  // pc0's forward holds threads only, so this browser may not read its links.
  useEnvironmentsDenyingScope: (_: unknown, scope: AuthEnvironmentScope) =>
    new Set(scope === AuthAccessReadScope ? [PC0] : []),
}));

const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const hubLinks: ReadonlyArray<PeerLinkSummary> = Array.from({ length: 10 }, (_, index) => ({
  environmentId: EnvironmentId.make(`vm-${index + 1}`),
  label: `vm-${index + 1}`,
  urls: [],
  access: "approval-required",
  linkedAt,
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
}));
const hub: FleetEnvironmentInput = {
  environmentId: EnvironmentId.make("hub"),
  label: "hub",
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [],
  activeRouteId: null,
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: hubLinks },
};

describe("EnvironmentsMap", () => {
  it("adds a machine known only through a link as that machine, at its address", async () => {
    const vm = EnvironmentId.make("vm-1");
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          ...hub,
          outgoing: {
            state: "loaded",
            links: [{ ...hubLinks[0]!, urls: ["https://vm.example.ts.net"] }],
          },
        },
      ],
      connectMachines: [],
      now: linkedAt,
    });
    const onAddEnvironment = vi.fn();
    await using _screen = await render(
      <FleetDetails
        graph={graph}
        stacks={fleetStacks(graph, new Set())}
        environments={[]}
        connectProblem={null}
        selection={{ kind: "node", id: fleetEnvironmentNodeId(vm) }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        renderConnectMachine={() => null}
        onAddEnvironment={onAddEnvironment}
      />,
    );

    await page.getByRole("button", { name: "Add environment" }).click();

    // The pairing code goes only to an address that still answers as this machine.
    expect(onAddEnvironment).toHaveBeenCalledWith({
      environmentId: vm,
      label: "vm-1",
      host: "https://vm.example.ts.net",
    });
  });
});

/** Text the map draws that does not fit its box: cut off, or spilling out of its card or pill. */
function cutText(scene: Element): string[] {
  const cut: string[] = [];
  for (const element of scene.querySelectorAll<HTMLElement>("*")) {
    const own = [...element.childNodes]
      .filter((child) => child.nodeType === Node.TEXT_NODE)
      .map((child) => child.textContent ?? "")
      .join("")
      .trim();
    if (own === "") continue;
    // An inline box has no size of its own: the block it sits in, and the card, pill or name
    // drawn at a place on the map, are what can cut it.
    const boxes: HTMLElement[] = [];
    let box: HTMLElement | null = element;
    while (box !== null && box !== scene) {
      const style = getComputedStyle(box);
      if (style.display !== "inline" && boxes.length === 0) boxes.push(box);
      if (style.position === "absolute") {
        boxes.push(box);
        break;
      }
      box = box.parentElement;
    }
    for (const holder of boxes) {
      const style = getComputedStyle(holder);
      if (
        holder.scrollWidth > holder.clientWidth + 1 ||
        holder.scrollHeight > holder.clientHeight + 1 ||
        (style.textOverflow === "ellipsis" && holder.scrollWidth > holder.clientWidth) ||
        style.webkitLineClamp !== "none"
      ) {
        cut.push(own);
        break;
      }
    }
  }
  return cut;
}

/** Words the map breaks across lines inside a piece, where no space or hyphen allows it. */
function brokenWords(scene: Element): string[] {
  const broken: string[] = [];
  const walker = document.createTreeWalker(scene, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    for (const match of text.matchAll(/[^\s-]+-?/g)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const tops = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
      if (tops.size > 1) broken.push(match[0]);
    }
  }
  return broken;
}

describe("EnvironmentsMap text", () => {
  it.each([390, 1100, 1680])(
    "shows every name whole and names the hub a forwarded route goes through, at %ipx",
    async (width) => {
      await page.viewport(width, 900);
      await using screen = await render(
        <EnvironmentsMap
          renderSavedEnvironment={() => null}
          renderConnectMachine={() => null}
          onAddEnvironment={() => {}}
        />,
      );
      const scene = await vi.waitFor(() => {
        const found = screen.container.querySelector("[data-fleet-scene]");
        expect(found?.textContent).toContain("Through nasx0");
        return found!;
      });
      expect(scene.textContent).toContain("Links not shared through nasx0");
      expect(scene.textContent).toContain("Auto-accept edits");
      // pc0 is reached at the hub's address, so its route names the hub and not localhost.
      expect(scene.textContent?.match(/localhost/g)).toHaveLength(2);
      expect(cutText(scene)).toEqual([]);
      // The stack of runners, open: each runner is a chip in its tray.
      await screen.getByRole("button", { name: "Show each machine on the map" }).click();
      await vi.waitFor(() => expect(scene.textContent).toContain("nasx1-ci-runner-wsl-06"));
      expect(cutText(scene)).toEqual([]);
      expect(brokenWords(scene)).toEqual([]);
      const legend = screen.getByRole("list", { name: "How to read the lines" }).element();
      expect(legend.scrollWidth).toBeLessThanOrEqual(legend.clientWidth);
    },
  );
});
