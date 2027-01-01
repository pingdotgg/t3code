import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";

import {
  hasClaudeSkillMention,
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "./ClaudeSkillDispatch.ts";

const quoteReview = (comment?: string) =>
  serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    text: "I ran $review on it.",
    start: 0,
    end: 20,
    prefix: "Then $review again. ",
    suffix: " $review",
    ...(comment === undefined ? {} : { comment }),
  });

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

  it("does not invoke a skill the assistant named in a quoted reply", () => {
    const quoteOnly = expandAssistantCitationsForProvider(`Why did that fail? ${quoteReview()}`);
    expect(hasClaudeSkillMention(quoteOnly)).toBe(false);
    expect(planClaudeSkillDispatch(quoteOnly, SKILLS)).toBeUndefined();

    const prose = expandAssistantCitationsForProvider(`$implement this ${quoteReview()}`);
    const planned = planClaudeSkillDispatch(prose, SKILLS);
    expect(planned?.leadingText).toBeUndefined();
    expect(planned?.commandText).toBe(`/implement${prose.slice("$implement".length)}`);
    expect(planned?.commandText).toContain("I ran $review on it.");
  });

  it("invokes a skill named in the comment on a quoted reply, outside code", () => {
    const commented = expandAssistantCitationsForProvider(quoteReview("$implement the fix"));
    expect(hasClaudeSkillMention(commented)).toBe(true);
    const planned = planClaudeSkillDispatch(commented, SKILLS);
    expect(planned?.commandText).toBe("/implement the fix");
    expect(planned?.leadingText).toContain('"comment": "/implement the fix"');
    expect(planned?.leadingText).toContain("I ran $review on it.");

    // The last thing the user named wins, wherever they wrote it, and an earlier user-only
    // skill keeps its file fallback.
    const both = planClaudeSkillDispatch(
      expandAssistantCitationsForProvider(`$2spec this ${quoteReview("then $implement this")}`),
      new Map<string, ClaudeSkillTarget>([
        ...SKILLS,
        ["2spec", { path: skillPath("2spec"), userInvocationOnly: true }],
      ]),
    );
    expect(both?.commandText).toBe("/implement this");
    expect(both?.leadingText).toMatch(
      /^\/2spec \[The user invoked this skill\. Follow the instructions at: .*2spec\/SKILL\.md\] this /,
    );
    expect(both?.leadingText).toContain('"comment": "then /implement this"');

    const code = expandAssistantCitationsForProvider(quoteReview("Explain `echo $implement now`"));
    expect(planClaudeSkillDispatch(code, SKILLS)).toBeUndefined();
  });
});
