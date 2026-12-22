import type { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SharedSkills from "../provider/SharedSkills.ts";

/** These put the file of a picked skill they list in the prompt; the others only pass its name on. */
const LOADS_OWN_SKILLS: ReadonlySet<string> = new Set([
  "acpRegistry",
  "claudeAgent",
  "codex",
  "cursor",
  "opencode",
  "pi",
]);

/** Services are optional so the orchestration core keeps running without providers in tests. */
export const makePickedSkillText = Effect.gen(function* () {
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const sessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const sharedSkills = yield* Effect.serviceOption(SharedSkills.SharedSkills);

  /**
   * The files of the skills `text` names that the provider will not load itself, ready to append to
   * the prompt; empty when there are none. No provider has heard of a shared skill, Codex drops a
   * name that two files use, and Claude expands only the last of its skills in a message.
   */
  return Effect.fn("pickedSkillText")(function* (input: {
    readonly threadId: ThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string | null;
    readonly text: string;
  }) {
    const { cwd, instanceId } = input;
    const names = [...input.text.matchAll(SKILL_MENTION_PATTERN)].flatMap(
      (match) => match[2] ?? [],
    );
    if (
      names.length === 0 ||
      cwd === null ||
      Option.isNone(registry) ||
      Option.isNone(fileSystem)
    ) {
      return "";
    }
    const providers = yield* registry.value.refreshWorkspaceSnapshot({ instanceId, cwd });
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const own = (
      provider?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills ??
      provider?.skills ??
      []
    ).filter((skill) => skill.shared === undefined);
    const lastOwn = names.findLast((name) => own.some((skill) => skill.name === name));
    // Not read from the snapshot: a starting session may publish its own list at any moment.
    const shared = Option.isNone(sharedSkills) ? [] : yield* sharedSkills.value.list(cwd);
    const disabled = Option.isNone(sessions)
      ? []
      : ((yield* sessions.value.read(input.threadId))?.tools?.disabledSkills ?? []);
    const files = yield* Effect.forEach(new Set(names), (name) => {
      const matches = own.filter((skill) => skill.name === name);
      const skill = matches[0] ?? shared.find((candidate) => candidate.name === name);
      const loaded =
        matches.length === 1 &&
        LOADS_OWN_SKILLS.has(provider?.driver ?? "") &&
        (provider?.driver !== "claudeAgent" || name === lastOwn);
      if (!skill?.enabled || loaded || isSkillDisabled(disabled, name)) {
        return Effect.succeed("");
      }
      return fileSystem.value.readFileString(skill.path).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not read a picked skill.", { path: skill.path, error }).pipe(
            Effect.as("This skill file could not be read."),
          ),
        ),
        // The shape Codex gives its own skills.
        Effect.map(
          (contents) =>
            `\n\n<skill>\n<name>${name}</name>\n<path>${skill.path}</path>\n${contents.trim()}\n</skill>`,
        ),
      );
    });
    return files.join("");
  });
});
