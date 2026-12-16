import { DEFAULT_SERVER_SETTINGS, type ProjectId } from "@t3tools/contracts";
import { resolvePrTracking } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ServerSettings from "../serverSettings.ts";

export const resolveInboxSettings = Effect.fn("PullRequestWatch.resolveInboxSettings")(function* (
  projectId: ProjectId,
  repository: string,
  baseBranch: string,
) {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(
    Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
  );
  if (!baseBranch || baseBranch.length > 255 || baseBranch.includes("\0")) {
    return resolvePrTracking(settings, projectId, null, repository);
  }
  const projects = yield* ProjectService.ProjectService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const vcs = yield* VcsProcess.VcsProcess;
  const project = yield* projects
    .getShell(projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(project)) return resolvePrTracking(settings, projectId, null, repository);
  const roots = [
    project.value.workspaceRoot,
    ...(project.value.trackedFolders ?? []).map((folder) => folder.path),
  ];
  for (const root of roots) {
    const identity = yield* identities.resolve(root).pipe(Effect.orElseSucceed(() => null));
    if (identity?.canonicalKey.toLowerCase() !== repository) continue;
    const remote = identity.locator.remoteName;
    if (!remote || remote.includes("\0")) continue;
    const ref = `refs/remotes/${remote}/${baseBranch}`;
    const valid = yield* vcs
      .run({
        operation: "resolveInboxSettings.checkRef",
        command: "git",
        cwd: root,
        args: ["check-ref-format", ref],
        allowNonZeroExit: true,
        timeoutMs: 5000,
      })
      .pipe(Effect.option);
    if (Option.isNone(valid) || valid.value.exitCode !== 0) continue;
    const result = yield* vcs
      .run({
        operation: "resolveInboxSettings.readBase",
        command: "git",
        cwd: root,
        args: ["show", "--end-of-options", `${ref}:t3.json`],
        allowNonZeroExit: true,
        timeoutMs: 5000,
        maxOutputBytes: 256_000,
      })
      .pipe(Effect.option);
    if (
      Option.isNone(result) ||
      result.value.exitCode !== 0 ||
      result.value.stdoutTruncated ||
      result.value.stdoutInvalidUtf8
    )
      continue;
    return resolvePrTracking(
      settings,
      projectId,
      parseT3ProjectFile(result.value.stdout),
      repository,
    );
  }
  return resolvePrTracking(settings, projectId, null, repository);
});
