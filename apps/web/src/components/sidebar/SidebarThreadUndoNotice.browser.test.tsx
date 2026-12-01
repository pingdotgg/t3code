import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { showThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { SidebarMenu } from "../ui/sidebar";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";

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
