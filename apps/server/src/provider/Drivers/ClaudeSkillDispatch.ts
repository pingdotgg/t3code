import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { rewriteExpandedCitations } from "@t3tools/shared/assistantCitations";
import { matchSkillMentions, matchUserSkillMentions } from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string): boolean {
  return matchUserSkillMentions(text).length > 0;
}

export type ClaudeSkillTarget = Pick<ServerProviderSkill, "path" | "userInvocationOnly">;

export interface ClaudeSkillDispatch {
  /** The whole prompt with mentions as `/name`, or `undefined` when the mention opens it. */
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

/**
 * Only what the user wrote names a skill: their prose and their comments on quoted replies, in
 * prompt order. A comment's own text is its arguments. A skill named in a quoted reply is not invoked.
 */
export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const ownText = prompt.slice(mentionsFrom);
  if (!/\p{Sc}/u.test(ownText)) return undefined;
  // The known mentions of each part the user wrote, in the order both walks visit them.
  const mentionsByPart: Array<ReturnType<typeof matchSkillMentions>> = [];
  const found: { last?: { name: string; opens: boolean; trailing: string } } = {};
  rewriteExpandedCitations(ownText, {
    user: (text, start) => {
      const mentions = matchSkillMentions(text).filter(({ name }) => skills.has(name));
      mentionsByPart.push(mentions);
      const mention = mentions.at(-1);
      if (mention !== undefined) {
        found.last =
          start === undefined
            ? { name: mention.name, opens: false, trailing: text.slice(mention.end) }
            : {
                name: mention.name,
                opens: prompt.slice(0, mentionsFrom + start + mention.start).trim() === "",
                trailing: ownText.slice(start + mention.end),
              };
      }
      return text;
    },
  });
  const last = found.last;
  if (!last) {
    return undefined;
  }

  // Claude splits slash command names on whitespace, so separate immediate punctuation from `/name`.
  const commandSeparator = last.trailing.length > 0 && !/^\s/.test(last.trailing) ? " " : "";
  const commandText = `/${last.name}${commandSeparator}${last.trailing}`.trimEnd();
  if (last.opens) return { leadingText: undefined, commandText };

  // Only the final skill gets native expansion. Earlier user-only skills need
  // a fallback to their raw file because Claude's Skill tool refuses them.
  const annotated = new Set([last.name]);
  let part = 0;
  const promptWithInlineSlashes = rewriteExpandedCitations(ownText, {
    user: (text) => {
      let result = "";
      let cursor = 0;
      for (const { name, start, end } of mentionsByPart[part++] ?? []) {
        result += `${text.slice(cursor, start)}/${name}`;
        const skill = skills.get(name);
        if (skill?.userInvocationOnly === true && !annotated.has(name)) {
          result += ` [The user invoked this skill. Follow the instructions at: ${skill.path}]`;
          annotated.add(name);
        }
        cursor = end;
      }
      return result + text.slice(cursor);
    },
  });
  return {
    leadingText: `${prompt.slice(0, mentionsFrom)}${promptWithInlineSlashes}`.trimEnd(),
    commandText,
  };
}
