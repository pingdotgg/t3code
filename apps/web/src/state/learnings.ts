import { createLearningEnvironmentAtoms } from "@t3tools/client-runtime/state/learnings";

import { connectionAtomRuntime } from "../connection/runtime";

export const learningEnvironment = createLearningEnvironmentAtoms(connectionAtomRuntime);
