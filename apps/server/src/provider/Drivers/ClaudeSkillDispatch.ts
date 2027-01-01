import type { ServerProviderSkill } from "@t3tools/contracts/server";
import {
  rewriteUserTextOfExpandedCitations,
  userTextOfExpandedCitations,
  userTextSegmentsOfExpandedCitations,
} from "@t3tools/shared/assistantCitations";
import {
  matchSkillMentions,
  replaceSkillMentions,
  SKILL_SIGIL,
} from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string): boolean {
  return (
    SKILL_SIGIL.test(text) &&
    userTextSegmentsOfExpandedCitations(text).some(
      (segment) => matchSkillMentions(segment).length > 0,
    )
  );
}

export type ClaudeSkillTarget = Pick<ServerProviderSkill, "path" | "userInvocationOnly">;

export interface ClaudeSkillDispatch {
  /** The whole prompt with mentions as `/name`, or `undefined` when its only mention opens it. */
  readonly leadingText: string | undefined;
  /** `/name` plus the trailing text, ready to be the message's last text block. */
  readonly commandText: string;
}

export function steerInvokesClaudeSkill(
  text: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
): boolean {
  return planClaudeSkillDispatch(text, skills) !== undefined;
}

/** A skill named only in a quoted reply is not invoked. */
export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const ownText = prompt.slice(mentionsFrom);
  if (!SKILL_SIGIL.test(ownText)) return undefined;
  const { prose, comments } = userTextOfExpandedCitations(ownText);
  const mentionsBySegment = new Map<string, ReturnType<typeof matchSkillMentions>>();
  const knownMentions = (text: string) => {
    const mentions = matchSkillMentions(text).filter(({ name }) => skills.has(name));
    mentionsBySegment.set(text, mentions);
    return mentions;
  };
  const lastInProse = prose
    .flatMap(({ text, start }) =>
      knownMentions(text).map((mention) => ({
        name: mention.name,
        before: prompt.slice(0, mentionsFrom + start + mention.start),
        trailing: ownText.slice(start + mention.end),
      })),
    )
    .at(-1);
  const lastInComment = comments
    .flatMap(({ text, scan }) =>
      knownMentions(scan).map(({ name, end }) => ({ name, trailing: text.slice(end) })),
    )
    .at(-1);
  const last = lastInProse ?? lastInComment;
  if (!last) {
    return undefined;
  }

  // Claude splits slash command names on whitespace, so separate immediate punctuation from `/name`.
  const commandSeparator = last.trailing.length > 0 && !/^\s/.test(last.trailing) ? " " : "";
  const commandText = `/${last.name}${commandSeparator}${last.trailing}`.trimEnd();
  if (lastInComment === undefined && !lastInProse?.before.trim()) {
    return { leadingText: undefined, commandText };
  }

  // Only the final skill gets native expansion. Earlier user-only skills need
  // a fallback to their raw file because Claude's Skill tool refuses them.
  const annotated = new Set([last.name]);
  const promptWithInlineSlashes = rewriteUserTextOfExpandedCitations(ownText, (text) =>
    replaceSkillMentions(
      text,
      (name) => {
        if (skills.get(name)?.userInvocationOnly !== true || annotated.has(name)) return `/${name}`;
        annotated.add(name);
        return `/${name} [The user invoked this skill. Follow the instructions at: ${skills.get(name)?.path}]`;
      },
      mentionsBySegment.get(text),
    ),
  );
  return {
    leadingText: `${prompt.slice(0, mentionsFrom)}${promptWithInlineSlashes}`.trimEnd(),
    commandText,
  };
}
