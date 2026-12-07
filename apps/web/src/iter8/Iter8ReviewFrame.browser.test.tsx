import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  Iter8ReviewError,
  type Iter8Note,
  type Iter8Page,
  type Iter8ReviewSnapshot,
  type PreviewAnnotationSubmissionResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { toastManager } from "~/components/ui/toast";
import * as iter8Rpc from "~/rpc/iter8";
import { act, render } from "../../test/render";
import {
  type Iter8ComposeTarget,
  Iter8ReviewFrame,
  type Iter8ReviewPins,
} from "./Iter8ReviewFrame";

vi.mock(import("~/rpc/iter8"), { spy: true });

const environmentId = EnvironmentId.make("iter8-review");
const origin = "http://pg1.localhost:4321";

function note(overrides: Partial<Iter8Note> & Pick<Iter8Note, "id">): Iter8Note {
  return {
    pageId: "pg1",
    roundId: null,
    author: { kind: "user" },
    intent: "fix",
    body: "Body",
    selector: [],
    anchorLabel: null,
    path: "/",
    status: "draft",
    reply: null,
    createdAt: "2026-11-20T10:00:00Z",
    ...overrides,
  };
}

const draft = note({
  id: "n-draft",
  intent: "fix",
  body: `Match the totals on ${origin}/confirm.`,
  selector: ["button.total"],
  anchorLabel: "button.total",
  path: "/plans",
});
const sent = note({
  id: "n-sent",
  roundId: "r1",
  intent: "change",
  body: "Shorten the heading",
  selector: ["h1"],
  path: "/confirm",
  status: "sent",
});
const done = note({
  id: "n-done",
  roundId: "r1",
  intent: "question",
  body: "Is the fee final?",
  selector: ["p.fee"],
  path: "/confirm",
  status: "done",
  reply: "Yes, the fee is final.",
});

const page: Iter8Page = {
  id: "pg1",
  origin,
  projectRoot: "/work/checkout-flow",
  ownerId: "owner-1",
  rounds: [
    {
      id: "r1",
      pageId: "pg1",
      stage: "announced",
      noteCount: 2,
      createdAt: "2026-11-20T11:00:00Z",
    },
  ],
  notes: [draft, sent, done],
};

const snapshot: Iter8ReviewSnapshot = {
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
  pages: [page],
};

type ReviewResult = AsyncResult.AsyncResult<Iter8ReviewSnapshot, Iter8ReviewError>;

function setup(
  source: Atom.Atom<ReviewResult> = Atom.make<ReviewResult>(AsyncResult.success(snapshot)),
) {
  const stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  stack.use(vi.spyOn(iter8Rpc, "iter8ReviewAtomFamily").mockReturnValue(source as never));
  for (const command of [
    iter8Rpc.createIter8Note,
    iter8Rpc.updateIter8Note,
    iter8Rpc.deleteIter8Note,
    iter8Rpc.sendIter8Round,
  ]) {
    stack.use(vi.spyOn(command, "permissionAtom").mockReturnValue(Atom.make(true)));
  }
  const create = stack.use(vi.spyOn(iter8Rpc.createIter8Note, "run").mockReturnValue(Effect.void));
  const update = stack.use(vi.spyOn(iter8Rpc.updateIter8Note, "run").mockReturnValue(Effect.void));
  const remove = stack.use(vi.spyOn(iter8Rpc.deleteIter8Note, "run").mockReturnValue(Effect.void));
  const send = stack.use(vi.spyOn(iter8Rpc.sendIter8Round, "run"));
  const toast = stack.use(vi.spyOn(toastManager, "add"));
  const navigate = vi.fn<(url: string) => void>();
  const openExternally = vi.fn<(url: string) => void>();
  const setPins = vi.fn<(pins: Iter8ReviewPins) => void>();
  const frame = (props: {
    url: string;
    pickNote?: (() => Promise<PreviewAnnotationSubmissionResult | null>) | null;
    cancelPickNote?: (() => void) | null;
    composeNote?: (() => Iter8ComposeTarget | null) | null;
    withPins?: boolean;
    pins?: (pins: Iter8ReviewPins) => void;
    pinsTargetId?: string;
    pageLoadKey?: string | null;
    threadCwd?: string | null;
    openExternallyUnavailable?: string | null;
  }): ReactNode => (
    <RegistryContext.Provider value={registry}>
      <Iter8ReviewFrame
        environmentId={environmentId}
        url={props.url}
        pickNote={props.pickNote === undefined ? () => Promise.resolve(null) : props.pickNote}
        cancelPickNote={props.cancelPickNote ?? null}
        composeNote={props.composeNote ?? null}
        setPins={props.withPins === false ? null : (props.pins ?? setPins)}
        pinsTargetId={props.pinsTargetId ?? "tab-1"}
        pageLoadKey={props.pageLoadKey === undefined ? "load-1" : props.pageLoadKey}
        threadCwd={props.threadCwd === undefined ? "/work/thread" : props.threadCwd}
        navigate={navigate}
        openExternally={openExternally}
        openExternallyUnavailable={props.openExternallyUnavailable ?? null}
      >
        <div data-testid="page">page body</div>
      </Iter8ReviewFrame>
    </RegistryContext.Provider>
  );
  return {
    registry,
    create,
    update,
    remove,
    send,
    toast,
    navigate,
    openExternally,
    setPins,
    frame,
    [Symbol.dispose]: () => stack.dispose(),
  };
}

it.each([
  {
    case: "a non-iter8 URL",
    url: "http://localhost:5173/plans",
    result: AsyncResult.success(snapshot),
  },
  { case: "a review still loading", url: `${origin}/plans`, result: AsyncResult.initial() },
  {
    case: "iter8 being unavailable",
    url: `${origin}/plans`,
    result: AsyncResult.success({ available: false, sessions: [], pages: [] }),
  },
  {
    case: "a page no iter8 instance holds",
    url: "http://pg9.localhost:4321/plans",
    result: AsyncResult.success(snapshot),
  },
  {
    case: "a page only an unreadable instance records",
    url: `${origin}/plans`,
    result: AsyncResult.success({
      ...snapshot,
      instances: [{ id: "main", label: ".iter8", canRead: false, canWrite: false }],
      pages: [{ ...page, instanceId: "main" }],
    }),
  },
  {
    case: "a failed read on a page that is not an iter8 address",
    url: "http://localhost:5173/plans",
    result: AsyncResult.fail(new Iter8ReviewError({ reason: "unavailable" })),
  },
] satisfies ReadonlyArray<{ case: string; url: string; result: ReviewResult }>)(
  "renders only the page for $case",
  async ({ url, result }) => {
    using env = setup(Atom.make<ReviewResult>(result));
    await using screen = await render(env.frame({ url }));
    await expect.element(screen.getByTestId("page")).toBeVisible();
    expect(screen.container.textContent).toBe("page body");
    expect(env.setPins).not.toHaveBeenCalled();
  },
);

it("docks the bar and the grouped notes around an iter8 page, and lists its sessions", async () => {
  using env = setup();
  await using screen = await render(env.frame({ url: `${origin}/plans` }));

  const bar = screen.getByRole("toolbar", { name: "iter8 review" });
  await expect.element(bar).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Add note" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Page: /plans" })).toBeVisible();
  await expect.element(bar).toMatchTextContent("R2 · 1 draft");
  const order = [
    ...screen.container.querySelectorAll("[role=toolbar], [data-testid=page], section"),
  ];
  expect(
    order.map((element) => element.getAttribute("role") ?? element.tagName.toLowerCase()),
  ).toEqual(["toolbar", "div", "section"]);

  await expect.element(screen.getByRole("button", { name: /^\/plans\s*1$/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^\/confirm\s*2$/ })).toBeVisible();
  const draftRow = screen.getByRole("button", { name: /Match the totals/ });
  await expect.element(draftRow).toMatchTextContent(/^1Fixbutton\.total.*Draft/);
  await expect
    .element(draftRow)
    .toHaveAccessibleName(`Note 1, Fix: Match the totals on ${origin}/confirm.`);
  const doneRow = screen.getByRole("button", { name: /Is the fee final/ });
  await expect.element(doneRow).toMatchTextContent("Resolved");
  await expect.element(doneRow).toMatchTextContent("Yes, the fee is final.");
  await expect
    .element(screen.getByRole("button", { name: /Shorten the heading/ }))
    .toMatchTextContent("Sent");

  await screen.getByRole("link", { name: "/confirm" }).click();
  expect(env.navigate).toHaveBeenLastCalledWith(`${origin}/confirm`);
  await screen.getByRole("button", { name: /^\/plans\s*1$/ }).click();
  expect(env.navigate).toHaveBeenLastCalledWith(`${origin}/plans`);

  await screen.getByRole("button", { name: /^Sessions/ }).click();
  const session = screen.getByRole("button", { name: /Polish the checkout flow/ });
  await expect.element(session).toMatchTextContent("checkout-flow");
  await expect.element(session).toMatchTextContent("Running");
  await expect.element(session).toMatchTextContent("3 pages · R2 · 1 draft · 2 open");
  await expect.element(session).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(screen.getByRole("button", { name: /^\/plans/ }))
    .toHaveAttribute("aria-current", "page");
  await screen.getByRole("button", { name: /^\/confirm/ }).click();
  expect(env.navigate).toHaveBeenLastCalledWith(`${origin}/confirm`);
});

it("sends the pins to the tab that becomes active even when they did not change", async () => {
  using env = setup();
  const first = vi.fn<(pins: Iter8ReviewPins) => void>();
  const second = vi.fn<(pins: Iter8ReviewPins) => void>();
  await using screen = await render(
    env.frame({ url: `${origin}/empty`, pins: first, pinsTargetId: "tab-1" }),
  );
  const none = { pins: [], focusLabel: null };
  expect(first).toHaveBeenLastCalledWith(none);

  await screen.rerender(env.frame({ url: `${origin}/empty`, pins: second, pinsTargetId: "tab-2" }));
  expect(second).toHaveBeenLastCalledWith(none);
  expect(first).toHaveBeenLastCalledWith(null);
});

it("keeps Send disabled after an accepted send until the snapshot stops listing the drafts", async () => {
  const source = Atom.make<ReviewResult>(AsyncResult.success(snapshot));
  using env = setup(source);
  env.send.mockReturnValue(Effect.succeed({ outcome: "accepted", roundId: "r2" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  const sendButton = screen.getByRole("button", { name: "Send round" });

  await sendButton.click();
  await expect.element(sendButton).toBeDisabled();
  screen
    .getByRole("button", { name: /Match the totals/ })
    .element()
    .focus();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(env.send).toHaveBeenCalledOnce();
  expect(env.toast).not.toHaveBeenCalled();

  const next = note({ id: "n-next", body: "Another note", path: "/plans" });
  await act(() => {
    env.registry.set(
      source,
      AsyncResult.success({
        ...snapshot,
        pages: [
          {
            ...page,
            notes: [{ ...draft, status: "sent" as const, roundId: "r2" }, sent, done, next],
          },
        ],
      }),
    );
  });
  await expect.element(sendButton).toBeEnabled();
});

it("wraps a long unbroken agent reply inside the pane", async () => {
  const reply = `https://example.test/${"a".repeat(300)}`;
  const long = Atom.make<ReviewResult>(
    AsyncResult.success({
      ...snapshot,
      pages: [{ ...page, notes: [draft, sent, { ...done, reply }] }],
    }),
  );
  using env = setup(long);
  await using screen = await render(
    <div style={{ width: 360 }}>{env.frame({ url: `${origin}/plans` })}</div>,
  );
  const row = screen.getByRole("button", { name: /Is the fee final/ });
  await expect.element(row).toMatchTextContent(reply);
  const element = row.element();
  expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
});

it("navigates to a selected note's path and focuses its pin, and clears the pins when the dock goes", async () => {
  using env = setup();
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  await expect.element(screen.getByRole("toolbar")).toBeVisible();
  expect(env.setPins).toHaveBeenLastCalledWith({
    pins: [{ label: "1", selector: ["button.total"], resolved: false }],
    focusLabel: null,
  });

  await screen.getByRole("button", { name: /Shorten the heading/ }).click();
  expect(env.navigate).toHaveBeenLastCalledWith(`${origin}/confirm`);
  await screen.rerender(env.frame({ url: `${origin}/confirm` }));
  expect(env.setPins).toHaveBeenLastCalledWith({
    pins: [
      { label: "2", selector: ["h1"], resolved: false },
      { label: "3", selector: ["p.fee"], resolved: true },
    ],
    focusLabel: "2",
  });

  await screen.unmount();
  expect(env.setPins).toHaveBeenLastCalledWith(null);
});

it.each([
  {
    case: "has ended",
    review: {
      ...snapshot,
      sessions: snapshot.sessions.map((session) => ({ ...session, state: "gone" as const })),
    },
    reason: "The session that owns this page has ended",
  },
  {
    case: "is missing",
    review: { ...snapshot, pages: [{ ...page, ownerId: null }] },
    reason: "No session owns this page",
  },
])("disables Send and says why when the page's session $case", async ({ review, reason }) => {
  using env = setup(Atom.make<ReviewResult>(AsyncResult.success(review)));
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  await expect.element(screen.getByRole("button", { name: "Send round" })).toBeDisabled();
  await expect.element(screen.getByRole("toolbar")).toMatchTextContent(reason);
});

const composeTarget: Iter8ComposeTarget = {
  viewport: { width: 800, height: 600, devicePixelRatio: 2 },
  theme: "dark",
};

it("opens the note form from Add note where the browser cannot pick, and keeps Open in new tab", async () => {
  using env = setup(
    Atom.make<ReviewResult>(AsyncResult.success({ ...snapshot, pages: [{ ...page, notes: [] }] })),
  );
  await using screen = await render(
    env.frame({
      url: `${origin}/plans`,
      pickNote: null,
      composeNote: () => composeTarget,
      withPins: false,
    }),
  );
  const addNote = screen.getByRole("button", { name: "Add note" });
  await expect.element(addNote).toBeEnabled();
  await expect.element(screen.getByRole("group", { name: "New note" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByText("No notes yet. Use Add note to write one about this page."))
    .toBeVisible();

  await addNote.click();
  await expect.element(screen.getByRole("group", { name: "New note" })).toBeVisible();
  await expect.element(addNote).toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByText("No notes yet.", { exact: true })).toBeVisible();

  await screen.getByRole("button", { name: "Open in new tab" }).click();
  expect(env.openExternally).toHaveBeenCalledExactlyOnceWith(`${origin}/plans`);
});

it("offers only Open in new tab where the preview can neither pick nor compose", async () => {
  using env = setup();
  await using screen = await render(
    env.frame({ url: `${origin}/plans`, pickNote: null, withPins: false }),
  );
  await expect.element(screen.getByRole("button", { name: "Open in new tab" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Add note" })).not.toBeInTheDocument();
});

it("disables Open in new tab and says why when there is no route to the agent's machine", async () => {
  using env = setup();
  const reason = "This computer has no route to the agent's machine";
  await using screen = await render(
    env.frame({
      url: `${origin}/plans`,
      pickNote: null,
      composeNote: () => composeTarget,
      openExternallyUnavailable: reason,
    }),
  );
  const open = screen.getByRole("button", { name: "Open in new tab" });
  await expect.element(open).toBeDisabled();
  await expect.element(open).toHaveAccessibleDescription(reason);
  open.element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(env.openExternally).not.toHaveBeenCalled();
});

it("creates a region note over the visible page from the form, and keeps the text when saving fails", async () => {
  using env = setup(
    Atom.make<ReviewResult>(
      AsyncResult.success({
        ...snapshot,
        instances: [{ id: "dev", label: ".iter8-dev", canRead: true, canWrite: true }],
        pages: [{ ...page, instanceId: "dev", served: true }],
      }),
    ),
  );
  env.create.mockReturnValueOnce(Effect.fail(new Iter8ReviewError({ reason: "unavailable" })));
  await using screen = await render(
    env.frame({ url: `${origin}/plans`, pickNote: null, composeNote: () => composeTarget }),
  );
  await screen.getByRole("button", { name: "Add note" }).click();
  await screen.getByRole("button", { name: "Change", exact: true }).click();
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("  The hero is too tall  ");
  await screen.getByRole("button", { name: "Save note" }).click();

  await vi.waitFor(() => expect(env.toast).toHaveBeenCalledTimes(1));
  expect(env.toast).toHaveBeenCalledWith(
    expect.objectContaining({ type: "error", title: "Couldn't save the note" }),
  );
  await expect.element(textbox).toHaveValue("  The hero is too tall  ");
  const expected = {
    pageId: "pg1",
    intent: "change",
    body: "The hero is too tall",
    region: { x: 0, y: 0, width: 800, height: 600 },
    instanceId: "dev",
    idempotencyKey: expect.any(String),
    url: `${origin}/plans`,
    viewport: composeTarget.viewport,
    theme: "dark",
  };
  expect(env.create).toHaveBeenLastCalledWith(expect.anything(), {
    environmentId,
    input: expected,
  });

  await screen.getByRole("button", { name: "Save note" }).click();
  await vi.waitFor(() => expect(env.create).toHaveBeenCalledTimes(2));
  await expect.element(screen.getByRole("group", { name: "New note" })).not.toBeInTheDocument();
  const keys = env.create.mock.calls.map(([, target]) => target.input.idempotencyKey);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[0]!.length).toBeGreaterThanOrEqual(8);

  await screen.getByRole("button", { name: "Add note" }).click();
  await screen.getByRole("textbox", { name: "Note" }).fill("Another one");
  await screen.getByRole("button", { name: "Save note" }).click();
  await vi.waitFor(() => expect(env.create).toHaveBeenCalledTimes(3));
  expect(env.create.mock.calls[2]![1].input.idempotencyKey).not.toBe(keys[0]);
});

it("closes the note form after a saved note and returns focus to Add note, but keeps it open when saving fails", async () => {
  using env = setup(
    Atom.make<ReviewResult>(
      AsyncResult.success({
        ...snapshot,
        instances: [{ id: "dev", label: ".iter8-dev", canRead: true, canWrite: true }],
        pages: [{ ...page, instanceId: "dev", served: true }],
      }),
    ),
  );
  env.create.mockReturnValueOnce(Effect.fail(new Iter8ReviewError({ reason: "unavailable" })));
  await using screen = await render(
    env.frame({ url: `${origin}/plans`, pickNote: null, composeNote: () => composeTarget }),
  );
  const addNote = screen.getByRole("button", { name: "Add note" });
  const form = screen.getByRole("group", { name: "New note" });
  await addNote.click();
  await screen.getByRole("textbox", { name: "Note" }).fill("The hero is too tall");
  await screen.getByRole("button", { name: "Save note" }).click();
  await vi.waitFor(() => expect(env.create).toHaveBeenCalledTimes(1));
  await expect.element(form).toBeVisible();
  await expect
    .element(screen.getByRole("textbox", { name: "Note" }))
    .toHaveValue("The hero is too tall");

  await screen.getByRole("button", { name: "Save note" }).click();
  await expect.element(form).not.toBeInTheDocument();
  await expect.element(addNote).toHaveFocus();
  await expect.element(addNote).toHaveAttribute("aria-pressed", "false");
});

it("returns focus to Add note when Escape closes the note form", async () => {
  using env = setup();
  await using screen = await render(
    env.frame({ url: `${origin}/plans`, pickNote: null, composeNote: () => composeTarget }),
  );
  const addNote = screen.getByRole("button", { name: "Add note" });
  await addNote.click();
  await expect.element(screen.getByRole("textbox", { name: "Note" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("group", { name: "New note" })).not.toBeInTheDocument();
  await expect.element(addNote).toHaveFocus();
});

it("ends a pick when the reviewer switches tabs, and Add note starts a new pick in the new tab", async () => {
  using env = setup();
  const firstPick = Promise.withResolvers<PreviewAnnotationSubmissionResult | null>();
  const pickFirst = vi.fn(() => firstPick.promise);
  const cancelFirst = vi.fn(() => firstPick.resolve(null));
  const pickSecond = vi.fn(() => new Promise<PreviewAnnotationSubmissionResult | null>(() => {}));
  const cancelSecond = vi.fn();
  await using screen = await render(
    env.frame({
      url: `${origin}/plans`,
      pickNote: pickFirst,
      cancelPickNote: cancelFirst,
      pinsTargetId: "tab-1",
    }),
  );
  const addNote = screen.getByRole("button", { name: "Add note" });
  await addNote.click();
  await expect.element(addNote).toHaveAttribute("aria-pressed", "true");

  await screen.rerender(
    env.frame({
      url: `${origin}/plans`,
      pickNote: pickSecond,
      cancelPickNote: cancelSecond,
      pinsTargetId: "tab-2",
    }),
  );
  expect(cancelFirst).toHaveBeenCalledOnce();
  expect(cancelSecond).not.toHaveBeenCalled();
  await expect.element(addNote).toHaveAttribute("aria-pressed", "false");

  await addNote.click();
  expect(pickSecond).toHaveBeenCalledOnce();
  expect(pickFirst).toHaveBeenCalledOnce();
  await expect.element(addNote).toHaveAttribute("aria-pressed", "true");
});

it("shows the dock for a page with no notes, with Add note available and Send waiting for a note", async () => {
  using env = setup(
    Atom.make<ReviewResult>(AsyncResult.success({ ...snapshot, pages: [{ ...page, notes: [] }] })),
  );
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  await expect.element(screen.getByRole("button", { name: "Add note" })).toBeEnabled();
  const sendButton = screen.getByRole("button", { name: "Send round" });
  await expect.element(sendButton).toBeDisabled();
  await userEvent.hover(sendButton.element().parentElement!);
  await expect.element(screen.getByText("Add a note first")).toBeVisible();
});

it("describes a disabled Send round with its reason for keyboard and screen-reader users", async () => {
  using env = setup(
    Atom.make<ReviewResult>(AsyncResult.success({ ...snapshot, pages: [{ ...page, notes: [] }] })),
  );
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  const sendButton = screen.getByRole("button", { name: "Send round" });
  await expect.element(sendButton).toBeDisabled();
  await expect.element(sendButton).toHaveAccessibleDescription("Add a note first");
  expect(sendButton.element().parentElement!.tabIndex).toBe(0);
});

it("tells a desktop user how to add the first note", async () => {
  using env = setup(
    Atom.make<ReviewResult>(AsyncResult.success({ ...snapshot, pages: [{ ...page, notes: [] }] })),
  );
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  await expect
    .element(screen.getByText("No notes yet. Use Add note to pin one on the page."))
    .toBeVisible();
});

it("creates a draft from the picked element, and keeps the text in a toast when saving fails", async () => {
  const iter8 = {
    intent: "question",
    anchor: { selector: ["main > button"], box: { x: 1, y: 2, width: 30, height: 40 } },
    viewport: { width: 800, height: 600, devicePixelRatio: 2 },
    theme: "dark",
  } as const;
  const picked: PreviewAnnotationSubmissionResult = {
    submission: "attach",
    annotation: {
      id: "a1",
      pageUrl: `${origin}/plans`,
      pageTitle: null,
      comment: "  Two buttons do the same thing  ",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: "2026-11-20T12:00:00Z",
      iter8,
    },
  };
  const pickNote = vi.fn(() => Promise.resolve(picked));
  using env = setup();
  await using screen = await render(env.frame({ url: `${origin}/plans`, pickNote }));

  await screen.getByRole("button", { name: "Add note" }).click();
  await vi.waitFor(() => expect(env.create).toHaveBeenCalledTimes(1));
  expect(env.create).toHaveBeenCalledWith(expect.anything(), {
    environmentId,
    input: {
      pageId: "pg1",
      intent: "question",
      body: "Two buttons do the same thing",
      anchor: iter8.anchor,
      idempotencyKey: expect.any(String),
      url: `${origin}/plans`,
      viewport: iter8.viewport,
      theme: "dark",
    },
  });
  expect(env.toast).not.toHaveBeenCalled();

  env.create.mockReturnValueOnce(Effect.fail(new Iter8ReviewError({ reason: "rejected" })));
  await screen.getByRole("button", { name: "Add note" }).click();
  await vi.waitFor(() => expect(env.toast).toHaveBeenCalledTimes(1));
  expect(env.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title: "Couldn't save the note",
      description: "Two buttons do the same thing",
    }),
  );
});

it("deletes a draft and saves an edited intent and text", async () => {
  using env = setup();
  await using screen = await render(env.frame({ url: `${origin}/plans` }));

  await screen.getByRole("button", { name: "Delete note" }).click();
  expect(env.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: { pageId: "pg1", noteId: "n-draft" },
  });
  expect(env.navigate).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Edit note" }).click();
  await screen.getByRole("button", { name: "Change", exact: true }).click();
  const textbox = screen.getByRole("textbox", { name: "Note" });
  await textbox.fill("  Align the totals  ");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(env.update).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: { pageId: "pg1", noteId: "n-draft", intent: "change", body: "Align the totals" },
  });
  await expect.element(textbox).not.toBeInTheDocument();
});

it("shows iter8's refusal in the bar and keeps Send disabled", async () => {
  using env = setup();
  env.send.mockReturnValue(Effect.succeed({ outcome: "refused", reason: "session-gone" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  const sendButton = screen.getByRole("button", { name: "Send round" });
  await expect.element(sendButton).toBeEnabled();

  screen
    .getByRole("button", { name: /Match the totals/ })
    .element()
    .focus();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(env.send).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: { pageId: "pg1", idempotencyKey: expect.any(String), noteIds: ["n-draft"] },
  });
  expect(env.navigate).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("toolbar"))
    .toMatchTextContent("The session that owns this page has ended");
  await expect.element(sendButton).toBeDisabled();
});

it("abbreviates a stale-page refusal in the bar and keeps the full sentence for screen readers", async () => {
  using env = setup();
  env.send.mockReturnValue(
    Effect.succeed({ outcome: "refused", reason: "stale-generation" } as const),
  );
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  const full = "iter8 reopened this page since it loaded. Reload it, then send again.";

  await screen.getByRole("button", { name: "Send round" }).click();
  await expect.element(screen.getByText("Page reopened. Reload to send.")).toBeVisible();
  await expect.element(screen.getByRole("status")).toMatchTextContent(full);
  await expect
    .element(screen.getByRole("button", { name: "Send round" }))
    .toHaveAccessibleDescription(full);
});

it("retries a send with an unknown outcome under the same idempotency key", async () => {
  using env = setup();
  const first = Promise.withResolvers<ReturnType<typeof iter8Rpc.sendIter8Round.run>>();
  env.send
    .mockReturnValueOnce(Effect.flatten(Effect.promise(() => first.promise)))
    .mockReturnValueOnce(Effect.succeed({ outcome: "accepted", roundId: "r2" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans` }));

  await screen.getByRole("button", { name: "Send round" }).click();
  await expect.element(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
  await act(async () => {
    first.resolve(Effect.interrupt);
  });
  await vi.waitFor(() => expect(env.toast).toHaveBeenCalledTimes(1));
  const toast = env.toast.mock.calls[0]![0];
  expect(toast).toMatchObject({
    type: "error",
    title: "The round may not have been sent",
    description: "Retrying is safe. It won't send the round twice.",
  });
  const retry = toast.actionProps?.onClick as (() => void) | undefined;
  expect(retry).toBeTypeOf("function");
  await act(() => retry!());

  expect(env.send).toHaveBeenCalledTimes(2);
  const keys = env.send.mock.calls.map(([, target]) => target.input.idempotencyKey);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[0]!.length).toBeGreaterThanOrEqual(8);
  await expect.element(screen.getByRole("button", { name: "Send round" })).toBeDisabled();
});

it("shows a failed review read in the pane with a Retry that subscribes again", async () => {
  let reads = 0;
  const failing = Atom.make((): ReviewResult => {
    reads += 1;
    return AsyncResult.fail(new Iter8ReviewError({ reason: "unavailable" }));
  });
  using env = setup(failing);
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  await expect.element(screen.getByText("Couldn't read iter8's review state.")).toBeVisible();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Couldn't read iter8's review state.");
  await expect.element(screen.getByTestId("page")).toBeVisible();
  const before = reads;
  await screen.getByRole("button", { name: "Retry" }).click();
  await vi.waitFor(() => expect(reads).toBe(before + 1));
});

it("shows the failure with Retry when the subscription fails after a snapshot without this page", async () => {
  const state = Atom.make<ReviewResult>(
    AsyncResult.success({
      ...snapshot,
      pages: [{ ...page, id: "pg2", origin: "http://pg2.localhost:4321" }],
    }),
  );
  let reads = 0;
  const source = Atom.make((get): ReviewResult => {
    reads += 1;
    return get(state);
  });
  using env = setup(source);
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  await expect.element(screen.getByTestId("page")).toBeVisible();
  expect(screen.container.textContent).toBe("page body");

  await act(() => {
    env.registry.set(state, AsyncResult.fail(new Iter8ReviewError({ reason: "unavailable" })));
  });
  await expect.element(screen.getByText("Couldn't read iter8's review state.")).toBeVisible();
  const before = reads;
  await screen.getByRole("button", { name: "Retry" }).click();
  await vi.waitFor(() => expect(reads).toBe(before + 1));
});

it.each([
  {
    case: "its instance's service is not running",
    canWrite: false,
    served: false,
    text: "iter8 is not running",
  },
  {
    case: "its instance does not serve the address",
    canWrite: true,
    served: false,
    text: "iter8 is not serving this page",
  },
])("blocks adding and sending when $case, and Retry reads the state again", async (input) => {
  const state = Atom.make<ReviewResult>(
    AsyncResult.success({
      ...snapshot,
      instances: [{ id: "main", label: ".iter8", canRead: true, canWrite: input.canWrite }],
      pages: [{ ...page, instanceId: "main", served: input.served }],
    }),
  );
  let reads = 0;
  const source = Atom.make((get): ReviewResult => {
    reads += 1;
    return get(state);
  });
  const pickNote = vi.fn(() => Promise.resolve(null));
  using env = setup(source);
  await using screen = await render(env.frame({ url: `${origin}/plans`, pickNote }));
  await expect.element(screen.getByRole("toolbar")).toMatchTextContent(input.text);
  await expect.element(screen.getByRole("button", { name: "Send round" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Add note" })).toBeDisabled();
  screen
    .getByRole("button", { name: /Match the totals/ })
    .element()
    .focus();
  await userEvent.keyboard("n");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(pickNote).not.toHaveBeenCalled();
  expect(env.send).not.toHaveBeenCalled();

  const before = reads;
  await screen.getByRole("button", { name: "Retry" }).click();
  await vi.waitFor(() => expect(reads).toBe(before + 1));
});

it("keeps adding and sending open when the page's instance serves it", async () => {
  using env = setup(
    Atom.make<ReviewResult>(
      AsyncResult.success({
        ...snapshot,
        sessions: snapshot.sessions.map((session) => ({ ...session, instanceId: "main" })),
        instances: [{ id: "main", label: ".iter8", canRead: true, canWrite: true }],
        pages: [{ ...page, instanceId: "main", served: true }],
      }),
    ),
  );
  await using screen = await render(env.frame({ url: `${origin}/plans` }));
  await expect.element(screen.getByRole("button", { name: "Send round" })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Add note" })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});

const servedSnapshot = (generation: number, notes: ReadonlyArray<Iter8Note> = page.notes) => ({
  ...snapshot,
  sessions: snapshot.sessions.map((session) => ({ ...session, instanceId: "dev" })),
  instances: [{ id: "dev", label: ".iter8-dev", canRead: true, canWrite: true }],
  pages: [{ ...page, notes: [...notes], instanceId: "dev", served: true, generation }],
});

it("sends the generation seen at the last load with the counted drafts, and a retry resends all of it", async () => {
  const source = Atom.make<ReviewResult>(AsyncResult.success(servedSnapshot(7)));
  using env = setup(source);
  const first = Promise.withResolvers<ReturnType<typeof iter8Rpc.sendIter8Round.run>>();
  env.send
    .mockReturnValueOnce(Effect.flatten(Effect.promise(() => first.promise)))
    .mockReturnValueOnce(Effect.succeed({ outcome: "accepted", roundId: "r2" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans`, pageLoadKey: "load-1" }));

  await act(() => env.registry.set(source, AsyncResult.success(servedSnapshot(8))));
  await screen.getByRole("button", { name: "Send round" }).click();
  const expected = {
    pageId: "pg1",
    idempotencyKey: expect.any(String),
    noteIds: ["n-draft"],
    instanceId: "dev",
    generation: 7,
  };
  expect(env.send).toHaveBeenLastCalledWith(expect.anything(), { environmentId, input: expected });

  const later = note({ id: "n-later", body: "Later draft", path: "/plans" });
  await act(() =>
    env.registry.set(source, AsyncResult.success(servedSnapshot(8, [...page.notes, later]))),
  );
  await act(async () => first.resolve(Effect.interrupt));
  await vi.waitFor(() => expect(env.toast).toHaveBeenCalledTimes(1));
  const retry = env.toast.mock.calls[0]![0].actionProps?.onClick as (() => void) | undefined;
  await act(() => retry!());

  expect(env.send).toHaveBeenCalledTimes(2);
  const [firstCall, secondCall] = env.send.mock.calls.map(([, target]) => target.input);
  expect(secondCall).toEqual(firstCall);
  expect(secondCall).toEqual(expected);
});

it("leaves the generation out when no load of the page has finished", async () => {
  using env = setup(Atom.make<ReviewResult>(AsyncResult.success(servedSnapshot(7))));
  env.send.mockReturnValue(Effect.succeed({ outcome: "accepted", roundId: "r2" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans`, pageLoadKey: null }));
  await screen.getByRole("button", { name: "Send round" }).click();
  expect(env.send.mock.calls[0]![1].input).not.toHaveProperty("generation");
});

it("clears a stale-page refusal when that page reloads, and sends the generation of the new load", async () => {
  const source = Atom.make<ReviewResult>(AsyncResult.success(servedSnapshot(5)));
  using env = setup(source);
  env.send
    .mockReturnValueOnce(
      Effect.succeed({ outcome: "refused", reason: "stale-generation" } as const),
    )
    .mockReturnValueOnce(Effect.succeed({ outcome: "accepted", roundId: "r2" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans`, pageLoadKey: "load-1" }));
  const sendButton = screen.getByRole("button", { name: "Send round" });

  await sendButton.click();
  await expect.element(screen.getByText("Page reopened. Reload to send.")).toBeVisible();
  await act(() => env.registry.set(source, AsyncResult.success(servedSnapshot(6))));
  await screen.rerender(env.frame({ url: `${origin}/plans`, pageLoadKey: "load-1" }));
  await expect.element(sendButton).toBeDisabled();

  await screen.rerender(env.frame({ url: `${origin}/plans`, pageLoadKey: "load-2" }));
  await expect.element(screen.getByText("Page reopened. Reload to send.")).not.toBeInTheDocument();
  await expect.element(sendButton).toBeEnabled();
  await sendButton.click();
  expect(env.send.mock.calls.map(([, target]) => target.input.generation)).toEqual([5, 6]);
});

it("keeps a session-gone refusal after the page reloads", async () => {
  using env = setup(Atom.make<ReviewResult>(AsyncResult.success(servedSnapshot(5))));
  env.send.mockReturnValue(Effect.succeed({ outcome: "refused", reason: "session-gone" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans`, pageLoadKey: "load-1" }));
  const sendButton = screen.getByRole("button", { name: "Send round" });
  await sendButton.click();
  const ended = "The session that owns this page has ended";
  await expect.element(screen.getByRole("toolbar")).toMatchTextContent(ended);

  await screen.rerender(env.frame({ url: `${origin}/plans`, pageLoadKey: "load-2" }));
  await expect.element(screen.getByRole("toolbar")).toMatchTextContent(ended);
  await expect.element(sendButton).toBeDisabled();
});

const threadCwd = "/work/thread";
const ownerless = (sessions: Iter8ReviewSnapshot["sessions"]): Iter8ReviewSnapshot => ({
  ...snapshot,
  sessions,
  pages: [{ ...page, ownerId: null }],
});

it("names the one live session in the thread's folder before writing, and pairs with it on send", async () => {
  using env = setup(
    Atom.make<ReviewResult>(
      AsyncResult.success(
        ownerless([
          { ...snapshot.sessions[0]!, ownerId: "owner-2", label: "Thread agent", cwd: threadCwd },
          { ...snapshot.sessions[0]!, ownerId: "owner-3", label: "Elsewhere" },
        ]),
      ),
    ),
  );
  env.send.mockReturnValue(Effect.succeed({ outcome: "accepted", roundId: "r2" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans`, threadCwd }));
  await expect.element(screen.getByText("Will pair with Thread agent on send")).toBeVisible();
  await expect.element(screen.getByText("No session owns this page")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Send round" }).click();
  expect(env.send.mock.calls[0]![1].input).toMatchObject({
    pageId: "pg1",
    noteIds: ["n-draft"],
    attachOwnerId: "owner-2",
  });
});

it("lets the reviewer choose among several sessions in the thread's folder before sending", async () => {
  using env = setup(
    Atom.make<ReviewResult>(
      AsyncResult.success(
        ownerless([
          { ...snapshot.sessions[0]!, ownerId: "owner-2", label: "First", cwd: threadCwd },
          { ...snapshot.sessions[0]!, ownerId: "owner-3", label: "Second", cwd: threadCwd },
        ]),
      ),
    ),
  );
  env.send.mockReturnValue(Effect.succeed({ outcome: "accepted", roundId: "r2" } as const));
  await using screen = await render(env.frame({ url: `${origin}/plans`, threadCwd }));
  const sendButton = screen.getByRole("button", { name: "Send round" });
  await expect.element(sendButton).toBeDisabled();
  await expect.element(sendButton).toHaveAccessibleDescription("Choose a session to pair with");
  await expect.element(screen.getByRole("toolbar").getByRole("status")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Choose a session to pair with" }).click();
  await screen.getByRole("menuitemradio", { name: "Second" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("menu")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Pairs with Second on send")).toBeVisible();
  await expect.element(sendButton).toBeEnabled();
  await sendButton.click();
  expect(env.send.mock.calls[0]![1].input).toMatchObject({ attachOwnerId: "owner-3" });
});

it("shows the iter8 attach command when no live session runs in the thread's folder", async () => {
  using env = setup(
    Atom.make<ReviewResult>(
      AsyncResult.success(ownerless([{ ...snapshot.sessions[0]!, ownerId: "owner-2" }])),
    ),
  );
  await using screen = await render(env.frame({ url: `${origin}/plans`, threadCwd }));
  await expect
    .element(
      screen.getByText(
        "No agent session in this thread is connected to iter8. Ask the agent to run:",
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByText("iter8 attach pg1", { exact: true })).toBeVisible();
  const sendButton = screen.getByRole("button", { name: "Send round" });
  await expect.element(sendButton).toBeDisabled();
  await expect.element(sendButton).toHaveAccessibleDescription("No session owns this page");
  await expect.element(screen.getByRole("toolbar").getByRole("status")).not.toBeInTheDocument();
});
