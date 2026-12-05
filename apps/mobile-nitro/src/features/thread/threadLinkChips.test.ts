import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { joinLinksJson } from "../markdown/markdownDocument.ts";
import {
  mentionedSkills,
  mentionLinkPattern,
  mentionLinksJson,
  mentionLinkTarget,
} from "./mentionLinks.logic.ts";
import {
  liveThreadLinkMarkdown,
  THREAD_CHIP_ICON,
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
    expect(threadLinkEntries(live, look)).toEqual([
      { url: "t3-thread://v1/t1", color: "#009c96", icon: THREAD_CHIP_ICON, iconTint: "#009c96" },
      { url: "t3-thread://v1/t2", color: "#009c96", icon: THREAD_CHIP_ICON, iconTint: "#009c96" },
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
    expect(pattern.test("$reviewer and $$review and xmodel:codex/gpt-6")).toBe(false);
    expect(mentionedSkills("echo $HOME", skills)).toEqual([]);
    expect(mentionLinksJson([], [], mentionLook)).toBe("");
  });

  it("carries the pattern first, then a pill per mention, and joins with a document's links", () => {
    const json = mentionLinksJson(skills, models, mentionLook);
    const entries = JSON.parse(joinLinksJson(json, '[{"url":"a.ts"}]'));
    expect(entries).toHaveLength(4);
    expect(Object.keys(entries[0])).toEqual(["textLinkPattern"]);
    expect(entries[1]).toMatchObject({ url: "$review", pill: { label: "Review" } });
    expect(entries[2]).toMatchObject({ url: "model:codex/gpt-6", pill: { label: "GPT-6" } });
    expect(entries[3]).toEqual({ url: "a.ts" });
    expect(joinLinksJson("", json)).toBe(json);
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
});
