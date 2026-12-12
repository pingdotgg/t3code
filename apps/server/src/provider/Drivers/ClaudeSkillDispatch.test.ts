import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";

import { planClaudeSkillDispatch, type ClaudeSkillTarget } from "./ClaudeSkillDispatch.ts";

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

describe("planClaudeSkillDispatch with assistant citations", () => {
  const citation = (text: string, comment?: string) =>
    serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("message"),
      text,
      start: 0,
      end: text.length,
      prefix: "",
      suffix: "",
      ...(comment === undefined ? {} : { comment }),
    });

  // regression: #49850 a $skill in quoted assistant text ran as the native command
  it("leaves a $skill inside quoted assistant text as plain text", () => {
    const prompt = expandAssistantCitationsForProvider(
      `${citation("The empty $review threads. My guess was wrong.", "what did you mean?")}`,
    );
    expect(planClaudeSkillDispatch(prompt, SKILLS)).toBeUndefined();
  });

  it("still dispatches the user's own $skill when a cited quote also holds one", () => {
    const prompt = expandAssistantCitationsForProvider(
      `$implement this ${citation("The empty $review threads. My guess was wrong.")}`,
    );
    expect(planClaudeSkillDispatch(prompt, SKILLS)?.commandText.split("\n", 1)[0]).toBe(
      "/implement this [assistant-quote-1]",
    );
  });

  it("dispatches a $skill the user wrote in their comment on a quote", () => {
    const prompt = expandAssistantCitationsForProvider(
      citation("The empty $review threads.", "please $implement the fix"),
    );
    expect(planClaudeSkillDispatch(prompt, SKILLS)?.commandText).toMatch(/^\/implement the fix/);
  });

  it("dispatches a comment's $skill after a Unicode line separator", () => {
    const prompt = expandAssistantCitationsForProvider(
      citation("The empty $review threads.", "see above\u2028then $implement the fix"),
    );
    expect(planClaudeSkillDispatch(prompt, SKILLS)?.commandText).toMatch(/^\/implement the fix/);
  });
});
