import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

/**
 * skills.sh lists skills from many kinds of sources, but only GitHub
 * `owner/repo` sources can be installed with the skills CLI. Anything else
 * (for example a bare hostname) is dropped before it reaches the picker.
 */
export const SKILLS_SH_SOURCE_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/;
export const SKILLS_SH_SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const SKILLS_SH_SEARCH_QUERY_MAX_LENGTH = 120;
export const SKILLS_SH_MAX_RESULTS = 20;

const SkillsShSource = TrimmedNonEmptyString.check(
  Schema.isMaxLength(160),
  Schema.isPattern(SKILLS_SH_SOURCE_PATTERN),
);
const SkillsShSkillId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(SKILLS_SH_SKILL_ID_PATTERN),
);

export const SkillsShSearchInput = Schema.Struct({
  query: TrimmedString.check(Schema.isMaxLength(SKILLS_SH_SEARCH_QUERY_MAX_LENGTH)),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SKILLS_SH_MAX_RESULTS })),
  ),
});
export type SkillsShSearchInput = typeof SkillsShSearchInput.Type;

export const SkillsShSkill = Schema.Struct({
  /** skills.sh id: `<source>/<skillId>`, also the path of its skills.sh page. */
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  source: SkillsShSource,
  skillId: SkillsShSkillId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  installs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SkillsShSkill = typeof SkillsShSkill.Type;

export const SkillsShSearchResult = Schema.Struct({
  skills: Schema.Array(SkillsShSkill).check(Schema.isMaxLength(SKILLS_SH_MAX_RESULTS)),
});
export type SkillsShSearchResult = typeof SkillsShSearchResult.Type;

export const SkillsShInstallScope = Schema.Literals(["project", "global"]);
export type SkillsShInstallScope = typeof SkillsShInstallScope.Type;

export const SkillsShInstallInput = Schema.Struct({
  source: SkillsShSource,
  skillId: SkillsShSkillId,
  scope: SkillsShInstallScope,
  /** The thread's provider driver; the server maps it to a skills CLI agent. */
  driver: ProviderDriverKind,
  /** Workspace folder for project installs; ignored for global installs. */
  cwd: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4_096))),
});
export type SkillsShInstallInput = typeof SkillsShInstallInput.Type;

export const SkillsShInstallResult = Schema.Struct({
  skillId: SkillsShSkillId,
  scope: SkillsShInstallScope,
  /** The skills CLI agent the skill was installed for. */
  agent: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type SkillsShInstallResult = typeof SkillsShInstallResult.Type;

export class SkillsShOperationError extends Schema.TaggedError<SkillsShOperationError>()(
  "SkillsShOperationError",
  {
    reason: Schema.Literals(["search_failed", "install_failed", "invalid_skill"]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
