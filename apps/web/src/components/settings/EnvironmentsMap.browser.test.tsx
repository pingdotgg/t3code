import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import { Option } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { AppRouteModal } from "../AppRouteModal";
import { EnvironmentsMap } from "./EnvironmentsMap";
import { FleetDetails } from "./EnvironmentsMapDetails";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "@t3tools/client-runtime/environments-map";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
// One linked machine on the map, so a search can reach a node that is not this browser.
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [
      {
        environmentId: EnvironmentId.make("desk"),
        label: "Desk",
        displayUrl: "http://localhost:12345",
        relayManaged: false,
        entry: {
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make("desk"),
            label: "Desk",
            httpBaseUrl: "http://localhost:12345",
            wsBaseUrl: "ws://localhost:12345/ws",
          }),
          profile: Option.none(),
          enabled: true,
        },
        connection: { phase: "connected", error: null, traceId: null },
        refusedRouteIds: [],
        serverConfig: null,
      },
    ],
    presentationById: new Map(),
  }),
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

const renderSettingsMap = () =>
  render(
    <AppRouteModal label="Settings">
      <EnvironmentsMap
        onAddEnvironment={() => {}}
        renderSavedEnvironment={() => null}
        renderConnectMachine={() => null}
      />
    </AppRouteModal>,
    { router: "/settings/connections" },
  );

describe("EnvironmentsMap", () => {
  it("clears the selection on Esc before Settings closes", async () => {
    await using _screen = await renderSettingsMap();
    const settings = page.getByRole("dialog", { name: "Settings" });
    const browser = page.getByRole("button", { name: "This browser", exact: true });

    await expect.element(settings).toHaveFocus();
    await browser.click();
    await expect.element(browser).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("{Escape}");

    await expect.element(browser).toHaveAttribute("aria-pressed", "false");
    // The close would render in the same commit that cleared the selection.
    expect(settings.element()).toHaveAttribute("data-open");

    await userEvent.keyboard("{Escape}");
    await expect.element(settings).not.toBeInTheDocument();
  });

  it("clears the selection on Esc when a click does not focus the machine", async () => {
    await using _screen = await renderSettingsMap();
    // Safari leaves focus where it was when a button is clicked.
    const keepFocus = (event: MouseEvent) => event.preventDefault();
    document.addEventListener("mousedown", keepFocus, true);
    using _keepFocus = {
      [Symbol.dispose]: () => document.removeEventListener("mousedown", keepFocus, true),
    };
    const settings = page.getByRole("dialog", { name: "Settings" });
    const browser = page.getByRole("button", { name: "This browser", exact: true });

    await expect.element(settings).toHaveFocus();
    await browser.click();
    await expect.element(browser).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("{Escape}");

    await expect.element(browser).toHaveAttribute("aria-pressed", "false");
    expect(settings.element()).toHaveAttribute("data-open");
  });

  it("clears the selection on Esc from the details before Settings closes", async () => {
    await using _screen = await renderSettingsMap();
    const settings = page.getByRole("dialog", { name: "Settings" });
    const browser = page.getByRole("button", { name: "This browser", exact: true });
    const details = page.getByRole("group", { name: "Details" });

    await expect.element(settings).toHaveFocus();
    await browser.click();
    await expect.element(browser).toHaveAttribute("aria-pressed", "true");
    // Choosing a machine or link inside the details leaves focus on the panel.
    (details.element() as HTMLElement).focus();
    await userEvent.keyboard("{Escape}");

    await expect.element(browser).toHaveAttribute("aria-pressed", "false");
    expect(settings.element()).toHaveAttribute("data-open");

    await userEvent.keyboard("{Escape}");
    await expect.element(settings).not.toBeInTheDocument();
  });

  it("clears a stack's filter on Esc before Settings closes", async () => {
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [hub],
      connectMachines: [],
      now: linkedAt,
    });
    const [stack] = fleetStacks(graph, new Set());
    const onSelect = vi.fn();
    await using _screen = await render(
      <AppRouteModal label="Settings">
        <FleetDetails
          graph={graph}
          stacks={[stack!]}
          environments={[]}
          connectProblem={null}
          selection={{ kind: "stack", id: stack!.id }}
          found={null}
          onSelect={onSelect}
          onLinkFrom={() => {}}
          onLinkBack={() => {}}
          onToggleStack={() => {}}
          renderSavedEnvironment={() => null}
          renderConnectMachine={() => null}
          onAddEnvironment={() => {}}
        />
      </AppRouteModal>,
      { router: "/settings/connections" },
    );
    const settings = page.getByRole("dialog", { name: "Settings" });
    const filter = page.getByRole("searchbox", { name: "Filter these machines by name" });

    await filter.fill("vm-1");
    await expect.element(page.getByRole("status")).toHaveTextContent("2 of 10");
    await userEvent.keyboard("{Escape}");

    await expect.element(filter).toHaveValue("");
    expect(settings.element()).toHaveAttribute("data-open");
    expect(onSelect).not.toHaveBeenCalled();

    await filter.fill("vm-1");
    // An Escape that cancels an IME composition (Safari reports keyCode 229) belongs to the IME.
    for (const composition of [
      { isComposing: true, keyCode: 27 },
      { isComposing: false, keyCode: 229 },
    ]) {
      await act(() => {
        filter
          .element()
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", ...composition, bubbles: true }),
          );
      });
      await expect.element(filter).toHaveValue("vm-1");
      expect(settings.element()).toHaveAttribute("data-open");
    }

    await userEvent.keyboard("{Escape}");
    await expect.element(filter).toHaveValue("");
    await userEvent.keyboard("{Escape}");
    await expect.element(settings).not.toBeInTheDocument();
  });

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

  it("keeps the map search on Escape and Enter that belong to an IME", async () => {
    await using _screen = await renderSettingsMap();
    const settings = page.getByRole("dialog", { name: "Settings" });
    const desk = page.getByRole("button", { name: /^Desk/ });
    const mapSearch = page.getByRole("searchbox", { name: "Find a machine on the map" });

    await expect.element(mapSearch).toHaveAttribute("type", "text");
    await mapSearch.fill("Desk");

    // An Escape that cancels an IME composition belongs to the IME, not to the search.
    for (const composition of [
      { isComposing: true, keyCode: 27 },
      { isComposing: false, keyCode: 229 },
    ]) {
      await act(() => {
        mapSearch
          .element()
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", ...composition, bubbles: true }),
          );
      });
      await expect.element(mapSearch).toHaveValue("Desk");
      expect(settings.element()).toHaveAttribute("data-open");
    }

    // An Enter that confirms an IME composition belongs to the IME too.
    for (const composition of [
      { isComposing: true, keyCode: 13 },
      { isComposing: false, keyCode: 229 },
    ]) {
      await act(() => {
        mapSearch.element().dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            ...composition,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await expect.element(desk).toHaveAttribute("aria-pressed", "false");
    }

    // The same Enter outside a composition still jumps to the first match.
    await act(() => {
      mapSearch.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: false,
          keyCode: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect.element(desk).toHaveAttribute("aria-pressed", "true");

    // Jumping to the match moved focus to the node; take it back for the Escape below.
    await mapSearch.click();
    await userEvent.keyboard("{Escape}");
    await expect.element(mapSearch).toHaveValue("");
    expect(settings.element()).toHaveAttribute("data-open");

    await userEvent.keyboard("{Escape}");
    await expect.element(settings).not.toBeInTheDocument();
  });
});
