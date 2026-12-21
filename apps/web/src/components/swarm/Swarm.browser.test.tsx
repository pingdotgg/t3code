import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type AuthSessionState,
  type Swarm,
  type SwarmDetails,
  type SwarmMessage,
  type SwarmPeer,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { act, render } from "../../../test/render";
import { SidebarChromeHeader } from "../sidebar/SidebarChrome";
import { SidebarThreadHeader } from "../sidebar/SidebarThreadHeader";
import { Sidebar, SidebarGroup, SidebarProvider } from "../ui/sidebar";
import { SidebarSwarms } from "./SidebarSwarms";
import { SwarmPage } from "./SwarmPage";

const environmentId = EnvironmentId.make("desktop");
const swarmId = "routes";
const at = (minute: number) => new Date(Date.UTC(2026, 10, 2, 14, minute)).toISOString();
const swarm: Swarm = {
  swarmId,
  projectId: ProjectId.make("atlas"),
  coordinatorThreadId: ThreadId.make("planner"),
  title: "Route planner",
  baseBranch: "main",
  baseCommit: "fc31add",
  status: "active",
  createdAt: at(0),
  settledAt: null,
  stallTimeoutSeconds: 600,
  goal: {
    summary: "Show the fastest cycling route across the river.",
    checklist: [
      { text: "Connect the routing service", done: true },
      { text: "Draw the route at both zoom levels", done: true },
      { text: "Verify the detour when the bridge closes", done: false },
    ],
  },
};
function peer(
  name: string,
  model: string,
  account: string,
  state: SwarmPeer["state"],
  total: number,
  percent: number,
): SwarmPeer {
  const inherit = name === "review" || name === "metrics";
  return {
    name,
    swarmId,
    threadId: ThreadId.make("thread-" + name),
    brief: name,
    spawnedBy: "coordinator",
    providerInstanceId: ProviderInstanceId.make(account),
    model,
    options: [{ id: "reasoningEffort", value: "high" }],
    environmentId: name === "map" ? EnvironmentId.make("studio") : environmentId,
    workspaceMode: inherit ? "inherit" : "worktree",
    worktreePath: inherit ? null : "/work/" + name,
    branch: inherit ? null : "feat/" + name,
    state,
    lastError: state === "error" ? "Request timed out" : null,
    lastReadSeq: 1,
    joinedAt: at(1),
    killedAt: state === "killed" ? at(12) : null,
    tokens: { input: total - 400, output: 400, total, status: "complete" },
    quota: {
      checkedAt: at(5),
      windows: [
        {
          id: "week",
          kind: "weekly",
          label: "Weekly",
          status: "available",
          resetAt: null,
          usedPercent: percent,
        },
      ],
    },
  };
}
const peers = [
  peer("routing", "GPT-5.5", "Codex-Work", "working", 32140, 27),
  peer("map", "Opus 4.8", "Claude-Design", "waiting", 12390, 42),
  peer("review", "Gemini 3.1 Pro", "Gemini-QA", "error", 8500, 18),
  peer("metrics", "GPT-5.4 mini", "Codex-Tools", "killed", 1920, 12),
];
const notice =
  "All worktrees retained. force: true stops working peers and deletes dirty worktrees. Local branches remain.";
const pr = "https://github.com/atlas/routes/pull/42";
function mapPreview(zoom: number) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">
 <rect width="320" height="180" fill="#243036"/><g transform="translate(160 90) scale(${zoom}) translate(-160 -90)">
 <path d="M0 0H120L102 52H0 M210 100H320V180H250Z" fill="#254138"/>
 <path stroke="#285778" stroke-width="26" fill="none" d="M154 -30 Q92 46 154 92 T175 210"/>
 <path stroke="#586466" stroke-width="4" fill="none" d="M-20 62H181L215 8 M0 133H98L146 80H340 M67 -20V200 M265 -20V200 M0 98H101L125 65 M107 200L245 24H350"/>
 <path stroke="#69adff" stroke-width="6" fill="none" d="M34 133H98L146 80H265V36"/>
 <g fill="#e1efff" stroke="#408bef" stroke-width="4"><circle cx="34" cy="133" r="7"/><circle cx="265" cy="36" r="7"/></g>
 </g></svg>`;
  return "data:image/svg+xml," + encodeURIComponent(svg);
}
function message(
  seq: number,
  author: string,
  text: string,
  extra: Partial<SwarmMessage> = {},
): SwarmMessage {
  return {
    id: "m" + seq,
    swarmId,
    seq,
    author,
    text,
    createdAt: at(seq * 2),
    kind: "message",
    mentions: [],
    wake: [],
    steer: [],
    ...extra,
  };
}
const board = [
  message(
    1,
    "coordinator",
    "@everyone Use the east bridge for the first pass. Check both zoom levels before review.",
    { mentions: ["everyone"], wake: ["routing", "map", "review"] },
  ),
  message(
    2,
    "routing",
    "The routing service now returns a second option when a bridge is closed.",
    { attachments: [{ commit: "ac4f372" }, { pr }] },
  ),
  message(
    3,
    "map",
    "@routing The new path lines up with the bike lane. Here are the two zoom levels.",
    { mentions: ["routing"], attachments: [{ image: mapPreview(1) }, { image: mapPreview(1.45) }] },
  ),
  message(4, "review", "@coordinator The bridge closure request timed out.", {
    kind: "error",
    mentions: ["coordinator"],
    wake: ["coordinator"],
  }),
  message(
    5,
    "coordinator",
    "@coordinator routing is working without new run activity for 600 seconds. stallTimeoutSeconds=600. 0 disables stall alerts.",
    { kind: "system", mentions: ["coordinator"], wake: ["coordinator"] },
  ),
  message(6, "user", "@map Keep the wider view. I can see the approach on both banks.", {
    mentions: ["map"],
    wake: ["map"],
    steer: ["routing"],
  }),
  message(7, "routing", "Retrying the closure check with the latest map data."),
];
function setup({
  empty = false,
  readOnly = false,
  initial = board,
}: { empty?: boolean; readOnly?: boolean; initial?: SwarmMessage[] } = {}) {
  using stack = new DisposableStack();
  const messages = [...initial];
  let current: SwarmDetails = {
    swarm,
    peers,
    tokens: { total: 54950, input: 53350, output: 1600, status: "complete" },
    latestSeq: messages.length,
  };
  const updates = Atom.make(AsyncResult.success<{ swarmId: string | null }>({ swarmId: null }));
  const details = Atom.make((get) => {
    get(updates);
    return AsyncResult.success(current);
  });
  const list = Atom.make((get) => {
    get(updates);
    return AsyncResult.success<readonly Swarm[]>(empty ? [] : [current.swarm]);
  });
  const allowed = Atom.make(!readOnly);
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthOrchestrationReadScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  stack.use(vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(session));
  stack.use(vi.spyOn(serverEnvironment, "swarmUpdates").mockReturnValue(updates));
  stack.use(vi.spyOn(serverEnvironment, "swarmList").mockReturnValue(list));
  stack.use(vi.spyOn(serverEnvironment, "swarmDetails").mockReturnValue(details));
  const read = stack.use(
    vi
      .spyOn(serverEnvironment, "swarmRead")
      .mockImplementation(({ input: { afterSeq = 0, limit = 50 } }) => {
        const rows = messages.slice(afterSeq, afterSeq + limit);
        const nextSeq = rows.at(-1)?.seq ?? afterSeq;
        return Atom.make(
          AsyncResult.success({ messages: rows, nextSeq, hasMore: nextSeq < messages.length }),
        );
      }),
  );
  stack.use(vi.spyOn(serverEnvironment.swarmControl, "permissionAtom").mockReturnValue(allowed));
  stack.use(vi.spyOn(serverEnvironment.swarmPost, "permissionAtom").mockReturnValue(allowed));
  const publish = (next: SwarmDetails) => {
    current = next;
    empty = false;
    appAtomRegistry.set(updates, AsyncResult.success({ swarmId }));
  };
  const append = (newMessages: SwarmMessage[]) => {
    messages.push(...newMessages);
    publish({ ...current, latestSeq: messages.length });
  };
  const post = stack.use(
    vi.spyOn(serverEnvironment.swarmPost, "run").mockImplementation((_, { input }) => {
      const live = [
        "coordinator",
        ...current.peers.filter((p) => p.state !== "killed").map((p) => p.name),
      ];
      const next = message(messages.length + 1, "user", input.text, {
        wake: input.wake?.includes("everyone") ? live : (input.wake ?? []),
        steer: input.steer?.includes("everyone") ? live : (input.steer ?? []),
      });
      append([next]);
      return Effect.succeed(next);
    }),
  );
  const forceReply = Promise.withResolvers<void>();
  const control = stack.use(
    vi.spyOn(serverEnvironment.swarmControl, "run").mockImplementation((_, { input }) => {
      if (input.action === "settle" && !input.force)
        return Effect.succeed({
          ...current,
          notice,
          stranded: [
            {
              name: "routing",
              branch: "feat/routing",
              worktreePath: "/work/routing",
              working: true,
              dirty: true,
              unmerged: false,
            },
            {
              name: "map",
              branch: "feat/map",
              worktreePath: "/work/map",
              working: false,
              dirty: false,
              unmerged: true,
            },
          ],
        });
      const updated: SwarmDetails = {
        ...current,
        peers: current.peers.map((p) => (p.name === input.name ? { ...p, state: "killed" } : p)),
        swarm: {
          ...current.swarm,
          status: input.action === "settle" ? "settled" : "active",
          stallTimeoutSeconds: input.stallTimeoutSeconds ?? current.swarm.stallTimeoutSeconds,
        },
      };
      return Effect.promise(async () => {
        if (input.force) await forceReply.promise;
        publish(updated);
        return updated;
      });
    }),
  );
  const dispose = stack.move();
  return {
    post,
    allowed,
    control,
    forceReply,
    read,
    append,
    publish,
    current,
    [Symbol.dispose]: () => dispose.dispose(),
  };
}

function Desktop() {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <SidebarProvider className="h-dvh">
        <Sidebar collapsible="none">
          <SidebarChromeHeader isElectron={false} />
          <SidebarGroup>
            <SidebarThreadHeader
              hasProjects
              projectScope={null}
              onNewThread={vi.fn()}
              newThreadDisabled={false}
              newThreadShortcutLabel={null}
              newThreadInProjectShortcutLabel={null}
              showNewThreadInProjectHint={false}
              searchInputRef={{ current: null }}
              searchQuery=""
              onSearchQueryChange={vi.fn()}
              onSearchFocus={vi.fn()}
              onSearchKeyDown={vi.fn()}
              isSearching={false}
              searchResultCount={0}
              activeSearchResultIndex={-1}
              onClearSearch={vi.fn()}
            />
            <SidebarSwarms environmentId={environmentId} />
          </SidebarGroup>
        </Sidebar>
        <SwarmPage environmentId={environmentId} swarmId={swarmId} />
      </SidebarProvider>
    </RegistryContext.Provider>
  );
}

async function capture(name: string, root: HTMLElement) {
  if (import.meta.env.VITE_SWARM_UI_SCREENSHOTS !== "1") return;
  await document.fonts.ready;
  await Promise.all(Array.from(root.querySelectorAll("img"), (img) => img.decode()));
  await page.screenshot({ path: "__screenshots__/swarm-" + name + ".png", animations: "disabled" });
}

it("adds no empty group, opens a swarm and follows a remote peer to its thread", async () => {
  using fixture = setup({ empty: true });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SidebarSwarms environmentId={environmentId} />
    </RegistryContext.Provider>,
  );
  expect(screen.container.textContent).toBe("");
  await act(() => fixture.publish(fixture.current));
  const toggle = screen.getByRole("button", { name: "Peers in Route planner" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("map", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("link", { name: /Route planner/ }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/swarms/routes"));
  expect(screen.router?.state.location.search.env).toBe("desktop");
  await toggle.click();
  const link = screen.getByRole("link", { name: /map.*Waiting/i });
  await expect.element(link).toHaveAttribute("href", "/studio/thread-map");
  await link.click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/studio/thread-map"));
  await toggle.click();
  await expect.element(link).not.toBeInTheDocument();
});

it("links roster references across environments without delivering a passive mention", async () => {
  using fixture = setup({
    initial: [
      message(1, "routing", "@MAP Ask @coordinator about @everyone and @unknown. mail@map.dev", {
        mentions: ["map", "coordinator", "everyone", "unknown"],
      }),
    ],
  });
  await using screen = await render(<Desktop />);
  const messages = screen.getByRole("list", { name: "Messages" });
  const remote = messages.getByRole("link", { name: "@MAP", exact: true });
  await expect.element(remote).toHaveAttribute("href", "/studio/thread-map");
  await expect
    .element(messages.getByRole("link", { name: "@coordinator" }))
    .toHaveAttribute("href", "/desktop/planner");
  expect(messages.element().querySelectorAll("a")).toHaveLength(2);
  await remote.click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/studio/thread-map"));
  const composer = screen.getByRole("textbox", { name: "Message the swarm" });
  await screen.getByRole("button", { name: "Mention" }).click();
  await page.getByRole("menuitem", { name: "@map", exact: true }).click();
  await expect.element(composer).toHaveValue("@map ");
  await composer.fill("@map and @everyone are references");
  await userEvent.keyboard("{Enter}");
  await expect.element(composer).toHaveValue("");
  expect(fixture.post).toHaveBeenCalledWith(expect.anything(), {
    environmentId,
    input: { swarmId, text: "@map and @everyone are references", wake: [], steer: [] },
  });
  await expect.element(messages.getByText(/^Wake |^Steer /)).not.toBeInTheDocument();
});

async function chooseRecipients(mode: "Wake" | "Steer", ...names: string[]) {
  await page.getByRole("button", { name: mode }).click();
  for (const name of names) {
    await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
  }
  await userEvent.keyboard("{Escape}");
}

it("excludes killed peers and moves an individual out of a broadcast without double delivery", async () => {
  using fixture = setup();
  await using screen = await render(<Desktop />);
  const composer = screen.getByRole("textbox", { name: "Message the swarm" });
  await screen.getByRole("button", { name: "Wake", exact: true }).click();
  await expect
    .element(page.getByRole("menuitemcheckbox", { name: "metrics" }))
    .not.toBeInTheDocument();
  await page.getByRole("menuitemcheckbox", { name: "everyone" }).click();
  await expect.element(page.getByRole("menuitemcheckbox", { name: "coordinator" })).toBeChecked();
  await userEvent.keyboard("{Escape}");
  await chooseRecipients("Steer", "routing");
  await composer.fill("Reroute the crossing");
  await userEvent.keyboard("{Enter}");
  await expect.element(composer).toHaveValue("");
  expect(fixture.post.mock.calls[0]?.[1].input).toEqual({
    swarmId,
    text: "Reroute the crossing",
    wake: ["coordinator", "map", "review"],
    steer: ["routing"],
  });
  await chooseRecipients("Steer", "everyone");
  await composer.fill("Stop the rollout");
  await userEvent.keyboard("{Enter}");
  await expect.element(composer).toHaveValue("");
  expect(fixture.post.mock.calls[1]?.[1].input).toEqual({
    swarmId,
    text: "Stop the rollout",
    wake: [],
    steer: ["everyone"],
  });
  await expect.element(screen.getByText("Steer coordinator, routing, map, review")).toBeVisible();
});

it("shows attachments and alerts, posts explicit delivery and protects stranded work", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const dark = document.documentElement.classList.contains("dark");
  const settings = getClientSettings();
  await using _restore = {
    async [Symbol.asyncDispose]() {
      __setClientSettingsForTests(settings);
      document.documentElement.classList.toggle("dark", dark);
      await page.viewport(viewport.width, viewport.height);
    },
  };
  await page.viewport(1280, 800);
  __setClientSettingsForTests({ ...settings, environmentIdentificationMode: "none" });
  document.documentElement.classList.add("dark");
  using fixture = setup();
  await using screen = await render(<Desktop />, { router: "/swarms/routes?env=desktop" });
  await screen.getByRole("button", { name: "Peers in Route planner" }).click();
  const messages = screen.getByRole("list", { name: "Messages" });
  await expect.element(messages.getByText("@everyone", { exact: true })).toBeVisible();
  await expect
    .element(messages.getByRole("link", { name: "@routing" }))
    .toHaveAttribute("href", "/desktop/thread-routing");
  await expect.element(messages.getByText("Wake map", { exact: true })).toBeVisible();
  await expect.element(messages.getByText("Steer routing", { exact: true })).toBeVisible();
  await expect.element(messages.getByText("ac4f372")).toBeVisible();
  await expect.element(messages.getByRole("link", { name: pr })).toHaveAttribute("href", pr);
  await expect.element(messages.getByText(/bridge closure request/)).toBeVisible();
  await expect.element(messages.getByText(/stallTimeoutSeconds=600/)).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /routing.*Working/ })).toBeVisible();
  await vi.waitFor(() => expect(messages.element().querySelectorAll("img")).toHaveLength(2));
  const composer = screen.getByRole("textbox", { name: "Message the swarm" });
  await screen.getByRole("button", { name: "Mention" }).click();
  await page.getByRole("menuitem", { name: "@everyone" }).click();
  await expect.element(composer).toHaveValue("@everyone ");
  await chooseRecipients("Wake", "routing");
  await chooseRecipients("Steer", "map");
  await composer.fill("@everyone Please check the detour before merging.");
  await capture("board", screen.container);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(fixture.post).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: {
        swarmId,
        text: "@everyone Please check the detour before merging.",
        wake: ["routing"],
        steer: ["map"],
      },
    }),
  );
  await expect.element(composer).toHaveValue("");
  await expect.element(messages.getByText(/Please check the detour/)).toBeVisible();
  await expect.element(messages.getByText("Wake routing", { exact: true })).toBeVisible();
  await expect.element(messages.getByText("Steer map", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Wake", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Steer", exact: true })).toBeVisible();

  await screen.getByRole("tab", { name: "Overview" }).click();
  const table = screen.getByRole("table", { name: "Peers" });
  await expect.element(table).toBeVisible();
  expect(getComputedStyle(table.element()).tableLayout).toBe("fixed");
  expect(table.element().textContent).toContain("Codex-Work");
  expect(table.element().textContent).toContain("Claude-Design");
  await expect.element(table.getByText("Weekly 27%")).toBeVisible();
  await expect.element(table.getByText("Request timed out")).toBeVisible();
  await expect.element(table.getByText("54,950")).toBeVisible();
  await expect
    .element(table.getByRole("link", { name: "map" }))
    .toHaveAttribute("href", "/studio/thread-map");
  await expect.element(screen.getByText("Connect the routing service")).toBeVisible();
  await expect.element(table.getByRole("button", { name: "Kill metrics" })).not.toBeInTheDocument();
  const strip = screen.getByRole("region", { name: "Screenshots" });
  await vi.waitFor(() => expect(strip.element().querySelectorAll("img")).toHaveLength(2));
  expect(strip.element().getBoundingClientRect().top).toBeCloseTo(
    table.element().getBoundingClientRect().bottom,
    0,
  );
  await capture("overview", screen.container);
  const settle = screen.getByRole("button", { name: "Settle", exact: true });
  await settle.click();
  const warning = screen.getByRole("alert");
  await expect.element(warning.getByText(notice)).toBeVisible();
  expect(warning.element().textContent).toContain("feat/routing");
  expect(warning.element().textContent).toContain("Dirty, Working");
  expect(warning.element().textContent).toContain("feat/map");
  expect(warning.element().textContent).toContain("Unmerged");
  await capture("settle", screen.container);
  await warning.getByRole("button", { name: "Cancel" }).click();
  await expect.element(warning).not.toBeInTheDocument();
  expect(fixture.control).toHaveBeenCalledTimes(1);
  await settle.click();
  await warning.getByRole("button", { name: "Force settle" }).click();
  await expect.element(warning.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await expect.element(warning.getByRole("button", { name: "Force settle" })).toBeDisabled();
  fixture.forceReply.resolve();
  await expect.element(screen.getByText("Settled", { exact: true })).toBeVisible();
  expect(fixture.control.mock.calls.map(([, target]) => target.input)).toEqual([
    { swarmId, action: "settle" },
    { swarmId, action: "settle" },
    { swarmId, action: "settle", force: true },
  ]);
  await expect.element(screen.getByRole("button", { name: /Settled swarms/ })).toBeVisible();
});

it("keeps a failed draft through tab changes and temporary permission loss", async () => {
  using fixture = setup();
  fixture.post.mockReturnValueOnce(
    Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Unknown swarm recipient",
      }),
    ),
  );
  await using screen = await render(<Desktop />);
  const composer = screen.getByRole("textbox", { name: "Message the swarm" });
  await chooseRecipients("Wake", "coordinator");
  await composer.fill("@map Check the crossing");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Unknown swarm recipient");
  await screen.getByRole("tab", { name: "Overview" }).click();
  await act(() => appAtomRegistry.set(fixture.allowed, false));
  await screen.getByRole("tab", { name: "Board" }).click();
  await expect.element(composer).toHaveValue("@map Check the crossing");
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  await act(() => appAtomRegistry.set(fixture.allowed, true));
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.element(composer).toHaveValue("");
  expect(fixture.post).toHaveBeenCalledTimes(2);
  expect(fixture.post.mock.calls[1]?.[1].input.wake).toEqual(["coordinator"]);
});

it("changes the watchdog and kills only the named peer", async () => {
  using fixture = setup();
  await using screen = await render(<Desktop />);
  await screen.getByRole("button", { name: "Watchdog 600s" }).click();
  await page.getByRole("spinbutton").fill("90");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await screen.getByRole("button", { name: "Watchdog 90s" }).click();
  await page.getByRole("button", { name: "Off", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Watchdog Off" })).toBeVisible();
  await screen.getByRole("tab", { name: "Overview" }).click();
  await screen.getByRole("button", { name: "Kill review" }).click();
  await expect.element(screen.getByRole("button", { name: "Kill review" })).not.toBeInTheDocument();
  expect(fixture.control.mock.calls.map(([, target]) => target.input)).toEqual([
    { action: "configure", swarmId, stallTimeoutSeconds: 90 },
    { action: "configure", swarmId, stallTimeoutSeconds: 0 },
    { action: "kill", name: "review", swarmId },
  ]);
});

it("keeps history on live catch-up and withholds mutations without permission", async () => {
  const batch = (start: number) =>
    Array.from({ length: 51 }, (_, i) => message(start + i, "map", "Update " + (start + i)));
  using fixture = setup({ initial: batch(1), readOnly: true });
  await using screen = await render(<Desktop />);
  const messages = screen.getByRole("list", { name: "Messages" });
  await expect.element(messages.getByText("Update 51", { exact: true })).toBeInTheDocument();
  await expect.element(messages.getByText("Update 1", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Load earlier messages" }).click();
  await expect.element(messages.getByText("Update 1", { exact: true })).toBeInTheDocument();
  await act(() => fixture.append(batch(52)));
  await screen.getByRole("button", { name: "Load later messages" }).click();
  await vi.waitFor(() => expect(messages.element().children).toHaveLength(102));
  expect(messages.element().firstElementChild?.textContent).toContain("Update 1");
  expect(messages.element().lastElementChild?.textContent).toContain("Update 102");
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Settle" })).toBeDisabled();
  await screen.getByRole("tab", { name: "Overview" }).click();
  await expect.element(screen.getByRole("button", { name: /Kill/ })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("region", { name: "Screenshots" })).not.toBeInTheDocument();
});
