/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const HEADING = "Paths from the repository:";
const NEEDLE = "quartzneedle";
const PATHS = Array.from(
  { length: 400 },
  (_, index) => `apps/web/src/components/chat/TimelineRow${String(index).padStart(3, "0")}.tsx`,
);
// Near the end of the prompt, so Find has to scroll inside it to show the match.
PATHS[360] = `${NEEDLE}.tsx`;
const MESSAGE = [HEADING, "", "```text", ...PATHS, "```"].join("\n");

type PromptProbe = {
  readonly heading: string;
  readonly needle: string;
  readonly stage: "expanded" | "match" | "cleared";
  readonly scrollTop: number | null;
};

const probeAt = (stage: PromptProbe["stage"], scrollTop: number | null = null): PromptProbe => ({
  heading: HEADING,
  needle: NEEDLE,
  stage,
  scrollTop,
});

/** The scroll area under the expanded prompt's header. */
function promptScrollTop(input: unknown): number | null {
  const { heading } = input as PromptProbe;
  const bubble = [...document.querySelectorAll("[data-user-message-bubble]")].find((element) =>
    element.textContent?.includes(heading),
  );
  return bubble?.querySelector<HTMLElement>(":scope > .overflow-hidden > div")?.scrollTop ?? null;
}

/** What Find in Thread did to the expanded prompt, as one sentence the scenario waits for. */
function readPrompt(input: unknown): string {
  const probe = input as PromptProbe;
  const bubble = [...document.querySelectorAll("[data-user-message-bubble]")].find((element) =>
    element.textContent?.includes(probe.heading),
  );
  const body = bubble?.querySelector<HTMLElement>(":scope > .overflow-hidden > div");
  if (!body) return "The folded prompt is not mounted";
  // `max-h-96` keeps an expanded prompt this tall while Find in Thread is open.
  if (body.clientHeight > 384 || body.scrollHeight <= body.clientHeight)
    return "The prompt lost its scroll area";
  if (probe.stage === "expanded") return "The expanded prompt scrolls inside its fixed height";
  // The needle's own text, which stays when the highlight is gone.
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const offset = node.nodeValue?.indexOf(probe.needle) ?? -1;
    if (offset < 0) continue;
    const text = document.createRange();
    text.setStart(node, offset);
    text.setEnd(node, offset + probe.needle.length);
    if (probe.stage === "match") {
      const selected = [...(CSS.highlights.get("t3-thread-find-active") ?? [])].some(
        (range) => range instanceof Range && range.toString() === probe.needle,
      );
      if (!selected) return "The prompt match is not selected";
    } else if (body.scrollTop !== probe.scrollTop) return "Clearing the query scrolled the prompt";
    const rect = text.getBoundingClientRect();
    const box = body.getBoundingClientRect();
    const inside = rect.height > 0 && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
    if (!inside) return "The match is clipped by the prompt's scroll area";
    return probe.stage === "match"
      ? "The selected match is inside the prompt's scroll area"
      : "The line stays in view after clearing the query";
  }
  return "The prompt does not show the needle";
}

test(
  "Find in Thread keeps an expanded prompt at its height",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("folded-prompt");
    const thread = await t3.thread({ project, title: "Long folded prompt", messages: [MESSAGE] });
    await t3.open(thread);
    await screen.getByText("first fixture turn complete", { exact: false }).waitFor({
      timeout: 120_000,
    });

    // The prompt folds to a header; expanding it gives a scroll area of its own.
    await screen.getByRole("button", new RegExp(HEADING)).tap();
    await expect
      .poll(() => browser.evaluate(readPrompt, probeAt("expanded")))
      .toBe("The expanded prompt scrolls inside its fixed height");

    await browser.keyboard.press("ControlOrMeta+f");
    const find = screen.getByRole("searchbox", "Find in thread");
    await expect(find).toBeVisible();
    await find.fill(NEEDLE);
    try {
      await expect
        .poll(() => browser.evaluate(readPrompt, probeAt("match")), { timeout: 20_000 })
        .toBe("The selected match is inside the prompt's scroll area");
    } finally {
      await app.screenshot("prompt-find-match");
    }

    const scrollTop = await browser.evaluate(promptScrollTop, probeAt("match"));
    await find.fill("");
    try {
      await expect
        .poll(() => browser.evaluate(readPrompt, probeAt("cleared", scrollTop)))
        .toBe("The line stays in view after clearing the query");
    } finally {
      await app.screenshot("prompt-find-cleared");
    }
  },
);
