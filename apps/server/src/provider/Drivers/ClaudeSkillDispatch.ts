import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { editUserTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import { matchSkillMentions, replaceSkillMentions } from "@t3tools/shared/composerInlineTokens";
import { SLASH_COMMAND_PATTERN } from "@t3tools/shared/model";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string): boolean {
  return matchSkillMentions(text).length > 0;
}

export type ClaudeSkillTarget = Pick<ServerProviderSkill, "path" | "userInvocationOnly">;

export interface ClaudeSkillDispatch {
  /** The whole prompt with mentions as `/name`, or `undefined` when the mention opens it. */
  readonly leadingText: string | undefined;
  /** `/name` plus the trailing text, ready to be the message's last text block. */
  readonly commandText: string;
}

/**
 * Mentions as inline `/name`, for Claude's Skill tool to load during the running turn. `undefined`
 * when the message needs its own turn: the tool refuses user-only skills, which only native
 * expansion runs, and Claude Code holds slash commands until the turn ends. A skill named only in a
 * quoted reply is not invoked and stays as written.
 */
export function claudeSkillSteerText(
  text: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
): string | undefined {
  let mentionsSkill = false;
  let mentionsUserOnlySkill = false;
  const steerText = editUserTextOfExpandedCitations(text, (userText) =>
    replaceSkillMentions(userText, (name) => {
      const skill = skills.get(name);
      if (!skill) return undefined;
      mentionsSkill = true;
      mentionsUserOnlySkill ||= skill.userInvocationOnly === true;
      return `/${name}`;
    }),
  );
  const opening = text.trimStart();
  const opensWithCommand = SLASH_COMMAND_PATTERN.test(opening) && !opening.startsWith("/*");
  return mentionsUserOnlySkill || (mentionsSkill && opensWithCommand) ? undefined : steerText;
}

export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const mentions = matchSkillMentions(prompt.slice(mentionsFrom)).flatMap(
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
    promptWithInlineSlashes += `${prompt.slice(cursor, mention.start)}/${mention.name}`;
    if (mention.skill.userInvocationOnly === true && !annotated.has(mention.name)) {
      promptWithInlineSlashes += ` [The user invoked this skill. Follow the instructions at: ${mention.skill.path}]`;
      annotated.add(mention.name);
    }
    cursor = mention.end;
  }
  promptWithInlineSlashes = `${promptWithInlineSlashes}${prompt.slice(cursor)}`.trimEnd();

  const trailing = prompt.slice(last.end);
  // Claude splits slash command names on whitespace, so separate immediate punctuation from `/name`.
  const commandSeparator = trailing.length > 0 && !/^\s/.test(trailing) ? " " : "";
  return {
    leadingText:
      prompt.slice(0, last.start).trim().length > 0 ? promptWithInlineSlashes : undefined,
    commandText: `/${last.name}${commandSeparator}${trailing}`.trimEnd(),
  };
}
