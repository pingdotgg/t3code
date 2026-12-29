import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { Project } from "@t3tools/contracts/project";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as AdoptionPreview from "./AgentSessionAdoptionPreviewService.ts";
import * as ProjectService from "./ProjectService.ts";

const input = {
  operationId: "operation-1",
  source: {
    provider: "codex" as const,
    providerInstanceId: ProviderInstanceId.make("codex-default"),
    providerSessionId: "native-session-1",
  },
  projectId: ProjectId.make("project-1"),
  isolationMode: "isolated-copy" as const,
  snapshotId: "snapshot-1",
  selectionId: "selection-1",
};

const project = {
  id: input.projectId,
  workspaceRoot: "/workspace/project",
} as Project;

const snapshotFacts: AdoptionPreview.TrustedSnapshotFacts = {
  operationId: input.operationId,
  snapshotId: input.snapshotId,
  selectionId: input.selectionId,
  projectId: input.projectId,
  workspaceRoot: project.workspaceRoot,
  sourceWorkspaceId: "workspace-1",
  destinationWorkspaceId: "workspace-1",
  isolationMode: input.isolationMode,
  planId: "plan-1",
  snapshotToken: "snapshot-token-1",
  baseline: {
    _tag: "SourceSessionBase",
    snapshotId: input.snapshotId,
    fingerprint: "baseline-fingerprint",
    workspaceId: "workspace-1",
  },
  selectedItemCoverageComplete: true,
};

const sourceFound: AdoptionPreview.ExactSourceResolution = {
  _tag: "Found",
  session: {
    providerId: input.source.provider,
    providerInstanceId: input.source.providerInstanceId,
    nativeSessionId: input.source.providerSessionId,
  },
  sourceFingerprint: "source-fingerprint",
  nativeCoverage: "complete",
  displayCoverage: "complete",
  sourceMessageCount: 2,
  displayedMessageCount: 1,
};

const dependencies = (resolution: AdoptionPreview.ExactSourceResolution, facts = snapshotFacts) =>
  Layer.mergeAll(
    Layer.succeed(ProjectService.ProjectService, {
      getById: () => Effect.succeedSome(project),
    } as unknown as ProjectService.ProjectService["Service"]),
    Layer.succeed(AdoptionPreview.ExactSourceSessionResolver, {
      resolveExact: () => Effect.succeed(resolution),
    }),
    Layer.succeed(AdoptionPreview.TrustedAdoptionSnapshotResolver, {
      resolve: () => Effect.succeed(facts),
    }),
  );

const previewWith = (resolution: AdoptionPreview.ExactSourceResolution, facts = snapshotFacts) =>
  Effect.gen(function* () {
    const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
    return yield* service.preview(input);
  }).pipe(Effect.provide(Layer.provide(AdoptionPreview.layer, dependencies(resolution, facts))));

it.effect("does not resolve a source or snapshot when the project is missing", () =>
  Effect.gen(function* () {
    let sourceLookups = 0;
    let snapshotLookups = 0;
    const dependencies = Layer.mergeAll(
      Layer.succeed(ProjectService.ProjectService, {
        getById: () => Effect.succeedNone,
      } as unknown as ProjectService.ProjectService["Service"]),
      Layer.succeed(AdoptionPreview.ExactSourceSessionResolver, {
        resolveExact: () => {
          sourceLookups += 1;
          return Effect.succeed({ _tag: "UnsupportedSource" as const });
        },
      }),
      Layer.succeed(AdoptionPreview.TrustedAdoptionSnapshotResolver, {
        resolve: () => {
          snapshotLookups += 1;
          return Effect.die("snapshot must not be resolved");
        },
      }),
    );

    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(Effect.provide(Layer.provide(AdoptionPreview.layer, dependencies)));

    assert.deepEqual(result, { _tag: "ProjectMissing" });
    assert.equal(sourceLookups, 0);
    assert.equal(snapshotLookups, 0);
  }),
);

it.effect("does not resolve a snapshot for an unqualified provider", () =>
  Effect.gen(function* () {
    let snapshotLookups = 0;
    const dependencies = Layer.mergeAll(
      Layer.succeed(ProjectService.ProjectService, {
        getById: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]),
      Layer.succeed(AdoptionPreview.ExactSourceSessionResolver, {
        resolveExact: () => Effect.succeed({ _tag: "UnsupportedSource" as const }),
      }),
      Layer.succeed(AdoptionPreview.TrustedAdoptionSnapshotResolver, {
        resolve: () => {
          snapshotLookups += 1;
          return Effect.die("snapshot must not be resolved");
        },
      }),
    );

    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(Effect.provide(Layer.provide(AdoptionPreview.layer, dependencies)));

    assert.deepEqual(result, { _tag: "UnsupportedSource" });
    assert.equal(snapshotLookups, 0);
  }),
);

it.effect("reports missing only when completeness evidence covers the requested identity", () =>
  Effect.gen(function* () {
    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(
      Effect.provide(
        Layer.provide(
          AdoptionPreview.layer,
          dependencies({
            _tag: "Missing",
            evidence: { source: input.source, method: "exact-id", complete: true },
          }),
        ),
      ),
    );
    assert.deepEqual(result, { _tag: "SourceMissing" });
  }),
);

it.effect("does not treat missing evidence for a different identity as SourceMissing", () =>
  Effect.gen(function* () {
    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(
      Effect.provide(
        Layer.provide(
          AdoptionPreview.layer,
          dependencies({
            _tag: "Missing",
            evidence: {
              source: { ...input.source, providerSessionId: "different-session" },
              method: "complete-coverage",
              complete: true,
            },
          }),
        ),
      ),
    );
    assert.deepEqual(result, {
      _tag: "SourceIncomplete",
      reason: "session-metadata-unresolved",
    });
  }),
);

it.effect("returns ambiguity and does not resolve the snapshot", () =>
  Effect.gen(function* () {
    let snapshotLookups = 0;
    const deps = Layer.mergeAll(
      Layer.succeed(ProjectService.ProjectService, {
        getById: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]),
      Layer.succeed(AdoptionPreview.ExactSourceSessionResolver, {
        resolveExact: () => Effect.succeed({ _tag: "Ambiguous" as const, matchCount: 2 }),
      }),
      Layer.succeed(AdoptionPreview.TrustedAdoptionSnapshotResolver, {
        resolve: () => {
          snapshotLookups += 1;
          return Effect.succeed(snapshotFacts);
        },
      }),
    );
    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(Effect.provide(Layer.provide(AdoptionPreview.layer, deps)));
    assert.deepEqual(result, { _tag: "SourceAmbiguous", matchCount: 2 });
    assert.equal(snapshotLookups, 0);
  }),
);

it.effect("creates a ready preview from exact source facts and trusted snapshot facts", () =>
  Effect.gen(function* () {
    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(Effect.provide(Layer.provide(AdoptionPreview.layer, dependencies(sourceFound))));
    assert.equal(result._tag, "Ready");
    if (result._tag === "Ready") {
      assert.equal(
        result.preview.sourceNativeSession.nativeSessionId,
        input.source.providerSessionId,
      );
      assert.equal(result.preview.snapshotToken, snapshotFacts.snapshotToken);
      assert.deepEqual(result.preview.baseline, snapshotFacts.baseline);
    }
  }),
);

it.effect("accepts a distinct registered source-base ID for isolated-copy snapshots", () =>
  Effect.gen(function* () {
    const sourceBaseSnapshotId = "source-base-snapshot-1";
    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(
      Effect.provide(
        Layer.provide(
          AdoptionPreview.layer,
          dependencies(sourceFound, {
            ...snapshotFacts,
            baseline: {
              _tag: "SourceSessionBase",
              snapshotId: sourceBaseSnapshotId,
              fingerprint: "baseline-fingerprint",
              workspaceId: "workspace-1",
            },
          }),
        ),
      ),
    );
    assert.equal(result._tag, "Ready");
    if (result._tag === "Ready") {
      assert.equal(result.preview.snapshotId, "snapshot-1");
      assert.deepEqual(result.preview.baseline, {
        _tag: "SourceSessionBase",
        snapshotId: sourceBaseSnapshotId,
        fingerprint: "baseline-fingerprint",
        workspaceId: "workspace-1",
      });
    }
  }),
);

it.effect("accepts isolated-copy baselines from a different source workspace", () =>
  Effect.gen(function* () {
    const sourceWorkspaceId = "source-workspace-1";
    const destinationWorkspaceId = "destination-workspace-1";
    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(
      Effect.provide(
        Layer.provide(
          AdoptionPreview.layer,
          dependencies(sourceFound, {
            ...snapshotFacts,
            sourceWorkspaceId,
            destinationWorkspaceId,
            baseline: {
              _tag: "SourceSessionBase",
              snapshotId: "source-base-snapshot-1",
              fingerprint: "baseline-fingerprint",
              workspaceId: sourceWorkspaceId,
            },
          }),
        ),
      ),
    );
    assert.equal(result._tag, "Ready");
    if (result._tag === "Ready") {
      assert.equal(result.preview.baseline.workspaceId, sourceWorkspaceId);
    }
  }),
);

it.effect("binds patch baselines to the destination workspace", () =>
  Effect.gen(function* () {
    const sourceWorkspaceId = "source-workspace-1";
    const destinationWorkspaceId = "destination-workspace-1";
    const patchInput = { ...input, isolationMode: "patch-to-recipient" as const };
    const recipientBaseline = {
      _tag: "RecipientWorkspace" as const,
      projectId: project.id,
      workspaceId: destinationWorkspaceId,
      workspaceRoot: project.workspaceRoot,
      fingerprint: "recipient-fingerprint",
    };
    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(patchInput);
    }).pipe(
      Effect.provide(
        Layer.provide(
          AdoptionPreview.layer,
          dependencies(sourceFound, {
            ...snapshotFacts,
            isolationMode: "patch-to-recipient",
            sourceWorkspaceId,
            destinationWorkspaceId,
            baseline: recipientBaseline,
          }),
        ),
      ),
    );
    assert.equal(result._tag, "Ready");
    if (result._tag === "Ready") {
      assert.deepEqual(result.preview.baseline, recipientBaseline);
    }
  }),
);

it.effect("fails closed when trusted snapshot facts are bound to different request inputs", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      Effect.gen(function* () {
        const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
        return yield* service.preview(input);
      }).pipe(
        Effect.provide(
          Layer.provide(
            AdoptionPreview.layer,
            dependencies(sourceFound, {
              ...snapshotFacts,
              selectionId: "other-selection",
            }),
          ),
        ),
      ),
    );
    assert.isTrue(Exit.isFailure(result));
  }),
);

it.effect("rejects a snapshot baseline that does not match the requested isolation mode", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      Effect.gen(function* () {
        const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
        return yield* service.preview(input);
      }).pipe(
        Effect.provide(
          Layer.provide(
            AdoptionPreview.layer,
            dependencies(sourceFound, {
              ...snapshotFacts,
              baseline: {
                _tag: "RecipientWorkspace",
                projectId: project.id,
                workspaceId: snapshotFacts.destinationWorkspaceId,
                workspaceRoot: project.workspaceRoot,
                fingerprint: "recipient-fingerprint",
              },
            }),
          ),
        ),
      ),
    );
    assert.isTrue(Exit.isFailure(result));
  }),
);

it.effect("returns ProjectChanged when the trusted baseline workspace differs", () =>
  Effect.gen(function* () {
    const result = yield* Effect.gen(function* () {
      const service = yield* AdoptionPreview.AgentSessionAdoptionPreviewService;
      return yield* service.preview(input);
    }).pipe(
      Effect.provide(
        Layer.provide(
          AdoptionPreview.layer,
          dependencies(sourceFound, {
            ...snapshotFacts,
            baseline: { ...snapshotFacts.baseline, workspaceId: "other-workspace" },
          }),
        ),
      ),
    );
    assert.deepEqual(result, { _tag: "ProjectChanged" });
  }),
);

it.effect.each([
  { field: "provider", session: { ...sourceFound.session, providerId: "pi" } },
  {
    field: "provider instance",
    session: {
      ...sourceFound.session,
      providerInstanceId: ProviderInstanceId.make("codex-other"),
    },
  },
  {
    field: "native session ID",
    session: { ...sourceFound.session, nativeSessionId: "other-session" },
  },
] as const)("rejects a found source with a mismatched $field", ({ session }) =>
  Effect.gen(function* () {
    const result = yield* previewWith({ ...sourceFound, session });
    assert.deepEqual(result, {
      _tag: "SourceIncomplete",
      reason: "identity-mismatch",
    });
  }),
);

it.effect.each([
  { binding: "operation ID", facts: { ...snapshotFacts, operationId: "other-operation" } },
  { binding: "snapshot ID", facts: { ...snapshotFacts, snapshotId: "other-snapshot" } },
  {
    binding: "project ID",
    facts: { ...snapshotFacts, projectId: ProjectId.make("other-project") },
  },
  { binding: "workspace root", facts: { ...snapshotFacts, workspaceRoot: "/workspace/other" } },
] as const)("rejects trusted snapshot facts with a mismatched $binding", ({ facts }) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(previewWith(sourceFound, facts));
    assert.isTrue(Exit.isFailure(result));
    if (Exit.isFailure(result)) {
      assert.deepInclude(Cause.squash(result.cause), {
        _tag: "AdoptionPreviewBindingError",
        reason: "snapshot-binding-mismatch",
      });
    }
  }),
);
