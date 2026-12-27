import { createPipelineKnowledgeClient } from "@t3tools/client-runtime/state/pipelineKnowledge";

import { connectionAtomRuntime } from "../connection/runtime";

export const pipelineKnowledge = createPipelineKnowledgeClient(connectionAtomRuntime);
