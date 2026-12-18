import type { ServerProviderSkill } from "@t3tools/contracts";
import { composerSkillLiteralRanges } from "@t3tools/shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string): boolean {
  return !text.matchAll(SKILL_MENTION_PATTERN).next().done;
}

export type ClaudeSkillTarget = Pick<ServerProviderSkill, "userInvocationOnly">;

export interface ClaudeSkillDispatch {
  /** The whole prompt with mentions as `/name`, or `undefined` when the mention opens it. */
  readonly leadingText: string | undefined;
  /** `/name` plus the trailing text, ready to be the message's last text block. */
  readonly commandText: string;
}

function claudeSkillMentions(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  mentionsFrom = 0,
) {
  const text = prompt.slice(mentionsFrom);
  if (!hasClaudeSkillMention(text)) return [];
  const literals = composerSkillLiteralRanges(text);
  let index = 0;
  return [...text.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => {
    const name = match[2] ?? "";
    const skill = skills.get(name);
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    if (!skill) return [];
    while (index < literals.length && literals[index]!.end <= start) index++;
    if (start >= (literals[index]?.start ?? Infinity)) return [];
    return [
      {
        name,
        skill,
        start: mentionsFrom + start,
        end: mentionsFrom + match.index + match[0].length,
      },
    ];
  });
}

function manualSkillNotice(name: string) {
  return `Ask the user to send $${name} in a separate new turn. Do not invoke it or read its files.`;
}

export function claudeSkillSteerText(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
) {
  const instructions = new Map<string, string>();
  for (const { name, skill } of claudeSkillMentions(prompt, skills)) {
    instructions.set(
      name,
      skill.userInvocationOnly
        ? manualSkillNotice(name)
        : `For $${name}, use the Skill tool with skill ${JSON.stringify(name)}.`,
    );
  }
  if (instructions.size === 0) return prompt;
  return `Follow these instructions for this message within current permissions. Use each listed tool invocation once, unless the user explicitly requests another invocation. If unavailable, tell the user.\n${[...instructions.values()].join("\n")}\n\n${prompt}`;
}

export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const mentions = claudeSkillMentions(prompt, skills, mentionsFrom);
  const last = mentions.at(-1);
  if (!last) {
    return undefined;
  }

  const annotated = new Set([last.name]);
  let promptWithInlineSlashes = "";
  let cursor = 0;
  for (const mention of mentions) {
    promptWithInlineSlashes += prompt.slice(cursor, mention.start);
    if (mention.skill.userInvocationOnly && mention.name !== last.name) {
      promptWithInlineSlashes += prompt.slice(mention.start, mention.end);
      if (!annotated.has(mention.name)) {
        promptWithInlineSlashes += ` [${manualSkillNotice(mention.name)}]`;
        annotated.add(mention.name);
      }
    } else {
      promptWithInlineSlashes += `/${mention.name}`;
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
