import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { rewriteExpandedCitations } from "@t3tools/shared/assistantCitations";
import {
  matchSkillMentions,
  matchUserSkillMentions,
  replaceSkillMentions,
} from "@t3tools/shared/composerInlineTokens";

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
 * Only what the user wrote names a skill: their prose, or failing that a comment on a quoted
 * reply, whose own text is the arguments. A skill named in the quoted reply is not invoked.
 */
export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const ownText = prompt.slice(mentionsFrom);
  if (!/\p{Sc}/u.test(ownText)) return undefined;
  const found: {
    prose?: { name: string; opens: boolean; trailing: string };
    comment?: { name: string; opens: boolean; trailing: string };
  } = {};
  rewriteExpandedCitations(ownText, {
    user: (text, start) => {
      for (const { name, start: at, end } of matchSkillMentions(text)) {
        if (!skills.has(name)) continue;
        if (start === undefined) {
          found.comment = { name, opens: false, trailing: text.slice(end) };
        } else {
          found.prose = {
            name,
            opens: prompt.slice(0, mentionsFrom + start + at).trim() === "",
            trailing: ownText.slice(start + end),
          };
        }
      }
      return text;
    },
  });
  const last = found.prose ?? found.comment;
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
  const promptWithInlineSlashes = rewriteExpandedCitations(ownText, {
    user: (text) =>
      replaceSkillMentions(text, (name) => {
        const skill = skills.get(name);
        if (!skill) return undefined;
        if (skill.userInvocationOnly !== true || annotated.has(name)) return `/${name}`;
        annotated.add(name);
        return `/${name} [The user invoked this skill. Follow the instructions at: ${skill.path}]`;
      }),
  });
  return {
    leadingText: `${prompt.slice(0, mentionsFrom)}${promptWithInlineSlashes}`.trimEnd(),
    commandText,
  };
}
