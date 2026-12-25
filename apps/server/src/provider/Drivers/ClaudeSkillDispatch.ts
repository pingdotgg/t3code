import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import {
  SKILL_MENTION_PATTERN,
  SKILL_MENTION_PREFIX,
  SKILL_TRAILING_BOUNDARY,
} from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

// How a skill the pattern cannot read may start. Not with a digit: `$5` and `$1.5k` are money.
const LISTED_NAME_START = new RegExp(String.raw`${SKILL_MENTION_PREFIX}[\p{L}\p{So}_]`, "u");

/** Whether the text may name a skill; only the installed names can tell for ones like `$révision`. */
export function hasClaudeSkillMention(text: string): boolean {
  return LISTED_NAME_START.test(text) || !text.matchAll(SKILL_MENTION_PATTERN).next().done;
}

/** `SKILL_MENTION_PATTERN`, or the exact name of an installed skill it cannot read. */
function skillMentionPattern(names: Iterable<string>): RegExp {
  const listed = [...names]
    .filter((name) => {
      const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
      return mention?.[2] !== name && LISTED_NAME_START.test(`$${name}`) && !/\s/.test(name);
    })
    .sort((left, right) => right.length - left.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (listed.length === 0) return SKILL_MENTION_PATTERN;
  return new RegExp(
    `${SKILL_MENTION_PREFIX}(${listed.join("|")})${SKILL_TRAILING_BOUNDARY}|${SKILL_MENTION_PATTERN.source}`,
    "gu",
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
): ClaudeSkillDispatch | undefined {
  const mentions = [...prompt.matchAll(skillMentionPattern(skills.keys()))].flatMap((match) => {
    const name = match[2] ?? match[4] ?? "";
    const skill = skills.get(name);
    const start = (match.index ?? 0) + (match[1] ?? match[3] ?? "").length;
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
