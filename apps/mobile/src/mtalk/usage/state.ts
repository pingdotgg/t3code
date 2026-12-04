import { createUsageSourceAtoms } from "@t3tools/client-runtime/mtalk/usage/atoms";
import { connectionAtomRuntime } from "../../connection/runtime";
export const usageSourceAtoms = createUsageSourceAtoms(connectionAtomRuntime);
