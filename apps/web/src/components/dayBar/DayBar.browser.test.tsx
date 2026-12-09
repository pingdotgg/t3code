import type { DesktopCalendarEvents } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { fakeTimers, render, stubGlobal } from "../../../test/render";
import "~/index.css";

vi.mock(import("~/components/ui/sidebar"), async (original) => ({
  ...(await original()),
  useSidebar: (() => ({ open: false, isMobile: false })) as never,
}));

import { DayBar } from "./DayBar";

const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).getTime();

function withCalendar(result: DesktopCalendarEvents, openExternal = vi.fn(async () => true)) {
  return stubGlobal("desktopBridge", {
    appleCalendar: { events: async () => result },
    openExternal,
  });
}

describe("DayBar", () => {
  it("shows progress, the time and today's meetings in their colours", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(at(2, 14, 30));
    const openExternal = vi.fn(async () => true);
    using _bridge = withCalendar(
      {
        access: "granted",
        events: [
          {
            title: "Planning",
            startMs: at(2, 10),
            endMs: at(2, 11),
            allDay: false,
            calendar: "Work",
            color: "#1badf8",
          },
          {
            title: "Standup",
            startMs: at(2, 15),
            endMs: at(2, 15, 15),
            allDay: false,
            calendar: "Work",
            url: "https://teams.microsoft.com/l/meetup-join/x",
          },
        ],
      },
      openExternal,
    );
    await using _ = await render(<DayBar />);

    const bar = page.getByRole("progressbar", { name: "Working day" });
    await expect.element(bar).toHaveAttribute("aria-valuenow", "55");
    await expect
      .element(bar)
      .toHaveAttribute(
        "aria-valuetext",
        "14:30, 55% of the working day, next meeting Standup at 15:00",
      );
    await expect.element(page.getByText("55%", { exact: true })).toBeInTheDocument();

    const planning = page.getByRole("button", { name: "Planning, 10:00–11:00" });
    await expect.element(planning).toHaveAttribute("data-meeting-status", "past");
    await expect.element(planning).toHaveStyle({ backgroundColor: "rgb(27, 173, 248)" });

    const standup = page.getByRole("link", { name: "Standup, 15:00–15:15" });
    await expect.element(standup).toHaveAttribute("data-meeting-status", "upcoming");
    // 15:00 sits 60% along the 09:00–19:00 bar.
    const barRect = document.querySelector("[data-day-bar]")!.getBoundingClientRect();
    const standupRect = (standup.element() as HTMLElement).getBoundingClientRect();
    expect(barRect.height).toBe(20);
    expect((standupRect.left - barRect.left) / barRect.width).toBeCloseTo(0.6, 2);
    await standup.click();
    expect(openExternal).toHaveBeenCalledWith("https://teams.microsoft.com/l/meetup-join/x");
    expect(document.querySelector("[data-day-bar] p")?.textContent).toContain(
      "Next: Standup in 30m",
    );
    expect(document.querySelector("[data-day-bar] p")?.textContent).toContain(
      "55% done · 4h 30m left",
    );
    expect(document.querySelector("[data-day-bar-next-soon]")).toBeNull();
  });

  it("greys finished meetings, outlines canceled ones and warns when the next is close", async () => {
    using _timers = fakeTimers();
    // A day of its own: the calendar read is cached per day across tests.
    vi.setSystemTime(at(4, 10, 57));
    using _bridge = withCalendar({
      access: "granted",
      events: [
        {
          title: "Planning",
          startMs: at(4, 9, 30),
          endMs: at(4, 10),
          allDay: false,
          calendar: "Work",
        },
        {
          title: "Design",
          startMs: at(4, 10, 30),
          endMs: at(4, 11, 30),
          allDay: false,
          calendar: "Work",
        },
        {
          title: "Canceled: Sprint Planning",
          startMs: at(4, 10, 58),
          endMs: at(4, 11, 30),
          allDay: false,
          calendar: "Work",
        },
        {
          title: "Review",
          startMs: at(4, 11),
          endMs: at(4, 11, 30),
          allDay: false,
          calendar: "Work",
        },
      ],
    });
    await using _ = await render(<DayBar />);

    const canceled = page.getByRole("button", { name: "Canceled: Sprint Planning, 10:58–11:30" });
    await expect.element(canceled).toHaveAttribute("data-meeting-canceled", "");
    await expect
      .element(page.getByRole("button", { name: "Planning, 09:30–10:00" }))
      .toHaveClass(/grayscale/);
    const text = document.querySelector("[data-day-bar] p")?.textContent ?? "";
    expect(text).toContain("Now: Design, 33m left");
    expect(text).toContain("Next: Review in 3m");
    expect(document.querySelector("[data-day-bar-next-soon]")).not.toBeNull();
  });

  it("after hours spans the day to now, with the time since closing in red", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(at(8, 21));
    using _bridge = withCalendar({ access: "granted", events: [] });
    await using _ = await render(<DayBar />);

    const over = document.querySelector<HTMLElement>("[data-day-bar-overtime]");
    expect(over).not.toBeNull();
    expect(Number.parseFloat(over!.style.width)).toBeCloseTo(100 / 6, 1);
    const elapsed = document.querySelector<HTMLElement>("[data-day-bar-elapsed]");
    expect(Number.parseFloat(elapsed!.style.width)).toBeCloseTo(500 / 6, 1);
    expect(elapsed!.textContent).toBe("100%+20%");
    expect(document.querySelector("[data-day-bar] p")?.textContent).toContain("2h over");
  });

  it("explains a denied calendar and draws no meetings", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(at(3, 11));
    using _bridge = withCalendar({ access: "denied", events: [] });
    await using _ = await render(<DayBar />);

    await expect
      .poll(() => document.querySelector("[data-day-bar] p")?.textContent ?? "")
      .toContain("Calendar access off: enable in System Settings");
    expect(document.querySelectorAll("[data-meeting-status]")).toHaveLength(0);
  });

  it("is a muted line on the weekend", async () => {
    using _timers = fakeTimers();
    vi.setSystemTime(at(5, 12));
    await using _ = await render(<DayBar />);

    const bar = page.getByRole("progressbar", { name: "Working day" });
    await expect.element(bar).toHaveAttribute("aria-valuetext", "12:00, weekend");
    expect(document.querySelector("[data-day-bar]")?.hasAttribute("data-weekend")).toBe(true);
    expect(document.querySelector("[data-day-bar-now]")).toBeNull();
  });
});
