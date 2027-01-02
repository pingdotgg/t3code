// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure synchronous hashing keeps skill names out of the request.
import * as NodeCrypto from "node:crypto";
import type { SDKJsonValue } from "@cursor/sdk";
import { isSkillDisabled } from "@t3tools/shared/agentTools";

import { loadCursorPluginSkillNamer } from "./skills.ts";

/** What the `AgentSkill` and `CursorRule` protobuf messages share. Neither carries a name. */
interface CursorContextSkill {
  readonly fullPath: string;
  readonly content: string;
  readonly plugin?: string;
}

interface CursorSkillContext {
  rules: Array<CursorContextSkill>;
  agentSkills: Array<CursorContextSkill>;
}

const SKILL_FOLDER = /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/;

/**
 * Removes the skills the user switched off from a request context, in place. The SDK lists each
 * skill in `rules` and again in `agentSkills`; one marked `alwaysApply` is only in `rules`.
 */
export async function hideDisabledCursorSkills(
  context: CursorSkillContext,
  disabledSkills: ReadonlyArray<string>,
) {
  const skills = new Map(
    [...context.rules, ...context.agentSkills].map((skill) => [skill.fullPath, skill]),
  );
  const pluginSkillName = await loadCursorPluginSkillNamer();
  const hidden = new Set<string>();
  for (const [fullPath, { content, plugin }] of skills) {
    const folder = SKILL_FOLDER.exec(fullPath)?.[1]?.trim();
    if (!folder) continue;
    const name = plugin === undefined ? folder : pluginSkillName(folder, content);
    if (isSkillDisabled(disabledSkills, name)) hidden.add(fullPath);
  }
  const kept = ({ fullPath }: CursorContextSkill) => !hidden.has(fullPath);
  context.agentSkills = context.agentSkills.filter(kept);
  context.rules = context.rules.filter(kept);
}

/**
 * Cursor rereads a conversation's skills only after a compaction, or when its saved user rules
 * change. This rule changes with the switched-off skills, so a change applies on the next turn.
 * Cursor leaves rules disabled for `local` out of the prompt.
 */
export function disabledCursorSkillsMarker(disabledSkills: ReadonlyArray<string>): SDKJsonValue {
  // The list can name other agents' skills, so only its digest leaves the machine.
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify(disabledSkills))
    .digest("base64url");
  return {
    fullPath: `t3-code-disabled-skills:${digest}`,
    content: "",
    type: { global: {} },
    source: "CURSOR_RULE_SOURCE_USER",
    disabledEnvironments: ["local"],
    isSavedUserRule: true,
  };
}
