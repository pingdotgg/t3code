import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import "../../index.css";
import { render } from "../../../test/render";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { markdownPieces } from "./markdownPieces";

const paragraph = "A paragraph that wraps over a few lines of the page. ".repeat(12);

// Short lines are far taller than their share of the text, so the list's estimates are wrong.
const SECTIONS = [
  `\`\`\`\n${"x\n".repeat(260)}\`\`\``,
  paragraph.repeat(7),
  Array(5).fill(paragraph).join("\n\n"),
];

it.each([
  { place: "where sections above it measure taller than estimated", section: 4, into: 700 },
  { place: "further into a section than its estimated height", section: 3, into: 4_500 },
])("reopens a long file $place, and stays there", async ({ place, section, into }) => {
  const text = Array.from(
    { length: 16 },
    (_, index) => `# Part ${index}\n\n${SECTIONS[index % SECTIONS.length]}`,
  ).join("\n\n");
  const pieces = markdownPieces(text, false);
  const preview = () => (
    <div style={{ height: 600, width: 800, display: "flex", flexDirection: "column" }}>
      <ChunkedMarkdown
        text={text}
        pieces={pieces}
        cwd="/workspace"
        relativePath={`${place}.md`}
        threadRef={{
          environmentId: EnvironmentId.make("environment-local"),
          threadId: ThreadId.make("thread-1"),
        }}
        workspaceMutationId={null}
      />
    </div>
  );
  const row = (index: number) =>
    document.querySelector<HTMLElement>(`[data-markdown-find-row="${index}"]`);
  const scroller = () => {
    let element = document.querySelector<HTMLElement>("[data-markdown-find-row]");
    while (element && getComputedStyle(element).overflowY !== "auto")
      element = element.parentElement;
    return element!;
  };
  const intoSection = () => {
    const top = row(section)?.getBoundingClientRect().top;
    return top === undefined ? Number.NaN : scroller().getBoundingClientRect().top - top;
  };

  {
    await using _first = await render(preview());
    await vi.waitFor(() => expect(row(0)).not.toBeNull());
    // The place is saved as the scroll is reported, which is after it happens.
    let reported = 0;
    scroller().addEventListener("scroll", (event) => {
      reported = (event.target as HTMLElement).scrollTop;
    });
    await vi.waitFor(() => {
      const target = row(section);
      scroller().scrollTop += target ? into - intoSection() : 400;
      expect(target && Math.abs(intoSection() - into)).toBeLessThanOrEqual(1);
      expect(reported).toBe(scroller().scrollTop);
    }, 5_000);
  }

  await using _second = await render(preview());
  // The list checks its opening scroll again after half a second, so the place has to hold for a
  // second: 20 checks in a row, 50 ms apart.
  let held = 0;
  await vi.waitFor(
    () => {
      held = Math.abs(intoSection() - into) <= 2 ? held + 1 : 0;
      expect(held).toBeGreaterThanOrEqual(20);
    },
    { interval: 50, timeout: 4_000 },
  );
});
