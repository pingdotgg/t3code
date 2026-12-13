import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyPeerFailure,
  mayHaveStartedPeerLaunch,
  peerFailureLogContext,
} from "./PeerFailure.ts";

type Code = OrchestratorMcpFailure["code"];

const cases = {
  capability_denied: [false, false, false, false, "refused"],
  parent_not_active: [false, false, false, true, "refused"],
  provider_unavailable: [false, false, false, true, "refused"],
  restricted_review_unsupported: [false, false, false, true, "refused"],
  model_unavailable: [false, false, false, true, "refused"],
  runtime_mode_escalation_denied: [false, false, false, true, "refused"],
  interaction_mode_escalation_denied: [false, false, false, true, "refused"],
  task_not_found: [false, false, false, true, "refused"],
  task_not_cancellable: [false, false, false, true, "refused"],
  thread_not_found: [false, false, false, false, "refused"],
  run_not_found: [false, false, false, false, "refused"],
  thread_not_sendable: [false, false, false, true, "refused"],
  thread_not_interruptible: [false, false, false, true, "refused"],
  invalid_request: [false, false, false, false, "refused"],
  worktree_commit_unavailable: [false, false, false, true, "refused"],
  orchestration_error: [false, false, false, true, "refused"],
  thread_credential_required: [false, false, false, true, "refused"],
  target_required: [false, false, false, true, "refused"],
  memory_short: [false, false, false, true, "refused"],
  repo_capacity_full: [false, false, false, true, "refused"],
  passive_intent_cannot_land: [false, false, false, true, "refused"],
  landing_not_allowed: [false, false, false, true, "refused"],
  review_round_limit: [false, false, false, true, "refused"],
  review_unchanged: [false, false, false, true, "refused"],
  auto_mode_unavailable: [false, false, false, true, "refused"],
  no_answer: [true, true, false, true, "unavailable"],
  unreachable: [false, true, false, true, "unavailable"],
  peer_offline: [false, true, false, true, "unavailable"],
  peer_framing_error: [true, true, false, true, "unreadable"],
  peer_envelope_error: [true, true, false, true, "unreadable"],
  peer_schema_error: [true, true, false, false, "unreadable"],
  version_mismatch: [true, true, true, false, "version_skew"],
  option_unsupported: [false, false, false, true, "refused"],
} satisfies Record<
  Code,
  readonly [
    boolean,
    boolean,
    boolean,
    boolean,
    ReturnType<typeof classifyPeerFailure>["linkHealthClass"],
  ]
>;

describe.each(OrchestratorMcpFailure.fields.code.literals)("peer failure policy for %s", (code) => {
  const [unknown, capacity, skew, workflowRetry, health] = cases[code];
  const failure = new OrchestratorMcpFailure({ code, message: "unsanitized peer message" });
  const policy = classifyPeerFailure(failure);

  it("allows delegated relaunches only for transient failures", () => {
    expect(policy.postDispatchOutcomeUnknown).toBe(unknown);
    expect(policy.delegatedRelaunch).toBe(health === "unavailable" ? "transient" : "never");
  });

  it("keeps a project launch on the same machine when an earlier attempt may have run", () => {
    expect(mayHaveStartedPeerLaunch(failure)).toBe(unknown || health === "unavailable");
  });

  it("tells concurrency admission whether to preserve the last capacity observation", () => {
    expect(policy.preserveLastCapacityObservation).toBe(capacity);
  });

  it("tells shared task checks whether the peer failure implies protocol skew", () => {
    expect(policy.impliesProtocolSkew).toBe(skew);
  });

  it("tells workflows whether to retry", () => {
    expect(policy.retryableInWorkflow).toBe(workflowRetry);
  });

  it.each(["FleetPause", "SharedTaskPull", "LinkedScheduledTasks", "SharedSettingsPull"])(
    "provides safe diagnostics to %s",
    () => {
      expect(peerFailureLogContext(failure)).toEqual({ code, linkHealthClass: health });
    },
  );
});

it("distinguishes a handshake failure from a lost reply using explicit execution evidence", () => {
  expect(
    classifyPeerFailure({ code: "no_answer", executed: "no" }).postDispatchOutcomeUnknown,
  ).toBe(false);
  expect(
    classifyPeerFailure({ code: "peer_offline", executed: "unknown" }).postDispatchOutcomeUnknown,
  ).toBe(true);
});
