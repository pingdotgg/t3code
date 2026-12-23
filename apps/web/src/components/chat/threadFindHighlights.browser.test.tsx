import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { toHtml } from "hast-util-to-html";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { wordsHast } from "~/markdown/wordsHast";

import { collectThreadFindRanges, useThreadFindHighlights } from "./threadFindHighlights";
import { readThreadFindPosition } from "./threadFindPosition";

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

  it.each([
    ["Energy $E = mc^2$ and $E$ alone", "E"],
    ["Both $a_1 * b_2$ and *a_1* here", "a_1"],
    ["Split $x *y* z$ text", "y"],
    ["Before\n\n$$\n\\alpha + \\alpha\n$$\n\nafter alpha", "alpha"],
    ["| a | b |\n| - | - |\n| $x$ | x |", "x"],
    ["The sum $n+1$ follows", "sum $n"],
  ])("counts the matches the server counts in %j", (text, query) => {
    const container = row(
      toHtml(
        wordsHast(text, {
          math: true,
          mathSearch: true,
          breaks: false,
          escapeHtml: false,
          insights: false,
          extensions: {},
        }),
      ),
    );
    const expected = (
      searchableMessageSegments({ role: "assistant", text, streaming: false }) ?? []
    ).reduce((count, segment) => count + findThreadSearchOccurrences(segment, query).length, 0);
    expect(expected).toBeGreaterThan(0);
    expect(collectThreadFindRanges(container, query)).toHaveLength(expected);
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

function Highlights(
  props: Omit<Parameters<typeof useThreadFindHighlights>[0], "navigationId"> & {
    readonly navigationId?: number;
  },
) {
  useThreadFindHighlights({ navigationId: 0, ...props });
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

it("paints only matches near the viewport plus the active one, in a row with more matches than a call can take as arguments", async () => {
  const count = 200_000;
  const onActiveRange = vi.fn<(range: Range | null) => void>();
  using timeline = mountTimeline(
    `<div data-timeline-row-id="row"><div data-thread-find-text>${"e x".repeat(count)}</div></div>`,
  );
  await using _screen = await render(
    <Highlights
      container={timeline.container}
      query="e"
      activeRowId="row"
      activeOccurrence={count - 1}
      onActiveRange={onActiveRange}
    />,
  );
  const visible = painted();
  expect(visible.length).toBeGreaterThan(0);
  expect(visible.length).toBeLessThan(5_000);
  expect(Math.max(...visible.map((range) => range.startOffset))).toBeLessThan(count);
  expect(CSS.highlights.get("t3-thread-find-active")?.size).toBe(1);
  expect(onActiveRange.mock.lastCall?.[0]?.startOffset).toBe((count - 1) * 3);

  timeline.container.scrollTop = timeline.container.scrollHeight;
  await vi.waitFor(() =>
    expect(Math.max(...painted().map((range) => range.startOffset))).toBe((count - 2) * 3),
  );
  expect(painted().length).toBeLessThan(5_000);
});

it("paints every match near the viewport when cells lay text out in a different order than the DOM", async () => {
  using timeline = mountTimeline(
    `<div data-timeline-row-id="row"><div data-thread-find-text><table style="width: 100%"><tr>
       <td style="vertical-align: top">${"e x ".repeat(5_000)}</td>
       <td style="vertical-align: top">${"e x ".repeat(5_000)}</td>
     </tr></table></div></div>`,
  );
  const cells = [...timeline.container.querySelectorAll("td")];
  const ranges = collectThreadFindRanges(timeline.container, "e");
  const key = (range: Range) =>
    `${cells.indexOf(range.startContainer.parentElement as HTMLTableCellElement)}:${range.startOffset}`;
  const missing = () => {
    const viewport = timeline.container.getBoundingClientRect();
    const [top, bottom] = [viewport.top - viewport.height, viewport.bottom + viewport.height];
    const shown = new Set(painted().map(key));
    return ranges.filter(({ range }) => {
      const rect = range.getBoundingClientRect();
      return rect.bottom >= top && rect.top <= bottom && !shown.has(key(range));
    }).length;
  };
  await using _screen = await render(
    <Highlights
      container={timeline.container}
      query="e"
      activeRowId={null}
      activeOccurrence={0}
      onActiveRange={() => {}}
    />,
  );
  expect(missing()).toBe(0);

  timeline.container.scrollTop = 1_000;
  await vi.waitFor(() => expect(missing()).toBe(0));
  expect(painted().length).toBeLessThan(ranges.length / 2);
});

it("skips a hidden block's matches without measuring each one", async () => {
  using timeline = mountTimeline(
    `<div data-timeline-row-id="row"><div data-thread-find-text>
       <div style="display: none">${"e x ".repeat(10_000)}</div><p>e</p>
     </div></div>`,
  );
  const visible = timeline.container.querySelector("p")!;
  using measure = vi.spyOn(Range.prototype, "getBoundingClientRect");
  await using _screen = await render(
    <Highlights
      container={timeline.container}
      query="e"
      activeRowId={null}
      activeOccurrence={0}
      onActiveRange={() => {}}
    />,
  );
  expect([painted().length, paintedIn(visible)]).toEqual([1, 1]);
  expect(measure.mock.calls.length).toBeLessThan(100);
});

it("tints a matching formula whole and clears it when find closes", async () => {
  using timeline = mountTimeline(
    `<div data-timeline-row-id="row"><div data-thread-find-text><p>see x in
       <span data-markdown-math="inline" data-thread-find-math="x + x"><svg></svg></span>
     </p></div></div>`,
  );
  const formula = timeline.container.querySelector<HTMLElement>("[data-markdown-math]")!;
  const find = (query: string, activeOccurrence: number) => (
    <Highlights
      container={timeline.container}
      query={query}
      activeRowId="row"
      activeOccurrence={activeOccurrence}
      onActiveRange={() => {}}
    />
  );
  await using screen = await render(find("x", 0));
  expect(formula.dataset.threadFindMatch).toBe("match");
  expect(painted()).toHaveLength(0);

  await screen.rerender(find("x", 1));
  expect(formula.dataset.threadFindMatch).toBe("active");
  expect(painted().map((range) => range.toString())).toEqual(["x"]);

  await screen.rerender(find("", 0));
  expect(formula.dataset.threadFindMatch).toBeUndefined();
});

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

it("paints a row's matches once the hidden wrapper around it is revealed", async () => {
  using timeline = mountTimeline(
    `<div id="wrap" hidden><div data-timeline-row-id="row"><div data-thread-find-text>e e</div></div></div>`,
  );
  const text = timeline.container.querySelector("[data-thread-find-text]")!;
  await using _screen = await render(
    <Highlights
      container={timeline.container}
      query="e"
      activeRowId={null}
      activeOccurrence={0}
      onActiveRange={() => {}}
    />,
  );
  expect(paintedIn(text)).toBe(0);

  timeline.container.querySelector("#wrap")!.removeAttribute("hidden");
  await vi.waitFor(() => expect(paintedIn(text)).toBe(2));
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
