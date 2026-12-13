import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../../../connection/runtime";

// Agents write these folders too, so reads go stale fast and reopening a page reads again.
export const driveSummary = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:drive:summary",
  tag: WS_METHODS.driveSummary,
  staleTimeMs: 5_000,
  idleTtlMs: 60_000,
});

export const driveListFiles = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:drive:list-files",
  tag: WS_METHODS.driveListFiles,
  staleTimeMs: 5_000,
  idleTtlMs: 60_000,
});

export const driveReadFile = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:drive:read-file",
  tag: WS_METHODS.driveReadFile,
  staleTimeMs: 0,
  idleTtlMs: 60_000,
});

export const driveWriteFile = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:drive:write-file",
  tag: WS_METHODS.driveWriteFile,
});

export const driveDeleteFile = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:drive:delete-file",
  tag: WS_METHODS.driveDeleteFile,
});
