import {
  changedPathsFromDiff,
  findClearTextSecret,
  preflight,
  preflightDiff,
  type PreflightResult,
} from "@t3tools/srp-engine/engine";
import * as Schema from "effect/Schema";

import type { DevinCloudPullRequest } from "./DevinCloudService.ts";

/**
 * SRP gate for Devin Cloud results (unofficial fork addition; SRP by
 * Marcus Frossard Teixeira). A finished session is a proposal: engine
 * preflight on its diff/paths, clear-text secrets block, and acceptance
 * still needs explicit human approval. Nothing here merges or writes.
 */

/** What the gate judges; cloud and SSH sessions both reduce to this. */
export interface DevinCloudProposalSession {
  readonly sessionId: string;
  readonly pullRequests: ReadonlyArray<DevinCloudPullRequest>;
  readonly structuredOutput?: unknown;
}

export interface DevinCloudProposalInput {
  readonly repositoryRoot: string;
  readonly session: DevinCloudProposalSession;
  /** Unified diff of the session's change, when the caller fetched it. */
  readonly diff?: string | undefined;
  /** Changed paths, when there is no diff (e.g. from structured output). */
  readonly changedPaths?: ReadonlyArray<string> | undefined;
}

export interface DevinCloudGateVerdict {
  readonly decision: "blocked" | "awaiting-human-approval";
  readonly sessionId: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly preflight: PreflightResult | undefined;
  readonly pullRequestUrls: ReadonlyArray<string>;
  /** Why it blocked, or what approval would accept. Evidence, not a claim. */
  readonly reasons: ReadonlyArray<string>;
}

export class DevinCloudProposalNotApprovedError extends Schema.TaggedError<DevinCloudProposalNotApprovedError>()(
  "DevinCloudProposalNotApprovedError",
  { sessionId: Schema.String },
) {
  override get message(): string {
    return "Accepting a Devin Cloud proposal requires explicit human approval; nothing was accepted.";
  }
}

export class DevinCloudProposalBlockedError extends Schema.TaggedError<DevinCloudProposalBlockedError>()(
  "DevinCloudProposalBlockedError",
  { sessionId: Schema.String, reasons: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The SRP gate blocked this Devin Cloud proposal: ${this.reasons.join("; ")}`;
  }
}

const structuredChangedPaths = (session: DevinCloudProposalSession): ReadonlyArray<string> => {
  const output = session.structuredOutput;
  if (typeof output !== "object" || output === null) return [];
  const paths = (output as Record<string, unknown>)["changed_paths"];
  return Array.isArray(paths)
    ? paths.filter((path): path is string => typeof path === "string")
    : [];
};

/**
 * Judge a cloud result. Without a diff or changed paths there is no
 * evidence to preflight: a pull-request link alone is a claim: so
 * the verdict blocks until the caller fetches the diff (the remaining
 * UI/source-control wiring) or the session reports changed paths.
 */
export const gateDevinCloudProposal = (input: DevinCloudProposalInput): DevinCloudGateVerdict => {
  const pullRequestUrls = input.session.pullRequests.flatMap((pr) =>
    pr.url === undefined ? [] : [pr.url],
  );
  // Diff paths and caller-reported paths union: an SSH diff cannot
  // show untracked files, and they must not vanish from the verdict.
  const changedPaths = [
    ...new Set([
      ...(input.diff !== undefined ? changedPathsFromDiff(input.diff) : []),
      ...(input.changedPaths ?? structuredChangedPaths(input.session)),
    ]),
  ];
  const base = { sessionId: input.session.sessionId, changedPaths, pullRequestUrls };

  if (input.diff !== undefined) {
    const secretField = findClearTextSecret(input.diff);
    if (secretField !== undefined) {
      return {
        ...base,
        decision: "blocked",
        preflight: undefined,
        reasons: [
          `diff contains a clear-text ${secretField} value; remove it and rotate the credential before any approval`,
        ],
      };
    }
  }
  if (changedPaths.length === 0) {
    return {
      ...base,
      decision: "blocked",
      preflight: undefined,
      reasons: [
        "no diff or changed paths to preflight; a session status or pull-request link is a claim, not evidence: fetch the diff first",
      ],
    };
  }

  const result =
    input.diff !== undefined
      ? preflightDiff(input.repositoryRoot, input.diff)
      : preflight(input.repositoryRoot, changedPaths);
  if (result.gate === "blocked") {
    return {
      ...base,
      decision: "blocked",
      preflight: result,
      reasons: [
        result.requiredAction ?? "a touched contract has no approved covering System Change",
        ...result.warnings.map((warning) => `${warning.contract}: ${warning.evidence}`),
      ],
    };
  }
  return {
    ...base,
    decision: "awaiting-human-approval",
    preflight: result,
    reasons: [
      result.status === "declared"
        ? "SRP preflight is clear; a person still approves before this change is accepted or merged"
        : "repository has no SRP declaration to preflight against; a person still approves before this change is accepted or merged",
    ],
  };
};

/**
 * Accept a gated proposal. Refuses without explicit human approval and
 * refuses a blocked verdict even with it. Acceptance here is the
 * recorded decision the merge step consumes; it writes nothing itself.
 */
export const acceptDevinCloudProposal = (input: {
  readonly verdict: DevinCloudGateVerdict;
  readonly approved: boolean;
}): { readonly accepted: true; readonly verdict: DevinCloudGateVerdict } => {
  if (input.approved !== true) {
    throw new DevinCloudProposalNotApprovedError({ sessionId: input.verdict.sessionId });
  }
  if (input.verdict.decision === "blocked") {
    throw new DevinCloudProposalBlockedError({
      sessionId: input.verdict.sessionId,
      reasons: [...input.verdict.reasons],
    });
  }
  return { accepted: true, verdict: input.verdict };
};
