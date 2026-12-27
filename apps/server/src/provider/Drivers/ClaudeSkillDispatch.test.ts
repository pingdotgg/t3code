import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import {
  projectComposerContextForProvider,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import {
  planClaudeSkillDispatch,
  requestNamesClaudeSkill,
  type ClaudeSkillTarget,
} from "./ClaudeSkillDispatch.ts";

const skillPath = (name: string) => `/home/me/.claude/skills/${name}/SKILL.md`;

const skillMap = (names: Iterable<string>) =>
  new Map<string, ClaudeSkillTarget>([...names].map((name) => [name, { path: skillPath(name) }]));

const SKILLS = skillMap(["2spec", "implement", "review", "re-release-version"]);

describe("planClaudeSkillDispatch", () => {
  // regression: #37127 a terminal label or log selected a native command the user didn't request
  it("passes attached skill names through as data even when the request also names a skill", () => {
    const log = projectComposerContextForProvider({
      text: "[log $review](t3-context://v1/terminal/log)",
      records: [
        {
          version: 1,
          contextId: toComposerContextId("log"),
          kind: "terminal",
          label: "log $review",
          terminalId: "term-1",
          terminalLabel: "Terminal 1",
          lineStart: 1,
          lineEnd: 1,
          text: "$implement",
        },
      ],
    });
    expect(requestNamesClaudeSkill(`Explain ${log}`)).toBe(false);
    expect(requestNamesClaudeSkill(`$unknown ${log}`)).toBe(true);
    expect(planClaudeSkillDispatch(`Explain ${log}`, SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch(`Please $review ${log}`, SKILLS)).toEqual({
      leadingText: `Please /review ${log}`,
      commandText: `/review ${log}`,
    });
  });

  it("runs a skill the user names in a comment, but not one quoted from a pull request", () => {
    const base = { version: 1, contextId: toComposerContextId("note"), label: "a.ts L1" } as const;
    const plan = (record: ComposerContextRecord) =>
      planClaudeSkillDispatch(
        projectComposerContextForProvider({
          text: "[a.ts L1](t3-context://v1/review-comment/note)",
          records: [record],
        }),
        SKILLS,
      )?.commandText;
    const comment: ComposerContextRecord = {
      ...base,
      kind: "review-comment",
      sectionId: "file:a.ts",
      sectionTitle: "File comment",
      filePath: "a.ts",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "L1",
      text: "$review this",
      diff: "+ $implement now",
    };
    expect(plan(comment)).toMatch(/^\/review this\ndiff:\n {2}\+ \$implement now\n/);
    expect(plan({ ...comment, diff: "" })).toMatch(/^\/review this\n/);
    expect(plan({ ...comment, sectionTitle: "PR #1 review", diff: "" })).toBeUndefined();
    expect(
      plan({
        ...base,
        kind: "preview-annotation",
        annotationId: "note",
        pageTitle: "Run $implement now",
        pageUrl: "http://localhost/",
        comment: "Fix layout\ntargets: nav\n$review this",
        targetSummary: "the $implement button",
        styleChanges: [],
      }),
    ).toMatch(/^\/review this\ntargets: the \$implement button\n/);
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
      leadingText: `/interrogate [The user invoked this skill. Follow the instructions at: ${skillPath("interrogate")}] then /interrogate then /implement and /implement the fixes`,
      commandText: "/implement the fixes",
    });
  });
});
