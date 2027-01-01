import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";

import { planClaudeSkillDispatch, type ClaudeSkillTarget } from "./ClaudeSkillDispatch.ts";

const skillPath = (name: string) => `/home/me/.claude/skills/${name}/SKILL.md`;

const skillMap = (names: Iterable<string>) =>
  new Map<string, ClaudeSkillTarget>([...names].map((name) => [name, { path: skillPath(name) }]));

const SKILLS = skillMap(["2spec", "implement", "review", "re-release-version"]);

const quote = (comment?: string) =>
  serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text: "Run $review on it.",
    start: 0,
    end: 18,
    prefix: "",
    suffix: "",
    ...(comment === undefined ? {} : { comment }),
  });

describe("planClaudeSkillDispatch", () => {
  // regression: #9128 skills picked from the composer did not run
  it("leaves a prompt without a known skill untouched", () => {
    expect(planClaudeSkillDispatch("fix the build", SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch("echo $HOME then $unknown", SKILLS)).toBeUndefined();
  });

  it("keeps a variable in code as written", () => {
    const code = "```sh\necho $review now\n```";
    expect(planClaudeSkillDispatch(code, SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch(`${code}\n$implement a fix`, SKILLS)).toEqual({
      leadingText: `${code}\n/implement a fix`,
      commandText: "/implement a fix",
    });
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

  it("dispatches from the user's prose and quote comments, never from the quote", () => {
    const plan = (text: string) =>
      planClaudeSkillDispatch(expandAssistantCitationsForProvider(text), SKILLS);
    expect(plan(`${quote()} What does this mean?`)).toBeUndefined();
    expect(plan(quote("```\n$review\n```"))).toBeUndefined();
    expect(plan(quote("Explain `echo $review now\ncontinued`"))).toBeUndefined();

    const prose = expandAssistantCitationsForProvider(`$implement ${quote()}`);
    expect(planClaudeSkillDispatch(prose, SKILLS)).toEqual({
      leadingText: undefined,
      commandText: prose.replace("$implement", "/implement"),
    });

    const comment = plan(quote("please $implement this"));
    expect(comment?.commandText).toBe("/implement this");
    expect(comment?.leadingText).toContain('"text": "Run $review on it."');
    expect(comment?.leadingText).toContain('"comment": "please /implement this"');

    const both = plan(`$implement ${quote("$re-release-version first")}`);
    expect(both?.commandText).toMatch(/^\/implement \[assistant-quote-1\]/);
    expect(both?.leadingText).toContain('"comment": "/re-release-version first"');
  });
});
