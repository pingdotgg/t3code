import type { LegendListRef } from "@legendapp/list/react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

import {
  collectFindRuns,
  collectThreadFindRanges,
  findRunRange,
  useThreadFindHighlights,
} from "./threadFindHighlights";
import { readThreadFindPosition } from "./threadFindPosition";
import { useThreadFindNavigation } from "./useThreadFindNavigation";

function row(html: string) {
  const container = document.createElement("div");
  container.innerHTML = `<div data-timeline-row-id="row"><div data-thread-find-text>${html}</div></div>`;
  return container;
}

describe("collectThreadFindRanges", () => {
  it("finds matches split across inline token spans, in order", () => {
    const container = row(
      "<pre><code><span>con</span><span>st</span> a = <span>c</span>onst; const</code></pre>",
    );
    const ranges = collectThreadFindRanges(container, "const");
    expect(ranges.map((match) => [match.occurrence, match.range.toString()])).toEqual([
      [0, "const"],
      [1, "const"],
      [2, "const"],
    ]);
  });

  it("walks nested token siblings across comments but stops at ignored content", () => {
    const container = row(
      "<pre><code><span>con<!--gap--><i>st</i></span> <span>n</span> = 1; " +
        "<span>con</span><span data-thread-find-ignore>skip</span>st n</code></pre>",
    );
    const matches = collectThreadFindRanges(container, "const n");
    expect(matches.map((match) => match.range.toString())).toEqual(["const n"]);
  });

  it("highlights the matched text after a CRLF line break in a text node", () => {
    const container = row('<span class="whitespace-pre-wrap"></span>');
    // React sets text directly, so the CRLF reaches the DOM as two code units.
    container.querySelector("span")!.textContent = "first\r\nneedle";
    expect(
      collectThreadFindRanges(container, "needle").map((match) => match.range.toString()),
    ).toEqual(["needle"]);
    expect(
      collectThreadFindRanges(container, "first needle").map((match) => match.range.toString()),
    ).toEqual(["first\r\nneedle"]);
  });

  it("skips text only screen readers get, such as the footnotes label", () => {
    const container = row(
      '<p>Release notes</p><section class="footnotes"><h2 class="sr-only">Footnotes</h2><ol><li><p>More notes</p></li></ol></section>',
    );
    expect(
      collectThreadFindRanges(container, "notes").map((match) => [
        match.occurrence,
        match.range.toString(),
        match.range.startContainer.parentElement?.tagName,
      ]),
    ).toEqual([
      [0, "notes", "P"],
      [1, "notes", "P"],
    ]);
  });

  it("finds a search snippet's phrase across the message's repeated spaces", () => {
    const container = row('<span class="whitespace-pre-wrap">Please deploy  Café today</span>');
    expect(
      collectThreadFindRanges(container, "deploy Café").map((match) => match.range.toString()),
    ).toEqual(["deploy  Café"]);
  });
});

it("reads collapsed spaces as shown for file find and highlights the original text", () => {
  using page = mountTimeline(
    '<p>The release  checklist <b> is</b>\n  ready.</p><p style="white-space: pre-wrap">a  b</p>',
  );
  const runs = collectFindRuns(page.container, true);
  expect(runs.map((run) => run.text)).toEqual(["The release checklist is ready.", "a  b"]);
  expect(findRunRange(runs[0]!, 4, 26)?.toString()).toBe("release  checklist  is\n  ready");
});

function Highlights(props: Parameters<typeof useThreadFindHighlights>[0]) {
  useThreadFindHighlights(props);
  return null;
}

function mountTimeline(html: string) {
  const container = document.createElement("div");
  container.style.cssText = "height: 200px; width: 300px; overflow: auto";
  container.innerHTML = html;
  document.body.append(container);
  return { container, [Symbol.dispose]: () => container.remove() };
}

const painted = () => [...(CSS.highlights.get("t3-thread-find") ?? [])] as Range[];
const paintedIn = (element: Element) =>
  painted().filter((range) => element.contains(range.startContainer)).length;

it("registers a row's matches only while it is near the viewport, and again after its text changes", async () => {
  using timeline = mountTimeline(
    `<div data-list style="height: 100%; overflow: auto">
       <div data-timeline-row-id="near"><div data-thread-find-text>e e e</div></div>
       <div style="height: 5000px"></div>
       <div data-timeline-row-id="far"><div data-thread-find-text>e e</div></div>
     </div>`,
  );
  const list = timeline.container.querySelector("[data-list]")!;
  const [near, far] = [...timeline.container.querySelectorAll("[data-thread-find-text]")];
  const onActiveRange = vi.fn<(range: Range | null) => void>();
  await using _screen = await render(
    <Highlights
      container={timeline.container}
      query="e"
      activeRowId="far"
      activeOccurrence={1}
      navigationId={0}
      onActiveRange={onActiveRange}
    />,
  );
  expect([paintedIn(near!), paintedIn(far!)]).toEqual([3, 0]);
  expect(CSS.highlights.get("t3-thread-find-active")?.size).toBe(1);
  expect(far!.contains(onActiveRange.mock.lastCall?.[0]?.startContainer ?? null)).toBe(true);

  near!.append(" e");
  await vi.waitFor(() => expect(paintedIn(near!)).toBe(4));

  list.scrollTop = list.scrollHeight;
  await vi.waitFor(() => expect([paintedIn(near!), paintedIn(far!)]).toEqual([0, 1]));
});

it("opens a folded match when find navigates to it, and leaves a fold the user closes closed", async () => {
  using timeline = mountTimeline(
    `<div data-timeline-row-id="row"><div hidden="until-found"><div data-thread-find-text>needle needle</div></div></div>`,
  );
  const fold = timeline.container.querySelector("[hidden]")!;
  let reveals = 0;
  fold.addEventListener("beforematch", () => {
    reveals++;
    fold.removeAttribute("hidden");
  });
  const onActiveRange = vi.fn<(range: Range | null) => void>();
  const highlights = (navigationId: number, activeOccurrence: number) => (
    <Highlights
      container={timeline.container}
      query="needle"
      activeRowId="row"
      activeOccurrence={activeOccurrence}
      navigationId={navigationId}
      onActiveRange={onActiveRange}
    />
  );
  const shown = () => vi.waitFor(() => expect(onActiveRange.mock.lastCall?.[0]).toBeTruthy());
  const collapseStays = async () => {
    const calls = onActiveRange.mock.calls.length;
    fold.setAttribute("hidden", "until-found");
    await vi.waitFor(() => expect(onActiveRange.mock.calls.length).toBeGreaterThan(calls));
    expect(fold.hasAttribute("hidden")).toBe(true);
  };
  await using screen = await render(highlights(0, 0));
  await shown();
  await collapseStays();

  await screen.rerender(highlights(1, 1));
  await shown();
  // Stepping to another match inside the open fold does not let it reopen after a collapse.
  await screen.rerender(highlights(2, 0));
  await shown();
  await collapseStays();

  await screen.rerender(highlights(3, 0));
  await shown();
  expect(reveals).toBe(3);
});

it("starts at occurrence 0 when the top visible row forwards to another entry", () => {
  using timeline = mountTimeline(
    `<div data-timeline-row-id="work-1" style="height: 120px">
       <div data-thread-find-text style="height: 30px">needle needle</div>
     </div>
     <div data-timeline-row-id="msg-2" style="height: 120px">
       <div data-thread-find-text>needle</div>
     </div>`,
  );
  timeline.container.scrollTop = 50;
  expect(
    readThreadFindPosition(
      timeline.container,
      "needle",
      (rowId) => (rowId === "work-1" ? "msg-2" : rowId),
      0,
    ),
  ).toEqual({ entryId: "msg-2", occurrence: 0 });
});

it("anchors hidden matches to their enclosing rendered box in readThreadFindPosition", () => {
  const wrapper = document.createElement("div");
  wrapper.innerHTML = `<div style="height: 60px"></div>`;
  document.body.append(wrapper);
  try {
    const timeline = document.createElement("div");
    timeline.style.cssText = "height: 200px; width: 300px; overflow: auto";
    wrapper.append(timeline);

    timeline.innerHTML = `<div data-timeline-row-id="folded">
      <div style="height: 40px">Automation header</div>
      <div class="overflow-hidden"><div hidden data-thread-find-text>needle needle</div></div>
    </div>`;
    expect(readThreadFindPosition(timeline, "needle", (id) => id, 0)).toEqual({
      entryId: "folded",
      occurrence: 0,
    });

    timeline.innerHTML = `<div data-timeline-row-id="mermaid">
      <div data-thread-find-text>
        <p style="margin: 0; height: 40px">needle</p>
        <div>
          <div data-markdown-mermaid style="height: 120px">diagram</div>
          <pre hidden aria-hidden>needle</pre>
        </div>
        <p style="margin: 0; height: 400px">needle</p>
      </div>
    </div>`;
    expect(readThreadFindPosition(timeline, "needle", (id) => id, 0)).toEqual({
      entryId: "mermaid",
      occurrence: 0,
    });
    timeline.scrollTop = 60;
    expect(readThreadFindPosition(timeline, "needle", (id) => id, 0)).toEqual({
      entryId: "mermaid",
      occurrence: 1,
    });
    timeline.scrollTop = 170;
    expect(readThreadFindPosition(timeline, "needle", (id) => id, 0)).toEqual({
      entryId: "mermaid",
      occurrence: 2,
    });
  } finally {
    wrapper.remove();
  }
});

function Navigation(props: Parameters<typeof useThreadFindNavigation>[0]) {
  useThreadFindNavigation(props);
  return null;
}

function navigation(container: HTMLElement, query: string) {
  const entries = [{ id: "row" }];
  const onJump = vi.fn().mockResolvedValue(undefined);
  const listRef = {
    current: {
      getState: () => ({ scroll: 0 }),
      scrollToIndex: onJump,
      scrollToOffset: onJump,
    } as unknown as LegendListRef,
  };
  let navigationId = 0;
  const select = (occurrence: number | null) => (
    <Navigation
      container={container}
      query={occurrence === null ? "" : query}
      match={occurrence === null ? null : { entryId: "row", runId: null, occurrence }}
      navigationId={++navigationId}
      rowIndex={0}
      entries={entries}
      listRef={listRef}
      contentInsetEndAdjustment={0}
      listReady
      onJump={onJump}
    />
  );
  return { select, onJump };
}

function expectVisibleIn(element: HTMLElement, tolerance = 1) {
  const [match] = [...(CSS.highlights.get("t3-thread-find-active") ?? [])];
  if (!(match instanceof Range)) throw new Error("Missing active match");
  const rect = match.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  expect(element.contains(match.startContainer)).toBe(true);
  expect(element.scrollLeft).toBeGreaterThan(0);
  expect(element.style.textOverflow).toBe("clip");
  expect(rect.left).toBeGreaterThanOrEqual(box.left - tolerance);
  expect(rect.right).toBeLessThanOrEqual(box.right + tolerance);
}

function expectRestored(element: HTMLElement) {
  expect(element.scrollLeft).toBe(0);
  expect(element.style.textOverflow).toBe("");
}

it("leaves a code block in place when its match is already fully visible", async () => {
  using timeline = mountTimeline(
    `<div data-timeline-row-id="row">
       <pre data-thread-find-text style="overflow: auto; width: 13ch; font-family: monospace">const target = getValue();</pre>
     </div>`,
  );
  const { select } = navigation(timeline.container, "target");
  await using _screen = await render(select(0));
  expect(timeline.container.querySelector("pre")!.scrollLeft).toBe(0);
});

describe("useThreadFindNavigation truncated matches", () => {
  it("reveals headings and nested labels and restores ellipsis when leaving", async () => {
    using timeline = mountTimeline(
      `<div data-timeline-row-id="row">
         <h3 data-thread-find-text class="truncate" style="width: 140px">Long workflow heading leading up to workflow-tail</h3>
         <h4 style="display: flex; width: 140px; margin: 0;">
           <span data-thread-find-text class="min-w-0 truncate">Long phase heading leading up to phase-tail</span>
         </h4>
         <div data-thread-find-text>
           <div class="truncate" style="width: 140px">Long template label leading up to template-tail</div>
           <p>plain tail body</p>
         </div>
       </div>`,
    );
    const { select } = navigation(timeline.container, "tail");
    const titles = timeline.container.querySelectorAll<HTMLElement>(".truncate");
    await using screen = await render(select(0));
    for (const [index, title] of titles.entries()) {
      expectVisibleIn(title);
      await screen.rerender(select(index + 1));
      expectRestored(title);
    }
    await screen.rerender(select(0));
    expectVisibleIn(titles[0]!);
    await screen.rerender(select(null));
    expectRestored(titles[0]!);
    expect(getComputedStyle(titles[0]!).textOverflow).toBe("ellipsis");
  });

  it("reveals a remounted title without jumping vertically", async () => {
    const row = `<div data-timeline-row-id="row">
      <h3 data-thread-find-text class="truncate" style="width: 140px">Very long proposed plan title ending in omega</h3>
    </div>`;
    using timeline = mountTimeline(
      `<div style="display: grid; align-content: center; height: 100%">${row}</div>`,
    );
    const { select, onJump } = navigation(timeline.container, "omega");
    const original = timeline.container.querySelector("h3")!;
    await using screen = await render(select(0));
    expectVisibleIn(original);

    timeline.container.innerHTML = "";
    await vi.waitFor(() => expectRestored(original));
    // Remount near the top edge where a second vertical reveal would jump.
    timeline.container.innerHTML = row;
    const remounted = timeline.container.querySelector("h3")!;
    await vi.waitFor(() => expectVisibleIn(remounted));
    expect(onJump).not.toHaveBeenCalled();
    await screen.unmount();
    expectRestored(remounted);
  });

  it("keeps the whole phrase visible in a narrow title in both directions", async () => {
    using timeline = mountTimeline(
      `<div data-timeline-row-id="row">
         <h3 data-thread-find-text class="truncate" style="width: 140px">prefix padding text target phrase middle padding text target phrase suffix padding text</h3>
       </div>`,
    );
    const heading = timeline.container.querySelector("h3")!;
    const query = "target phrase";
    const [first] = collectThreadFindRanges(timeline.container, query);
    heading.style.width = `${Math.ceil(first!.range.getBoundingClientRect().width) + 8}px`;

    const { select } = navigation(timeline.container, query);
    await using screen = await render(select(1));
    expectVisibleIn(heading, 0);
    const second = heading.scrollLeft;
    await screen.rerender(select(0));
    expectVisibleIn(heading, 0);
    expect(heading.scrollLeft).toBeLessThan(second);
  });
});
