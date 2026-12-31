import type { ServerProviderSkill } from "@t3tools/contracts/server";
import {
  expandedAssistantCitationRanges,
  userTextPartsOfExpandedCitations,
  userTextSegmentsOfExpandedCitations,
} from "@t3tools/shared/assistantCitations";
import { matchSkillMentions } from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

function extractUserPromptAndSkillMentions(text: string): {
  readonly userPrompt: string;
  readonly mentions: ReadonlyArray<{
    readonly name: string;
    readonly start: number;
    readonly end: number;
  }>;
} {
  const parts = userTextPartsOfExpandedCitations(text);
  let userPrompt = "";
  let prose = "";
  const proseChunks: Array<{
    readonly proseStart: number;
    readonly proseEnd: number;
    readonly userStart: number;
  }> = [];
  const mentions: Array<{
    readonly name: string;
    readonly start: number;
    readonly end: number;
  }> = [];

  let previousWasComment = false;
  for (const part of parts) {
    if (part.citationComment) {
      if (userPrompt !== "") userPrompt += "\n\n";
      const commentStart = userPrompt.length;
      userPrompt += part.text;
      for (const mention of matchSkillMentions(part.text)) {
        mentions.push({
          name: mention.name,
          start: commentStart + mention.start,
          end: commentStart + mention.end,
        });
      }
      previousWasComment = true;
    } else {
      if (previousWasComment && !/\s$/.test(userPrompt) && !/^\s/.test(part.text)) {
        userPrompt += " ";
      }
      const proseStart = prose.length;
      const userStart = userPrompt.length;
      prose += part.text;
      userPrompt += part.text;
      proseChunks.push({ proseStart, proseEnd: prose.length, userStart });
      previousWasComment = false;
    }
  }

  for (const mention of matchSkillMentions(prose)) {
    const chunk = proseChunks.find(
      (candidate) => candidate.proseStart <= mention.start && mention.end <= candidate.proseEnd,
    );
    if (!chunk) continue;
    const shift = chunk.userStart - chunk.proseStart;
    mentions.push({
      name: mention.name,
      start: mention.start + shift,
      end: mention.end + shift,
    });
  }

  mentions.sort((left, right) => left.start - right.start);
  return { userPrompt, mentions };
}

export function hasClaudeSkillMention(text: string): boolean {
  return userTextSegmentsOfExpandedCitations(text).some(
    (segment) => matchSkillMentions(segment).length > 0,
  );
}

export type ClaudeSkillTarget = Pick<ServerProviderSkill, "path" | "userInvocationOnly">;

export interface ClaudeSkillDispatch {
  /** The whole prompt with mentions as `/name`, or `undefined` when the mention opens it. */
  readonly leadingText: string | undefined;
  /** `/name` plus the trailing text, ready to be the message's last text block. */
  readonly commandText: string;
}

/** A skill named only in a quoted reply is not invoked. Quotes are removed only after a match. */
export function steerInvokesClaudeSkill(
  text: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
): boolean {
  return planClaudeSkillDispatch(text, skills) !== undefined;
}

export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const history = prompt.slice(0, mentionsFrom);
  const { userPrompt, mentions: rawMentions } = extractUserPromptAndSkillMentions(
    prompt.slice(mentionsFrom),
  );
  const mentions = rawMentions.flatMap(({ name, start, end }) => {
    const skill = skills.get(name);
    return skill ? [{ name, skill, start, end }] : [];
  });
  const last = mentions.at(-1);
  if (!last) {
    return undefined;
  }

  // Only the final skill gets native expansion. Earlier user-only skills need
  // a fallback to their raw file because Claude's Skill tool refuses them.
  const annotated = new Set([last.name]);
  let promptWithInlineSlashes = "";
  let cursor = 0;
  for (const mention of mentions) {
    promptWithInlineSlashes += `${userPrompt.slice(cursor, mention.start)}/${mention.name}`;
    if (mention.skill.userInvocationOnly === true && !annotated.has(mention.name)) {
      promptWithInlineSlashes += ` [The user invoked this skill. Follow the instructions at: ${mention.skill.path}]`;
      annotated.add(mention.name);
    }
    cursor = mention.end;
  }
  promptWithInlineSlashes = `${promptWithInlineSlashes}${userPrompt.slice(cursor)}`.trimEnd();

  const trailing = userPrompt.slice(last.end);
  // Claude splits slash command names on whitespace, so separate immediate punctuation from `/name`.
  const commandSeparator = trailing.length > 0 && !/^\s/.test(trailing) ? " " : "";
  return {
    leadingText: (() => {
      const leading =
        userPrompt.slice(0, last.start).trim().length > 0 ? promptWithInlineSlashes : "";
      const citationBlocks = expandedAssistantCitationRanges(prompt.slice(mentionsFrom)).map(
        (range) => prompt.slice(mentionsFrom + range.start, mentionsFrom + range.end),
      );
      const text = `${history}${leading}${citationBlocks.join("")}`.trim();
      return text === "" ? undefined : text;
    })(),
    commandText: `/${last.name}${commandSeparator}${trailing}`.trimEnd(),
  };
}
