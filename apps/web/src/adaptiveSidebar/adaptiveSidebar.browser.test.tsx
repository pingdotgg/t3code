import "../index.css";
import "./adaptiveSidebar.css";

import { ArrowLeftIcon } from "lucide-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import {
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarProvider,
} from "../components/ui/sidebar";
import { SidebarEmptyRow } from "../sidebarProjects/SidebarEmptyRow";
import { SidebarProjectRow } from "../sidebarProjects/SidebarProjectRow";
import { SidebarSectionHeader } from "../sidebarProjects/SidebarSectionHeader";
import {
  SidebarCompactNewThread,
  SidebarCompactTooltip,
  observeSidebarFooterHeight,
} from "./adaptiveSidebar";
import { SIDEBAR_COMPACT_WIDTH } from "./sidebarWidthMode";

const SECTIONS = [
  { title: "Projects", open: true },
  { title: "Schedules", open: false },
] as const;

/**
 * The sidebar as it renders: sections with a header in its gap wrapper and a
 * row, the column's compact New thread, then the
 * thread list group.
 */
function SidebarSections(props: { readonly compact: boolean; readonly threadsOpen: boolean }) {
  return (
    <div data-sidebar-compact={String(props.compact)}>
      <div data-app-sidebar="" style={{ width: props.compact ? SIDEBAR_COMPACT_WIDTH : 256 }}>
        {SECTIONS.map((section) => (
          <div key={section.title}>
            <div>
              <SidebarSectionHeader title={section.title} open={section.open} onToggle={() => {}} />
            </div>
            {section.open ? (
              <div data-sidebar="menu-button" className="flex">
                <span data-testid={`${section.title} icon`}>I</span>
                <span>{`${section.title} row`}</span>
                <span>
                  <button type="button" data-slot="task-run-counts">
                    1
                  </button>
                </span>
              </div>
            ) : null}
          </div>
        ))}
        <div data-sidebar-threads-section="">
          <button type="button" data-sidebar-compact-new-thread="">
            New thread
          </button>
        </div>
        <div data-sidebar-thread-list="">
          <div>Thread list</div>
        </div>
      </div>
    </div>
  );
}

const shown = (element: Element | null | undefined) => element?.checkVisibility() ?? false;

describe("compact sidebar sections", () => {
  it("turns an open section's header into a gap and leaves out a collapsed one", async () => {
    await using screen = await render(<SidebarSections compact threadsOpen />);
    const headers = [...screen.container.querySelectorAll("[data-sidebar-section-header]")];
    const [projects, schedules] = headers;
    expect([shown(projects), shown(schedules)]).toEqual([true, false]);
    expect(shown(projects?.querySelector("button"))).toBe(false);
  });

  it("shows a list row as its icon in a centred 40px square, with no dot for its end", async () => {
    await using screen = await render(<SidebarSections compact threadsOpen />);
    const icon = screen.getByTestId("Projects icon").element();
    const row = icon.parentElement!;
    expect([...row.children].map(shown)).toEqual([true, false, false]);
    expect(getComputedStyle(icon, "::after").content).toBe("none");
    const box = row.getBoundingClientRect();
    const column = row.parentElement!.parentElement!.getBoundingClientRect();
    expect([box.width, box.height]).toEqual([40, 40]);
    expect(box.left - column.left).toBe(column.right - box.right);
  });

  it("leaves the thread list out and keeps New thread, even with Threads collapsed", async () => {
    await using screen = await render(<SidebarSections compact threadsOpen={false} />);
    expect(shown(screen.getByText("Thread list").element())).toBe(false);
    expect(shown(screen.getByRole("button", { name: "New thread" }).element())).toBe(true);
  });

  it("leaves the full sidebar as it is", async () => {
    await using screen = await render(<SidebarSections compact={false} threadsOpen />);
    await expect.element(screen.getByRole("button", { name: "Schedules" })).toBeVisible();
    await expect.element(screen.getByText("Projects row")).toBeVisible();
    await expect.element(screen.getByText("Thread list")).toBeVisible();
    expect(shown(screen.container.querySelector("[data-sidebar-compact-new-thread]"))).toBe(false);
  });

  it("names every compact row, which shows only its icon", async () => {
    await page.viewport(1280, 800);
    localStorage.setItem("cue:sidebar-compact", "true");
    using _stored = {
      [Symbol.dispose]: () => localStorage.removeItem("cue:sidebar-compact"),
    };
    await using screen = await render(
      <SidebarProvider>
        <div data-sidebar-compact="true">
          <div data-app-sidebar="">
            <SidebarMenu>
              <SidebarCompactTooltip label="Tasks">
                <SidebarMenuButton>
                  <span>I</span>
                  <span>Tasks</span>
                  <span>3</span>
                </SidebarMenuButton>
              </SidebarCompactTooltip>
              <SidebarProjectRow
                label="Alpha"
                icon={<span>A</span>}
                isActive={false}
                newChatLabel="New chat in Alpha"
                onSelect={() => {}}
                onNewChat={() => {}}
              />
              <SidebarEmptyRow label="Add a project" onClick={() => {}} />
            </SidebarMenu>
            <SidebarCompactNewThread tooltip="New thread (mod+N)" onClick={() => {}} />
            <div data-sidebar="footer">
              <SidebarMenu>
                <SidebarMenuButton data-track="sidebar.back">
                  <ArrowLeftIcon />
                  <span>Back</span>
                </SidebarMenuButton>
              </SidebarMenu>
            </div>
          </div>
        </div>
      </SidebarProvider>,
    );
    for (const name of ["Tasks", "Alpha", "Add a project", "New thread", "Back"]) {
      await expect.element(screen.getByRole("button", { name, exact: true })).toBeVisible();
    }
  });
});

/** The sidebar's frame: the titlebar row, its one scroll of rows, then the footer. */
function SidebarFrame(props: { readonly compact: boolean }) {
  return (
    <SidebarProvider className="min-h-0" data-sidebar-compact={String(props.compact)}>
      <div data-app-sidebar="" style={{ width: props.compact ? SIDEBAR_COMPACT_WIDTH : 256 }}>
        <div data-sidebar="sidebar" data-slot="sidebar-inner" className="flex h-80 flex-col">
          {/* Upstream's folder drop zone (`SidebarFolderDrop`) wraps the sidebar's parts. */}
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div data-sidebar-chrome-header="" className="relative h-(--workspace-topbar-height)" />
            <SidebarContent>
              {Array.from({ length: 30 }, (_, index) => (
                <button key={index} type="button" className="h-8 shrink-0">
                  {`Row ${index}`}
                </button>
              ))}
            </SidebarContent>
            <SidebarFooter ref={observeSidebarFooterHeight}>
              <SidebarMenu>
                <SidebarMenuButton>Settings</SidebarMenuButton>
              </SidebarMenu>
            </SidebarFooter>
          </div>
        </div>
      </div>
    </SidebarProvider>
  );
}

describe("sidebar scroll under the titlebar row and footer", () => {
  const hitAt = (x: number, y: number) => document.elementFromPoint(x, y);

  it.each([false, true])(
    "keeps the pointer on the titlebar row over a row scrolled under it (compact %s)",
    async (compact) => {
      await using screen = await render(<SidebarFrame compact={compact} />);
      const header = screen.container.querySelector<HTMLElement>("[data-sidebar-chrome-header]")!;
      const firstRow = screen.getByRole("button", { name: "Row 0" }).element();
      const rest = header.getBoundingClientRect();
      expect(firstRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(rest.bottom);
      const scroller = compact
        ? screen.container.querySelector<HTMLElement>("[data-sidebar=sidebar]")!
        : screen.container.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")!;
      await act(() => {
        scroller.scrollTop = 200;
      });
      const box = header.getBoundingClientRect();
      expect([box.top, box.bottom]).toEqual([rest.top, rest.bottom]);
      const x = box.left + 20;
      const y = (box.top + box.bottom) / 2;
      const under = screen.container.querySelectorAll("[data-slot=sidebar-content] button");
      expect(
        [...under].some((row) => {
          const rect = row.getBoundingClientRect();
          return rect.top <= y && y <= rect.bottom;
        }),
      ).toBe(true);
      expect(hitAt(x, y)).toBe(header);
    },
  );

  it("keeps the pointer on the footer over the rows under it, and pads the end by its height", async () => {
    await using screen = await render(<SidebarFrame compact={false} />);
    const footer = screen.container.querySelector<HTMLElement>("[data-sidebar=footer]")!;
    const settings = screen.getByRole("button", { name: "Settings" }).element();
    const box = settings.getBoundingClientRect();
    expect(hitAt(box.left + 4, box.top + 4)).toBe(settings);
    const edge = footer.getBoundingClientRect();
    await vi.waitFor(() =>
      expect(
        footer
          .closest<HTMLElement>("[data-sidebar=sidebar]")!
          .style.getPropertyValue("--sidebar-footer-height"),
      ).toBe(`${edge.height}px`),
    );
    expect(hitAt(edge.left + 20, edge.top + 2)).toBe(footer);
    const viewport = screen.container.querySelector<HTMLElement>(
      "[data-slot=scroll-area-viewport]",
    )!;
    await act(() => {
      viewport.scrollTop = viewport.scrollHeight;
    });
    const lastRow = screen.getByRole("button", { name: "Row 29" }).element();
    expect(lastRow.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      footer.getBoundingClientRect().top,
    );
  });

  it("scrolls the compact column as one under the wheel, over a row and over the footer", async () => {
    await using screen = await render(<SidebarFrame compact />);
    const column = screen.container.querySelector<HTMLElement>("[data-sidebar=sidebar]")!;
    const settings = screen.getByRole("button", { name: "Settings" });
    expect(column.scrollHeight).toBeGreaterThan(column.clientHeight);
    await userEvent.wheel(screen.getByRole("button", { name: "Row 3" }), { delta: { y: 120 } });
    await vi.waitFor(() => expect(column.scrollTop).toBeGreaterThan(0));
    const scrolled = column.scrollTop;
    await userEvent.wheel(settings, { delta: { y: 120 } });
    await vi.waitFor(() => expect(column.scrollTop).toBeGreaterThan(scrolled));
    await userEvent.wheel(screen.getByRole("button", { name: "Row 12" }), {
      delta: { y: 4000 },
    });
    await vi.waitFor(() =>
      expect(column.scrollTop).toBe(column.scrollHeight - column.clientHeight),
    );
    await expect.element(screen.getByRole("button", { name: "Row 29" })).toBeInViewport();
    await expect.element(settings).toBeInViewport();
  });
});
