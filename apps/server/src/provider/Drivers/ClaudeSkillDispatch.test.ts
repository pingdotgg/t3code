import { describe, expect, it } from "vite-plus/test";

import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { planClaudeSkillDispatch, type ClaudeSkillTarget } from "./ClaudeSkillDispatch.ts";

const skillPath = (name: string) => `/home/me/.claude/skills/${name}/SKILL.md`;

const skillMap = (names: Iterable<string>) =>
  new Map<string, ClaudeSkillTarget>([...names].map((name) => [name, { path: skillPath(name) }]));

const SKILLS = skillMap(["2spec", "implement", "review", "re-release-version"]);

const citation = {
  version: 1 as const,
  environmentId: "environment" as never,
  threadId: "thread" as never,
  messageId: "message" as never,
  text: "You can run $review to check this.",
  start: 0,
  end: 34,
  prefix: "",
  suffix: "",
};

const secondCitation = {
  ...citation,
  messageId: "message-2" as never,
  text: "The second quote is also relevant.",
};

const expandedCitation = (comment?: string) =>
  expandAssistantCitationsForProvider(
    serializeAssistantCitation(comment === undefined ? citation : { ...citation, comment }),
  );

const expandedSecondCitation = (comment?: string) =>
  expandAssistantCitationsForProvider(
    serializeAssistantCitation(
      comment === undefined ? secondCitation : { ...secondCitation, comment },
    ),
  );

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

  it("does not dispatch a skill named only inside an expanded assistant citation", () => {
    expect(planClaudeSkillDispatch(`What does this mean?\n\n${expandedCitation()}`, SKILLS)).toBe(
      undefined,
    );
  });

  it("keeps citation JSON intact when dispatching a user skill before a citation", () => {
    const prompt = `$review the quote\n\n${expandedCitation()}`;
    const result = planClaudeSkillDispatch(prompt, SKILLS);
    expect(result?.commandText).toBe("/review the quote\n\n[assistant-quote-1]");
    expect(result?.leadingText).toContain("<assistant_citations>");
    expect(result?.leadingText).toContain("You can run $review to check this.");
    expect(result?.leadingText).not.toContain("/review to check this");
  });

  it("dispatches a skill in a citation comment without passing the JSON as arguments", () => {
    const result = planClaudeSkillDispatch(expandedCitation("$review check this"), SKILLS);
    expect(result?.commandText).toBe("/review check this");
    expect(result?.leadingText).toContain("<assistant_citations>");
    expect(result?.leadingText).toContain("You can run $review to check this.");
  });

  it("keeps inline comment-less citations intact without inserting blank lines", () => {
    const marker = serializeAssistantCitation(citation);
    const prompt = expandAssistantCitationsForProvider(`$review ${marker} carefully`);
    const result = planClaudeSkillDispatch(prompt, SKILLS);
    expect(result?.commandText).toBe("/review [assistant-quote-1] carefully");
  });

  it("does not fabricate a whitespace boundary after a commented citation marker", () => {
    const marker = serializeAssistantCitation({ ...citation, comment: "note" });
    const prompt = expandAssistantCitationsForProvider(`${marker}$review`);
    expect(planClaudeSkillDispatch(prompt, SKILLS)).toBeUndefined();
  });

  it("keeps each citation comment's Markdown code-fence state independent", () => {
    const first = expandedCitation("```sh\nexample");
    const second = expandedSecondCitation("$review this");
    expect(planClaudeSkillDispatch(`${first}\n\n${second}`, SKILLS)?.commandText).toBe(
      "/review this",
    );

    const fencedSecond = expandedSecondCitation("```\n$review\n```");
    expect(planClaudeSkillDispatch(`${first}\n\n${fencedSecond}`, SKILLS)).toBeUndefined();
    expect(
      planClaudeSkillDispatch(expandedCitation("```sh\n$review\n```"), SKILLS),
    ).toBeUndefined();
  });

  it("preserves inline citation order when selecting the final Claude skill", () => {
    const marker = serializeAssistantCitation({ ...citation, comment: "$review this" });
    const prompt = expandAssistantCitationsForProvider(`${marker} then $implement now`);
    const result = planClaudeSkillDispatch(prompt, SKILLS);
    expect(result?.commandText).toBe("/implement now");
    expect(result?.leadingText).toContain("/review this then /implement now");

    const tightMarker = serializeAssistantCitation({ ...citation, comment: "use $review" });
    const tightPrompt = expandAssistantCitationsForProvider(`${tightMarker}now please`);
    const tightResult = planClaudeSkillDispatch(tightPrompt, SKILLS);
    expect(tightResult?.commandText).toBe("/review now please");
    expect(tightResult?.leadingText).toContain("use /review now please");
    expect(tightResult?.leadingText).not.toContain("/reviewnow");
  });

  it("keeps every expanded citation block when dispatching across joined steers", () => {
    const prompt = `$review first quote\n\n${expandedCitation()}\n\nAlso fix ${expandedSecondCitation()}`;
    const result = planClaudeSkillDispatch(prompt, SKILLS);
    expect(result?.commandText).toContain("[assistant-quote-1]");
    expect(result?.leadingText).toContain("<assistant_citations>");
    expect(result?.leadingText).toContain('"message-2"');
  });

  it("applies the inline-history offset before removing citation blocks", () => {
    const history = `${expandedCitation()}\n\n`;
    const result = planClaudeSkillDispatch(`${history}$review the diff`, SKILLS, history.length);
    expect(result).toEqual({
      leadingText: history.trim(),
      commandText: "/review the diff",
    });
  });
});
