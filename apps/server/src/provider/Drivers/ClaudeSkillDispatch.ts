import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import {
  composerContextAuthoredComment,
  projectedComposerContextDataFinder,
  replaceComposerContextReferences,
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

/**
 * For a stored message waiting on a turn that has not started: installed skills are not known
 * yet, so any `$name` the user wrote counts, in the message or in a comment on a diff or a
 * preview annotation. A chip's label is attached data, not a request.
 */
export function waitingSteerNamesClaudeSkill(message: {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}): boolean {
  return (
    message.records.some((record) => {
      const comment = composerContextAuthoredComment(record);
      return (
        comment !== undefined &&
        hasClaudeSkillMention(comment) &&
        message.text.includes(record.contextId)
      );
    }) ||
    (hasClaudeSkillMention(message.text) &&
      hasClaudeSkillMention(replaceComposerContextReferences(message.text, () => "[]")))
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
  /** Mentions from this offset on, such as appended attachment details, stay plain text. */
  mentionsUntil = prompt.length,
): ClaudeSkillDispatch | undefined {
  // Attached terminal lines, diffs, file names and chip labels are data the user asked about.
  const isAttachedData = projectedComposerContextDataFinder(prompt);
  const mentions = [...prompt.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => {
    const name = match[2] ?? "";
    const skill = skills.get(name);
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    if (!skill || start < mentionsFrom || start >= mentionsUntil || isAttachedData(start)) {
      return [];
    }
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
