import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  TEAM_JOIN_PREVIEW_ROUTE,
  TEAM_JOIN_STATUS_ROUTE,
  TEAM_JOIN_SUBMIT_ROUTE,
  TeamJoinPublicPreview,
  TeamJoinStatusResult,
  TeamJoinSubmitResult,
  type TeamJoinRequestId,
} from "@t3tools/contracts/teamMesh";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const STALE_TIME_MS = 15_000;

export function createTeamMeshEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    joinLinks: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team:join-links",
      tag: WS_METHODS.teamJoinLinksList,
      staleTimeMs: STALE_TIME_MS,
    }),
    createJoinLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:join-links:create",
      tag: WS_METHODS.teamJoinLinksCreate,
    }),
    revokeJoinLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:join-links:revoke",
      tag: WS_METHODS.teamJoinLinksRevoke,
    }),
    joinRequests: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team:join-requests",
      tag: WS_METHODS.teamJoinRequestsList,
      staleTimeMs: STALE_TIME_MS,
    }),
    resolveJoinRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:join-requests:resolve",
      tag: WS_METHODS.teamJoinRequestsResolve,
    }),
    machineAccess: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team:machine-access",
      tag: WS_METHODS.teamMachineAccessList,
      staleTimeMs: STALE_TIME_MS,
    }),
    setMachineAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:machine-access:set",
      tag: WS_METHODS.teamMachineAccessSet,
    }),
    deleteMachineAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:machine-access:delete",
      tag: WS_METHODS.teamMachineAccessDelete,
    }),
    meshMachines: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team:mesh-machines",
      tag: WS_METHODS.teamMeshMachines,
      staleTimeMs: STALE_TIME_MS,
    }),
    brokerMachine: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:broker-machine",
      tag: WS_METHODS.teamMeshBrokerMachine,
    }),
    proxyTicket: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:proxy-ticket",
      tag: WS_METHODS.teamMeshProxyTicket,
    }),
    createOnboardToken: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:create-onboard-token",
      tag: WS_METHODS.teamMeshCreateOnboardToken,
    }),
    threadSharing: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team:thread-sharing",
      tag: WS_METHODS.teamThreadSharingGet,
      staleTimeMs: STALE_TIME_MS,
    }),
    setThreadSharing: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:thread-sharing:set",
      tag: WS_METHODS.teamThreadSharingSet,
    }),
    presence: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:team:presence",
      tag: WS_METHODS.teamPresenceSubscribe,
    }),
    updatePresence: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:presence:update",
      tag: WS_METHODS.teamPresenceUpdate,
    }),
    threadNotes: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team:thread-notes",
      tag: WS_METHODS.teamThreadNotesList,
      staleTimeMs: STALE_TIME_MS,
    }),
    addThreadNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:thread-notes:add",
      tag: WS_METHODS.teamThreadNotesAdd,
    }),
    sendThreadToTeammate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:thread-inbox:send",
      tag: WS_METHODS.teamThreadSendToTeammate,
    }),
    threadInbox: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team:thread-inbox",
      tag: WS_METHODS.teamThreadInboxList,
      staleTimeMs: STALE_TIME_MS,
    }),
    resolveThreadInbox: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:thread-inbox:resolve",
      tag: WS_METHODS.teamThreadInboxResolve,
    }),
    memberProviders: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team:member-providers",
      tag: WS_METHODS.teamMemberProvidersList,
      staleTimeMs: STALE_TIME_MS,
    }),
    saveMemberProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:member-providers:save",
      tag: WS_METHODS.teamMemberProvidersSave,
    }),
    removeMemberProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team:member-providers:remove",
      tag: WS_METHODS.teamMemberProvidersRemove,
    }),
  };
}

const decodePreview = Schema.decodeUnknownSync(TeamJoinPublicPreview);
const decodeSubmit = Schema.decodeUnknownSync(TeamJoinSubmitResult);
const decodeStatus = Schema.decodeUnknownSync(TeamJoinStatusResult);

async function postPublicJson<T>(
  origin: string,
  path: string,
  body: unknown,
  decode: (value: unknown) => T,
): Promise<T> {
  const url = `${origin.replace(/\/+$/u, "")}${path}`;
  // oxlint-disable-next-line effecttsgo/global-fetch -- Public join flow runs before an authenticated environment HttpClient exists.
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => null)) as { readonly message?: string } | null;
  if (!response.ok) {
    throw new Error(payload?.message ?? `Request failed (${response.status})`);
  }
  return decode(payload);
}

/** Fetches safe metadata for a public team join link (`https://<hub>/join#<token>`). */
export const previewTeamJoinLink = (origin: string, token: string) =>
  postPublicJson(origin, TEAM_JOIN_PREVIEW_ROUTE, { token }, decodePreview);

/** Joins the team via a public link (returns instant pairing credential or pending approval claim). */
export const submitTeamJoin = (
  origin: string,
  input: { readonly token: string; readonly name: string; readonly email?: string },
) => postPublicJson(origin, TEAM_JOIN_SUBMIT_ROUTE, input, decodeSubmit);

/** Polls an approval-gated join request until an admin approves or declines it. */
export const pollTeamJoinStatus = (
  origin: string,
  requestId: TeamJoinRequestId,
  claimSecret: string,
) => postPublicJson(origin, TEAM_JOIN_STATUS_ROUTE, { requestId, claimSecret }, decodeStatus);
