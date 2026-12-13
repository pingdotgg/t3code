import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };

type PeerFailure = Pick<OrchestratorMcpFailure, "code" | "executed">;

interface PeerFailurePolicy {
  readonly postDispatchOutcomeUnknown: boolean;
  readonly preserveLastCapacityObservation: boolean;
  readonly impliesProtocolSkew: boolean;
  readonly retryableInWorkflow: boolean;
  readonly delegatedRelaunch: "never" | "transient";
  readonly linkHealthClass: "refused" | "unavailable" | "unreadable" | "version_skew";
}

const refused = {
  postDispatchOutcomeUnknown: false,
  preserveLastCapacityObservation: true,
  impliesProtocolSkew: false,
  retryableInWorkflow: false,
  delegatedRelaunch: "never",
  linkHealthClass: "refused",
} as const;

const retryableRefusal = { ...refused, retryableInWorkflow: true } as const;

const unavailable = {
  ...retryableRefusal,
  delegatedRelaunch: "transient",
  linkHealthClass: "unavailable",
} as const;

const unreadable = {
  ...unavailable,
  postDispatchOutcomeUnknown: true,
  delegatedRelaunch: "never",
  linkHealthClass: "unreadable",
} as const;

const peerFailurePolicies = {
  capability_denied: { ...refused, preserveLastCapacityObservation: false },
  parent_not_active: retryableRefusal,
  provider_unavailable: retryableRefusal,
  restricted_review_unsupported: retryableRefusal,
  model_unavailable: retryableRefusal,
  runtime_mode_escalation_denied: retryableRefusal,
  interaction_mode_escalation_denied: retryableRefusal,
  task_not_found: retryableRefusal,
  task_not_cancellable: retryableRefusal,
  thread_not_found: refused,
  run_not_found: refused,
  thread_not_sendable: retryableRefusal,
  thread_not_interruptible: retryableRefusal,
  invalid_request: refused,
  worktree_commit_unavailable: retryableRefusal,
  orchestration_error: retryableRefusal,
  thread_credential_required: retryableRefusal,
  target_required: retryableRefusal,
  memory_short: retryableRefusal,
  repo_capacity_full: retryableRefusal,
  passive_intent_cannot_land: retryableRefusal,
  landing_not_allowed: retryableRefusal,
  review_round_limit: retryableRefusal,
  review_unchanged: retryableRefusal,
  auto_mode_unavailable: retryableRefusal,
  no_answer: { ...unavailable, postDispatchOutcomeUnknown: true },
  unreachable: unavailable,
  peer_offline: unavailable,
  peer_framing_error: unreadable,
  peer_envelope_error: unreadable,
  peer_schema_error: { ...unreadable, retryableInWorkflow: false },
  version_mismatch: {
    ...unreadable,
    impliesProtocolSkew: true,
    linkHealthClass: "version_skew",
    retryableInWorkflow: false,
  },
  option_unsupported: retryableRefusal,
} satisfies Record<OrchestratorMcpFailure["code"], PeerFailurePolicy>;

export const classifyPeerFailure = (failure: PeerFailure): PeerFailurePolicy => {
  const policy = peerFailurePolicies[failure.code];
  return failure.executed === undefined
    ? policy
    : { ...policy, postDispatchOutcomeUnknown: failure.executed === "unknown" };
};

/** An earlier attempt with the same request ID may have reached a peer now unavailable. */
export const mayHaveStartedPeerLaunch = (failure: PeerFailure): boolean => {
  const policy = classifyPeerFailure(failure);
  return policy.postDispatchOutcomeUnknown || policy.linkHealthClass === "unavailable";
};

export const peerFailureLogContext = (failure: PeerFailure) => ({
  code: failure.code,
  linkHealthClass: classifyPeerFailure(failure).linkHealthClass,
});

export const peerVersionOrder = (version: string): number | undefined =>
  /^[0-9A-Za-z.+-]{1,80}$/.test(version) &&
  parseSemver(version) !== null &&
  parseSemver(packageJson.version) !== null
    ? compareSemverVersions(version, packageJson.version)
    : undefined;

export const peerVersionSkewMessage = (peer: {
  readonly label: string;
  readonly serverVersion: string;
}) => {
  const here = packageJson.version;
  const order = peerVersionOrder(peer.serverVersion);
  if (order === undefined || order === 0) return undefined;
  return order < 0
    ? `${peer.label} runs T3.CodeShip ${peer.serverVersion}, older than ${here} here, so this version cannot read its answer. Update T3.CodeShip on ${peer.label}.`
    : `${peer.label} runs T3.CodeShip ${peer.serverVersion}, newer than ${here} here, so this version cannot read its answer. Update T3.CodeShip here.`;
};

export const PEER_OFFLINE_MESSAGE =
  "The peer is offline: the relay has no connected origin. Bring the machine or its T3.CodeShip app back online.";

export const isPeerOfflineLinkError = (error: Pick<PeerLinkError, "reason" | "message">) =>
  error.reason === "unreachable" && error.message === PEER_OFFLINE_MESSAGE;

const EDGE_BODY_PREFIX_BYTES = 1024;

const decodeCodeShipErrorFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ jsonrpc: Schema.Literal("2.0") }),
      Schema.Struct({
        _tag: Schema.Literals([
          "EnvironmentInternalError",
          "EnvironmentHttpInternalServerError",
          "OrchestratorMcpFailure",
        ]),
      }),
    ]),
  ),
);

export const isPeerRelayFailure = (
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<boolean> => {
  if (response.status < 500) return Effect.succeed(false);
  if (response.status === 530) return Effect.succeed(true);
  // Inspect a bounded prefix even if the gateway splits it across chunks. Echo none of it.
  return response.stream.pipe(
    Stream.scan(
      () => Buffer.alloc(0),
      (prefix, chunk) =>
        Buffer.concat([prefix, chunk.subarray(0, EDGE_BODY_PREFIX_BYTES - prefix.length)]),
    ),
    Stream.takeUntil((prefix) => prefix.length === EDGE_BODY_PREFIX_BYTES),
    Stream.runLast,
    Effect.map(
      Option.exists((prefix) => {
        const text = prefix.toString("utf8").trim();
        if (text.length === 0) return false;
        const frames = text.startsWith("{")
          ? [text]
          : text
              .split(/\r\n|\r|\n/u)
              .flatMap((line) =>
                line.startsWith("data:") ? [line.slice("data:".length).trim()] : [],
              );
        return !frames.some(
          (frame) =>
            Option.isSome(decodeCodeShipErrorFrame(frame)) ||
            (prefix.length === EDGE_BODY_PREFIX_BYTES &&
              /^\s*\{\s*"(?:jsonrpc|_tag)"\s*:/.test(frame)),
        );
      }),
    ),
    Effect.orElseSucceed(() => false),
  );
};
