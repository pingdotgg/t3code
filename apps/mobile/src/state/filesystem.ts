import { createProjectDiskAtoms } from "@t3tools/client-runtime/project-folders";
import { createFilesystemEnvironmentAtoms } from "@t3tools/client-runtime/state/filesystem";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession, sessionHasScope } from "./session";

export const filesystemEnvironment = createFilesystemEnvironmentAtoms(connectionAtomRuntime);

/** The folders and worktree commands of a project's checkouts, as they are on disk now. */
export const projectDisk = createProjectDiskAtoms(filesystemEnvironment, (get, environmentId) =>
  sessionHasScope(get(environmentSession.sessionStateAtom(environmentId)), AuthFilesystemReadScope),
);
