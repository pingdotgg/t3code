import { createFilesystemEnvironmentAtoms } from "@t3tools/client-runtime/state/filesystem";

import { connectionAtomRuntime } from "../connection/runtime.ts";

/** Folders on an environment's disk: a project's tracked folders and its workspace file's. */
export const filesystemEnvironment = createFilesystemEnvironmentAtoms(connectionAtomRuntime);
