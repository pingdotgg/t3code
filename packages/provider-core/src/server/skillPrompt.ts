import type { ServerProviderSkill } from "@t3tools/contracts";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

/** The instructions of each skill `text` names, for an agent that does not load those skills itself. */
export const namedSkillInstructions = Effect.fn("namedSkillInstructions")(function* (
  fileSystem: FileSystem.FileSystem,
  text: string,
  skills: ReadonlyArray<ServerProviderSkill>,
) {
  const named = new Set(Array.from(matchInlineSkills(text, skills), (match) => match.skill));
  const blocks = yield* Effect.forEach(named, (skill) =>
    fileSystem.readFileString(skill.path).pipe(
      // Not a bare `<skill>` tag: Codex takes a message starting with one as not the user's.
      Effect.map((instructions) => [
        `<skill name="${skill.name}" location="${skill.path}">\n${instructions}\n</skill>`,
      ]),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read a skill the message names.", {
          path: skill.path,
          cause,
        }).pipe(Effect.as([])),
      ),
    ),
  );
  return blocks.flat();
});
