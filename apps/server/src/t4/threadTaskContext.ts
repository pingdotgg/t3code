import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderAdapterRuntimePolicy,
  ProviderAdapterTaskContext,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

/**
 * Adds an attached codebase to a thread's folders, and tells the agent whether the thread is
 * company work, code, or both. A project that cannot be read leaves the thread as it was.
 */
export const resolveThreadTaskContext = Effect.fn("t4.resolveThreadTaskContext")(function* (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly cwd: string;
  readonly workspace: ProviderAdapterRuntimePolicy["workspace"];
  readonly projects: Pick<ProjectStore.ProjectStoreV2["Service"], "get">;
}) {
  const { thread, cwd, projects } = input;
  const read = (id: OrchestrationV2AppThread["projectId"] | null | undefined) =>
    id == null
      ? Effect.undefined
      : projects.get(id).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
  const attachedId = thread.attachedCodebaseProjectId ?? null;
  const [project, attached] = yield* Effect.all(
    [read(thread.projectId), read(attachedId === thread.projectId ? null : attachedId)],
    { concurrency: 2 },
  );

  const folders = [...(input.workspace?.folders ?? [])];
  const extraRoots = [...(input.workspace?.extraRoots ?? [])];
  if (attached !== undefined) {
    const root = attached.workspaceRoot;
    if (!folders.some((folder) => folder.path === root)) {
      folders.push({ name: attached.title, path: root, isGitRepository: true });
    }
    if (root !== cwd && !extraRoots.includes(root)) extraRoots.push(root);
  }
  const workspace = folders.length === 0 ? undefined : { folders, extraRoots };
  const withContext = (taskContext?: ProviderAdapterTaskContext) => ({ workspace, taskContext });

  if (attached !== undefined) {
    return withContext({ workKind: "hybrid", attachedCodebaseTitle: attached.title });
  }
  if (project === undefined || (project.isCompany !== true && project.companyProjectId == null)) {
    return withContext();
  }
  const company = project.isCompany === true ? project : yield* read(project.companyProjectId);
  const isCodeWorkspace =
    company?.codebaseProjectId === project.projectId ||
    thread.worktreePath !== null ||
    folders.some((folder) => folder.isGitRepository);
  if (isCodeWorkspace) {
    return withContext(project.isCompany === true ? { workKind: "hybrid" } : undefined);
  }
  const codebase = yield* read(company?.codebaseProjectId);
  return withContext({
    workKind: "general",
    ...(codebase === undefined ? {} : { availableCodebaseTitle: codebase.title }),
  });
});
