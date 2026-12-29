import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  AgentSessionAdoptionPreviewResult,
  type AgentSessionAdoptionPreviewInput,
  type AgentSessionAdoptionPreviewResult as PreviewResult,
  type AgentSessionAdoptionBaseline,
  type AgentSessionAdoptionCoverage,
} from "./AgentSessionAdoptionContract.ts";
import * as ProjectService from "./ProjectService.ts";

const decodePreviewResult = Schema.decodeEffect(AgentSessionAdoptionPreviewResult);

export interface ExactNativeSession {
  readonly providerId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly nativeSessionId: string;
  readonly opaqueMetadata?: unknown;
}

export type ExactSourceResolution =
  | {
      readonly _tag: "Found";
      readonly session: ExactNativeSession;
      readonly sourceFingerprint: string;
      readonly nativeCoverage: AgentSessionAdoptionCoverage;
      readonly displayCoverage: AgentSessionAdoptionCoverage;
      readonly sourceMessageCount: number;
      readonly displayedMessageCount: number;
    }
  | {
      readonly _tag: "Missing";
      /** The adapter must bind completeness evidence to the requested identity. */
      readonly evidence: {
        readonly source: AgentSessionAdoptionPreviewInput["source"];
        readonly method: "exact-id" | "complete-coverage";
        readonly complete: true;
      };
    }
  | { readonly _tag: "Ambiguous"; readonly matchCount: number }
  | {
      readonly _tag: "Incomplete";
      readonly reason:
        | "discovery-truncated"
        | "session-metadata-unresolved"
        | "selected-transcript-unreadable"
        | "identity-mismatch";
    }
  | { readonly _tag: "UnsupportedSource" };

/** Exact means the provider adapter verified this identity, or proved complete coverage for it. */
export class ExactSourceSessionResolver extends Context.Service<
  ExactSourceSessionResolver,
  {
    readonly resolveExact: (
      input: AgentSessionAdoptionPreviewInput["source"],
    ) => Effect.Effect<ExactSourceResolution>;
  }
>()("t3/project/AgentSessionAdoptionPreviewService/ExactSourceSessionResolver") {}

export interface TrustedSnapshotFacts {
  readonly operationId: string;
  readonly snapshotId: string;
  readonly selectionId: string;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly sourceWorkspaceId: string;
  readonly destinationWorkspaceId: string;
  readonly isolationMode: AgentSessionAdoptionPreviewInput["isolationMode"];
  readonly planId: string;
  readonly snapshotToken: string;
  readonly baseline: AgentSessionAdoptionBaseline;
  /** True only after resolving the immutable selection manifest and proving exact item coverage. */
  readonly selectedItemCoverageComplete: boolean;
}

export class TrustedSnapshotResolutionError extends Schema.TaggedError<
  TrustedSnapshotResolutionError,
  { readonly brand: unique symbol }
>()("TrustedSnapshotResolutionError", {
  reason: Schema.Literals(["not-found", "unavailable", "invalid"]),
}) {
  override get message(): string {
    return `Trusted snapshot resolution failed: ${this.reason}.`;
  }
}

export class TrustedAdoptionSnapshotResolver extends Context.Service<
  TrustedAdoptionSnapshotResolver,
  {
    readonly resolve: (
      input: AgentSessionAdoptionPreviewInput,
      trustedProject: { readonly id: ProjectId; readonly workspaceRoot: string },
    ) => Effect.Effect<TrustedSnapshotFacts, TrustedSnapshotResolutionError>;
  }
>()("t3/project/AgentSessionAdoptionPreviewService/TrustedAdoptionSnapshotResolver") {}

export class AdoptionPreviewBindingError extends Schema.TaggedError<
  AdoptionPreviewBindingError,
  { readonly brand: unique symbol }
>()("AdoptionPreviewBindingError", {
  reason: Schema.Literals(["snapshot-binding-mismatch", "selection-incomplete"]),
}) {
  override get message(): string {
    return `Trusted adoption snapshot failed validation: ${this.reason}.`;
  }
}

const identityMatches = (
  input: AgentSessionAdoptionPreviewInput["source"],
  session: ExactNativeSession,
) =>
  input.provider === session.providerId &&
  input.providerInstanceId === session.providerInstanceId &&
  input.providerSessionId === session.nativeSessionId;

export class AgentSessionAdoptionPreviewService extends Context.Service<
  AgentSessionAdoptionPreviewService,
  {
    readonly preview: (
      input: AgentSessionAdoptionPreviewInput,
    ) => Effect.Effect<
      PreviewResult,
      | ProjectService.ProjectOperationError
      | AdoptionPreviewBindingError
      | TrustedSnapshotResolutionError
      | Schema.SchemaError
    >;
  }
>()("t3/project/AgentSessionAdoptionPreviewService") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const sourceResolver = yield* ExactSourceSessionResolver;
  const snapshotResolver = yield* TrustedAdoptionSnapshotResolver;

  const preview = Effect.fn("AgentSessionAdoptionPreviewService.preview")(function* (
    input: AgentSessionAdoptionPreviewInput,
  ) {
    const projectOption = yield* projects.getById(input.projectId);
    if (Option.isNone(projectOption)) return { _tag: "ProjectMissing" } as const;
    const project = projectOption.value;

    const source = yield* sourceResolver.resolveExact(input.source);
    if (source._tag === "Missing") {
      if (
        source.evidence.complete !== true ||
        source.evidence.source.provider !== input.source.provider ||
        source.evidence.source.providerInstanceId !== input.source.providerInstanceId ||
        source.evidence.source.providerSessionId !== input.source.providerSessionId
      ) {
        return { _tag: "SourceIncomplete", reason: "session-metadata-unresolved" } as const;
      }
      return { _tag: "SourceMissing" } as const;
    }
    if (source._tag === "Ambiguous") {
      return { _tag: "SourceAmbiguous", matchCount: source.matchCount } as const;
    }
    if (source._tag === "Incomplete") {
      return { _tag: "SourceIncomplete", reason: source.reason } as const;
    }
    if (source._tag === "UnsupportedSource") return { _tag: "UnsupportedSource" } as const;
    if (!identityMatches(input.source, source.session)) {
      return { _tag: "SourceIncomplete", reason: "identity-mismatch" } as const;
    }

    const snapshot = yield* snapshotResolver.resolve(input, {
      id: project.id,
      workspaceRoot: project.workspaceRoot,
    });
    if (
      snapshot.operationId !== input.operationId ||
      snapshot.snapshotId !== input.snapshotId ||
      snapshot.selectionId !== input.selectionId ||
      snapshot.projectId !== project.id ||
      snapshot.workspaceRoot !== project.workspaceRoot ||
      snapshot.isolationMode !== input.isolationMode
    ) {
      return yield* new AdoptionPreviewBindingError({ reason: "snapshot-binding-mismatch" });
    }
    if (!snapshot.selectedItemCoverageComplete) {
      return yield* new AdoptionPreviewBindingError({ reason: "selection-incomplete" });
    }
    const expectedBaselineTag =
      input.isolationMode === "isolated-copy" ? "SourceSessionBase" : "RecipientWorkspace";
    if (snapshot.baseline._tag !== expectedBaselineTag) {
      return yield* new AdoptionPreviewBindingError({ reason: "snapshot-binding-mismatch" });
    }
    if (
      (snapshot.baseline._tag === "SourceSessionBase" &&
        snapshot.baseline.workspaceId !== snapshot.sourceWorkspaceId) ||
      (snapshot.baseline._tag === "RecipientWorkspace" &&
        (snapshot.baseline.projectId !== project.id ||
          snapshot.baseline.workspaceRoot !== project.workspaceRoot ||
          snapshot.baseline.workspaceId !== snapshot.destinationWorkspaceId))
    ) {
      return { _tag: "ProjectChanged" } as const;
    }

    return yield* decodePreviewResult({
      _tag: "Ready",
      preview: {
        planId: snapshot.planId,
        operationId: input.operationId,
        snapshotToken: snapshot.snapshotToken,
        source: input.source,
        sourceNativeSession: source.session,
        projectId: project.id,
        workspaceRoot: project.workspaceRoot,
        baseline: snapshot.baseline,
        snapshotId: input.snapshotId,
        sourceFingerprint: source.sourceFingerprint,
        nativeCoverage: source.nativeCoverage,
        displayCoverage: source.displayCoverage,
        sourceMessageCount: source.sourceMessageCount,
        displayedMessageCount: source.displayedMessageCount,
      },
    });
  });

  return { preview };
});

export const layer = Layer.effect(AgentSessionAdoptionPreviewService, make);
