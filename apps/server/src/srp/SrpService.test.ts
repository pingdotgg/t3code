import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Cause from "effect/Cause";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as SrpService from "./SrpService.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(TestClock.layer()),
  Layer.provideMerge(SrpService.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeFixtureRepo = Effect.fn("makeFixtureRepo")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-srp-" });
  yield* fileSystem.writeFileString(
    path.join(root, "package.json"),
    JSON.stringify({ name: "fixture-monorepo", scripts: { test: "make test" } }),
  );
  yield* fileSystem.makeDirectory(path.join(root, "packages", "contracts"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(root, "packages", "contracts", "package.json"),
    JSON.stringify({ name: "@fixture/contracts", exports: { ".": "./src/index.ts" } }),
  );
  yield* fileSystem.makeDirectory(path.join(root, "apps", "server"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(root, "apps", "server", "package.json"),
    JSON.stringify({
      name: "@fixture/server",
      dependencies: { "@fixture/contracts": "workspace:*" },
    }),
  );
  return root;
});

it.layer(layerTest)("SrpService", (it) => {
  describe("native SRP flow", () => {
    it.effect("reports no declaration, then generates, applies on approval and preflights", () =>
      Effect.gen(function* () {
        const srp = yield* SrpService.SrpService;
        const root = yield* makeFixtureRepo();

        const before = yield* srp.projectState(root);
        expect(before.status).toBe("no-declaration");
        const contextBefore = yield* srp.agentContext(root);
        expect(contextBefore.text).toContain("Absence is not permission");

        const proposal = yield* srp.generate(root);
        const refused = yield* Effect.exit(
          srp.apply({ repositoryRoot: root, proposal, approved: false }),
        );
        expect(refused._tag).toBe("Failure");

        const applied = yield* srp.apply({ repositoryRoot: root, proposal, approved: true });
        expect(applied.written.length).toBeGreaterThan(0);
        expect(applied.conflicts).toEqual([]);

        const validation = yield* srp.validate(root);
        expect(validation.ok).toBe(true);

        const after = yield* srp.projectState(root);
        expect(after.status).toBe("declared");
        expect(after.contracts.length).toBe(1);
        expect(after.contracts[0]?.compatibility).toBe("unknown");
        expect(after.unknowns.length).toBeGreaterThan(0);

        const contextAfter = yield* srp.agentContext(root);
        expect(contextAfter.text).toContain("Discovering is not authorizing");

        const preflight = yield* srp.preflightDiff({
          repositoryRoot: root,
          diff: "diff --git a/packages/contracts/src/index.ts b/packages/contracts/src/index.ts\n+++ b/packages/contracts/src/index.ts\n",
        });
        expect(preflight.warnings.length).toBe(1);
      }),
    );
  });
  describe("held proposals", () => {
    it.effect("refuses to apply without approval and writes nothing", () =>
      Effect.gen(function* () {
        const srp = yield* SrpService.SrpService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeFixtureRepo();

        const proposal = yield* srp.generateProposal(root);
        expect(proposal.files.length).toBeGreaterThan(0);
        expect(proposal.files.map((file) => file.path)).toContain(".srp/manifest.yaml");
        expect(proposal.unknowns.length).toBeGreaterThan(0);
        expect(yield* fileSystem.exists(path.join(root, ".srp"))).toBe(false);

        const refused = yield* Effect.exit(
          srp.applyProposal({ proposalId: proposal.proposalId, approved: false }),
        );
        expect(refused._tag).toBe("Failure");
        if (refused._tag === "Failure") {
          expect(Cause.squash(refused.cause)).toBeInstanceOf(
            SrpService.SrpProposalNotApprovedError,
          );
        }
        expect(yield* fileSystem.exists(path.join(root, ".srp"))).toBe(false);
        expect((yield* srp.projectState(root)).status).toBe("no-declaration");

        // A refusal is not a consumption: approval afterwards still applies.
        const outcome = yield* srp.applyProposal({
          proposalId: proposal.proposalId,
          approved: true,
        });
        expect(outcome.written.length).toBeGreaterThan(0);
        expect(outcome.validation.ok).toBe(true);
        expect(outcome.state.status).toBe("declared");
        expect(outcome.state.repositoryId).toBe(proposal.repositoryId);
      }),
    );

    it.effect("errors clearly for an unknown proposal id", () =>
      Effect.gen(function* () {
        const srp = yield* SrpService.SrpService;
        const refused = yield* Effect.exit(
          srp.applyProposal({ proposalId: "no-such-proposal", approved: true }),
        );
        expect(refused._tag).toBe("Failure");
        if (refused._tag === "Failure") {
          const error = Cause.squash(refused.cause);
          expect(error).toBeInstanceOf(SrpService.SrpProposalNotFoundError);
          expect(error instanceof Error ? error.message : "").toContain("unknown or has expired");
        }
      }),
    );

    it.effect("does not let a proposal apply twice", () =>
      Effect.gen(function* () {
        const srp = yield* SrpService.SrpService;
        const root = yield* makeFixtureRepo();

        const proposal = yield* srp.generateProposal(root);
        const outcome = yield* srp.applyProposal({
          proposalId: proposal.proposalId,
          approved: true,
        });
        expect(outcome.state.status).toBe("declared");

        const replayed = yield* Effect.exit(
          srp.applyProposal({ proposalId: proposal.proposalId, approved: true }),
        );
        expect(replayed._tag).toBe("Failure");
        if (replayed._tag === "Failure") {
          expect(Cause.squash(replayed.cause)).toBeInstanceOf(SrpService.SrpProposalNotFoundError);
        }
      }),
    );
    it.effect("expires a proposal left unreviewed", () =>
      Effect.gen(function* () {
        const srp = yield* SrpService.SrpService;
        const root = yield* makeFixtureRepo();

        const proposal = yield* srp.generateProposal(root);
        yield* TestClock.adjust("31 minutes");

        const refused = yield* Effect.exit(
          srp.applyProposal({ proposalId: proposal.proposalId, approved: true }),
        );
        expect(refused._tag).toBe("Failure");
        if (refused._tag === "Failure") {
          expect(Cause.squash(refused.cause)).toBeInstanceOf(SrpService.SrpProposalNotFoundError);
        }
        expect((yield* srp.projectState(root)).status).toBe("no-declaration");
      }),
    );
  });
});
