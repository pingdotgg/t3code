import { describe, expect, it } from "vite-plus/test";

import {
  hasClaudeSkillMention,
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "./ClaudeSkillDispatch.ts";

const skillPath = (name: string) => `/home/me/.claude/skills/${name}/SKILL.md`;

const skillMap = (names: Iterable<string>) =>
  new Map<string, ClaudeSkillTarget>([...names].map((name) => [name, { path: skillPath(name) }]));

const SKILLS = skillMap(["2spec", "implement", "review", "re-release-version"]);

describe("planClaudeSkillDispatch", () => {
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
    expect(planClaudeSkillDispatch("$review〒100-0001", SKILLS)?.commandText).toBe(
      "/review 〒100-0001",
    );
  });

  it("runs installed skills whose names have accents, dots or other scripts, only by their exact name", () => {
    const names = ["révision", "コード・レビュー", "next.js-review", "foo::bar"];
    const skills = skillMap([...names, "1.5k"]);
    for (const name of names) {
      expect(hasClaudeSkillMention(`$${name} the page`)).toBe(true);
      expect(planClaudeSkillDispatch(`see $${name} the page`, skills)).toEqual({
        leadingText: `see /${name} the page`,
        commandText: `/${name} the page`,
      });
      expect(planClaudeSkillDispatch(`$${name}s the page`, skills)).toBeUndefined();
    }
    expect(planClaudeSkillDispatch("$1.5k for the page", skills)).toBeUndefined();
    // A mention makes the turn read the skill folders first.
    expect(
      hasClaudeSkillMention("posts.$id.tsx, this.$emit(), US$, $x=5, $i++, $_, $5 and $20k"),
    ).toBe(false);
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
      leadingText: `/interrogate [The user invoked this skill. Follow the instructions at: ${skillPath("interrogate")}] then /interrogate then /implement and /implement the fixes`,
      commandText: "/implement the fixes",
    });
  });
});
