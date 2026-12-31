import type { ServerProviderSkill } from "@t3tools/contracts/server";
import {
  expandedAssistantCitationRanges,
  userTextOfExpandedCitations,
} from "@t3tools/shared/assistantCitations";
import { matchSkillMentions } from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string): boolean {
  return matchSkillMentions(userTextOfExpandedCitations(text)).length > 0;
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
  const userPrompt = userTextOfExpandedCitations(prompt);
  const mentions = matchSkillMentions(userPrompt.slice(mentionsFrom)).flatMap(
    ({ name, start, end }) => {
      const skill = skills.get(name);
      return skill ? [{ name, skill, start: start + mentionsFrom, end: end + mentionsFrom }] : [];
    },
  );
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
      const citationRange = expandedAssistantCitationRanges(prompt).at(-1);
      const citationBlock =
        citationRange === undefined
          ? undefined
          : prompt.slice(citationRange.start, citationRange.end);
      const leading =
        userPrompt.slice(0, last.start).trim().length > 0 ? promptWithInlineSlashes : "";
      if (citationBlock === undefined) return leading === "" ? undefined : leading;
      return `${leading}${citationBlock}`.trim() || undefined;
    })(),
    commandText: `/${last.name}${commandSeparator}${trailing}`.trimEnd(),
  };
}
