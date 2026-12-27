import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { SLASH_COMMAND_PATTERN } from "@t3tools/shared/model";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string): boolean {
  return !text.matchAll(SKILL_MENTION_PATTERN).next().done;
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
  const invoked = new Set(
    Array.from(
      userTextOfExpandedCitations(text).matchAll(SKILL_MENTION_PATTERN),
      (match) => match[2],
    ),
  );
  let mentionsSkill = false;
  let mentionsUserOnlySkill = false;
  const steerText = text.replace(SKILL_MENTION_PATTERN, (match, lead: string, name: string) => {
    const skill = invoked.has(name) ? skills.get(name) : undefined;
    if (!skill) return match;
    mentionsSkill = true;
    mentionsUserOnlySkill ||= skill.userInvocationOnly === true;
    return `${lead}/${name}`;
  });
  return mentionsUserOnlySkill || (mentionsSkill && SLASH_COMMAND_PATTERN.test(text.trimStart()))
    ? undefined
    : steerText;
}

export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const mentions = [...prompt.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => {
    const name = match[2] ?? "";
    const skill = skills.get(name);
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    if (!skill || start < mentionsFrom) return [];
    return [{ name, skill, start, end: (match.index ?? 0) + match[0].length }];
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
