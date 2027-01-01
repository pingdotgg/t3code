import type { LegendListRef } from "@legendapp/list/react";
import { describe, expect, it, vi } from "vite-plus/test";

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

const TRUNCATE_STYLE =
  "overflow: hidden; text-overflow: ellipsis; white-space: nowrap; width: 140px; margin: 0;";

describe("useThreadFindNavigation truncated matches", () => {
  it("reveals clipped matches across truncated headings and restores ellipsis when leaving", async () => {
    using timeline = mountTimeline(
      `<div data-timeline-row-id="workflow">
         <h3 data-thread-find-text="true" class="truncate" style="${TRUNCATE_STYLE}">Long workflow heading leading up to workflow-tail</h3>
         <h4 style="display: flex; width: 140px; margin: 0;">
           <span data-thread-find-text="true" class="truncate" style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">Long phase heading leading up to phase-tail</span>
         </h4>
         <div data-thread-find-text="true">
           <div class="truncate" style="${TRUNCATE_STYLE}">Long template label leading up to template-tail</div>
           <p>plain tail body</p>
         </div>
       </div>`,
    );
    const entries = [{ id: "workflow" }];
    const listRef = {
      current: {
        getState: () => ({ scroll: 0 }),
        scrollToIndex: vi.fn().mockResolvedValue(undefined),
        scrollToOffset: vi.fn(),
      } as unknown as LegendListRef,
    };
    const [workflowTitle, phaseTitle, templateLabel] = [
      ...timeline.container.querySelectorAll<HTMLElement>(".truncate"),
    ];
    const renderNav = (query: string, occurrence: number, navigationId: number) => (
      <Navigation
        container={timeline.container}
        query={query}
        match={query ? { entryId: "workflow", runId: null, occurrence } : null}
        navigationId={navigationId}
        rowIndex={0}
        entries={entries}
        listRef={listRef}
        contentInsetEndAdjustment={0}
        listReady
        onJump={() => {}}
      />
    );

    const expectVisibleIn = (element: HTMLElement, occurrence: number) => {
      const range = collectThreadFindRanges(timeline.container, "tail")[occurrence]!.range;
      const rect = range.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      expect(element.scrollLeft).toBeGreaterThan(0);
      expect(element.style.textOverflow).toBe("clip");
      expect(rect.left).toBeGreaterThanOrEqual(box.left - 1);
      expect(rect.right).toBeLessThanOrEqual(box.right + 1);
    };

    await using screen = await render(renderNav("tail", 0, 1));
    expectVisibleIn(workflowTitle!, 0);

    await screen.rerender(renderNav("tail", 1, 2));
    expect(workflowTitle!.scrollLeft).toBe(0);
    expect(workflowTitle!.style.textOverflow).toBe("");
    expectVisibleIn(phaseTitle!, 1);

    await screen.rerender(renderNav("tail", 2, 3));
    expect(phaseTitle!.scrollLeft).toBe(0);
    expect(phaseTitle!.style.textOverflow).toBe("");
    expectVisibleIn(templateLabel!, 2);

    await screen.rerender(renderNav("tail", 3, 4));
    expect(templateLabel!.scrollLeft).toBe(0);
    expect(templateLabel!.style.textOverflow).toBe("");

    await screen.rerender(renderNav("tail", 0, 5));
    expectVisibleIn(workflowTitle!, 0);

    await screen.rerender(renderNav("", 0, 6));
    expect(workflowTitle!.scrollLeft).toBe(0);
    expect(workflowTitle!.style.textOverflow).toBe("");
  });

  it("reapplies horizontal reveal when an active truncated title remounts without jumping vertically", async () => {
    using timeline = mountTimeline(
      `<div style="height: 90px"></div>
       <div data-timeline-row-id="plan">
         <h3 data-thread-find-text="true" class="truncate" style="${TRUNCATE_STYLE}">Very long proposed plan title ending in omega</h3>
       </div>`,
    );
    const entries = [{ id: "plan" }];
    const scrollToIndex = vi.fn().mockResolvedValue(undefined);
    const scrollToOffset = vi.fn();
    const onJump = vi.fn();
    const listRef = {
      current: {
        getState: () => ({ scroll: 0 }),
        scrollToIndex,
        scrollToOffset,
      } as unknown as LegendListRef,
    };

    await using _screen = await render(
      <Navigation
        container={timeline.container}
        query="omega"
        match={{ entryId: "plan", runId: null, occurrence: 0 }}
        navigationId={1}
        rowIndex={0}
        entries={entries}
        listRef={listRef}
        contentInsetEndAdjustment={0}
        listReady
        onJump={onJump}
      />,
    );
    const originalTitle = timeline.container.querySelector<HTMLElement>("h3")!;
    expect(originalTitle.scrollLeft).toBeGreaterThan(0);
    expect(onJump).not.toHaveBeenCalled();

    // Simulate virtualization unmounting the row while Find stays open on the same match.
    timeline.container.innerHTML = "";
    await vi.waitFor(() => {
      expect(originalTitle.scrollLeft).toBe(0);
      expect(originalTitle.style.textOverflow).toBe("");
    });

    // Scrolling back remounts a fresh title at scrollLeft 0 near the top edge (where a vertical
    // reveal would jump) while keeping the same matchKey.
    timeline.container.innerHTML = `<div data-timeline-row-id="plan">
      <h3 data-thread-find-text="true" class="truncate" style="${TRUNCATE_STYLE}">Very long proposed plan title ending in omega</h3>
    </div>`;
    const remountedTitle = timeline.container.querySelector<HTMLElement>("h3")!;
    await vi.waitFor(() => {
      const range = collectThreadFindRanges(timeline.container, "omega")[0]!.range;
      const rect = range.getBoundingClientRect();
      const box = remountedTitle.getBoundingClientRect();
      expect(remountedTitle.scrollLeft).toBeGreaterThan(0);
      expect(remountedTitle.style.textOverflow).toBe("clip");
      expect(rect.left).toBeGreaterThanOrEqual(box.left - 1);
      expect(rect.right).toBeLessThanOrEqual(box.right + 1);
    });
    expect(onJump).not.toHaveBeenCalled();
    expect(scrollToIndex).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();
  });

  it("caps horizontal margin to available space so tight viewports keep the whole phrase in view", async () => {
    using timeline = mountTimeline(
      `<div data-timeline-row-id="plan">
         <h3 data-thread-find-text="true" class="truncate" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: 0;">prefix padding text target phrase middle padding text target phrase suffix padding text</h3>
       </div>`,
    );
    const heading = timeline.container.querySelector<HTMLElement>("h3")!;
    const phraseWidth = collectThreadFindRanges(
      timeline.container,
      "target phrase",
    )[0]!.range.getBoundingClientRect().width;
    // Size the heading only 8px wider than the phrase so a fixed 16px margin would clip one end.
    heading.style.width = `${Math.ceil(phraseWidth) + 8}px`;

    const entries = [{ id: "plan" }];
    const listRef = {
      current: {
        getState: () => ({ scroll: 0 }),
        scrollToIndex: vi.fn().mockResolvedValue(undefined),
        scrollToOffset: vi.fn(),
      } as unknown as LegendListRef,
    };
    const renderNav = (occurrence: number, navigationId: number) => (
      <Navigation
        container={timeline.container}
        query="target phrase"
        match={{ entryId: "plan", runId: null, occurrence }}
        navigationId={navigationId}
        rowIndex={0}
        entries={entries}
        listRef={listRef}
        contentInsetEndAdjustment={0}
        listReady
        onJump={() => {}}
      />
    );

    const expectEntirePhraseVisible = (occurrence: number) => {
      const range = collectThreadFindRanges(timeline.container, "target phrase")[occurrence]!.range;
      const rect = range.getBoundingClientRect();
      const box = heading.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(box.left);
      expect(rect.right).toBeLessThanOrEqual(box.right);
    };

    // Jump right to the second occurrence, then reverse jump back to the first.
    await using screen = await render(renderNav(1, 1));
    expectEntirePhraseVisible(1);

    await screen.rerender(renderNav(0, 2));
    expectEntirePhraseVisible(0);
  });
});
