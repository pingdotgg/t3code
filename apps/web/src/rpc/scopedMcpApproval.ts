import {
  callScopedMcpApproval,
  type ConnectMcpApprovalCall,
  type ScopedMcpApprovalHost,
} from "@t3tools/client-runtime/state/connectMcpApproval";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atomRegistry";

const callApproval = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:rpc:scoped-mcp-approval",
  execute: callScopedMcpApproval,
});

export function runScopedMcpApproval(host: ScopedMcpApprovalHost, call: ConnectMcpApprovalCall) {
  return runAtomCommand(appAtomRegistry, callApproval, { host, call }, { reportFailure: false });
}
