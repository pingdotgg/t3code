import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * SRP (Smart Repository Protocol, created by Marcus Frossard Teixeira)
 * state declared by a repository's `.srp/` layer. Unofficial fork
 * addition. Discovering is not authorization to change a contract.
 */
export const SrpRepositoryStatus = Schema.Literals(["declared", "no-declaration"]);
export type SrpRepositoryStatus = typeof SrpRepositoryStatus.Type;

export const SrpContractSummary = Schema.Struct({
  identity: TrimmedNonEmptyString,
  provider: Schema.optionalKey(TrimmedNonEmptyString),
  consumerCount: NonNegativeInt,
  /** "unknown" is a formal unknown, never a claim of compatibility. */
  compatibility: TrimmedNonEmptyString,
  paths: Schema.Array(Schema.String),
});
export type SrpContractSummary = typeof SrpContractSummary.Type;

export const SrpUnknownSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  question: Schema.String,
  owner: Schema.String,
  resolutionCondition: Schema.String,
});
export type SrpUnknownSummary = typeof SrpUnknownSummary.Type;

/** One agent-surface scan finding: warning only, evidence by path/line. */
export const SrpScanFinding = Schema.Struct({
  rule: TrimmedNonEmptyString,
  severity: Schema.Literals(["warning", "critical"]),
  path: Schema.String,
  line: NonNegativeInt,
  evidence: Schema.String,
});
export type SrpScanFinding = typeof SrpScanFinding.Type;

/** Project-visible SRP state: the badge/panel data for one repository. */
export const SrpProjectState = Schema.Struct({
  status: SrpRepositoryStatus,
  repositoryId: Schema.optionalKey(TrimmedNonEmptyString),
  contracts: Schema.Array(SrpContractSummary),
  unknowns: Schema.Array(SrpUnknownSummary),
  errors: Schema.Array(Schema.String),
  // Optional so older payloads still decode; absence means not scanned.
  scanFindings: Schema.optionalKey(Schema.Array(SrpScanFinding)),
});
export type SrpProjectState = typeof SrpProjectState.Type;

/**
 * How loudly an uncovered contract touch is surfaced. "critical" is
 * reserved for a contract declared breaking (compatibility
 * "incompatible") touched without an approved covering System Change.
 * Severity is loudness; the gate verdict below is what blocks.
 */
export const SrpPreflightSeverity = Schema.Literals(["warning", "critical"]);
export type SrpPreflightSeverity = typeof SrpPreflightSeverity.Type;

export const SrpPreflightWarning = Schema.Struct({
  contract: TrimmedNonEmptyString,
  changedPath: Schema.String,
  // Optional so a payload from before severity existed still decodes;
  // readers treat absence as "warning". The engine always sends it.
  severity: Schema.optionalKey(SrpPreflightSeverity),
  /** Why this severity, with the declaring record as the reference. */
  evidence: Schema.String,
});
export type SrpPreflightWarning = typeof SrpPreflightWarning.Type;

/**
 * Diff preflight against declared contracts. A touched contract
 * without an approved covering System Change closes the gate:
 * "blocked" means stop, record a formal unknown or propose the
 * System Change, and get human approval before proceeding.
 */
export const SrpDiffPreflight = Schema.Struct({
  status: SrpRepositoryStatus,
  touchedContracts: Schema.Array(TrimmedNonEmptyString),
  warnings: Schema.Array(SrpPreflightWarning),
  coveredBy: Schema.Array(TrimmedNonEmptyString),
  // Optional so a payload from before the gate existed still decodes;
  // readers treat absence as "clear". The engine always sends it.
  gate: Schema.optionalKey(Schema.Literals(["blocked", "clear"])),
  requiredAction: Schema.optionalKey(Schema.NullOr(Schema.String)),
  // Optional so older payloads still decode. Impact (EI-2): reached and
  // untouched contracts with reasons, plus uncovered changed paths.
  impact: Schema.optionalKey(
    Schema.Struct({
      reached: Schema.Array(
        Schema.Struct({ contract: TrimmedNonEmptyString, reason: Schema.String }),
      ),
      untouched: Schema.Array(
        Schema.Struct({ contract: TrimmedNonEmptyString, reason: Schema.String }),
      ),
      uncoveredPaths: Schema.Array(Schema.String),
    }),
  ),
  /** Deterministic command that replays this preflight (EI-3). */
  replayCommand: Schema.optionalKey(Schema.String),
});
export type SrpDiffPreflight = typeof SrpDiffPreflight.Type;

/** One file of a generated `.srp/` proposal, shown for human review before anything is written. */
export const SrpProposalFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  content: Schema.String,
});
export type SrpProposalFile = typeof SrpProposalFile.Type;

/**
 * A generated proposal held by the server under `proposalId`. Generating
 * writes nothing: the files land only when a person approves applying
 * this exact proposal.
 */
export const SrpProposal = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  repositoryId: TrimmedNonEmptyString,
  authority: TrimmedNonEmptyString,
  files: Schema.Array(SrpProposalFile),
  unknowns: Schema.Array(SrpUnknownSummary),
});
export type SrpProposal = typeof SrpProposal.Type;

/** What applying an approved proposal did, with the refreshed project state. */
export const SrpApplyOutcome = Schema.Struct({
  written: Schema.Array(Schema.String),
  unchanged: Schema.Array(Schema.String),
  conflicts: Schema.Array(Schema.String),
  /** Engine-generated files no longer in the proposal. Reported, never deleted. */
  stale: Schema.Array(Schema.String),
  validation: Schema.Struct({
    ok: Schema.Boolean,
    errors: Schema.Array(Schema.String),
    warnings: Schema.Array(Schema.String),
  }),
  state: SrpProjectState,
});
export type SrpApplyOutcome = typeof SrpApplyOutcome.Type;

/**
 * One matched knowledge page (manual or imported, provenance declared).
 * Excerpts point at the record file; they are not the page itself.
 */
export const SrpKnowledgeSearchHit = Schema.Struct({
  id: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
  title: Schema.String,
  file: Schema.String,
  score: NonNegativeInt,
  excerpt: Schema.String,
  /** Contract identities the page references (`x-refs`), when detected. */
  refs: Schema.Array(Schema.String),
  source: Schema.optionalKey(Schema.String),
  importedAt: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(Schema.String),
});
export type SrpKnowledgeSearchHit = typeof SrpKnowledgeSearchHit.Type;

export const SrpKnowledgeSearchResult = Schema.Struct({
  query: Schema.String,
  hits: Schema.Array(SrpKnowledgeSearchHit),
  totalPages: NonNegativeInt,
});
export type SrpKnowledgeSearchResult = typeof SrpKnowledgeSearchResult.Type;

export class SrpRequestError extends Schema.TaggedError<SrpRequestError>()("SrpRequestError", {
  message: Schema.String,
}) {}
