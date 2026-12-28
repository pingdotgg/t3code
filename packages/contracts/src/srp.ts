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

/** Project-visible SRP state: the badge/panel data for one repository. */
export const SrpProjectState = Schema.Struct({
  status: SrpRepositoryStatus,
  repositoryId: Schema.optionalKey(TrimmedNonEmptyString),
  contracts: Schema.Array(SrpContractSummary),
  unknowns: Schema.Array(SrpUnknownSummary),
  errors: Schema.Array(Schema.String),
});
export type SrpProjectState = typeof SrpProjectState.Type;

export const SrpPreflightWarning = Schema.Struct({
  contract: TrimmedNonEmptyString,
  changedPath: Schema.String,
  evidence: Schema.String,
});
export type SrpPreflightWarning = typeof SrpPreflightWarning.Type;

/**
 * Diff preflight against declared contracts. Warning only, never a
 * block: a touched contract without a covering System Change is
 * surfaced with evidence for a human to judge.
 */
export const SrpDiffPreflight = Schema.Struct({
  status: SrpRepositoryStatus,
  touchedContracts: Schema.Array(TrimmedNonEmptyString),
  warnings: Schema.Array(SrpPreflightWarning),
  coveredBy: Schema.Array(TrimmedNonEmptyString),
});
export type SrpDiffPreflight = typeof SrpDiffPreflight.Type;
