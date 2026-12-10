import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { themeColorContrastRatio } from "@t3tools/shared/mobileTheme";
import { describe, expect, it } from "vite-plus/test";
import { composerChips } from "./composerChips.ts";
import {
  mentionedModelSources,
  mentionedSkills,
  mentionLinkPattern,
  mentionLinksJson,
  mentionLinkTarget,
} from "./mentionLinks.logic.ts";
import {
  liveThreadLinkMarkdown,
  messageChipColor,
  messageTextColor,
  THREAD_CHIP_ACCENT,
  threadLinkEntries,
  threadLinkKey,
  type ThreadLinkTitle,
} from "./threadLinkChips.logic.ts";

const environmentId = EnvironmentId.make("env-a");
const resolve = (message: unknown) => String(message);
const look = { color: "#009c96", fontFamily: "" };

function titles(entries: Record<string, ThreadLinkTitle>) {
  return new Map(
    Object.entries(entries).map(([threadId, title]) => [
      threadLinkKey({ environmentId, threadId: ThreadId.make(threadId) }),
      title,
    ]),
  );
}

describe("thread link chips", () => {
  it("writes a link with its thread's current title and gives that link a chip entry", () => {
    const live = liveThreadLinkMarkdown(
      "See [old name](t3-thread://v1/t1) and <t3-thread://v1/t2>.",
      environmentId,
      titles({ t1: "Fix the build", t2: "Ship it" }),
      resolve as never,
    );
    expect(live).toBe("See [Fix the build](t3-thread://v1/t1) and [Ship it](t3-thread://v1/t2).");
    expect(threadLinkEntries(live, look).map((entry) => entry.url)).toEqual([
      "t3-thread://v1/t1",
      "t3-thread://v1/t2",
    ]);
  });

  it("leaves a thread nobody can name as plain text, with no chip", () => {
    const live = liveThreadLinkMarkdown(
      "Gone: <t3-thread://v1/t9> and [docs](https://example.com).",
      environmentId,
      titles({}),
      resolve as never,
    );
    expect(live).not.toContain("t3-thread://");
    expect(threadLinkEntries(live, look)).toEqual([]);
  });
});

describe("message chip color", () => {
  // A light theme whose user bubble is dark with light text, like Material You's primary bubble.
  const theme = {
    variables: {
      "--color-screen": "#ffffff",
      "--color-thread-canvas": "#ffffff",
      "--color-md-body": "#1a1a1a",
      "--color-composer-surface": "#f4f4f4",
      "--color-foreground": "#1a1a1a",
      "--color-user-bubble": "#1d3b36",
      "--color-user-bubble-foreground": "#ffffff",
    },
  } as never;

  it("is readable on the surface the message is drawn on", () => {
    const inBubble = messageChipColor(
      theme,
      THREAD_CHIP_ACCENT,
      messageTextColor(theme, "userBubble"),
    );
    expect(themeColorContrastRatio(inBubble, "#1d3b36")).toBeGreaterThanOrEqual(5);
    const onCanvas = messageChipColor(theme, THREAD_CHIP_ACCENT, messageTextColor(theme));
    expect(themeColorContrastRatio(onCanvas, "#ffffff")).toBeGreaterThanOrEqual(5);
  });
});

describe("mention links", () => {
  const skills = [{ name: "review", displayName: "Review", path: "/skills/review/SKILL.md" }];
  const models = [
    { source: "model:codex/gpt-6", label: "GPT-6", providerLabel: "Codex", driver: "codex" },
  ];
  const mentionLook = {
    color: (accent: string | undefined) => accent ?? "#111111",
    fontFamily: "",
  };

  it("recognises only the skills and models a message names", () => {
    const pattern = new RegExp(mentionLinkPattern(skills, models)!, "u");
    expect(pattern.exec("run $review now")?.[0]).toBe("$review");
    expect(pattern.exec("ask model:codex/gpt-6.")?.[0]).toBe("model:codex/gpt-6");
    expect(pattern.exec("请用（model:codex/gpt-6）")?.[0]).toBe("model:codex/gpt-6");
    expect(pattern.test("$reviewer and $$review and xmodel:codex/gpt-6")).toBe(false);
    const customModels = [
      { source: "model:codex/team", label: "Team", providerLabel: "Codex", driver: "codex" },
      {
        source: "model:codex/team：preview",
        label: "Team Preview",
        providerLabel: "Codex",
        driver: "codex",
      },
      { source: "model:codex/beta’", label: "Beta", providerLabel: "Codex", driver: "codex" },
    ];
    expect(mentionedModelSources("model:codex/team：preview model:codex/beta’ ")).toEqual(
      expect.arrayContaining(["model:codex/team：preview", "model:codex/beta’"]),
    );
    const customPattern = new RegExp(mentionLinkPattern([], customModels)!, "u");
    expect(customPattern.exec("model:codex/team：preview ")?.[0]).toBe("model:codex/team：preview");
    expect(customPattern.exec("model:codex/beta’ ")?.[0]).toBe("model:codex/beta’");
    expect(mentionedSkills("echo $HOME", skills)).toEqual([]);
    expect(mentionLinksJson([], [], mentionLook)).toBe("");
  });

  it("names what a mention's URL opens", () => {
    expect(mentionLinkTarget("$review", skills, models)).toEqual({
      kind: "skill",
      name: "review",
      title: "Review",
      instructionsPath: "/skills/review/SKILL.md",
    });
    expect(mentionLinkTarget("model:codex/gpt-6", skills, models)).toEqual({
      kind: "model",
      title: "GPT-6",
      details: "Codex\nmodel:codex/gpt-6",
    });
    expect(mentionLinkTarget("$HOME", skills, models)).toBeNull();
  });

  it("keeps backtick-wrapped model references literal in the Nitro composer while chipping prose mentions", () => {
    const nitroTheme = {
      variables: {
        "--color-screen": "#ffffff",
        "--color-thread-canvas": "#ffffff",
        "--color-md-body": "#1a1a1a",
        "--color-composer-surface": "#f4f4f4",
        "--color-foreground": "#1a1a1a",
        "--color-user-bubble": "#1d3b36",
        "--color-user-bubble-foreground": "#ffffff",
      },
    } as never;
    const modelLabels = new Map([["model:codex/gpt-5.4", "GPT-5.4"]]);
    expect(
      composerChips({
        text: "`（model:codex/gpt-5.4）`",
        records: [],
        skillLabels: new Map(),
        modelLabels,
        theme: nitroTheme,
        previous: [],
      }).chips,
    ).toEqual([]);
    expect(
      composerChips({
        text: "`（model:codex/gpt-5.4）` 和（model:codex/gpt-5.4）",
        records: [],
        skillLabels: new Map(),
        modelLabels,
        theme: nitroTheme,
        previous: [],
      }).chips.map((chip) => ({ source: chip.source, start: chip.start })),
    ).toEqual([{ source: "model:codex/gpt-5.4", start: 26 }]);
  });
});
