import { createThreadTokenUsageAtom } from "@t3tools/client-runtime/state/thread-token-usage";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentThreadShells } from "./threads";

export const threadTokenUsageAtom = createThreadTokenUsageAtom(
  connectionAtomRuntime,
  environmentThreadShells.threadShellAtom,
);
