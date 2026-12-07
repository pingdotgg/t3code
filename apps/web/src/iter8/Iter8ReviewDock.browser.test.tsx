import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  type Iter8Note,
  type Iter8Page,
  type Iter8ReviewSnapshot,
} from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import type { ComponentProps, ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { Iter8ReviewBar } from "./Iter8ReviewBar";
import { Iter8ReviewPane } from "./Iter8ReviewPane";

const environmentId = EnvironmentId.make("iter8-dock");
const origin = "http://pg1.localhost:4321";

const draft: Iter8Note = {
  id: "n-draft",
  pageId: "pg1",
  roundId: null,
  author: { kind: "user" },
  intent: "fix",
  body: "Match the totals",
  selector: [],
  anchorLabel: null,
  path: "/plans",
  status: "draft",
  reply: null,
  createdAt: "2026-11-20T10:00:00Z",
};

function pageWith(notes: ReadonlyArray<Iter8Note>): Iter8Page {
  return {
    id: "pg1",
    origin,
    projectRoot: "/work/checkout-flow",
    ownerId: "owner-1",
    rounds: [],
    notes: [...notes],
  };
}

function snapshotOf(notes: ReadonlyArray<Iter8Note>): Iter8ReviewSnapshot {
  return {
    available: true,
    sessions: [
      {
        ownerId: "owner-1",
        agent: "claude",
        label: "Polish the checkout flow",
        cwd: "/work/checkout-flow",
        state: "live",
        pageIds: ["pg1"],
      },
    ],
    pages: [pageWith(notes)],
  };
}

function bar(overrides: Partial<ComponentProps<typeof Iter8ReviewBar>> = {}) {
  const props: ComponentProps<typeof Iter8ReviewBar> = {
    path: "/plans",
    paths: ["/", "/plans"],
    roundLabel: "R1 · 1 draft",
    notice: null,
    noticeDetail: null,
    sendTooltip: "Send 1 note as one round",
    sendDisabled: false,
    sending: false,
    picking: false,
    addNoteDisabled: false,
    onAddNote: vi.fn<() => void>(),
    onOpenExternally: vi.fn<() => void>(),
    onSelectPath: vi.fn<(path: string) => void>(),
    onSend: vi.fn<() => void>(),
    onKeyDown: vi.fn<() => void>(),
    ...overrides,
  };
  return { props, ui: <Iter8ReviewBar {...props} /> };
}

function pane(
  notes: ReadonlyArray<Iter8Note>,
  overrides: Partial<ComponentProps<typeof Iter8ReviewPane>> = {},
): ReactNode {
  const snapshot = snapshotOf(notes);
  const registry = AtomRegistry.make();
  return (
    <RegistryContext.Provider value={registry}>
      <Iter8ReviewPane
        environmentId={environmentId}
        snapshot={snapshot}
        match={{ page: snapshot.pages[0]!, path: "/plans" }}
        failed={false}
        view="notes"
        canAddNotes
        canUpdate
        canDelete
        focusedNoteId={null}
        onViewChange={() => {}}
        onSelectNote={() => {}}
        onNavigate={() => {}}
        onRetry={() => {}}
        onKeyDown={() => {}}
        {...overrides}
      />
    </RegistryContext.Provider>
  );
}

const NO_AGENT = "No agent session in this thread is connected to iter8.";

it("renders the bar as before when none of the new props are passed", async () => {
  const { ui } = bar();
  await using screen = await render(ui);
  const toolbar = screen.getByRole("toolbar", { name: "iter8 review" });
  await expect.element(toolbar).toMatchTextContent("Add note");
  await expect.element(toolbar).toMatchTextContent("R1 · 1 draft");
  await expect.element(screen.getByRole("button", { name: "Add note" })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Send round" })).toBeEnabled();
  await expect
    .element(screen.getByRole("button", { name: "Open in new tab" }))
    .not.toBeInTheDocument();
  expect(screen.container.textContent).not.toContain("pair");
  expect(screen.container.querySelectorAll("[role=toolbar]")).toHaveLength(1);
});

it("offers Open in new tab in place of Add note where the browser cannot pick", async () => {
  const { ui, props } = bar({ onAddNote: null });
  await using screen = await render(ui);
  await expect.element(screen.getByRole("button", { name: "Add note" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Open in new tab" }).click();
  expect(props.onOpenExternally).toHaveBeenCalledOnce();
});

it("keeps Add note and Open in new tab side by side in compose mode", async () => {
  const { ui, props } = bar({ addNoteMode: "compose" });
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Add note" }).click();
  expect(props.onAddNote).toHaveBeenCalledOnce();
  expect(props.onOpenExternally).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Open in new tab" }).click();
  expect(props.onOpenExternally).toHaveBeenCalledOnce();
});

it.each([
  { case: "replacing Add note", overrides: { onAddNote: null } },
  { case: "beside Add note", overrides: { addNoteMode: "compose" as const } },
])(
  "disables Open in new tab and gives the reason when it is unavailable, $case",
  async ({ overrides }) => {
    const reason = "This page is only reachable from this machine";
    const { ui, props } = bar({ ...overrides, openExternallyUnavailable: reason });
    await using screen = await render(ui);
    const open = screen.getByRole("button", { name: "Open in new tab" });
    await expect.element(open).toBeDisabled();
    await expect.element(open).toHaveAccessibleDescription(reason);

    await userEvent.hover(open.element().parentElement!);
    await expect.element(browserPage.getByText(reason, { exact: true }).first()).toBeVisible();
    expect(props.onOpenExternally).not.toHaveBeenCalled();
  },
);

it("names the session a bound page's round goes to", async () => {
  const { ui } = bar({ binding: { kind: "bound", label: "Polish the checkout flow" } });
  await using screen = await render(ui);
  await expect.element(screen.getByText("Round goes to Polish the checkout flow")).toBeVisible();
});

it("names the session the round will pair with before any note is written", async () => {
  const { ui } = bar({ binding: { kind: "will-pair", label: "Polish the checkout flow" } });
  await using screen = await render(ui);
  await expect
    .element(screen.getByText("Will pair with Polish the checkout flow on send"))
    .toBeVisible();
});

it("asks the reviewer to choose among sessions and reports the choice", async () => {
  const onSelect = vi.fn<(ownerId: string) => void>();
  const sessions = [
    { ownerId: "owner-1", label: "Polish the checkout flow" },
    { ownerId: "owner-2", label: "Fix the cart" },
  ];
  const { ui } = bar({ binding: { kind: "choose", sessions, selected: null, onSelect } });
  await using screen = await render(ui);

  await screen.getByRole("button", { name: "Choose a session to pair with" }).click();
  await browserPage.getByRole("menuitemradio", { name: "Fix the cart" }).click();
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("owner-2");
});

it("shows the chosen session on the choose control", async () => {
  const sessions = [
    { ownerId: "owner-1", label: "Polish the checkout flow" },
    { ownerId: "owner-2", label: "Fix the cart" },
  ];
  const { ui } = bar({
    binding: { kind: "choose", sessions, selected: "owner-2", onSelect: () => {} },
  });
  await using screen = await render(ui);
  await expect
    .element(screen.getByRole("button", { name: "Pairs with Fix the cart on send" }))
    .toBeVisible();
});

it("says no agent session is connected and shows the attach command", async () => {
  const command = "iter8 attach pg1";
  const { ui } = bar({ binding: { kind: "none", command } });
  await using screen = await render(ui);
  await expect.element(screen.getByText(NO_AGENT, { exact: false })).toBeVisible();
  await expect.element(screen.getByText(command, { exact: true })).toBeVisible();
});

it("says iter8 is not running in the bar and disables adding and sending", async () => {
  const { ui } = bar({ writeBlocked: "iter8 is not running" });
  await using screen = await render(ui);
  await expect.element(screen.getByRole("status")).toMatchTextContent("iter8 is not running");
  await expect.element(screen.getByRole("button", { name: "Add note" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Send round" })).toBeDisabled();
});

it("replaces the binding line with the not-running notice", async () => {
  const { ui } = bar({
    binding: { kind: "bound", label: "Polish the checkout flow" },
    writeBlocked: "iter8 is not running",
  });
  await using screen = await render(ui);
  await expect.element(screen.getByRole("status")).toMatchTextContent("iter8 is not running");
  await expect
    .element(screen.getByText("Round goes to Polish the checkout flow"))
    .not.toBeInTheDocument();
});

it("keeps the open note form closable from the bar while iter8 is not running", async () => {
  const { ui, props } = bar({
    addNoteMode: "compose",
    picking: true,
    writeBlocked: "iter8 is not running",
  });
  await using screen = await render(ui);
  const toggle = screen.getByRole("button", { name: "Add note" });
  await expect.element(toggle).toBeEnabled();
  await toggle.click();
  expect(props.onAddNote).toHaveBeenCalledOnce();
});

it("does not open the note form from the bar while iter8 is not running", async () => {
  const { ui } = bar({ addNoteMode: "compose", writeBlocked: "iter8 is not running" });
  await using screen = await render(ui);
  await expect.element(screen.getByRole("button", { name: "Add note" })).toBeDisabled();
});

it("shows the write notice with a Retry that calls onRetry, and none without it", async () => {
  const onRetry = vi.fn<() => void>();
  await using blocked = await render(
    pane([draft], { writeBlocked: { text: "iter8 is not running", onRetry } }),
  );
  await expect.element(blocked.getByText("iter8 is not running")).toBeVisible();
  await blocked.getByRole("button", { name: "Retry" }).click();
  expect(onRetry).toHaveBeenCalledOnce();

  await using clear = await render(pane([draft]));
  await expect.element(clear.getByText("iter8 is not running")).not.toBeInTheDocument();
  await expect.element(clear.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});

it("places the composer above the notes list", async () => {
  await using screen = await render(
    pane([draft], { composer: <div data-testid="composer">composer</div> }),
  );
  const composer = screen.getByTestId("composer").element();
  const note = screen.getByRole("button", { name: /Match the totals/ }).element();
  await expect.element(screen.getByTestId("composer")).toBeVisible();
  expect(composer.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("keeps the composer in the Sessions view too", async () => {
  await using screen = await render(
    pane([draft], { view: "sessions", composer: <div data-testid="composer">composer</div> }),
  );
  await expect.element(screen.getByTestId("composer")).toBeVisible();
});

it("says no notes yet and points at Add note when adding is possible", async () => {
  await using screen = await render(pane([]));
  await expect
    .element(screen.getByText("No notes yet. Use Add note to pin one on the page."))
    .toBeVisible();
});

it("ends in the open composer when there are no notes and the composer is open", async () => {
  await using screen = await render(
    pane([], { composer: <div data-testid="composer">composer</div> }),
  );
  await expect.element(screen.getByText("No notes yet.", { exact: true })).toBeVisible();
  await expect.element(screen.getByTestId("composer")).toBeVisible();
});

it("renders the pane as before when none of the new props are passed", async () => {
  await using screen = await render(pane([draft]));
  await expect.element(screen.getByRole("button", { name: /Match the totals/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});
