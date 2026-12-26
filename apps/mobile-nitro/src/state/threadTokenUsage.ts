import { createThreadTokenUsageAtom } from "@t3tools/client-runtime/state/thread-token-usage";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentThreadShells } from "./threads.ts";

export const threadTokenUsageAtom = createThreadTokenUsageAtom(
  connectionAtomRuntime,
  environmentThreadShells.threadShellAtom,
);
