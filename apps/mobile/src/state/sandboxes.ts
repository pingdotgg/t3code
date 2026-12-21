import { createSandboxEnvironmentAtoms } from "@t3tools/client-runtime/state/sandboxes";
import { connectionAtomRuntime } from "../connection/runtime";

export const sandboxEnvironment = createSandboxEnvironmentAtoms(connectionAtomRuntime);
