import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";

const SkillKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/));
// `notify` checks daily for manual application; legacy `manual` disables scheduled checks.
export const SkillUpdatePolicy = Schema.Literals(["manual", "notify", "automatic", "pinned"]);
export type SkillUpdatePolicy = typeof SkillUpdatePolicy.Type;
export const SkillBindingScope = Schema.Literals(["all", "selected"]);
export type SkillBindingScope = typeof SkillBindingScope.Type;
export const SkillFailureReason = Schema.Literals([
  "io",
  "invalid-package",
  "source-disabled",
  "target-disabled",
  "not-found",
  "conflict",
  "installer-failed",
  "busy",
  "local-changes",
  "needs-source",
  "external",
  "pinned",
  "candidate-changed",
  "interrupted",
  "installer-missing",
  "authentication",
  "network",
  "select-skill",
]);
export type SkillFailureReason = typeof SkillFailureReason.Type;
export const SkillSourceInput = Schema.Struct({
  id: SkillKey,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  kind: Schema.Literals(["local", "skills", "mtskills"]),
  enabled: Schema.Boolean,
  executable: Schema.String,
  registry: Schema.String,
});
export type SkillSourceInput = typeof SkillSourceInput.Type;
export const SkillSource = Schema.Struct({
  ...SkillSourceInput.fields,
  health: Schema.optionalKey(
    Schema.Struct({
      checkedAt: Schema.String,
      reason: Schema.NullOr(SkillFailureReason),
      detail: Schema.String,
    }),
  ),
});
export type SkillSource = typeof SkillSource.Type;
export const SkillTarget = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  directory: Schema.String,
  providerInstanceId: Schema.optionalKey(ProviderInstanceId),
  enabled: Schema.optionalKey(Schema.Boolean),
  hasSkills: Schema.optionalKey(Schema.Boolean),
});
export type SkillTarget = typeof SkillTarget.Type;
const SkillTargetInput = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  directory: Schema.String,
});
const SkillVersion = Schema.Struct({
  digest: SkillKey,
  createdAt: Schema.String,
  label: Schema.optionalKey(Schema.String),
});
export const SkillBinding = Schema.Struct({
  ...SkillTarget.fields,
  entryName: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["linked", "conflict", "missing"]),
});
export const SkillOrigin = Schema.Struct({
  sourceId: SkillKey,
  locator: Schema.String,
  skill: Schema.String,
  evidence: Schema.String,
});
export type SkillOrigin = typeof SkillOrigin.Type;
export const DiscoveredSkill = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  provider: Schema.String,
  identity: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  providers: Schema.optionalKey(Schema.Array(Schema.String)),
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  targetIds: Schema.optionalKey(Schema.Array(Schema.String)),
  origin: Schema.optionalKey(SkillOrigin),
  external: Schema.optionalKey(Schema.Boolean),
});
export type DiscoveredSkill = typeof DiscoveredSkill.Type;
export const ManagedSkill = Schema.Struct({
  id: SkillKey,
  name: SkillKey,
  description: Schema.String,
  sourceId: SkillKey,
  sourceLabel: Schema.String,
  locator: Schema.String,
  requestedSkill: Schema.String,
  versions: Schema.Array(SkillVersion),
  activeDigest: Schema.NullOr(SkillKey),
  availableDigest: Schema.NullOr(SkillKey),
  bindings: Schema.Array(SkillBinding),
  bindingScope: Schema.optionalKey(SkillBindingScope),
  excludedDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
  policy: SkillUpdatePolicy,
  policyOrigin: Schema.optionalKey(Schema.Literals(["default", "explicit", "legacy"])),
  status: Schema.Literals(["ready", "fetching", "pending", "failed", "removing"]),
  phase: Schema.optionalKey(
    Schema.Literals(["checking", "downloading", "prepared", "waiting", "applying"]),
  ),
  failure: Schema.NullOr(Schema.String),
  failureReason: Schema.optionalKey(Schema.NullOr(SkillFailureReason)),
  failureDiagnostics: Schema.optionalKey(Schema.NullOr(Schema.String)),
  checkedAt: Schema.NullOr(Schema.String),
  lastAttemptAt: Schema.optionalKey(Schema.String),
  snapshotOnly: Schema.optionalKey(Schema.Boolean),
  adoptedFrom: Schema.optionalKey(Schema.String),
  workKey: Schema.optionalKey(SkillKey),
  pendingUnmanage: Schema.optionalKey(Schema.Struct({ restore: Schema.Boolean, digest: SkillKey })),
  pendingActivation: Schema.optionalKey(Schema.Struct({ digest: SkillKey, workKey: SkillKey })),
  adoptionState: Schema.optionalKey(Schema.Literals(["preparing", "complete"])),
  cancelledDigest: Schema.optionalKey(Schema.NullOr(SkillKey)),
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
  backups: Schema.optionalKey(
    Schema.Array(Schema.Struct({ original: Schema.String, backup: Schema.String })),
  ),
});
export type ManagedSkill = typeof ManagedSkill.Type;
export const SkillCopySource = Schema.Union([
  Schema.Struct({ id: SkillKey }),
  Schema.Struct({ path: Schema.String }),
]);
export type SkillCopySource = typeof SkillCopySource.Type;
const SkillCopyOrigin = Schema.Struct({
  source: Schema.Struct({
    id: SkillSource.fields.id,
    label: SkillSource.fields.label,
    kind: SkillSource.fields.kind,
    enabled: SkillSource.fields.enabled,
    registry: SkillSource.fields.registry,
  }),
  locator: Schema.String,
  skill: Schema.String,
});
export const SkillCopyPackage = Schema.Struct({
  name: SkillKey,
  digest: SkillKey,
  origin: Schema.optionalKey(SkillCopyOrigin),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      contents: Schema.String.check(Schema.isMaxLength(36 * 1024 * 1024)),
      mode: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 0o777 })),
    }),
  ).check(Schema.isMaxLength(1000)),
});
export type SkillCopyPackage = typeof SkillCopyPackage.Type;
export const SkillCopyPreviewInput = Schema.Struct({
  directory: Schema.String,
  names: Schema.Array(SkillKey).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type SkillCopyPreviewInput = typeof SkillCopyPreviewInput.Type;
export const SkillCopyPreview = Schema.Struct({
  directory: Schema.String,
  entries: Schema.Array(
    Schema.Struct({ name: SkillKey, status: Schema.Literals(["new", "skill", "directory"]) }),
  ),
});
export type SkillCopyPreview = typeof SkillCopyPreview.Type;
export const SkillCopyInput = Schema.Struct({
  directory: Schema.String,
  package: SkillCopyPackage,
});
export type SkillCopyInput = typeof SkillCopyInput.Type;
const SkillConfigure = Schema.Struct({
  type: Schema.Literal("configure"),
  id: SkillKey,
  policy: Schema.optionalKey(SkillUpdatePolicy),
  targetIds: Schema.optionalKey(Schema.Array(Schema.String)),
  bindingScope: Schema.optionalKey(SkillBindingScope),
  locationChange: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Literals(["add", "remove"]),
      directories: Schema.Array(Schema.String),
    }),
  ),
});
type SkillConfigure = typeof SkillConfigure.Type;
export const SkillEditAction = Schema.Struct({
  type: Schema.Literal("edit"),
  id: SkillKey,
  digest: SkillKey,
  file: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256 * 1024))),
  oldText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256 * 1024))),
  newText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256 * 1024))),
  replaceAll: Schema.optionalKey(Schema.Boolean),
  delete: Schema.optionalKey(Schema.Boolean),
});
export type SkillEditAction = typeof SkillEditAction.Type;
// Decode-time validation for agents. No `toJsonSchema`: the advertised shape stays flat and small.
const SkillAgentEditAction = SkillEditAction.pipe(
  Schema.refine(
    (action): action is SkillEditAction => {
      const isDelete = action.delete === true;
      const hasContent = action.content !== undefined;
      const hasReplace = action.oldText !== undefined || action.newText !== undefined;
      if ([isDelete, hasContent, hasReplace].filter(Boolean).length !== 1) return false;
      if (isDelete)
        return (
          action.file !== undefined &&
          action.file.length > 0 &&
          action.file.toLowerCase() !== "skill.md" &&
          action.replaceAll === undefined
        );
      if (hasContent) return action.replaceAll === undefined;
      return (
        action.oldText !== undefined && action.oldText.length > 0 && action.newText !== undefined
      );
    },
    {
      message:
        "Use exactly one edit mode: `delete` with an explicit non-SKILL.md `file`, `content`, or `oldText` with `newText`. Only replacement may set `replaceAll`.",
    },
  ),
);
const SkillConfigureAction = SkillConfigure.pipe(
  Schema.refine(
    (
      action,
    ): action is SkillConfigure &
      (
        | { readonly locationChange: NonNullable<SkillConfigure["locationChange"]> }
        | { readonly bindingScope: SkillBindingScope }
        | {
            readonly locationChange?: never;
            readonly policy: SkillUpdatePolicy;
            readonly targetIds: ReadonlyArray<string>;
          }
      ) =>
      action.locationChange !== undefined ||
      action.bindingScope !== undefined ||
      (action.policy !== undefined && action.targetIds !== undefined),
    {
      message: "Provide a location change, binding scope, or both policy and target IDs.",
      toJsonSchema: () => ({
        anyOf: [
          { required: ["locationChange"] },
          { required: ["bindingScope"] },
          { required: ["policy", "targetIds"] },
        ],
      }),
    },
  ),
);
const SharedSkillActions = [
  Schema.Struct({ type: Schema.Literal("refresh") }),
  Schema.Struct({
    type: Schema.Literal("install"),
    sourceId: SkillKey,
    locator: Schema.String.check(Schema.isMinLength(1)),
    skill: Schema.String,
    targetIds: Schema.Array(Schema.String),
    bindingScope: Schema.optionalKey(SkillBindingScope),
    policy: Schema.optionalKey(SkillUpdatePolicy),
  }),
  Schema.Struct({
    type: Schema.Literal("adopt"),
    path: Schema.String,
    digest: SkillKey,
    mode: Schema.Literals(["copy", "takeover"]),
    targetIds: Schema.Array(Schema.String),
    bindingScope: Schema.optionalKey(SkillBindingScope),
    origin: Schema.optionalKey(SkillOrigin),
    policy: Schema.optionalKey(SkillUpdatePolicy),
  }),
  Schema.Struct({ type: Schema.Literal("check"), id: SkillKey }),
  Schema.Struct({
    type: Schema.Literal("update"),
    id: SkillKey,
    digest: Schema.optionalKey(SkillKey),
  }),
  Schema.Struct({ type: Schema.Literal("cancel"), id: SkillKey }),
  Schema.Struct({ type: Schema.Literal("rollback"), id: SkillKey, digest: SkillKey }),
  Schema.Struct({ type: Schema.Literal("remove"), id: SkillKey }),
  Schema.Struct({ type: Schema.Literal("unmanage"), id: SkillKey, restore: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("resolve"),
    id: SkillKey,
    resolution: Schema.Literals(["keep", "upstream"]),
    digest: SkillKey,
  }),
  Schema.Struct({ type: Schema.Literal("select"), id: SkillKey, skill: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("origin"),
    id: SkillKey,
    sourceId: SkillKey,
    locator: Schema.String,
    skill: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("policy"), id: SkillKey, policy: SkillUpdatePolicy }),
  SkillConfigureAction,
  Schema.Struct({ type: Schema.Literal("source.prepare"), sourceId: SkillKey }),
  Schema.Struct({ type: Schema.Literal("source.check"), sourceId: SkillKey }),
  Schema.Struct({ type: Schema.Literal("source.remove"), sourceId: SkillKey }),
  Schema.Struct({ type: Schema.Literal("target.save"), target: SkillTargetInput }),
  Schema.Struct({ type: Schema.Literal("target.remove"), targetId: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("target.configure"),
    targetId: Schema.String,
    enabled: Schema.Boolean,
  }),
] as const;
export const SkillAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("copy"),
    name: SkillKey,
    directory: Schema.String,
    digest: SkillKey,
    workKey: SkillKey,
    origin: Schema.optionalKey(SkillCopyOrigin),
  }),
  SkillEditAction,
  Schema.Struct({ type: Schema.Literal("source.save"), source: SkillSource }),
  ...SharedSkillActions,
]).annotate({ identifier: "SkillAction" });
export type SkillAction = typeof SkillAction.Type;
export const SkillMutation = Schema.Union([
  SkillAction,
  Schema.Struct({
    type: Schema.Literal("batch"),
    operations: Schema.Array(SkillAction).check(Schema.isMaxLength(200)),
  }),
]);
export type SkillMutation = typeof SkillMutation.Type;
// What an agent may call: the internal `copy` job and read-only source health stay hidden.
export const SkillAgentAction = Schema.Union([
  SkillAgentEditAction,
  Schema.Struct({ type: Schema.Literal("source.save"), source: SkillSourceInput }),
  ...SharedSkillActions,
]).annotate({ identifier: "SkillAgentAction" });
export type SkillAgentAction = typeof SkillAgentAction.Type;
export const SkillAgentMutation = Schema.Union([
  SkillAgentAction,
  Schema.Struct({
    type: Schema.Literal("batch"),
    operations: Schema.Array(SkillAgentAction).check(
      Schema.isMaxLength(200),
      Schema.makeFilter(
        (operations) =>
          operations.every((operation) => operation.type !== "edit") ||
          "Skill edits change the digest and cannot be combined inside a batch; run each edit directly.",
      ),
    ),
  }),
]);
export type SkillAgentMutation = typeof SkillAgentMutation.Type;
export const SkillJob = Schema.Struct({
  id: Schema.String,
  input: SkillAction,
  origin: Schema.Literals(["user", "schedule", "recovery"]),
  status: Schema.Literals(["queued", "running", "waiting", "completed", "failed", "cancelled"]),
  createdAt: Schema.String,
  finishedAt: Schema.NullOr(Schema.String),
  skillId: Schema.optionalKey(Schema.String),
  beforeDigest: Schema.optionalKey(Schema.NullOr(SkillKey)),
  afterDigest: Schema.optionalKey(Schema.NullOr(SkillKey)),
  reason: Schema.NullOr(SkillFailureReason),
  diagnostics: Schema.optionalKey(Schema.String),
});
export type SkillJob = typeof SkillJob.Type;
export const SkillCatalog = Schema.Struct({
  lastFailure: Schema.NullOr(Schema.String),
  lastFailureReason: Schema.optionalKey(Schema.NullOr(SkillFailureReason)),
  lastFailureDiagnostics: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sources: Schema.Array(SkillSource),
  skills: Schema.Array(ManagedSkill),
  customTargets: Schema.Array(SkillTarget),
  copiedOrigins: Schema.optionalKey(
    Schema.Array(Schema.Struct({ directory: Schema.String, origin: SkillOrigin })),
  ),
  targetSettings: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        directory: Schema.String,
        state: Schema.Literals(["disabled", "removed"]),
      }),
    ),
  ),
  jobs: Schema.optionalKey(Schema.Array(SkillJob)),
});
export type SkillCatalog = typeof SkillCatalog.Type;
export const SkillSnapshot = Schema.Struct({
  ...SkillCatalog.fields,
  incrementalLocationChanges: Schema.optionalKey(Schema.Boolean),
  operation: Schema.NullOr(Schema.String),
  targets: Schema.Array(SkillTarget),
  removedTargets: Schema.optionalKey(Schema.Array(SkillTarget)),
  discovered: Schema.Array(DiscoveredSkill),
  scannedAt: Schema.optionalKey(Schema.String),
});
export type SkillSnapshot = typeof SkillSnapshot.Type;
const SkillAdoptInspect = Schema.Struct({ type: Schema.Literal("adopt"), path: Schema.String });
const SkillDiffInspect = Schema.Struct({ type: Schema.Literal("diff"), id: SkillKey });
const SkillRangeInspect = {
  startLine: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  maxLines: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }))),
} as const;
const SkillAgentViewInspectFields = Schema.Struct({
  type: Schema.Literal("view"),
  id: Schema.optionalKey(SkillKey),
  path: Schema.optionalKey(Schema.String),
  file: Schema.optionalKey(Schema.String),
  ...SkillRangeInspect,
});
type SkillAgentViewInspectInput = typeof SkillAgentViewInspectFields.Type;
const SkillAgentViewInspect = SkillAgentViewInspectFields.pipe(
  Schema.refine(
    (input): input is SkillAgentViewInspectInput =>
      (input.id !== undefined) !== (input.path !== undefined),
    { message: "Provide exactly one of `id` or `path` when viewing a skill." },
  ),
);
export const SkillAgentInspect = Schema.Union([
  SkillAdoptInspect,
  SkillDiffInspect,
  SkillAgentViewInspect,
]);
export type SkillAgentInspect = typeof SkillAgentInspect.Type;
export const SkillInspect = Schema.Union([
  SkillAdoptInspect,
  SkillDiffInspect,
  Schema.Struct({
    type: Schema.Literal("view"),
    source: SkillCopySource,
    file: Schema.optionalKey(Schema.String),
    ...SkillRangeInspect,
  }),
]);
export type SkillInspect = typeof SkillInspect.Type;
export const SkillInspection = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  digest: SkillKey,
  candidateDigest: Schema.NullOr(SkillKey),
  directory: Schema.optionalKey(Schema.String),
  origin: Schema.optionalKey(SkillOrigin),
  external: Schema.Boolean,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      status: Schema.Literals(["added", "removed", "changed", "unchanged"]),
      before: Schema.String,
      after: Schema.String,
    }),
  ),
  truncated: Schema.Boolean,
});
export type SkillInspection = typeof SkillInspection.Type;
export class SkillManagerError extends Schema.TaggedError<
  SkillManagerError,
  { readonly brand: unique symbol }
>()("SkillManagerError", {
  operation: Schema.String,
  reason: SkillFailureReason,
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
  diagnostics: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return skillFailureMessage(this.reason);
  }
}
export function skillFailureMessage(reason: SkillFailureReason): string {
  return {
    io: "Skill storage could not be accessed.",
    "invalid-package":
      "Select one valid skill with a SKILL.md name and description. Links must stay inside the skill package.",
    "source-disabled": "Enable this skill source before installing or checking updates.",
    "target-disabled": "Enable this usage location before linking skills.",
    "not-found": "The skill, source, target or version is no longer available.",
    conflict: "An existing file or directory conflicts with this skill. It has not been replaced.",
    "installer-failed":
      "The skill installer failed. Check its executable, authentication and network access on this environment.",
    busy: "Agents in this environment are still active. Try again when they are idle.",
    "local-changes": "Local changes were found. Review them before applying an update.",
    "needs-source": "Automatic updates are enabled. Connect an update source to continue.",
    external: "This skill is maintained by its plugin or provider. Update it there.",
    pinned: "This version is pinned. Change the update policy before updating.",
    "candidate-changed": "The reviewed content has changed. Refresh and review it again.",
    interrupted: "This operation was interrupted. Review the result before retrying.",
    "installer-missing": "The installer is unavailable. Prepare it or configure its executable.",
    authentication: "The source requires authentication. Sign in on this environment and retry.",
    network: "The source could not be reached. Check network access on this environment.",
    "select-skill": "This package contains multiple skills. Choose one to continue.",
  }[reason];
}
