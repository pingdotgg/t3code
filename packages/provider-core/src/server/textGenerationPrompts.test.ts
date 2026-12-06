import { describe, expect, it } from "vite-plus/test";

import {
  cleanThreadTitleSeed,
  isUsableThreadTitle,
  MAX_THREAD_TITLE_CHARS,
  normalizeCliError,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";
import { buildPrContentPrompt, buildThreadTitlePrompt } from "./textGenerationPrompts.ts";

describe("normalizeCliError", () => {
  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateCommitMessage",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a commit message",
    );

    expect(result.detail).toBe("Failed to generate a commit message");
    expect(result.message).not.toContain("secret-token");
  });
});

describe("sanitizeThreadTitle", () => {
  it("cuts long titles at a word boundary to fit the sidebar", () => {
    const title = sanitizeThreadTitle(
      '  "Reconnect failures after restart because the session state does not recover"  ',
    );
    expect(title).toBe("Reconnect failures after restart because");
    expect(title.length).toBeLessThanOrEqual(MAX_THREAD_TITLE_CHARS);
  });

  it("hard-cuts a long title with no usable word boundary", () => {
    expect(sanitizeThreadTitle("x".repeat(80))).toBe("x".repeat(MAX_THREAD_TITLE_CHARS));
  });
});

describe("isUsableThreadTitle", () => {
  it.each(["Slack Context Size Warning (200k)", "Fix Project Delete With Archived Chats"])(
    "accepts a normal title: %s",
    (title) => {
      expect(isUsableThreadTitle(title)).toBe(true);
    },
  );

  it.each([
    "",
    "New thread",
    "$backlog-grab",
    "/compact the thread",
    "#jootopia: buy the yeshiva",
    "Slack: tell me what",
    "<@U0BDHRS3TEV> booking is down",
    "<<<EXTERNAL_UNTRUSTED_CONTENT source='slack'>>>",
  ])("rejects structural garbage: %s", (title) => {
    expect(isUsableThreadTitle(title)).toBe(false);
  });
});

describe("cleanThreadTitleSeed", () => {
  it("strips bridge markup from a Slack opener", () => {
    expect(
      cleanThreadTitleSeed(
        "<<<EXTERNAL_UNTRUSTED_CONTENT source='slack' user='U0AES282YF2'>>>\n<@U0BDHRS3TEV> let's make buying the Yeshiva more expensive",
      ),
    ).toBe("let's make buying the Yeshiva more");
    expect(cleanThreadTitleSeed("#jootopia: &lt;@U0BDHRS3TEV&gt; raise the price")).toBe(
      "raise the price",
    );
    expect(cleanThreadTitleSeed("Slack: <@U0BDHRS3TEV> Hi there")).toBe("Hi there");
  });

  it("falls back to the placeholder when nothing is left", () => {
    expect(cleanThreadTitleSeed("<@U0BDHRS3TEV>")).toBe("New thread");
  });
});

describe("buildThreadTitlePrompt", () => {
  it("names the project to leave out and puts the user's instructions above the limits", () => {
    for (const previousTitle of [undefined, "Hyperdrive Config Crash"]) {
      const { prompt } = buildThreadTitlePrompt({
        message: "hyperdrive init crashes without a config",
        previousTitle,
        projectTitle: "Hyperdrive",
        instructions: "Prefix every title with the team name.",
      });
      expect(prompt).toContain('Never include the project name ("Hyperdrive")');
      expect(prompt).not.toContain("at most 36 characters");
      expect(prompt).toContain("Title instructions from the user:\nPrefix every title");
    }
    expect(buildThreadTitlePrompt({ message: "Fix login", instructions: " " }).prompt).toContain(
      // Fork: the default length rule is shorter than upstream's 3-8 words.
      "2-6 words, at most 36 characters.",
    );
  });
});

describe("buildPrContentPrompt", () => {
  const change = {
    baseBranch: "main",
    headBranch: "feature/subtract",
    commitSummary: "Add subtract helper",
    diffSummary: "math.ts | 4 ++++",
    diffPatch: "+export function subtract(a: number, b: number) {",
  };
  const requiredHeadings =
    "body must be markdown and include headings '## Summary' and '## Testing'";

  it("lets custom instructions replace the default body format", () => {
    const { prompt } = buildPrContentPrompt({
      ...change,
      policy: {
        kind: "custom",
        inferRepositoryConventions: false,
        changeRequestInstructions:
          "Always leave the PR/MR description completely empty. Do not include headings, summaries, testing notes, or attribution.",
      },
    });
    expect(prompt).toContain("Always leave the PR/MR description completely empty.");
    expect(prompt).not.toContain(requiredHeadings);
  });
});
