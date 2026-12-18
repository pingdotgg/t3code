import { describe, expect, it } from "vite-plus/test";

import {
  claudeSkillSteerText,
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "./ClaudeSkillDispatch.ts";

const skillPath = (name: string) => `/home/me/.claude/skills/${name}/SKILL.md`;

const skillMap = (names: Iterable<string>) =>
  new Map<string, ClaudeSkillTarget>([...names].map((name) => [name, {}]));

const SKILLS = skillMap(["2spec", "implement", "review", "re-release-version"]);

describe("planClaudeSkillDispatch", () => {
  it("keeps code and block quotes literal in native and steered messages", () => {
    const example =
      "`echo $review now`\n\n> run $review\n\n    $review\n\n~~~sh\n$review\n~~~\n\n```\n$review";
    expect(planClaudeSkillDispatch(example, SKILLS)).toBeUndefined();
    expect(claudeSkillSteerText(example, SKILLS)).toBe(example);
    const mixed = `$implement fixes\n\n${example}`;
    expect(planClaudeSkillDispatch(mixed, SKILLS)?.commandText).toBe(
      `/implement fixes\n\n${example}`,
    );
    expect(claudeSkillSteerText(mixed, SKILLS)).not.toContain("For $review");
  });

  it("keeps manual-only skills out of tool calls and file reads", () => {
    const skills = new Map([["review", { path: skillPath("review"), userInvocationOnly: true }]]);
    const text = claudeSkillSteerText("$review then $review", skills);
    expect(text).not.toContain(skillPath("review"));
    expect(text.match(/separate new turn/g)).toHaveLength(1);
    expect(text).not.toContain("Skill tool");
  });

  // regression: #9128 skills picked from the composer did not run
  it("leaves a prompt without a known skill untouched", () => {
    expect(planClaudeSkillDispatch("fix the build", SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch("echo $HOME then $unknown", SKILLS)).toBeUndefined();
  });

  it("keeps the whole request ahead of a mid-prompt slash command", () => {
    expect(planClaudeSkillDispatch("ok, now $implement all the tickets", SKILLS)).toEqual({
      leadingText: "ok, now /implement all the tickets",
      commandText: "/implement all the tickets",
    });
  });

  it("keeps a mention that opens the prompt as a single command block", () => {
    expect(planClaudeSkillDispatch("$review\nfocus on auth", SKILLS)).toEqual({
      leadingText: undefined,
      commandText: "/review\nfocus on auth",
    });
  });

  it("dispatches the last mention and rewrites earlier ones inline", () => {
    expect(planClaudeSkillDispatch("$review the diff, then $implement the fixes", SKILLS)).toEqual({
      leadingText: "/review the diff, then /implement the fixes",
      commandText: "/implement the fixes",
    });
  });

  it("separates punctuation typed after the last mention from the command name", () => {
    expect(planClaudeSkillDispatch("ok, run $review, then stop.", SKILLS)).toEqual({
      leadingText: "ok, run /review, then stop.",
      commandText: "/review , then stop.",
    });
    expect(planClaudeSkillDispatch("请用 $review，$implement。", SKILLS)?.commandText).toBe(
      "/implement 。",
    );
  });

  it("bounds notes for repeated user-only skills and leaves the native dispatch unannotated", () => {
    const skills = new Map([
      ["interrogate", { path: skillPath("interrogate"), userInvocationOnly: true }],
      ["implement", { path: skillPath("implement"), userInvocationOnly: true }],
    ]);
    expect(
      planClaudeSkillDispatch(
        "$interrogate then $interrogate then $implement and $implement the fixes",
        skills,
      ),
    ).toEqual({
      leadingText:
        "$interrogate [Ask the user to send $interrogate in a separate new turn. Do not invoke it or read its files.] then $interrogate then /implement and /implement the fixes",
      commandText: "/implement the fixes",
    });
  });
});
