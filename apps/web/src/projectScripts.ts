import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SCRIPT_RUN_COMMAND_PATTERN } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Schema from "effect/Schema";
const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

const [SCRIPT_RUN_PREFIX, , SCRIPT_RUN_SUFFIX] = SCRIPT_RUN_COMMAND_PATTERN.parts;

export function projectScriptIdFromCommand(command: string): string | null {
  const trimmed = command.trim();
  // Shortcut matching calls this on keystrokes, and the schema check is slow.
  if (!trimmed.startsWith(SCRIPT_RUN_PREFIX.literal) || !isScriptRunCommand(trimmed)) {
    return null;
  }
  return trimmed.slice(SCRIPT_RUN_PREFIX.literal.length, -SCRIPT_RUN_SUFFIX.literal.length);
}

/** Shortcuts are keyed by script id per environment, so new ids must avoid every project's. */
export function projectScriptIdsInEnvironment(
  settings: ServerSettings,
  environmentProjects: ReadonlyArray<{ id: ProjectId; scripts: readonly ProjectScript[] }>,
): string[] {
  return [
    ...settings.defaultProjectScripts,
    ...Object.values(settings.projectSettingsOverrides).flatMap(
      (entry) => entry.defaultProjectScripts ?? [],
    ),
    ...environmentProjects.flatMap((project) => resolveProjectScripts(settings, project)),
  ].map((script) => script.id);
}

export function primaryProjectScript(scripts: ReadonlyArray<ProjectScript>): ProjectScript | null {
  const regular = scripts.find((script) => !script.runOnWorktreeCreate && !script.runOnSettle);
  return regular ?? scripts.find((script) => !script.runOnSettle) ?? null;
}
