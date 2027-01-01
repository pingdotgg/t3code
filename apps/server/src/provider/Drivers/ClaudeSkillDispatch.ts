import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { expandedCitationBlocks } from "@t3tools/shared/assistantCitations";
import { matchSkillMentions } from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string): boolean {
  const { quotes, mentions } = findSkillMentions(text);
  return (
    mentions.length > 0 ||
    quotes.some(({ comments }) =>
      comments.some((comment) => matchSkillMentions(comment).length > 0),
    )
  );
}

/** A quoted reply is not a request, so only the text around it and its comments can name a skill. */
function findSkillMentions(prompt: string, mentionsFrom = 0) {
  const quotes = expandedCitationBlocks(prompt);
  const mentions = matchSkillMentions(prompt.slice(mentionsFrom))
    .map(({ name, start, end }) => ({ name, start: start + mentionsFrom, end: end + mentionsFrom }))
    .filter(({ start }) => !quotes.some((quote) => start >= quote.start && start < quote.end));
  return { quotes, mentions };
}

export type ClaudeSkillTarget = Pick<ServerProviderSkill, "path" | "userInvocationOnly">;

export interface ClaudeSkillDispatch {
  /** The whole prompt with mentions as `/name`, or `undefined` when the mention opens it. */
  readonly leadingText: string | undefined;
  /** `/name` plus the trailing text, ready to be the message's last text block. */
  readonly commandText: string;
}

export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const { quotes, mentions } = findSkillMentions(prompt, mentionsFrom);
  const plan = planSkillTexts([{ text: prompt, mentions }], skills);
  if (plan) return plan;

  const comments = quotes.flatMap((quote) => (quote.start < mentionsFrom ? [] : quote.comments));
  const invoked = planSkillTexts(
    comments.map((text) => ({ text, mentions: matchSkillMentions(text) })),
    skills,
  );
  if (!invoked) return undefined;
  // The block holds comments as JSON, so notes on earlier skills and the command use plain text.
  return {
    leadingText: invoked.leadingText === undefined ? prompt : `${prompt}\n\n${invoked.leadingText}`,
    commandText: invoked.commandText,
  };
}

/** Texts are scanned apart, so code left open in one does not reach the next. */
function planSkillTexts(
  texts: ReadonlyArray<{
    readonly text: string;
    readonly mentions: ReturnType<typeof matchSkillMentions>;
  }>,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
): ClaudeSkillDispatch | undefined {
  const known = texts.map(({ text, mentions }) => ({
    text,
    mentions: mentions.flatMap((mention) => {
      const skill = skills.get(mention.name);
      return skill ? [{ ...mention, skill }] : [];
    }),
  }));
  const invokedAt = known.findLastIndex(({ mentions }) => mentions.length > 0);
  const invoked = known[invokedAt];
  const last = invoked?.mentions.at(-1);
  if (!invoked || !last) return undefined;

  // Only the final skill gets native expansion. Earlier user-only skills need
  // a fallback to their raw file because Claude's Skill tool refuses them.
  const annotated = new Set([last.name]);
  const withInlineSlashes = known
    .map(({ text, mentions }) => {
      let result = "";
      let cursor = 0;
      for (const mention of mentions) {
        result += `${text.slice(cursor, mention.start)}/${mention.name}`;
        if (mention.skill.userInvocationOnly === true && !annotated.has(mention.name)) {
          result += ` [The user invoked this skill. Follow the instructions at: ${mention.skill.path}]`;
          annotated.add(mention.name);
        }
        cursor = mention.end;
      }
      return result + text.slice(cursor);
    })
    .join("\n\n")
    .trimEnd();

  const leads =
    known.slice(0, invokedAt).some(({ text }) => text.trim().length > 0) ||
    invoked.text.slice(0, last.start).trim().length > 0;
  const trailing = invoked.text.slice(last.end);
  // Claude splits slash command names on whitespace, so separate immediate punctuation from `/name`.
  const commandSeparator = trailing.length > 0 && !/^\s/.test(trailing) ? " " : "";
  return {
    leadingText: leads ? withInlineSlashes : undefined,
    commandText: `/${last.name}${commandSeparator}${trailing}`.trimEnd(),
  };
}
