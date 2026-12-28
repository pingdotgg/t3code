import { RegistryContext } from "@effect/atom-react";
import { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type BotComputerStatusResponse } from "@t3tools/contracts/botComputers";
import { type TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  BRYANT_PUBKEY,
  createSidebarTestRegistry,
  makeTestStatus,
  makeTestThreadShell,
  ME_PUBKEY,
  TEST_ENV_ID,
} from "../sidebar/sidebarTestFixtures";
import { resetSplitViewStoreForTests, useSplitViewStore } from "../../splitViewStore";
import { BotComputerPage } from "../bots/BotComputerTab";
import { CommsCompliance } from "../comms/CommsTabs";
import { SidebarProvider } from "../ui/sidebar";
import { WorkspaceSplitHost } from "./WorkspaceSplitHost";
import { paneTargetKey, type PaneTarget } from "./paneTargets";

function makeOverview(): TeamRelayChatOverview {
  return {
    me: ME_PUBKEY,
    confidentialMode: false,
    channels: [
      {
        groupId: "engineering",
        name: "engineering",
        kind: "public",
        member: true,
        members: [ME_PUBKEY, BRYANT_PUBKEY],
        lastActivityAt: 200,
        unreadCount: 0,
        mentionCount: 0,
      },
    ],
    confidentialPeers: [],
    people: [
      { pubkey: ME_PUBKEY, displayName: "Me" },
      { pubkey: BRYANT_PUBKEY, displayName: "Bryant Stephens" },
    ],
  };
}

function awakeComputerStatus(): BotComputerStatusResponse {
  return {
    botName: "Ops Bot",
    status: {
      state: "awake",
      gcpZone: "us-central1-a",
      gcpInstanceName: "ops-vm-1",
      lastUsedAt: Date.UTC(2026, 11, 5, 12, 0, 0),
      error: null,
      activeViewers: [],
      lease: null,
      activeCodingRunCount: 0,
    },
    rights: {
      watch: true,
      control: true,
      setAccess: false,
      make: true,
      rebuildOrDelete: false,
    },
  };
}

function setup() {
  localStorage.clear();
  sessionStorage.clear();
  document.getElementById("workspace-visibility-alerts")?.remove();
  resetSplitViewStoreForTests();
  return createSidebarTestRegistry({
    status: makeTestStatus("admin", { complianceOfficer: true }),
    overview: makeOverview(),
    threads: [
      makeTestThreadShell(1, "Fix auth bug"),
      {
        ...makeTestThreadShell(2, "Deleted thread"),
        id: ThreadId.make("deleted-thread-404"),
        deletedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      },
    ],
    botsEnabled: true,
  });
}

describe("SplitResilienceAndResponsive (Stream S2)", () => {
  it("shows inline recovery for unavailable/revoked/deleted panes without disrupting sibling panes", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const thread1Path = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <SidebarProvider>
          <WorkspaceSplitHost
            renderPaneBody={(target: PaneTarget) => {
              if (target.kind === "thread" && target.threadId === ThreadId.make("thread-1")) {
                return <div data-testid="healthy-sibling">Healthy Code Thread</div>;
              }
              return undefined;
            }}
          />
        </SidebarProvider>
      </RegistryContext>,
      { router: thread1Path },
    );

    await expect.element(screen.getByTestId("healthy-sibling")).toBeVisible();

    // Open a deleted thread on the same environment in Pane 2 -> inline recovery card
    useSplitViewStore.getState().openBeside({
      kind: "thread",
      environmentId: TEST_ENV_ID,
      threadId: ThreadId.make("deleted-thread-404"),
    });
    await expect.element(screen.getByText(/no longer available/i)).toBeVisible();
    // Sibling pane remains completely intact
    await expect.element(screen.getByTestId("healthy-sibling")).toBeVisible();

    // Open a revoked/removed Messaging channel in Pane 3 -> inline access-lost recovery card
    useSplitViewStore.getState().openBeside({
      kind: "messaging-chat",
      environmentId: TEST_ENV_ID,
      conversationKey: "g:revoked-channel",
    });
    await expect.element(screen.getByText(/no longer have access/i)).toBeVisible();
    await expect.element(screen.getByTestId("healthy-sibling")).toBeVisible();

    // Open a thread on an offline/unknown environment in Pane 4 -> inline offline recovery card
    useSplitViewStore.getState().openBeside({
      kind: "thread",
      environmentId: EnvironmentId.make("offline-server"),
      threadId: ThreadId.make("remote-thread"),
    });
    await expect.element(screen.getByText("Environment offline")).toBeVisible();
    await expect.element(screen.getByTestId("healthy-sibling")).toBeVisible();
  });

  it("enforces at most 1 live noVNC stream across bot-computer split panes", async () => {
    using env = setup();
    const realFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("trusphere.example/api/v1/bots/")) {
        const body = url.endsWith("/coding-runs")
          ? { success: true, data: [] }
          : { success: true, data: awakeComputerStatus() };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(input, init);
    });
    const RealWebSocket = globalThis.WebSocket;
    class StubScreenWebSocket extends EventTarget {
      readonly url: string;
      binaryType: BinaryType = "blob";
      readyState = 1;
      constructor(url: string | URL) {
        super();
        this.url = typeof url === "string" ? url : url.toString();
      }
      close() {
        this.readyState = 3;
      }
      send() {}
    }
    const PatchedWebSocket = function (url: string | URL, protocols?: string | string[]) {
      const target = typeof url === "string" ? url : url.toString();
      if (target.includes("trusphere.example/")) {
        return new StubScreenWebSocket(url);
      }
      return new RealWebSocket(url, protocols);
    } as unknown as typeof WebSocket;
    Object.assign(PatchedWebSocket, {
      CONNECTING: RealWebSocket.CONNECTING,
      OPEN: RealWebSocket.OPEN,
      CLOSING: RealWebSocket.CLOSING,
      CLOSED: RealWebSocket.CLOSED,
    });
    globalThis.WebSocket = PatchedWebSocket;
    using _restoreWebSocket = {
      [Symbol.dispose]: () => {
        globalThis.WebSocket = RealWebSocket;
      },
    };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const botA = BotId.make("bot-comp-a");
    const botB = BotId.make("bot-comp-b");
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <WorkspaceSplitHost
          renderPaneBody={(target) =>
            target.kind === "bot-computer" ? (
              <BotComputerPage trusphereBotId={target.botId} embedded />
            ) : undefined
          }
        />
      </RegistryContext>,
      { router: `/bots/trusphere/${botA}/computer` },
    );

    useSplitViewStore.getState().openBeside({ kind: "bot-computer", botId: botB });

    // Wait for both computer panes to load in status-first mode (0 streams initially)
    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: "Watch screen" }).elements()).toHaveLength(2);
    });
    expect(screen.container.querySelectorAll("[data-bot-computer-viewer]")).toHaveLength(0);

    // Start watching Pane A
    const watchButtons = screen.getByRole("button", { name: "Watch screen" }).elements();
    await userEvent.click(watchButtons[0]!);
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("[data-bot-computer-viewer]")).toHaveLength(1);
    });

    // Start watching Pane B -> stops Pane A's stream so only 1 live noVNC viewer is mounted
    const paneBWatch = screen.getByRole("button", { name: "Watch screen" }).elements()[0]!;
    await userEvent.click(paneBWatch);
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("[data-bot-computer-viewer]")).toHaveLength(1);
    });
    await expect.element(screen.getByText(/Stream moved to another pane/i)).toBeVisible();
  });

  it("collapses to 1 pane + PaneSwitcherStrip at 768-1023px, restores columns at 1440px, hides split chrome below 768px, and fires aria-live announcements", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const thread1Path = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <WorkspaceSplitHost
          renderPaneBody={(target) => (
            <div data-testid={`responsive-pane-${paneTargetKey(target)}`}>{target.kind}</div>
          )}
        />
      </RegistryContext>,
      { router: thread1Path },
    );

    useSplitViewStore.getState().openBeside({
      kind: "messaging-chat",
      environmentId: TEST_ENV_ID,
      conversationKey: "g:engineering",
    });

    // Wide (1440px): both panes mounted side by side, no PaneSwitcherStrip
    await expect
      .element(screen.getByTestId(`responsive-pane-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();
    await expect
      .element(screen.getByTestId(`responsive-pane-messaging-chat:${TEST_ENV_ID}:g:engineering`))
      .toBeVisible();
    expect(screen.container.querySelector("[data-pane-switcher-strip]")).toBeNull();

    // Screen-reader aria-live region receives announcement
    await vi.waitFor(() => {
      const liveRegion = document.getElementById("workspace-visibility-alerts");
      expect(liveRegion?.textContent?.trim().length ?? 0).toBeGreaterThan(0);
    });

    // Resize to intermediate (900px): collapses to 1 pane (>= 420px) + PaneSwitcherStrip
    await page.viewport(900, 800);
    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-pane-switcher-strip]")).not.toBeNull();
    });
    const visiblePanesAt900 = screen.container.querySelectorAll("[data-workspace-pane]");
    expect(visiblePanesAt900).toHaveLength(1);
    expect(visiblePanesAt900[0]!.getBoundingClientRect().width).toBeGreaterThanOrEqual(420);

    // Resize to narrow (< 768px): hides PaneSwitcherStrip and split chrome
    await page.viewport(640, 800);
    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-pane-switcher-strip]")).toBeNull();
    });
    expect(screen.container.querySelectorAll("[data-split-pane-divider]")).toHaveLength(0);

    // Widen back to 1440px: restores exact 2-column split layout
    await page.viewport(1440, 900);
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("[data-workspace-pane]")).toHaveLength(2);
    });
    expect(screen.container.querySelector("[data-pane-switcher-strip]")).toBeNull();
  });

  it("wipes only the compliance pane on step-up expiry without disturbing sibling panes", async () => {
    using _env = setup();
    const expiredStatus = {
      ...makeTestStatus("admin", { complianceOfficer: true }),
      complianceSession: {
        sessionId: "client-mine",
        startedAt: "2026-01-01T00:00:00Z",
        expiresAt: "2020-01-01T00:00:00Z",
      },
    };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const thread1Path = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;
    await using screen = await render(
      <RegistryContext value={_env.registry}>
        <WorkspaceSplitHost
          renderPaneBody={(target) =>
            target.kind === "messaging-manage" && target.tab === "compliance" ? (
              <CommsCompliance environmentId={TEST_ENV_ID} status={expiredStatus} />
            ) : (
              <div data-testid="sibling-code-pane">Sibling Code Pane</div>
            )
          }
        />
      </RegistryContext>,
      { router: thread1Path },
    );

    useSplitViewStore.getState().openBeside({
      kind: "messaging-manage",
      environmentId: TEST_ENV_ID,
      tab: "compliance",
    });

    await expect.element(screen.getByText(/Start a compliance session/i)).toBeVisible();
    await expect.element(screen.getByTestId("sibling-code-pane")).toBeVisible();
  });
});
