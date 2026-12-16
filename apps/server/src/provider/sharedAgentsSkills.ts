import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

/**
 * ~/.agents/skills while `shareAgentsSkills` is on, for the agents that do not read it themselves
 * (Claude and Antigravity). Unreadable settings keep it off.
 */
export const sharedAgentsSkillsDirectory = Effect.fn("sharedAgentsSkillsDirectory")(function* (
  settings: Effect.Effect<Pick<ServerSettings, "shareAgentsSkills">, ServerSettingsError>,
) {
  const enabled = yield* settings.pipe(
    Effect.map((current) => current.shareAgentsSkills),
    Effect.orElseSucceed(() => false),
  );
  if (!enabled) return undefined;
  const path = yield* Path.Path;
  return path.join(yield* HostProcess.HomeDirectory, ".agents", "skills");
});
