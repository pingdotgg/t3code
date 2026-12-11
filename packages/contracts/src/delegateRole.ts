import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const DELEGATE_ROLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const DelegateRoleId = TrimmedNonEmptyString.check(
  Schema.isPattern(DELEGATE_ROLE_PATTERN),
).annotate({
  description:
    "Role slug for the child agent (built-in or configured custom role; lowercase letters, digits, hyphens, or underscores).",
});
export type DelegateRoleId = typeof DelegateRoleId.Type;

/**
 * Persisted configuration for one delegation role in `settings.json` (`delegateRoles[id]`).
 * Omitted fields inherit defaults (enabled: true, built-in description, no prompt, default delegation model).
 */
export const DelegateRoleConfig = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Short "when to use" description injected into the orchestrator's role list. `null` resets a built-in role to its default; `""` omits the description. */
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Optional prompt prepended to tasks delegated to this role. */
  prompt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Per-role provider/model override; `null` inherits `defaultDelegateModelSelection`. */
  modelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
});
export type DelegateRoleConfig = typeof DelegateRoleConfig.Type;

export const DelegateRolesSettings = Schema.Record(DelegateRoleId, DelegateRoleConfig);
export type DelegateRolesSettings = typeof DelegateRolesSettings.Type;

/** Patch map for `delegateRoles`: `null` deletes a custom role or resets a built-in role to defaults. */
export const DelegateRolesSettingsPatch = Schema.Record(
  DelegateRoleId,
  Schema.NullOr(DelegateRoleConfig),
);
export type DelegateRolesSettingsPatch = typeof DelegateRolesSettingsPatch.Type;

/** Minimal role descriptor injected into orchestrator instructions and provider session config. */
export interface DelegateRoleDescriptor {
  readonly id: string;
  readonly description: string | null;
}

/** Fully resolved delegation role combining built-in defaults with environment/project settings. */
export interface DelegateRole extends DelegateRoleDescriptor {
  readonly builtin: boolean;
  readonly enabled: boolean;
  readonly prompt: string | null;
  readonly modelSelection: ModelSelection | null;
}

export const BUILTIN_DELEGATE_ROLES = [
  {
    id: "explorer",
    builtin: true,
    enabled: true,
    description: "read-only codebase search, tracing, and discovery",
    prompt: null,
    modelSelection: null,
  },
  {
    id: "implementer",
    builtin: true,
    enabled: true,
    description: "writing code, editing files, and implementing changes",
    prompt: null,
    modelSelection: null,
  },
  {
    id: "verifier",
    builtin: true,
    enabled: true,
    description: "running tests, builds, linters, and checking runtime behavior",
    prompt: null,
    modelSelection: null,
  },
  {
    id: "reviewer",
    builtin: true,
    enabled: true,
    description: "code review, diff audits, and finding bugs or regressions",
    prompt: null,
    modelSelection: null,
  },
  {
    id: "advisor",
    builtin: true,
    enabled: true,
    description: "architecture, design trade-offs, and planning without editing files",
    prompt: null,
    modelSelection: null,
  },
] as const satisfies ReadonlyArray<DelegateRole>;

export type BuiltinDelegateRole = (typeof BUILTIN_DELEGATE_ROLES)[number]["id"];
