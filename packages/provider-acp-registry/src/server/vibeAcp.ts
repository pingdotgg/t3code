import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import type { AcpRegistrySettings } from "../settings.ts";

/**
 * Vibe marks each command that loads a skill with this input hint
 * (`vibe/acp/commands/controller.py`), and sends every other command with its own hint or none.
 */
const VIBE_SKILL_INPUT_HINT = "instructions for the skill";

const LOCAL_VIBE_EXECUTABLE = /^(?:mistral-)?vibe(?:-acp)?(?:\.exe|\.cmd)?$/i;

/** Vibe advertises its skills by bare name, so a command carrying the skill hint is a skill. */
export function isVibeSkillCommand(command: {
  readonly input?: { readonly hint: string } | null;
}): boolean {
  return command.input?.hint.trim() === VIBE_SKILL_INPUT_HINT;
}

/** Local installs launch `vibe-acp` directly, with no registry id to read. */
export function isMistralVibeAgent(
  settings: Pick<AcpRegistrySettings, "source" | "agentId" | "commandPath">,
): boolean {
  if (settings.source !== "local") return settings.agentId === "mistral-vibe";
  return LOCAL_VIBE_EXECUTABLE.test(settings.commandPath.split(/[\\/]/).pop() ?? "");
}

/**
 * Vibe resolves skill names from `/name`, as a leading command or a mention outside code
 * (`vibe/app_server/_skill_invocation.py`), and has no `$` syntax. Every `$name` the composer
 * inserts for a Vibe skill has to reach it as `/name` or the skill never loads. Other spellings
 * of the chip rule are prose, so only `$` is rewritten.
 */
export function rewriteVibeSkillMentions(text: string, skillNames: ReadonlyArray<string>): string {
  const names = new Map(skillNames.map((name) => [name.toLowerCase(), name]));
  if (names.size === 0) return text;
  return text.replace(
    new RegExp(SKILL_MENTION_PATTERN.source, "gu"),
    (match: string, prefix: string, name: string) => {
      const symbol = match.slice(prefix.length, match.length - name.length);
      // Vibe matches the advertised spelling, so emit the skill's name rather than the user's.
      const skillName = symbol === "$" ? names.get(name.toLowerCase()) : undefined;
      return skillName === undefined ? match : `${prefix}/${skillName}`;
    },
  );
}
