import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { showThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePullRequestsSupported: () => true,
  useIssuesSupported: () => true,
}));

function noticeTimers() {
  const timers = fakeTimers();
  return {
    async [Symbol.asyncDispose]() {
      if (!vi.isFakeTimers()) return;
      try {
        await act(() => vi.advanceTimersByTime(5_000));
      } finally {
        timers[Symbol.dispose]();
      }
    },
  };
}

function showNotice(
  notesMarkedDone?: number,
  action: Parameters<typeof showThreadUndoNotice>[0]["action"] = "Settled",
) {
  const undo = vi.fn(async () => AsyncResult.success(undefined));
  showThreadUndoNotice({
    action,
    claim: { isCurrent: () => true, finish: () => {} },
    failureTitle: "Could not restore thread",
    undo,
    ...(notesMarkedDone === undefined ? {} : { notesMarkedDone }),
  });
  return undo;
}

function NoticeRow() {
  return (
    <SidebarMenu className="w-64 flex-row items-center">
      <SidebarThreadUndoNotice />
    </SidebarMenu>
  );
}

function DefaultWidthFooter({ width = 256 }: { width?: number }) {
  return (
    <SidebarProvider>
      <div style={{ width }}>
        <SidebarChromeFooter />
      </div>
    </SidebarProvider>
  );
}

const lineHeight = (element: Element) => Number.parseFloat(getComputedStyle(element).lineHeight);

const UTILITY_LABELS = ["Settings", "Pull requests", "Issues", "Notes", "Slack", "Board", "Usage"];

const utilityButtons = () => [
  ...document.querySelectorAll<HTMLElement>('[data-slot="sidebar-footer"] ul > li > button'),
];

const overlaps = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

it.each([256, 320, 400])(
  "keeps all seven utility items on one evenly spaced row at %s px",
  async (width) => {
    await using _screen = await render(<DefaultWidthFooter width={width} />);
    await expect.element(page.getByRole("button", { name: "Usage" })).toBeVisible();

    const footerRect = document
      .querySelector<HTMLElement>('[data-slot="sidebar-footer"]')!
      .getBoundingClientRect();
    const rects = utilityButtons().map((button) => button.getBoundingClientRect());
    expect(rects).toHaveLength(UTILITY_LABELS.length);
    expect(footerRect.width).toBe(width);
    for (const rect of rects) {
      expect(Math.abs(rect.bottom - rects[0]!.bottom)).toBeLessThanOrEqual(1);
      expect(rect.width).toBeGreaterThanOrEqual(28);
      expect(rect.left).toBeGreaterThanOrEqual(footerRect.left);
      expect(rect.right).toBeLessThanOrEqual(footerRect.right);
    }
    const gaps = rects.slice(1).map((rect, index) => rect.left - rects[index]!.right);
    for (const gap of gaps) {
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(Math.abs(gap - gaps[0]!)).toBeLessThanOrEqual(1);
    }
  },
);

it("wraps the utility items onto more rows on a narrow sidebar without clipping or overlap", async () => {
  await using _screen = await render(<DefaultWidthFooter width={160} />);
  await expect.element(page.getByRole("button", { name: "Usage" })).toBeVisible();

  const footerRect = document
    .querySelector<HTMLElement>('[data-slot="sidebar-footer"]')!
    .getBoundingClientRect();
  const rects = utilityButtons().map((button) => button.getBoundingClientRect());
  expect(new Set(rects.map((rect) => Math.round(rect.top))).size).toBeGreaterThan(1);
  for (const [index, rect] of rects.entries()) {
    expect(rect.width).toBeGreaterThanOrEqual(28);
    expect(rect.left).toBeGreaterThanOrEqual(footerRect.left);
    expect(rect.right).toBeLessThanOrEqual(footerRect.right);
    for (const other of rects.slice(index + 1)) expect(overlaps(rect, other)).toBe(false);
  }
});

it("gives the settle summary with notes the whole footer width, unclipped, beside Undo", async () => {
  await using screen = await render(<DefaultWidthFooter />);
  await using _timers = noticeTimers();
  await act(() => showNotice(2));
  const text = screen.getByText("Settled · 2 notes marked done,", { exact: true });
  const undo = screen.getByRole("button", { name: /undo/i });
  await expect.element(text).toBeVisible();
  await expect.element(undo).toBeVisible();

  const footer = document.querySelector<HTMLElement>('[data-slot="sidebar-footer"]')!;
  const footerRect = footer.getBoundingClientRect();
  const textElement = text.element();
  const textRect = textElement.getBoundingClientRect();
  const undoRect = undo.element().getBoundingClientRect();
  const settings = screen.getByRole("button", { name: "Settings" }).element();

  expect(footerRect.width).toBe(256);
  expect(utilityButtons().map((button) => button.getAttribute("aria-label"))).toEqual(
    UTILITY_LABELS,
  );
  expect(textElement.scrollWidth).toBeLessThanOrEqual(textElement.clientWidth);
  expect(textElement.scrollHeight).toBeLessThanOrEqual(textElement.clientHeight);
  for (const rect of [textRect, undoRect]) {
    expect(rect.left).toBeGreaterThanOrEqual(footerRect.left);
    expect(rect.right).toBeLessThanOrEqual(footerRect.right);
    expect(rect.top).toBeGreaterThanOrEqual(footerRect.top);
    expect(rect.bottom).toBeLessThanOrEqual(footerRect.bottom);
  }
  expect(textRect.bottom).toBe(undoRect.bottom);
  expect(textRect.height).toBeLessThanOrEqual(2 * lineHeight(textElement));
  expect(undo.element().scrollWidth).toBeLessThanOrEqual(undo.element().clientWidth);
  expect(undoRect.width).toBeGreaterThan(lineHeight(textElement));
  for (const button of utilityButtons()) {
    expect(textRect.top).toBeGreaterThanOrEqual(button.getBoundingClientRect().bottom);
    expect(overlaps(undoRect, button.getBoundingClientRect())).toBe(false);
  }
  expect(settings.getBoundingClientRect().top).toBe(
    utilityButtons()[0]!.getBoundingClientRect().top,
  );
});

it("keeps the settle summary without notes readable on its own row under every utility item", async () => {
  await using screen = await render(<DefaultWidthFooter />);
  await using _timers = noticeTimers();
  const settings = screen.getByRole("button", { name: "Settings" }).element();
  const rowTop = settings.getBoundingClientRect().top;
  expect(utilityButtons()).toHaveLength(UTILITY_LABELS.length);
  await act(() => showNotice(undefined));
  const text = screen.getByText("Settled,", { exact: true });
  const undo = screen.getByRole("button", { name: /undo/i });
  await expect.element(text).toBeVisible();
  await expect.element(undo).toBeVisible();

  const footerRect = document
    .querySelector<HTMLElement>('[data-slot="sidebar-footer"]')!
    .getBoundingClientRect();
  const textElement = text.element();
  const textRect = textElement.getBoundingClientRect();
  const undoRect = undo.element().getBoundingClientRect();

  expect(settings.getBoundingClientRect().top).toBe(rowTop);
  expect(textElement.scrollWidth).toBeLessThanOrEqual(textElement.clientWidth);
  expect(textRect.height).toBeLessThanOrEqual(lineHeight(textElement));
  expect(undoRect.width).toBeGreaterThan(lineHeight(textElement));
  expect(textRect.bottom).toBe(undoRect.bottom);
  for (const rect of [textRect, undoRect]) {
    expect(rect.left).toBeGreaterThanOrEqual(footerRect.left);
    expect(rect.right).toBeLessThanOrEqual(footerRect.right);
    expect(rect.bottom).toBeLessThanOrEqual(footerRect.bottom);
  }
  for (const button of utilityButtons()) {
    expect(textRect.top).toBeGreaterThanOrEqual(button.getBoundingClientRect().bottom);
    expect(undoRect.top).toBeGreaterThanOrEqual(button.getBoundingClientRect().bottom);
  }
});

it.each([
  [1, "Settled · 1 note marked done,"],
  [2, "Settled · 2 notes marked done,"],
  [undefined, "Settled,"],
  [0, "Settled,"],
  [-1, "Settled,"],
] as const)("renders a settle with a note count of %s beside Undo", async (count, summary) => {
  await using screen = await render(<NoticeRow />);
  await using _timers = noticeTimers();
  await act(() => showNotice(count));
  const text = screen.getByText(summary, { exact: true });
  const undo = screen.getByRole("button", { name: /undo/i });
  await expect.element(text).toBeVisible();
  await expect.element(undo).toBeVisible();
  expect(text.element().getBoundingClientRect().bottom).toBe(
    undo.element().getBoundingClientRect().bottom,
  );
});

it.each([
  [2, 1, "Settled 2 · 3 notes marked done,"],
  [undefined, 0, "Settled 2,"],
] as const)(
  "shows the grouped settle summary for note counts of %s and %s",
  async (first, second, summary) => {
    await using screen = await render(<NoticeRow />);
    await using _timers = noticeTimers();
    await act(() => {
      showNotice(first);
      showNotice(second);
    });
    await expect.element(screen.getByText(summary, { exact: true })).toBeVisible();
  },
);

it("keeps the existing copy for other actions", async () => {
  await using screen = await render(<NoticeRow />);
  await using _timers = noticeTimers();
  await act(() => showNotice(2, "Unpinned"));
  await expect.element(screen.getByText("Unpinned,", { exact: true })).toBeVisible();
});

it("shows no text before the first notice and fades it out at five seconds", async () => {
  await using screen = await render(<NoticeRow />);
  await using _timers = noticeTimers();
  expect(screen.container.textContent).toBe("");
  await act(() => showNotice(2));
  const summary = screen.getByText("Settled · 2 notes marked done,", { exact: true });
  await expect.element(summary).toBeVisible();

  const row = screen.getByRole("listitem").element();
  const line = summary.element().parentElement!;
  await act(() => vi.advanceTimersByTime(4_999));
  expect(line).not.toHaveClass("opacity-0");
  expect(row).toHaveAttribute("aria-hidden", "false");
  await act(() => vi.advanceTimersByTime(1));
  expect(line).toHaveClass("opacity-0");
  expect(row).toHaveAttribute("aria-hidden", "true");
  expect(row).toHaveAttribute("inert");
});

it("calls the entry's undo and fades out the settle notice", async () => {
  await using screen = await render(<NoticeRow />);
  await using _timers = noticeTimers();
  const undo = await act(() => showNotice(2));
  const summary = screen.getByText("Settled · 2 notes marked done,", { exact: true });
  await expect.element(summary).toBeVisible();
  const line = summary.element().parentElement!;
  await expect.element(page.elementLocator(line)).toHaveStyle({ opacity: "1" });
  await clickWithFakeTimers(screen.getByRole("button", { name: /undo/i }));
  expect(undo).toHaveBeenCalledOnce();
  expect(line).toHaveClass("opacity-0");
  vi.useRealTimers();
  await expect.element(summary).not.toBeInTheDocument();
});
