import type { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

/** Services are optional so the orchestration core keeps running without providers in tests. */
export const makePickedSkillText = Effect.gen(function* () {
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const sessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);

  /**
   * The files of the skills `text` names that the provider will not load itself, ready to append to
   * the prompt; empty when there are none. A provider loads a skill only when it lists that name
   * once: it has never heard of a shared skill, and Codex drops a name that two files use.
   */
  return Effect.fn("pickedSkillText")(function* (input: {
    readonly threadId: ThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string | null;
    readonly text: string;
  }) {
    const { cwd, instanceId } = input;
    const names = new Set(
      [...input.text.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => match[2] ?? []),
    );
    if (names.size === 0 || cwd === null || Option.isNone(registry) || Option.isNone(fileSystem)) {
      return "";
    }
    const providers = yield* registry.value.refreshWorkspaceSnapshot({ instanceId, cwd });
    const listed =
      providers
        .find((provider) => provider.instanceId === instanceId)
        ?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills ?? [];
    const disabled = Option.isNone(sessions)
      ? []
      : ((yield* sessions.value.read(input.threadId))?.tools?.disabledSkills ?? []);
    const files = yield* Effect.forEach(names, (name) => {
      const matches = listed.filter((skill) => skill.name === name);
      const [skill] = matches;
      if (
        !skill?.enabled ||
        (skill.shared === undefined && matches.length === 1) ||
        isSkillDisabled(disabled, name)
      ) {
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
