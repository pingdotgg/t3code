import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  projectedComposerContextRanges,
} from "@t3tools/shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string): boolean {
  return !text.matchAll(SKILL_MENTION_PATTERN).next().done;
}

const mentionStart = (match: RegExpExecArray) => match.index + (match[1]?.length ?? 0);

const isWithin = (ranges: ReadonlyArray<{ start: number; end: number }>, offset: number) =>
  ranges.some(({ start, end }) => start <= offset && offset < end);

/** For a message as stored, before projection: a skill named only in a chip's label is data. */
export function requestNamesClaudeSkill(text: string): boolean {
  let references: ReturnType<typeof collectComposerContextReferences> | undefined;
  return text
    .matchAll(SKILL_MENTION_PATTERN)
    .some(
      (match) =>
        !isWithin((references ??= collectComposerContextReferences(text)), mentionStart(match)),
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
  const request = prompt.slice(0, mentionsUntil);
  let attached: ReturnType<typeof projectedComposerContextRanges> | undefined;
  const mentions = [...request.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => {
    const name = match[2] ?? "";
    const skill = skills.get(name);
    const start = mentionStart(match);
    if (!skill || start < mentionsFrom) return [];
    attached ??= projectedComposerContextRanges(request);
    if (isWithin(attached, start)) return [];
    return [{ name, skill, start, end: match.index + match[0].length }];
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
