import * as Schema from "effect/Schema";
import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const folder = Schema.String.check(Schema.isPattern(/^[\w][\w.-]{0,99}$/));
export const CloudRepository = Schema.Struct({
  url: Schema.String.check(Schema.isPattern(/^https:\/\/github\.com\/[\w-]{1,39}\/[\w.-]{1,104}$/)),
  path: Schema.optionalKey(folder),
  branch: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(/^[\w][\w./-]{0,199}$/),
      Schema.makeFilter(
        (s) =>
          !s.includes("..") &&
          !s.includes("//") &&
          !s.endsWith("/") &&
          !s.endsWith(".") &&
          !s.split("/").some((p) => p.startsWith(".") || p.endsWith(".lock")),
      ),
    ),
  ),
  shallow: Schema.optionalKey(Schema.Boolean),
});
export type CloudRepository = typeof CloudRepository.Type;

export function cloudRepositoryPath(repo: CloudRepository) {
  return repo.path ?? repo.url.slice(repo.url.lastIndexOf("/") + 1).replace(/\.git$/i, "");
}

const packages = (pattern: RegExp) =>
  Schema.Array(Schema.String.check(Schema.isMaxLength(160), Schema.isPattern(pattern))).check(
    Schema.isMaxLength(100),
  );
export const CloudPackages = Schema.Struct({
  aptPackages: packages(/^[a-z0-9][a-z0-9+.-]*(?:=[\w.+:~-]+)?$/),
  npmPackages: packages(/^(?:@[\w-]+\/)?[\w][\w.-]*(?:@[\w.~^+-]+)?$/),
  pythonPackages: packages(/^[\w][\w.-]*(?:(?:==|>=|~=|<=)[\w.+-]+)?$/),
});
export type CloudPackages = typeof CloudPackages.Type;

export const CloudProjectEnvSpec = Schema.Struct({
  projectSlug: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)),
  displayName: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  repositories: Schema.Array(CloudRepository).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  runtime: Schema.Struct({
    baseImage: Schema.String.check(
      Schema.isPattern(/^[a-z0-9][a-z0-9._/-]*(?::[\w.-]+)?(?:@sha256:[a-f0-9]{64})?$/),
      Schema.isMaxLength(255),
    ),
    ...CloudPackages.fields,
    nodeVersion: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^\d{1,3}(?:\.\d{1,3}){0,2}$/)),
    ),
    setupCommands: Schema.Array(
      TrimmedNonEmptyString.check(Schema.isMaxLength(2048), Schema.isPattern(/^[^\0]+$/)),
    ).check(Schema.isMaxLength(20)),
    envVarNames: packages(/^[A-Za-z_][A-Za-z0-9_]*$/),
  }),
  persistence: Schema.Union([
    Schema.Struct({
      workspace: Schema.Literal("named-volume"),
      volumeName: Schema.optionalKey(
        Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{1,99}$/)),
      ),
    }),
    Schema.Struct({ workspace: Schema.Literal("container") }),
  ]),
}).check(
  Schema.makeFilter(({ repositories }) => {
    const paths = repositories.map(cloudRepositoryPath);
    return (
      (paths.every(Schema.is(folder)) &&
        new Set(paths.map((p) => p.toLowerCase())).size === paths.length) ||
      "Each GitHub repository needs a unique workspace folder."
    );
  }),
);
export type CloudProjectEnvSpec = typeof CloudProjectEnvSpec.Type;
export function cloudWorkspaceVolume(spec: CloudProjectEnvSpec) {
  return spec.persistence.workspace === "named-volume"
    ? (spec.persistence.volumeName ?? `t3-cloud-${spec.projectSlug}-workspace`)
    : null;
}
export const decodeCloudEnv = Schema.decodeUnknownSync(CloudProjectEnvSpec, {
  onExcessProperty: "error",
});
export function serializeCloudEnv(spec: CloudProjectEnvSpec) {
  return JSON.stringify(decodeCloudEnv(spec), null, 2) + "\n";
}
export function parseCloudEnv(text: string) {
  return decodeCloudEnv(JSON.parse(text));
}
export function changeCloudEnv(
  current: CloudProjectEnvSpec,
  change: CloudRepository | CloudPackages,
) {
  if ("url" in change)
    return decodeCloudEnv({ ...current, repositories: [...current.repositories, change] });
  const runtime = { ...current.runtime };
  for (const key of ["aptPackages", "npmPackages", "pythonPackages"] as const) {
    runtime[key] = [...new Set([...runtime[key], ...change[key]])];
  }
  return decodeCloudEnv({ ...current, runtime });
}
export function cloudEnvDiff(before: CloudProjectEnvSpec | null, after: CloudProjectEnvSpec) {
  return (["projectSlug", "displayName", "repositories", "runtime", "persistence"] as const).filter(
    (key) => JSON.stringify(before?.[key]) !== JSON.stringify(after[key]),
  );
}

export const CloudEnvSnapshot = Schema.Struct({
  /** Observed power state, independent of whether the desired image or mount changed. */
  running: Schema.optionalKey(Schema.Boolean),
  spec: Schema.NullOr(CloudProjectEnvSpec),
  state: Schema.Literals([
    "unconfigured",
    "unavailable",
    "missing",
    "running",
    "stopped",
    "conflict",
    "rebuild-required",
  ]),
  repositories: Schema.Array(Schema.Struct({ path: Schema.String, status: Schema.String })),
});
export type CloudEnvSnapshot = typeof CloudEnvSnapshot.Type;
export const CloudEnvApply = Schema.Struct({
  projectId: ProjectId,
  expected: Schema.NullOr(CloudProjectEnvSpec),
  spec: CloudProjectEnvSpec,
  action: Schema.Literals(["save", "reconcile", "rebuild", "stop"]),
});
export type CloudEnvApply = typeof CloudEnvApply.Type;
export class CloudEnvError extends Schema.TaggedError<CloudEnvError>()("CloudEnvError", {
  stage: Schema.Literals([
    "project",
    "read",
    "invalid",
    "changed",
    "write",
    "docker",
    "conflict",
    "rebuild-required",
    "install",
    "sync",
    "setup",
    "exec",
  ]),
}) {
  override get message() {
    return `Cloud environment: ${this.stage}. Check cloud-env.json and Docker on the project host.`;
  }
}
