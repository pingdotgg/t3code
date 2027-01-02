import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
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
  it("runs the skill the user names around a quoted reply, never one named in the quote", () => {
    const quote = (comment?: string) =>
      serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment:cited"),
        threadId: ThreadId.make("thread:cited"),
        messageId: MessageId.make("message:cited"),
        text: "I could not run $implement here.",
        start: 0,
        end: 32,
        prefix: "",
        suffix: "",
        ...(comment === undefined ? {} : { comment }),
      });

    const question = expandAssistantCitationsForProvider(`Why? ${quote()}`);
    expect(hasClaudeSkillMention(question)).toBe(false);
    expect(planClaudeSkillDispatch(question, SKILLS)).toBeUndefined();

    const request = expandAssistantCitationsForProvider(`$review this: ${quote()}`);
    expect(planClaudeSkillDispatch(request, SKILLS)).toEqual({
      leadingText: undefined,
      commandText: request.replace("$review", "/review"),
    });

    const comment = expandAssistantCitationsForProvider(quote("$review why"));
    expect(hasClaudeSkillMention(comment)).toBe(true);
    expect(planClaudeSkillDispatch(comment, SKILLS)).toEqual({
      leadingText: comment,
      commandText: "/review why",
    });

    // An open code fence hides no skill named in a later comment.
    for (const before of [quote("~~~"), "~~~\n"]) {
      const fenced = expandAssistantCitationsForProvider(before + quote("$review why"));
      expect(hasClaudeSkillMention(fenced)).toBe(true);
      expect(planClaudeSkillDispatch(fenced, SKILLS)?.commandText).toBe("/review why");
    }

    // Later comments and appended text are not arguments, and an earlier user-only skill keeps its note.
    const skills = new Map([
      ...SKILLS,
      ["audit", { path: skillPath("audit"), userInvocationOnly: true }],
    ]);
    const several = expandAssistantCitationsForProvider(
      quote("please $audit then $review why") + quote("A different point"),
    );
    const dispatch = planClaudeSkillDispatch(`${several}\n\nnotes.txt`, skills);
    expect(dispatch?.commandText).toBe("/review why");
    expect(dispatch?.leadingText).toContain(`instructions at: ${skillPath("audit")}`);

    // Nor does an open code fence turn code in a later comment into a skill.
    const code = expandAssistantCitationsForProvider(
      quote("~~~") + quote("~~~\n$audit $review\n~~~") + quote("$review why"),
    );
    expect(planClaudeSkillDispatch(code, skills)?.leadingText).not.toContain("instructions at:");
  });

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
});
