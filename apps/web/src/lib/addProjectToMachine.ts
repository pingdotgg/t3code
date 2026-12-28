import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  getAddProjectInitialQuery,
  getCloneDestinationPath,
  getCloneDirectoryPath,
  projectSubdirectory,
} from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { cloneUrlForProtocol, withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { type M, getMessages, msg, plural, part, type Msg } from "gt-react";
import { create } from "zustand";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { suggestAppAccessForRemote } from "../components/sourceControlAppAccessToast";
import { readEnvironment } from "../state/environments";
import { environmentProjectClonesAtom, holdProjectCloneToasts } from "../state/projectClones";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";
import { newProjectId } from "./utils";

/** Matches the server's read cap: a larger file would arrive truncated. */
const COPYABLE_FILE_MAX_BYTES = 1024 * 1024;

const DEFAULT_COPIED_FILE_NAME = /^(?:\.env(?:\..+)?|\.envrc|\.dev\.vars)$/;

/** Env files are the ignored files people almost always want on a new machine. */
function isDefaultCopiedFile(path: string): boolean {
  const name = path.split("/").at(-1) ?? path;
  return DEFAULT_COPIED_FILE_NAME.test(name);
}

/**
 * A complete read decodes a leading UTF-8 BOM away; it is the only way the text can come out
 * exactly 3 bytes shorter than the bytes read, since decoding is strict.
 */
export function withDecodedBom(read: {
  readonly contents: string;
  readonly byteLength: number;
}): string {
  const missingBytes = read.byteLength - new TextEncoder().encode(read.contents).length;
  return missingBytes === 3 ? `\uFEFF${read.contents}` : read.contents;
}

interface AddProjectToMachineInput {
  readonly source: { readonly environmentId: EnvironmentId; readonly cwd: string };
  /** Where the source project sits below its repository root, or "". */
  readonly subdirectory: string;
  readonly target: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly projectId: ProjectId;
  readonly title: string;
  readonly remoteUrl: string;
  /** Pins the clone to SSH: no fallback to HTTPS when SSH is refused. */
  readonly ssh: boolean;
  readonly destinationPath: string;
  readonly files: ReadonlyArray<string>;
  /** Both servers carry exact bytes. Otherwise only text files copy. */
  readonly base64: boolean;
}

function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0], m: M): string {
  const error = squashAtomCommandFailure(result);
  return thrownErrorMessage(error, m) ?? m(msg("An error occurred."));
}

/**
 * Resolves when the clone finishes, or null once it is removed. A failed or
 * cancelled clone keeps waiting, since the composer offers a retry.
 */
function waitForClone(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  stopOnFailure: boolean,
  earlierStart: string | undefined,
) {
  return new Promise<ProjectCloneSnapshot | null>((resolve) => {
    const atom = environmentProjectClonesAtom(environmentId);
    let seen = false;
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const check = (clones: ReadonlyArray<ProjectCloneSnapshot>) => {
      if (settled) return;
      const clone = clones.find(
        (candidate) => candidate.projectId === projectId && candidate.startedAt !== earlierStart,
      );
      if (clone) seen = true;
      const result =
        clone?.phase === "done" || (stopOnFailure && clone && clone.phase !== "running")
          ? clone
          : !clone && seen
            ? null
            : undefined;
      if (result === undefined) return;
      settled = true;
      unsubscribe?.();
      resolve(result);
    };
    unsubscribe = appAtomRegistry.subscribe(atom, check);
    if (settled) unsubscribe();
    else check(appAtomRegistry.get(atom));
  });
}

export type ProjectFileCopy =
  | { readonly phase: "copying" }
  | {
      readonly phase: "failed";
      /** A `msg()`, resolved where it is shown so it follows the UI language. */
      readonly title: string | Msg;
      readonly failures: ReadonlyArray<string>;
    };

/** Ignored-file copies still owed to a cloned project, keyed by its scoped project key. */
const useFileCopies = create<{ copies: Readonly<Record<string, ProjectFileCopy>> }>(() => ({
  copies: {},
}));

function setFileCopy(key: string, copy: ProjectFileCopy | null) {
  useFileCopies.setState(({ copies }) => {
    const { [key]: _previous, ...rest } = copies;
    return { copies: copy === null ? rest : { ...rest, [key]: copy } };
  });
}

/** The composer holds sends until the copy lands, and shows a failed copy until dismissed. */
export function useProjectFileCopy(ref: ScopedProjectRef | null): ProjectFileCopy | null {
  return useFileCopies((state) => (ref ? (state.copies[scopedProjectKey(ref)] ?? null) : null));
}

export function dismissProjectFileCopy(ref: ScopedProjectRef) {
  setFileCopy(scopedProjectKey(ref), null);
}

/**
 * Clones onto another machine and relays ignored files through this client.
 * A handoff waits for setup to finish before it uses the project.
 */
export async function addProjectToMachine(
  input: AddProjectToMachineInput,
  options?: { readonly waitUntilReady: true },
): Promise<ProjectId> {
  const encoding = input.base64 ? ({ encoding: "base64" } as const) : {};
  // Read first, so the copy reflects the files as they were when the user asked.
  const reads = await Promise.all(
    input.files.map(async (relativePath) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.readFile({
          environmentId: input.source.environmentId,
          input: { cwd: input.source.cwd, relativePath, ...encoding },
        }),
        { label: "Read file to copy", reportFailure: false, refresh: true },
      );
      if (result._tag === "Failure")
        return { relativePath, error: failureMessage(result, await getMessages()) };
      if (result.value.truncated)
        return { relativePath, error: (await getMessages())(msg("Too large to copy.")) };
      return {
        relativePath,
        contents: input.base64 ? result.value.contents : withDecodedBom(result.value),
      };
    }),
  );

  const requestedRef = { environmentId: input.target.environmentId, projectId: input.projectId };
  const requestedKey = scopedProjectKey(requestedRef);
  if (reads.length > 0) setFileCopy(requestedKey, { phase: "copying" });
  // A reused project's earlier clone can still be listed when the start reply arrives.
  const earlierClones = appAtomRegistry.get(
    environmentProjectClonesAtom(input.target.environmentId),
  );
  const started = await runAtomCommand(
    appAtomRegistry,
    sourceControlEnvironment.startProjectClone,
    {
      environmentId: input.target.environmentId,
      input: {
        projectId: input.projectId,
        title: input.title,
        createdAt: new Date().toISOString(),
        remoteUrl: input.remoteUrl,
        destinationPath: input.destinationPath,
        ...(input.ssh ? { protocol: "ssh" as const } : {}),
        ...(input.subdirectory ? { subdirectory: input.subdirectory } : {}),
      },
    },
    { label: "Add project to machine", reportFailure: false },
  );
  if (started._tag === "Failure") {
    setFileCopy(requestedKey, null);
    throw new Error(failureMessage(started, await getMessages()));
  }
  // The server clones for the existing project when one already owns the empty destination.
  const { projectId } = started.value;
  const earlierStart = earlierClones.find((clone) => clone.projectId === projectId)?.startedAt;
  const targetRef = { environmentId: input.target.environmentId, projectId };
  const copyKey = scopedProjectKey(targetRef);
  if (projectId !== input.projectId) {
    if (reads.length > 0) {
      setFileCopy(copyKey, { phase: "copying" });
      setFileCopy(requestedKey, null);
    }
  }
  void suggestAppAccessForRemote(input.target.environmentId, input.remoteUrl);
  if (reads.length === 0 && !options) return projectId;

  const finish = async () => {
    const clone = await waitForClone(
      input.target.environmentId,
      projectId,
      options !== undefined,
      earlierStart,
    );
    if (clone?.phase !== "done") {
      setFileCopy(copyKey, null);
      if (options)
        throw new Error(clone?.error ?? (await getMessages())(msg("Could not start the clone.")));
      return;
    }
    const failed: Array<string> = [];
    for (const read of reads) {
      if (!("contents" in read)) {
        failed.push(`${read.relativePath}: ${read.error}`);
        continue;
      }
      const { contents } = read;
      const write = (cwd: string, relativePath: string) =>
        runAtomCommand(
          appAtomRegistry,
          projectEnvironment.writeFile,
          {
            environmentId: input.target.environmentId,
            input: { cwd, relativePath, contents, ...encoding },
          },
          { label: "Copy file to machine", reportFailure: false },
        );
      const { cwd } = started.value;
      let written = await write(
        input.subdirectory ? `${cwd}/${input.subdirectory}` : cwd,
        read.relativePath,
      );
      // The project stays at the repository root when the clone lacks the subdirectory.
      if (written._tag === "Failure" && input.subdirectory) {
        const atRoot = await write(cwd, `${input.subdirectory}/${read.relativePath}`);
        if (atRoot._tag === "Success") written = atRoot;
      }
      if (written._tag === "Failure")
        failed.push(`${read.relativePath}: ${failureMessage(written, await getMessages())}`);
    }
    setFileCopy(
      copyKey,
      failed.length === 0
        ? null
        : {
            phase: "failed",
            title: msg`Could not copy ${plural(
              { count: failed.length },
              {
                one: part`${{ count: failed.length }} file`,
                other: part`${{ count: failed.length }} files`,
              },
            )} to ${{ target: input.target.label }}`,
            failures: failed,
          },
    );
    if (options && failed.length > 0) throw new Error(failed.join("\n"));
  };
  if (options) await finish();
  else void finish();
  return projectId;
}

/** The env files git ignores in `project`, which a clone elsewhere brings along. */
async function defaultCopiedFiles(project: EnvironmentProject): Promise<ReadonlyArray<string>> {
  const source = readEnvironment(project.environmentId);
  if (source?.serverConfig?.environment.capabilities.ignoredFileListing !== true) return [];
  const listed = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.listIgnoredFiles({
      environmentId: project.environmentId,
      input: { cwd: project.workspaceRoot },
    }),
    { label: "List files to copy", reportFailure: false },
  );
  if (listed._tag === "Failure") return [];
  return listed.value.files
    .filter((file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES && isDefaultCopiedFile(file.path))
    .map((file) => file.path);
}

/**
 * Clones `project` onto `target` over SSH, into the folder that machine adds projects to, and
 * brings its ignored env files. Resolves with the project there once the clone starts, or with
 * `waitUntilReady` once it finished. `onStarted` runs before the clone's toasts may show.
 */
export async function cloneProjectOverSsh(
  project: EnvironmentProject,
  target: { readonly environmentId: EnvironmentId; readonly label: string },
  options: {
    readonly waitUntilReady?: boolean;
    readonly onStarted?: (projectId: ProjectId) => void;
  } = {},
): Promise<ProjectId> {
  // An environment on an older version reports the remote URL as configured, login included.
  const sourceUrl = withoutRemoteUrlCredentials(
    project.repositoryIdentity?.origin?.remoteUrl ??
      project.repositoryIdentity?.locator.remoteUrl ??
      "",
  );
  const sshUrl = cloneUrlForProtocol(sourceUrl, "ssh");
  const settings = readEnvironment(target.environmentId)?.serverConfig?.settings;
  const requestedId = newProjectId();
  // The clone list can arrive before the start reply.
  const releaseToastHold = holdProjectCloneToasts(
    scopeProjectRef(target.environmentId, requestedId),
  );
  try {
    const projectId = await addProjectToMachine(
      {
        source: { environmentId: project.environmentId, cwd: project.workspaceRoot },
        subdirectory: projectSubdirectory(
          project.repositoryIdentity?.rootPath,
          project.workspaceRoot,
        ),
        target,
        projectId: requestedId,
        title: project.title,
        remoteUrl: sshUrl ?? sourceUrl,
        ssh: sshUrl !== null,
        destinationPath: getCloneDestinationPath(
          getAddProjectInitialQuery(settings?.addProjectBaseDirectory),
          getCloneDirectoryPath(sourceUrl, settings?.ghqCloneLayout === true),
        ),
        files: await defaultCopiedFiles(project),
        base64: [project.environmentId, target.environmentId].every(
          (id) =>
            readEnvironment(id)?.serverConfig?.environment.capabilities.base64FileTransfer === true,
        ),
      },
      options.waitUntilReady ? { waitUntilReady: true } : undefined,
    );
    options.onStarted?.(projectId);
    return projectId;
  } finally {
    releaseToastHold();
  }
}
