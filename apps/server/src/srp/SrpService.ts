import type { SrpDiffPreflight, SrpProjectState } from "@t3tools/contracts/srp";
import {
  applyProposal,
  buildAgentContext,
  generateProposal,
  preflight,
  preflightDiff,
  readSrp,
  validateSrp,
  type ApplyResult,
  type GenerateOptions,
  type Proposal,
  type SrpAgentContext,
  type ValidationResult,
} from "@t3tools/srp-engine/engine";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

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
    return `SRP ${this.operation} failed for ${this.repositoryRoot}.`;
  }
}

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
    readonly validate: (repositoryRoot: string) => Effect.Effect<ValidationResult, SrpServiceError>;
    readonly preflightPaths: (input: {
      readonly repositoryRoot: string;
      readonly changedPaths: ReadonlyArray<string>;
    }) => Effect.Effect<SrpDiffPreflight, SrpServiceError>;
    readonly preflightDiff: (input: {
      readonly repositoryRoot: string;
      readonly diff: string;
    }) => Effect.Effect<SrpDiffPreflight, SrpServiceError>;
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

const projectState: SrpService["Service"]["projectState"] = Effect.fn("SrpService.projectState")(
  function* (repositoryRoot) {
    return yield* attempt("read", repositoryRoot, () => {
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
      } satisfies SrpProjectState;
    });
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
      generateProposal(repositoryRoot, options),
    );
  },
);

const apply: SrpService["Service"]["apply"] = Effect.fn("SrpService.apply")(function* (input) {
  return yield* attempt("apply", input.repositoryRoot, () =>
    applyProposal(input.repositoryRoot, input.proposal, { approved: input.approved }),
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

const make = SrpService.of({
  projectState,
  agentContext,
  generate,
  apply,
  validate,
  preflightPaths,
  preflightDiff: preflightDiffService,
});

export const layer = Layer.succeed(SrpService, make);
