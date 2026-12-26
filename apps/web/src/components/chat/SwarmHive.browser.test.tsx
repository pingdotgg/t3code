import styles from "./hive.module.css";
import { NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import appCss from "../../index.css?inline";
import { render } from "../../../test/render";
import { HiveTimeline } from "./SwarmHive";
import { workerHiveEvents, type HiveEvent, type SwarmPlan } from "./swarmHiveModel";

it("shows searchable delegate updates on the Board", async () => {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const events = workerHiveEvents(
    [
      {
        id: NodeId.make("review"),
        childThreadId: ThreadId.make("delegate-review"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        title: "Review",
        prompt: "Private assignment",
        status: "completed",
        progress: "Checked the parser",
        result: "All 12 tests passed",
        startedAt: DateTime.makeUnsafe(1000),
        updatedAt: DateTime.makeUnsafe(2000),
        completedAt: DateTime.makeUnsafe(3000),
      },
    ],
    () => "Reviewer",
    "Agent",
  );
  await using screen = await render(
    <HiveTimeline live={events} title="Delegates" onOpenWorker={() => {}} />,
  );
  await screen.getByRole("button", { name: /Board/ }).click();
  await page.screenshot({ path: "__screenshots__/delegate-board.png" });
  await expect.element(screen.getByText("Checked the parser")).toBeVisible();
  await expect.element(screen.getByText("All 12 tests passed")).toBeVisible();
  expect(screen.getByText("Reviewer").elements().length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("Private assignment").elements()).toHaveLength(0);
  await screen.getByRole("searchbox", { name: "Search board" }).fill("parser");
  await expect.element(screen.getByText("All 12 tests passed")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Checked the parser")).toBeVisible();
});

it("renders Overview, Board, Members, and Graph (Hive + Mentions) with replay freeze and hex inspection", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());

  const recon = {
    id: "recon",
    name: "@recon",
    role: "worker",
    threadId: ThreadId.make("recon"),
  };
  const porter = {
    id: "porter",
    name: "@porter",
    role: "worker",
    threadId: ThreadId.make("porter"),
  };
  const qa = {
    id: "verifier",
    name: "@verifier",
    role: "verifier",
    threadId: ThreadId.make("verifier"),
  };

  const plan: SwarmPlan = {
    title: "OMP upstream update & patch port",
    goalTitle: "Update OMP with Ultra provider and patches",
    goalLine: "Port active mods onto latest upstream OMP, verify, then activate.",
    tasks: {
      recon: "Fetch upstream tag and classify active Tier A mods",
      porter: "Port mods, build native addon, stage release",
      verifier: "Verify staged release, contract tests, and health",
    },
    threads: [
      {
        id: "t-port",
        title: "Upstream recon and patch port",
        goal: "Isolate latest upstream release with Google AI Ultra and port all active mods.",
        tasks: ["recon", "porter"],
      },
      {
        id: "t-verify",
        title: "Pre-activation verification",
        goal: "Prove staged snapshot contracts, native build and extension health before cutover.",
        tasks: ["verifier"],
      },
    ],
  };

  const events: HiveEvent[] = [
    { id: "s1", at: 1_000, change: { kind: "status", members: [recon], status: "running" } },
    { id: "s2", at: 2_000, change: { kind: "status", members: [porter], status: "waiting" } },
    { id: "s3", at: 3_000, change: { kind: "status", members: [qa], status: "waiting" } },
    {
      id: "t1",
      at: 4_000,
      change: {
        kind: "tool",
        from: recon,
        title: "List worktrees and active commits",
        waiting: false,
      },
    },
    {
      id: "p1",
      at: 5_000,
      change: {
        kind: "post",
        from: null,
        mentions: ["recon", "porter"],
        channel: "main",
        text: "@recon @porter Start upstream recon and patch port.",
      },
    },
    {
      id: "p2",
      at: 6_000,
      change: {
        kind: "post",
        from: qa,
        mentions: ["porter"],
        channel: "main",
        text: "@porter Changes requested on native build.",
      },
    },
  ];

  const open = vi.fn();
  const view = (live: HiveEvent[], defaultTab: "overview" | "graph" = "overview") => (
    <div className="max-w-2xl bg-background p-4 text-foreground">
      <HiveTimeline live={live} plan={plan} defaultTab={defaultTab} onOpenWorker={open} />
    </div>
  );

  // 1. Starting state
  await using screen = await render(view([]));
  await expect.element(screen.getByText("Your swarm is starting")).toBeVisible();

  // 2. Active Overview state
  await screen.rerender(view(events));
  await expect
    .element(screen.getByText("Update OMP with Ultra provider and patches"))
    .toBeVisible();
  await expect.element(screen.getByText("Upstream recon and patch port")).toBeVisible();
  await expect.element(screen.getByText("Pre-activation verification")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/swarm-overview.png" });

  // 3. Board tab + search & verifier filter
  await screen.getByRole("button", { name: /^Board/ }).click();
  await expect.element(screen.getByText(/Changes requested on native build/)).toBeVisible();
  await expect.element(screen.getByText("Verifier finding")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/swarm-board.png" });

  // 4. Members tab (grouped Active / Standing by)
  await screen.getByRole("button", { name: /^Members/ }).click();
  await expect.element(screen.getByText("Working").first()).toBeVisible();
  await expect.element(screen.getByText(/Standing by/i)).toBeVisible();
  await page.screenshot({ path: "__screenshots__/swarm-members.png" });

  // 5. Graph tab -> Hive hex click-to-inspect + replay freeze
  await screen.getByRole("button", { name: /^Graph/ }).click();
  const hex = screen.container.querySelector('[data-hive-hex="t-port"]') as HTMLElement;
  expect(hex).not.toBeNull();
  hex.click();
  await expect.element(screen.getByText("0 of 2 done")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/swarm-graph-hive.png" });

  // 6. Mentions mode toggle
  await screen.getByRole("button", { name: "Mentions", exact: true }).click();
  await expect.element(screen.getByText("@mention, width = count")).toBeVisible();
  await page.screenshot({ path: "__screenshots__/swarm-graph-mentions.png" });

  // 7. Replay freeze via keyboard on timeline slider
  const slider = screen.getByRole("slider", { name: "Swarm timeline" });
  (slider.element() as HTMLInputElement).focus();
  await userEvent.keyboard("{ArrowLeft}");
  await screen.rerender(
    view([
      ...events,
      { id: "done", at: 7_000, change: { kind: "status", members: [recon], status: "completed" } },
    ]),
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent("5 / 6");
  await screen.getByRole("button", { name: "Live" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("7 / 7");

  // 8. Clicking worker opens side thread
  await screen.getByRole("button", { name: /recon/ }).first().click();
  expect(open).toHaveBeenCalledWith(recon.threadId, "primary");
});

it("keeps a large swarm readable at desktop and phone widths", async () => {
  const names = [
    "Renderer",
    "Docs",
    "Release tests",
    "Parser",
    "Settings",
    "Timeline",
    "Installer",
  ];
  const live: HiveEvent[] = names.map((name, index) => ({
    id: name,
    at: Date.UTC(2026, 11, 4, 8, index),
    change: {
      kind: "status",
      status: index < 2 ? "running" : "completed",
      members: [{ id: name, name, threadId: ThreadId.make(name), role: "worker" }],
    },
  }));
  const size = { width: window.innerWidth, height: window.innerHeight };
  await using stack = new AsyncDisposableStack();
  stack.defer(() => page.viewport(size.width, size.height));
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  await page.viewport(920, 600);
  await using screen = await render(
    <div style={{ maxWidth: "860px", padding: "12px" }}>
      <HiveTimeline live={live} defaultTab="graph" onOpenWorker={() => {}} />
    </div>,
  );
  for (const [width, height] of [
    [920, 600],
    [390, 540],
  ] as const) {
    await page.viewport(width, height);
    const graph = screen.container.querySelector(`.${styles.console}`)!;
    expect(graph.scrollWidth).toBeLessThanOrEqual(graph.clientWidth + 1);
    await expect.element(screen.getByRole("button", { name: "Renderer · Running" })).toBeVisible();
    await page.screenshot({ path: `__screenshots__/hive-comb-${width}.png`, element: graph });
  }
  await screen.getByRole("button", { name: /Show more/ }).click();
  await expect.element(screen.getByRole("button", { name: /Installer/ })).toBeVisible();
});
