import {
  EnvironmentId,
  type PluginAgentRun,
  type PluginBoardEdit,
  type PluginBoardLane,
  type PluginBoardState,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { runsAtoms } from "~/rpc/runs";
import { applyThemePalette, type ThemeAppearance } from "~/themePalette";

import { act, render, type Screen } from "../../../../test/render";
import type { BoardLaneCard } from "./boardList.logic";
import { BoardSkeleton } from "./InitiativeBoard";
import { KanbanBoard, type BoardLanes } from "./KanbanBoard";

import "~/index.css";

const environmentId = EnvironmentId.make("host");
const secondEnvironmentId = EnvironmentId.make("laptop");
const nowMs = Date.parse("2026-11-21T09:05:00Z");
const writableBoard: PluginBoardState = { revision: 1, placements: [], quietAfterDays: null };

function card(lane: PluginBoardLane, title: string, index = 0): BoardLaneCard {
  return {
    environmentId,
    environmentLabel: "Host",
    online: true,
    slug: title.toLowerCase().replaceAll(" ", "-"),
    title,
    lane,
    index,
    orchestratorThreadId: null,
    merged: 0,
    total: 0,
    activityAt: null,
    movedItselfFrom: null,
    closedAt: lane === "done" ? nowMs : null,
    outcome: lane === "done" ? "verified" : null,
    run: null,
    waitingDecisions: 0,
    initiativeSpendUsd: null,
    agentsRunning: [],
    checkout: null,
    repoRoots: [],
  };
}

const lanes: BoardLanes = {
  parked: [card("parked", "Parked card")],
  later: [card("later", "Later card")],
  next: [card("next", "Next card one"), card("next", "Next card two", 1)],
  now: [
    card("now", "Now card one"),
    card("now", "Now card two", 1),
    card("now", "Now card three", 2),
  ],
  done: [card("done", "Done card one"), card("done", "Done card two", 1)],
};

const emptyLanes: BoardLanes = { parked: [], later: [], next: [], now: [], done: [] };
const allLaneLabels = ["Parked", "Later", "Next", "Now", "Done"];

function board(
  shown: BoardLanes = lanes,
  heldKeys: ReadonlyArray<string> = [],
  onEdit: (card: BoardLaneCard, edit: PluginBoardEdit) => void = () => {},
) {
  return (
    <KanbanBoard
      lanes={shown}
      heldKeys={heldKeys}
      boards={new Map([[environmentId, writableBoard]])}
      machines={new Map()}
      idleAfterDays={new Map()}
      nowMs={nowMs}
      onEdit={onEdit}
      onCloseRequest={() => {}}
      onOpen={() => {}}
      onNavigate={() => {}}
    />
  );
}

function host(width: number) {
  const container = document.createElement("div");
  container.style.width = `${width - 8}px`;
  container.style.marginInline = "4px";
  return container;
}

function viewport(screen: Screen) {
  return screen.container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
}

function foldGroup(screen: Screen, side: "left" | "right") {
  return screen.getByRole("group", { name: `Columns out of view on the ${side}`, exact: true });
}

function foldText(element: Element) {
  return element.textContent?.replace(/\s+/g, " ").trim();
}

function visibleLanes(screen: Screen) {
  const root = viewport(screen).getBoundingClientRect();
  return allLaneLabels.filter((name) => {
    const rect = screen
      .getByRole("region", { name, exact: true })
      .element()
      .getBoundingClientRect();
    return rect.left >= root.left - 0.5 && rect.right <= root.right + 0.5;
  });
}

async function setViewport(width: number): Promise<AsyncDisposable> {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, 900);
  await vi.waitFor(() => expect(window.innerWidth).toBe(width));
  return { [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height) };
}

async function reducedMotion(): Promise<AsyncDisposable> {
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  return {
    async [Symbol.asyncDispose]() {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
}

function boardTheme(theme: string, appearance: ThemeAppearance): Disposable {
  const root = document.documentElement;
  const wasDark = root.classList.contains("dark");
  applyThemePalette(theme, appearance);
  root.classList.toggle("dark", appearance === "dark");
  return {
    [Symbol.dispose]() {
      applyThemePalette("system");
      root.classList.toggle("dark", wasDark);
    },
  };
}

it("shows all five lanes and no fold row in the 1440-pixel window", async () => {
  await using _window = await setViewport(1440);
  await using screen = await render(board(), { container: host(1132) });
  expect(visibleLanes(screen)).toEqual(allLaneLabels);
  await expect.element(foldGroup(screen, "left")).not.toBeInTheDocument();
  await expect.element(foldGroup(screen, "right")).not.toBeInTheDocument();
});

it.each([
  { width: 455, visible: ["Done"], hidden: "Parked 1 · Later 1 · Next 2 · Now 3" },
  { width: 456, visible: ["Now", "Done"], hidden: "Parked 1 · Later 1 · Next 2" },
  { width: 675, visible: ["Now", "Done"], hidden: "Parked 1 · Later 1 · Next 2" },
  { width: 676, visible: ["Next", "Now", "Done"], hidden: "Parked 1 · Later 1" },
  { width: 895, visible: ["Next", "Now", "Done"], hidden: "Parked 1 · Later 1" },
  { width: 896, visible: ["Later", "Next", "Now", "Done"], hidden: "Parked 1" },
  { width: 1024, visible: ["Later", "Next", "Now", "Done"], hidden: "Parked 1" },
  { width: 1095, visible: ["Later", "Next", "Now", "Done"], hidden: "Parked 1" },
  { width: 1096, visible: allLaneLabels, hidden: null },
])(
  "opens on the whole lanes ending at Done at board width $width",
  async ({ width, visible, hidden }) => {
    await using screen = await render(board(), { container: host(width) });
    await vi.waitFor(() => expect(visibleLanes(screen)).toEqual(visible));
    if (hidden === null) {
      await expect.element(foldGroup(screen, "left")).not.toBeInTheDocument();
    } else {
      await expect.element(foldGroup(screen, "left")).toHaveTextContent(hidden);
    }
    await expect.element(foldGroup(screen, "right")).not.toBeInTheDocument();
  },
);

it.each([
  { theme: "t3-chat", appearance: "light" },
  { theme: "t3-chat", appearance: "dark" },
  { theme: "ocean", appearance: "dark" },
] as const)(
  "shifts the three-lane window from Done to Later and back with visible focus in $theme $appearance",
  async ({ theme, appearance }) => {
    using _theme = boardTheme(theme, appearance);
    await using _window = await setViewport(1024);
    await using screen = await render(board(), { container: host(716) });
    const left = foldGroup(screen, "left");
    const right = foldGroup(screen, "right");
    await expect.element(left).toHaveTextContent("Parked 1 · Later 1");
    expect(visibleLanes(screen)).toEqual(["Next", "Now", "Done"]);
    const parked = left.getByRole("button", { name: "Parked 1", exact: true });
    const later = left.getByRole("button", { name: "Later 1", exact: true });
    expect(parked.element().querySelector("svg")).toHaveClass("lucide-chevron-left");
    expect(later.element().querySelector("svg")).toBeNull();
    expect(foldText(parked.element())).toBe("Parked 1");
    expect(foldText(later.element())).toBe("Later 1");

    const initialLeft = viewport(screen).scrollLeft;
    await act(() => {
      (later.element() as HTMLElement).click();
      expect(viewport(screen).scrollLeft).toBe(initialLeft);
    });
    const laterLane = screen.getByRole("region", { name: "Later", exact: true });
    await expect.element(laterLane).toHaveFocus();
    expect(laterLane.element().matches(":focus-visible")).toBe(true);
    expect(getComputedStyle(laterLane.element()).boxShadow).not.toBe("none");
    await vi.waitFor(() => expect(foldText(left.element())).toBe("Parked 1"));
    const done = right.getByRole("button", { name: "Done 2", exact: true });
    await expect.element(done).toBeVisible();
    expect(foldText(done.element())).toBe("Done 2");
    expect(done.element().querySelector("svg")).toHaveClass("lucide-chevron-right");
    await vi.waitFor(() => expect(visibleLanes(screen)).toEqual(["Later", "Next", "Now"]));

    await done.click();
    await expect.element(screen.getByRole("region", { name: "Done", exact: true })).toHaveFocus();
    await expect.element(left).toHaveTextContent("Parked 1 · Later 1");
    await expect.element(right).not.toBeInTheDocument();
    await vi.waitFor(() => expect(visibleLanes(screen)).toEqual(["Next", "Now", "Done"]));
  },
);

it("scrolls synchronously with reduced motion and honors the last of two activations", async () => {
  await using _motion = await reducedMotion();
  await using screen = await render(board(), { container: host(716) });
  const left = foldGroup(screen, "left");
  const later = left.getByRole("button", { name: "Later 1", exact: true });
  const parked = left.getByRole("button", { name: "Parked 1", exact: true });
  await expect.element(later).toBeVisible();
  await act(() => {
    (later.element() as HTMLElement).click();
    expect(visibleLanes(screen)).toEqual(["Later", "Next", "Now"]);
    (parked.element() as HTMLElement).click();
    expect(visibleLanes(screen)).toEqual(["Parked", "Later", "Next"]);
  });
  await expect.element(screen.getByRole("region", { name: "Parked", exact: true })).toHaveFocus();
  await expect.element(left).not.toBeInTheDocument();
  await expect.element(foldGroup(screen, "right")).toHaveTextContent("Now 3 · Done 2");
});

it("keeps the previous focus, scroll and names if the clicked lane goes unmounted", async () => {
  await using screen = await render(board(), { container: host(716) });
  const left = foldGroup(screen, "left");
  await expect.element(left).toHaveTextContent("Parked 1 · Later 1");
  const later = screen.getByRole("region", { name: "Later", exact: true }).element();
  const button = left
    .getByRole("button", { name: "Later 1", exact: true })
    .element() as HTMLElement;
  const slot = document.createElement("div");
  const root = viewport(screen);
  root.focus();
  const position = root.scrollLeft;
  using scrollTo = vi.spyOn(root, "scrollTo");
  await act(() => {
    later.replaceWith(slot);
    try {
      button.click();
      expect(document.activeElement).toBe(root);
      expect(root.scrollLeft).toBe(position);
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      slot.replaceWith(later);
    }
  });
  expect(foldText(left.element())).toBe("Parked 1 · Later 1");
  await expect.element(foldGroup(screen, "right")).not.toBeInTheDocument();
});

it("keeps the previous focus on a pointer click when the lane has no measurable bounds", async () => {
  await using screen = await render(board(), { container: host(716) });
  const left = foldGroup(screen, "left");
  const button = left.getByRole("button", { name: "Later 1", exact: true });
  await expect.element(button).toBeVisible();
  const lane = screen.getByRole("region", { name: "Later", exact: true }).element() as HTMLElement;
  const root = viewport(screen);
  root.focus();
  const position = root.scrollLeft;
  using scrollTo = vi.spyOn(root, "scrollTo");
  lane.style.transform = "scaleX(0)";
  await button.click();
  expect(document.activeElement).toBe(root);
  expect(root.scrollLeft).toBe(position);
  expect(scrollTo).not.toHaveBeenCalled();
  expect(foldText(left.element())).toBe("Parked 1 · Later 1");
});

it("omits the row until cards are drawn and updates counts to include zero and exclude held cards", async () => {
  await using screen = await render(<BoardSkeleton />, { container: host(716) });
  const left = foldGroup(screen, "left");
  await expect.element(left).not.toBeInTheDocument();
  await screen.rerender(board(emptyLanes));
  await expect.element(left).not.toBeInTheDocument();
  await screen.rerender(board());
  await expect.element(left).toHaveTextContent("Parked 1 · Later 1");
  await screen.rerender(board(lanes, ["host:parked-card"]));
  await expect.element(left).toHaveTextContent("Parked 0 · Later 1");
  await expect
    .element(screen.getByRole("region", { name: "Done", exact: true }).getByText("Parked card"))
    .toBeVisible();
  await screen.rerender(board(emptyLanes));
  await expect.element(left).not.toBeInTheDocument();
  await expect.element(foldGroup(screen, "right")).not.toBeInTheDocument();
});

it("keeps failed-environment snapshot cards in the fold counts alongside online cards", async () => {
  const snapshot = {
    ...card("parked", "Laptop snapshot card"),
    environmentId: secondEnvironmentId,
    environmentLabel: "Laptop",
  };
  await using screen = await render(board({ ...lanes, parked: [...lanes.parked, snapshot] }), {
    container: host(716),
  });
  const left = foldGroup(screen, "left");
  await expect.element(left).toHaveTextContent("Parked 2 · Later 1");
  await screen.rerender(
    board({ ...lanes, parked: [...lanes.parked, { ...snapshot, online: false }] }),
  );
  await expect.element(left).toHaveTextContent("Parked 2 · Later 1");
  await left.getByRole("button", { name: "Parked 2", exact: true }).click();
  const parked = screen.getByRole("region", { name: "Parked", exact: true });
  await expect.element(parked.getByText("Laptop snapshot card")).toBeVisible();
  await expect.element(parked.getByText("Parked card", { exact: true })).toBeVisible();
  expect(parked.getByRole("listitem").elements()).toHaveLength(2);
});

function mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) {
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  return cdp().send("Input.dispatchMouseEvent", {
    type,
    x: frame.left + x,
    y: frame.top + y,
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
  });
}

it.each([{ side: "left" }, { side: "right" }] as const)(
  "auto-scrolls at the $side edge while a card is still held",
  async ({ side }) => {
    using _canMove = vi
      .spyOn(runsAtoms.moveBoardInitiative, "permissionAtom")
      .mockReturnValue(Atom.make(true));
    await using _motion = await reducedMotion();
    await using screen = await render(board(), { container: host(716) });
    const later = foldGroup(screen, "left").getByRole("button", { name: "Later 1", exact: true });
    await later.click();
    await expect.element(foldGroup(screen, "right")).toHaveTextContent("Done 2");

    const root = viewport(screen);
    const initial = root.scrollLeft;
    const edge = root.getBoundingClientRect();
    const next = screen
      .getByText("Next card one", { exact: true })
      .element()
      .getBoundingClientRect();
    const x = next.left + next.width / 2;
    const y = next.top + next.height / 2;
    const edgeX = side === "left" ? edge.left + 5 : edge.right - 5;
    await mouse("mousePressed", x, y);
    try {
      await mouse("mouseMoved", x, y + 6);
      await vi.waitFor(
        () =>
          expect(document.querySelector('[id^="DndLiveRegion"]')?.textContent).toContain(
            "Next card one",
          ),
        { timeout: 10_000 },
      );
      // dnd-kit scrolls only toward a direction it has seen the pointer move since the drag
      // rendered, so keep nudging toward the edge until it scrolls.
      const inward = side === "left" ? 2 : -2;
      let nudge = false;
      await vi.waitFor(
        async () => {
          nudge = !nudge;
          await mouse("mouseMoved", nudge ? edgeX + inward : edgeX, y + 6);
          if (side === "left") expect(root.scrollLeft).toBeLessThan(initial - 25);
          else expect(root.scrollLeft).toBeGreaterThan(initial + 25);
        },
        { timeout: 10_000 },
      );
    } finally {
      await mouse("mouseReleased", edgeX, y + 6);
    }
  },
);

function allowMoves(): Disposable {
  const spy = vi
    .spyOn(runsAtoms.moveBoardInitiative, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  return { [Symbol.dispose]: () => spy.mockRestore() };
}

function actionsFor(screen: Screen, title: string) {
  return screen.getByRole("button", { name: `Actions for ${title}`, exact: true });
}

it("does not drag the card when the pointer moves while pressing one of its menu items", async () => {
  using _canMove = allowMoves();
  await using _window = await setViewport(1440);
  const onEdit = vi.fn();
  await using screen = await render(board(lanes, [], onEdit), { container: host(1132) });
  await actionsFor(screen, "Next card one").click();
  const item = page.getByRole("menuitem", { name: "Remove from board" });
  await expect.element(item).toBeVisible();
  const start = item.element().getBoundingClientRect();
  const x = start.left + start.width / 2;
  const y = start.top + start.height / 2;
  const parked = screen
    .getByRole("region", { name: "Parked", exact: true })
    .element()
    .getBoundingClientRect();
  const end = { x: parked.left + parked.width / 2, y: parked.top + 16 };

  await mouse("mousePressed", x, y);
  try {
    await mouse("mouseMoved", x, y + 6);
    await mouse("mouseMoved", end.x, end.y);
    expect(screen.container.ownerDocument.body.textContent).not.toContain(
      "Picked up Next card one.",
    );
  } finally {
    await mouse("mouseReleased", end.x, end.y);
  }
  expect(onEdit).not.toHaveBeenCalled();
});

const withoutNextCardOne = [{ ...lanes.next[1]!, index: 0 }];

it("follows a card moved from its menu with focus once the snapshot moves it", async () => {
  using _canMove = allowMoves();
  const onEdit = vi.fn();
  await using screen = await render(board(lanes, [], onEdit), { container: host(716) });
  await actionsFor(screen, "Next card one").click();
  await page.getByRole("menuitem", { name: "Move to" }).click();
  await page.getByRole("menuitem", { name: "Later", exact: true }).click();
  await expect.element(actionsFor(screen, "Next card one")).toHaveFocus();

  await screen.rerender(
    board(
      {
        ...lanes,
        next: withoutNextCardOne,
        later: [...lanes.later, { ...lanes.next[0]!, lane: "later", index: 1 }],
      },
      [],
      onEdit,
    ),
  );
  await expect.element(actionsFor(screen, "Next card one")).toHaveFocus();
});

it("leaves focus where the person put it before the moved card arrived", async () => {
  using _canMove = allowMoves();
  await using screen = await render(board(), { container: host(716) });
  await actionsFor(screen, "Next card one").click();
  await page.getByRole("menuitem", { name: "Remove from board" }).click();
  await expect.element(actionsFor(screen, "Next card one")).toHaveFocus();
  const other = actionsFor(screen, "Now card one");
  (other.element() as HTMLElement).focus();

  await screen.rerender(board({ ...lanes, next: withoutNextCardOne }));
  await expect.element(other).toHaveFocus();
});

it("focuses the column a card was removed from", async () => {
  using _canMove = allowMoves();
  await using screen = await render(board(), { container: host(716) });
  await actionsFor(screen, "Next card one").click();
  await page.getByRole("menuitem", { name: "Remove from board" }).click();
  await expect.element(actionsFor(screen, "Next card one")).toHaveFocus();

  await screen.rerender(board({ ...lanes, next: withoutNextCardOne }));
  await expect.element(screen.getByRole("region", { name: "Next", exact: true })).toHaveFocus();
});

it("shows a card's running agents on one truncated line, and nothing for a card with none", async () => {
  const run = (model: string, role: PluginAgentRun["role"]): PluginAgentRun => ({
    engine: "claude",
    model,
    role,
    part: null,
  });
  const models = ["opus", "sonnet", "haiku", "fable", "sol", "luna", "nova", "ember"];
  const busy = {
    ...card("now", "Busy card"),
    agentsRunning: models.map((model) => run(`claude-${model}-5-5`, "executor")),
  };
  const quiet = card("now", "Quiet card", 1);
  const duo = {
    ...card("now", "Duo card", 2),
    agentsRunning: [run("claude-opus-5-5", "driver"), run("claude-opus-5-5", "executor")],
  };
  await using screen = await render(board({ ...emptyLanes, now: [busy, quiet, duo] }), {
    container: host(716),
  });
  const cardFor = (slug: string) =>
    screen.container.querySelector<HTMLElement>(`[data-kanban-card="${slug}"]`)!;
  const lineIn = (slug: string) =>
    [...cardFor(slug).querySelectorAll<HTMLElement>("a span")].find((span) =>
      /^\d+ agents? ·/.test(span.textContent ?? ""),
    );

  const duoLine = lineIn("duo-card")!;
  expect(duoLine.textContent).toBe("2 agents · Opus ×2");
  expect(duoLine).toHaveAttribute("title", "2 agents · Opus ×2");

  const line = lineIn("busy-card")!;
  expect(line.textContent).toMatch(/^8 agents · /);
  expect(line).toHaveAttribute("title", line.textContent);
  const style = getComputedStyle(line);
  expect(style.whiteSpace).toBe("nowrap");
  expect(style.textOverflow).toBe("ellipsis");
  expect(line.scrollWidth).toBeGreaterThan(line.clientWidth);
  expect(line.getBoundingClientRect().height).toBeLessThan(
    Number.parseFloat(style.lineHeight) * 1.5,
  );

  expect(lineIn("quiet-card")).toBeUndefined();
  expect(cardFor("quiet-card").textContent).not.toMatch(/agents?\s·/);
});
