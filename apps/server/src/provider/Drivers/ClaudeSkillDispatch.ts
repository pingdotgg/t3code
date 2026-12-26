import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import { projectedComposerContextRanges } from "@t3tools/shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

function* claudeSkillMentions(text: string) {
  let context: ReturnType<typeof projectedComposerContextRanges> | undefined;
  let range = 0;
  for (const match of text.matchAll(SKILL_MENTION_PATTERN)) {
    context ??= projectedComposerContextRanges(text);
    const start = match.index + (match[1]?.length ?? 0);
    while (range < context.length && start >= context[range]!.end) range++;
    if (range < context.length && start >= context[range]!.start) continue;
    yield { name: match[2] ?? "", start, end: match.index + match[0].length };
  }
}

/** Check the projected prompt even when no installed-skill map is available yet. */
export function hasClaudeSkillMention(text: string): boolean {
  return !claudeSkillMentions(text).next().done;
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
  return (
    planClaudeSkillDispatch(text, skills) !== undefined &&
    planClaudeSkillDispatch(userTextOfExpandedCitations(text), skills) !== undefined
  );
}

export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
  /** The adapter may append filenames and captured window text after the request. */
  mentionsUntil = prompt.length,
): ClaudeSkillDispatch | undefined {
  const mentions = [...claudeSkillMentions(prompt.slice(0, mentionsUntil))].flatMap((mention) => {
    const skill = skills.get(mention.name);
    return skill && mention.start >= mentionsFrom ? [{ ...mention, skill }] : [];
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
