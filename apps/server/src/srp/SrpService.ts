import type {
  SrpApplyOutcome,
  SrpDiffPreflight,
  SrpKnowledgeSearchResult,
  SrpProjectState,
  SrpProposal,
} from "@t3tools/contracts/srp";
import {
  applyProposal as applyEngineProposal,
  buildAgentContext,
  generateProposal as generateEngineProposal,
  preflight,
  preflightDiff,
  proposeInstincts,
  proposeSessionSummary,
  readSrp,
  scanAgentSurface,
  searchKnowledge,
  validateSrp,
  type ApplyResult,
  type GenerateOptions,
  type AgentSurfaceScan,
  type InstinctCandidate,
  type Proposal,
  type SessionSummaryInput,
  type SrpAgentContext,
  type ValidationResult,
} from "@t3tools/srp-engine/engine";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- proposal ids only need to be unguessable and unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

/**
 * SRP running natively in the fork (protocol by Marcus Frossard
 * Teixeira): read `.srp/`, inject context, generate for human approval,
 * preflight diffs. Discovering is not authorizing.
 */
export class SrpServiceError extends Schema.TaggedError<SrpServiceError>()("SrpServiceError", {
  operation: Schema.Literals(["generate", "apply", "validate", "preflight", "read"]),
  repositoryRoot: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const detail = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `SRP ${this.operation} failed for ${this.repositoryRoot}.${detail}`;
  }
}

/** The proposal id is unknown, expired, or was already applied. */
export class SrpProposalNotFoundError extends Schema.TaggedError<SrpProposalNotFoundError>()(
  "SrpProposalNotFoundError",
  { proposalId: Schema.String },
) {
  override get message(): string {
    return "This SRP proposal is unknown or has expired. Generate a new proposal and review it before applying.";
  }
}

/** Applying without explicit human approval writes nothing and keeps the proposal. */
export class SrpProposalNotApprovedError extends Schema.TaggedError<SrpProposalNotApprovedError>()(
  "SrpProposalNotApprovedError",
  { proposalId: Schema.String },
) {
  override get message(): string {
    return "Applying an SRP proposal requires explicit human approval; nothing was written.";
  }
}

export type SrpProposalError =
  | SrpServiceError
  | SrpProposalNotFoundError
  | SrpProposalNotApprovedError;

export class SrpService extends Context.Service<
  SrpService,
  {
    readonly projectState: (
      repositoryRoot: string,
    ) => Effect.Effect<SrpProjectState, SrpServiceError>;
    readonly agentContext: (
      repositoryRoot: string,
    ) => Effect.Effect<SrpAgentContext, SrpServiceError>;
    readonly generate: (
      repositoryRoot: string,
      options?: GenerateOptions,
    ) => Effect.Effect<Proposal, SrpServiceError>;
    readonly apply: (input: {
      readonly repositoryRoot: string;
      readonly proposal: Proposal;
      /** Human approval gate: without it the engine writes nothing. */
      readonly approved: boolean;
    }) => Effect.Effect<ApplyResult, SrpServiceError>;
    /**
     * Generate a proposal and hold it server-side for human review.
     * Writes nothing; the returned files are what approval would write.
     */
    readonly generateProposal: (
      repositoryRoot: string,
    ) => Effect.Effect<SrpProposal, SrpServiceError>;
    /**
     * Apply a held proposal. Refuses without explicit human approval,
     * consumes the proposal on success, then validates and reports the
     * refreshed project state.
     */
    readonly applyProposal: (input: {
      readonly proposalId: string;
      readonly approved: boolean;
    }) => Effect.Effect<SrpApplyOutcome, SrpProposalError>;
    readonly validate: (repositoryRoot: string) => Effect.Effect<ValidationResult, SrpServiceError>;
    /** Term search over declared knowledge, imported DeepWiki pages included. */
    readonly searchKnowledge: (input: {
      readonly repositoryRoot: string;
      readonly query: string;
      readonly limit?: number | undefined;
    }) => Effect.Effect<SrpKnowledgeSearchResult, SrpServiceError>;
    readonly preflightPaths: (input: {
      readonly repositoryRoot: string;
      readonly changedPaths: ReadonlyArray<string>;
    }) => Effect.Effect<SrpDiffPreflight, SrpServiceError>;
    readonly preflightDiff: (input: {
      readonly repositoryRoot: string;
      readonly diff: string;
    }) => Effect.Effect<SrpDiffPreflight, SrpServiceError>;
    /** Deterministic agent-surface scan; findings warn, never block. */
    readonly scanAgentSurface: (
      repositoryRoot: string,
    ) => Effect.Effect<AgentSurfaceScan, SrpServiceError>;
    /** Proposed session-summary knowledge record; writes nothing. */
    readonly proposeSessionSummary: (input: {
      readonly repositoryRoot: string;
      readonly summary: SessionSummaryInput;
    }) => Effect.Effect<Proposal, SrpServiceError>;
    /** Candidate rules from approved summaries; proposal only. */
    readonly proposeInstincts: (
      repositoryRoot: string,
    ) => Effect.Effect<
      Proposal & { readonly candidates: readonly InstinctCandidate[] },
      SrpServiceError
    >;
  }
>()("t3/srp/SrpService") {}

const attempt = <A>(
  operation: SrpServiceError["operation"],
  repositoryRoot: string,
  run: () => A,
): Effect.Effect<A, SrpServiceError> =>
  Effect.try({
    try: run,
    catch: (cause) => new SrpServiceError({ operation, repositoryRoot, cause }),
  });

const readProjectState = (repositoryRoot: string): SrpProjectState => {
  const read = readSrp(repositoryRoot);
  return {
    status: read.status,
    ...(read.repositoryId ? { repositoryId: read.repositoryId } : {}),
    contracts: read.contracts.map((contract) => ({
      identity: contract.identity,
      ...(contract.provider ? { provider: contract.provider } : {}),
      consumerCount: contract.consumers.length,
      compatibility: contract.compatibility,
      paths: [...contract.paths],
    })),
    unknowns: read.unknowns.map((unknown) => ({
      id: unknown.id,
      question: unknown.question,
      owner: unknown.owner,
      resolutionCondition: unknown.resolutionCondition,
    })),
    errors: [...read.errors],
    scanFindings: scanAgentSurface(repositoryRoot).findings.map((finding) => ({ ...finding })),
  };
};

const projectState: SrpService["Service"]["projectState"] = Effect.fn("SrpService.projectState")(
  function* (repositoryRoot) {
    return yield* attempt("read", repositoryRoot, () => readProjectState(repositoryRoot));
  },
);

const agentContext: SrpService["Service"]["agentContext"] = Effect.fn("SrpService.agentContext")(
  function* (repositoryRoot) {
    return yield* attempt("read", repositoryRoot, () => buildAgentContext(repositoryRoot));
  },
);

const generate: SrpService["Service"]["generate"] = Effect.fn("SrpService.generate")(
  function* (repositoryRoot, options) {
    return yield* attempt("generate", repositoryRoot, () =>
      generateEngineProposal(repositoryRoot, options),
    );
  },
);

const apply: SrpService["Service"]["apply"] = Effect.fn("SrpService.apply")(function* (input) {
  return yield* attempt("apply", input.repositoryRoot, () =>
    applyEngineProposal(input.repositoryRoot, input.proposal, { approved: input.approved }),
  );
});

const validate: SrpService["Service"]["validate"] = Effect.fn("SrpService.validate")(
  function* (repositoryRoot) {
    return yield* attempt("validate", repositoryRoot, () => validateSrp(repositoryRoot));
  },
);

const preflightPaths: SrpService["Service"]["preflightPaths"] = Effect.fn(
  "SrpService.preflightPaths",
)(function* (input) {
  return yield* attempt("preflight", input.repositoryRoot, () =>
    preflight(input.repositoryRoot, input.changedPaths),
  );
});

const preflightDiffService: SrpService["Service"]["preflightDiff"] = Effect.fn(
  "SrpService.preflightDiff",
)(function* (input) {
  return yield* attempt("preflight", input.repositoryRoot, () =>
    preflightDiff(input.repositoryRoot, input.diff),
  );
});

// A proposal is a review artifact, not a queue: keep only the newest few
// and let an unreviewed one expire instead of applying stale evidence.
const PROPOSAL_TTL_MS = 30 * 60 * 1000;
const MAX_HELD_PROPOSALS = 16;

interface HeldProposal {
  readonly repositoryRoot: string;
  readonly proposal: Proposal;
  readonly expiresAtMs: number;
}

const pruneExpired = (
  held: ReadonlyMap<string, HeldProposal>,
  nowMs: number,
): Map<string, HeldProposal> =>
  new Map(Array.from(held).filter(([, entry]) => entry.expiresAtMs > nowMs));

const searchKnowledgeService: SrpService["Service"]["searchKnowledge"] = Effect.fn(
  "SrpService.searchKnowledge",
)(function* (input) {
  return yield* attempt("read", input.repositoryRoot, () => {
    const result = searchKnowledge(
      input.repositoryRoot,
      input.query,
      input.limit === undefined ? {} : { limit: input.limit },
    );
    return {
      query: result.query,
      totalPages: result.totalPages,
      hits: result.hits.map((hit) => ({
        id: hit.id,
        slug: hit.slug,
        title: hit.title,
        file: hit.file,
        score: hit.score,
        excerpt: hit.excerpt,
        refs: [...hit.refs],
        ...(hit.source === undefined ? {} : { source: hit.source }),
        ...(hit.importedAt === undefined ? {} : { importedAt: hit.importedAt }),
        ...(hit.repository === undefined ? {} : { repository: hit.repository }),
      })),
    } satisfies SrpKnowledgeSearchResult;
  });
});

const scanAgentSurfaceService: SrpService["Service"]["scanAgentSurface"] = Effect.fn(
  "SrpService.scanAgentSurface",
)(function* (repositoryRoot) {
  return yield* attempt("read", repositoryRoot, () => scanAgentSurface(repositoryRoot));
});

const proposeSessionSummaryService: SrpService["Service"]["proposeSessionSummary"] = Effect.fn(
  "SrpService.proposeSessionSummary",
)(function* (input) {
  return yield* attempt("generate", input.repositoryRoot, () =>
    proposeSessionSummary(input.repositoryRoot, input.summary),
  );
});

const proposeInstinctsService: SrpService["Service"]["proposeInstincts"] = Effect.fn(
  "SrpService.proposeInstincts",
)(function* (repositoryRoot) {
  return yield* attempt("generate", repositoryRoot, () => proposeInstincts(repositoryRoot));
});

const make = Effect.gen(function* () {
  const heldProposals = yield* Ref.make<ReadonlyMap<string, HeldProposal>>(new Map());

  const generateProposal: SrpService["Service"]["generateProposal"] = Effect.fn(
    "SrpService.generateProposal",
  )(function* (repositoryRoot) {
    const proposal = yield* attempt("generate", repositoryRoot, () =>
      generateEngineProposal(repositoryRoot),
    );
    const proposalId = NodeCrypto.randomUUID();
    const nowMs = yield* Clock.currentTimeMillis;
    yield* Ref.update(heldProposals, (current) => {
      const next = pruneExpired(current, nowMs);
      next.set(proposalId, {
        repositoryRoot,
        proposal,
        expiresAtMs: nowMs + PROPOSAL_TTL_MS,
      });
      while (next.size > MAX_HELD_PROPOSALS) {
        const oldest = next.keys().next().value;
        if (oldest === undefined) break;
        next.delete(oldest);
      }
      return next;
    });
    return {
      proposalId,
      repositoryId: proposal.repositoryId,
      authority: proposal.authority,
      files: Object.entries(proposal.files)
        .map(([path, content]) => ({ path, content }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      unknowns: proposal.unknowns.map((unknown) => ({
        id: unknown.id,
        question: unknown.question,
        owner: unknown.owner,
        resolutionCondition: unknown.resolutionCondition,
      })),
    } satisfies SrpProposal;
  });

  const applyProposal: SrpService["Service"]["applyProposal"] = Effect.fn(
    "SrpService.applyProposal",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const held = yield* Ref.modify(heldProposals, (current) => {
      const next = pruneExpired(current, nowMs);
      const entry = next.get(input.proposalId);
      // Claim an approved proposal before writing so it cannot apply twice;
      // a refused or failed apply puts it back below.
      if (entry !== undefined && input.approved === true) next.delete(input.proposalId);
      return [entry, next] as const;
    });
    if (held === undefined) {
      return yield* new SrpProposalNotFoundError({ proposalId: input.proposalId });
    }
    if (input.approved !== true) {
      return yield* new SrpProposalNotApprovedError({ proposalId: input.proposalId });
    }
    return yield* attempt("apply", held.repositoryRoot, () => {
      const applied = applyEngineProposal(held.repositoryRoot, held.proposal, { approved: true });
      const validation = validateSrp(held.repositoryRoot);
      return {
        written: [...applied.written],
        unchanged: [...applied.unchanged],
        conflicts: [...applied.conflicts],
        stale: [...applied.stale],
        validation: {
          ok: validation.ok,
          errors: [...validation.errors],
          warnings: [...validation.warnings],
        },
        state: readProjectState(held.repositoryRoot),
      } satisfies SrpApplyOutcome;
    }).pipe(
      Effect.tapError(() =>
        Ref.update(heldProposals, (current) => {
          if (current.has(input.proposalId) || held.expiresAtMs <= nowMs) return current;
          const next = pruneExpired(current, nowMs);
          next.set(input.proposalId, held);
          return next;
        }),
      ),
    );
  });

  return SrpService.of({
    projectState,
    agentContext,
    generate,
    apply,
    generateProposal,
    applyProposal,
    validate,
    searchKnowledge: searchKnowledgeService,
    preflightPaths,
    preflightDiff: preflightDiffService,
    scanAgentSurface: scanAgentSurfaceService,
    proposeSessionSummary: proposeSessionSummaryService,
    proposeInstincts: proposeInstinctsService,
  });
});

export const layer = Layer.effect(SrpService, make);
