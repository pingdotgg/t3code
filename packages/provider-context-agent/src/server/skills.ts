/**
 * The engine's skills as T3 lists them: the app's catalog for a folder, so the composer's `$`
 * menu and the tools settings show the skills the engine's runs read there.
 *
 * @module provider-context-agent/server/skills
 */
import type { ServerProviderSkill } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { fetchText, normalizeAppUrl } from "./status.ts";

/** `GET /api/projects/skills?folder=`: the skills the engine's runs read in that folder. */
const EngineSkillCatalog = Schema.fromJsonString(
  Schema.Struct({
    skills: Schema.Array(
      Schema.Struct({
        scope: Schema.String,
        name: Schema.String,
        description: Schema.String,
        directory: Schema.String,
      }),
    ),
  }),
);
const decodeEngineSkillCatalog = Schema.decodeUnknownEffect(EngineSkillCatalog);

/** T3's word for where a skill comes from (`resolveProviderSkillSourceKind`). */
const sourceOf = (scope: string): string | undefined => {
  switch (scope) {
    case "builtin":
      return "system";
    case "global":
      return "user";
    case "project":
    case "promoted":
      return "project";
    default:
      return undefined;
  }
};

/** Each skill of the catalog with a name, enabled: T3 applies the user's own switches. */
export const providerSkillsOf = (
  catalog: typeof EngineSkillCatalog.Type,
): ReadonlyArray<ServerProviderSkill> =>
  catalog.skills.flatMap((skill) => {
    const name = skill.name.trim();
    if (name.length === 0) return [];
    const description = skill.description.trim();
    const directory = skill.directory.trim();
    const scope = sourceOf(skill.scope);
    return [
      {
        name,
        path:
          directory.length > 0 ? directory : `context-agent://skill/${encodeURIComponent(name)}`,
        enabled: true,
        ...(description.length > 0 ? { description } : {}),
        ...(scope === undefined ? {} : { scope }),
      },
    ];
  });

export const fetchEngineSkills = Effect.fn("contextAgent.fetchEngineSkills")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  cwd: string,
) {
  const text = yield* fetchText(
    httpClient,
    `${normalizeAppUrl(appUrl)}/api/projects/skills?folder=${encodeURIComponent(cwd)}`,
  );
  return providerSkillsOf(yield* decodeEngineSkillCatalog(text));
});
