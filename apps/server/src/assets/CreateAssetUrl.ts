import type { AssetCreateUrlInput } from "@t3tools/contracts";
import {
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  SOURCE_CONTROL_MEDIA_ASSET,
} from "@t3tools/contracts";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { issueAssetUrl } from "./AssetAccess.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

export const issueAssetCreateUrl = Effect.fn("ws.assetsCreateUrl")(function* (
  input: AssetCreateUrlInput,
) {
  const path = yield* Path.Path;
  const isLocalMediaFile =
    input.resource._tag === "media-file" &&
    path.isAbsolute(input.resource.path) &&
    !isNetworkPath(input.resource.path);
  // Only a page loads sibling files; other media keep their file-identity grant.
  const isLocalInlinePage =
    isLocalMediaFile &&
    input.resource.disposition !== "attachment" &&
    /\.html?$/i.test(input.resource.path);
  if (
    input.resource._tag === "attachment" ||
    input.resource._tag === "native-app-icon" ||
    input.resource._tag === "environment-theme-background" ||
    input.resource._tag === "tool-output-image" ||
    input.resource._tag === SOURCE_CONTROL_MEDIA_ASSET ||
    // A network path is served only from the thread's project, looked up below.
    (isLocalMediaFile && !isLocalInlinePage)
  ) {
    return yield* issueAssetUrl({ resource: input.resource });
  }
  if (input.resource._tag === "draft-workspace-file") {
    return yield* issueAssetUrl({
      resource: input.resource,
      workspaceRoot: input.resource.cwd,
    });
  }
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projectService = yield* ProjectService.ProjectService;
  if (input.resource._tag === "project-favicon") {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const projectCloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
    const project = yield* projectStore.findActiveByWorkspaceRoot(input.resource.cwd).pipe(
      Effect.mapError(
        (cause) =>
          new AssetWorkspaceContextResolutionError({
            resource: input.resource,
            cause,
          }),
      ),
    );
    if (Option.isNone(project)) {
      return yield* new AssetWorkspaceContextNotFoundError({
        resource: input.resource,
      });
    }
    // Clone projects precede their files; clients retry asset URLs after clone completion.
    const clone = yield* projectCloneTracker.get(project.value.projectId);
    return yield* issueAssetUrl({
      resource: input.resource,
      ...(project.value.faviconPath ? { projectFaviconPath: project.value.faviconPath } : {}),
      ...(clone !== null && clone.destinationPath === project.value.workspaceRoot
        ? { projectCheckout: clone.phase === "done" ? "cloned" : "pending" }
        : {}),
    });
  }
  const resource = input.resource;
  const threadWorkspaceRoot = Effect.gen(function* () {
    const thread = yield* threadManagement
      .getThreadRecords(resource.threadId, [])
      .pipe(
        Effect.mapError((cause) => new AssetWorkspaceContextResolutionError({ resource, cause })),
      );
    const project = yield* projectService
      .getById(thread.thread.projectId)
      .pipe(
        Effect.mapError((cause) => new AssetWorkspaceContextResolutionError({ resource, cause })),
      );
    if (Option.isNone(project)) {
      return yield* new AssetWorkspaceContextNotFoundError({ resource });
    }
    return thread.thread.worktreePath ?? project.value.workspaceRoot;
  });
  if (isLocalInlinePage) {
    // A page whose thread has no project left is still served alone.
    const workspaceRoot = yield* Effect.option(threadWorkspaceRoot);
    return yield* issueAssetUrl({
      resource,
      ...(Option.isSome(workspaceRoot) ? { workspaceRoot: workspaceRoot.value } : {}),
    });
  }
  return yield* issueAssetUrl({ resource, workspaceRoot: yield* threadWorkspaceRoot });
});
