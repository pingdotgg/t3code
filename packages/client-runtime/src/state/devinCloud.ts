import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * Devin Cloud sessions: listing is a read, mutations are commands, and a
 * finished session stays a gated proposal until a person accepts it.
 */
export function createDevinCloudEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    listSessions: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:devin-cloud:list-sessions",
      tag: WS_METHODS.devinCloudListSessions,
      staleTimeMs: 15_000,
      idleTtlMs: 5 * 60_000,
    }),
    createSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:create-session",
      tag: WS_METHODS.devinCloudCreateSession,
    }),
    getSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:get-session",
      tag: WS_METHODS.devinCloudGetSession,
    }),
    sendMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:send-message",
      tag: WS_METHODS.devinCloudSendMessage,
    }),
    terminateSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:terminate-session",
      tag: WS_METHODS.devinCloudTerminateSession,
    }),
    gateProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:gate-proposal",
      tag: WS_METHODS.devinCloudGateProposal,
    }),
    acceptProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:accept-proposal",
      tag: WS_METHODS.devinCloudAcceptProposal,
    }),
    importWiki: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:import-wiki",
      tag: WS_METHODS.devinCloudImportWiki,
    }),
    wikiImportStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:devin-cloud:wiki-import-status",
      tag: WS_METHODS.devinCloudWikiImportStatus,
      staleTimeMs: 15_000,
      idleTtlMs: 5 * 60_000,
    }),
    checkWikiUpdate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:check-wiki-update",
      tag: WS_METHODS.devinCloudCheckWikiUpdate,
    }),
    sshTestHost: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:ssh-test-host",
      tag: WS_METHODS.devinCloudSshTestHost,
    }),
    sshStartSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:ssh-start-session",
      tag: WS_METHODS.devinCloudSshStartSession,
    }),
    sshGetSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:ssh-get-session",
      tag: WS_METHODS.devinCloudSshGetSession,
    }),
    sshTerminateSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:ssh-terminate-session",
      tag: WS_METHODS.devinCloudSshTerminateSession,
    }),
    sshGateProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:devin-cloud:ssh-gate-proposal",
      tag: WS_METHODS.devinCloudSshGateProposal,
    }),
  };
}
