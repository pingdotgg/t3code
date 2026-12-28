import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  applyProposal,
  generateProposal,
  preflight,
  readSrp,
  validateSrp,
} from "./engine.ts";

const forkRoot = fileURLToPath(new URL("../../..", import.meta.url));

const fixtureRepo = (): string => {
  const root = mkdtempSync(join(tmpdir(), "srp-engine-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture-monorepo",
      scripts: { build: "make build", test: "make test" },
    }),
  );
  writeFileSync(join(root, "AGENTS.md"), "# Fixture\nRead me first.\n");
  writeFileSync(join(root, "LICENSE"), "MIT\n");
  mkdirSync(join(root, "packages", "contracts"), { recursive: true });
  writeFileSync(
    join(root, "packages", "contracts", "package.json"),
    JSON.stringify({ name: "@fixture/contracts", exports: { ".": "./src/index.ts" } }),
  );
  mkdirSync(join(root, "apps", "server"), { recursive: true });
  writeFileSync(
    join(root, "apps", "server", "package.json"),
    JSON.stringify({
      name: "@fixture/server",
      dependencies: { "@fixture/contracts": "workspace:*" },
    }),
  );
  return root;
};

describe("srp-engine", () => {
  it("generates a proposal for the fork itself with provenance and unknowns", () => {
    const proposal = generateProposal(forkRoot);
    const paths = Object.keys(proposal.files);
    expect(paths).toContain(".srp/manifest.yaml");
    expect(paths).toContain(".srp/identity/server.json");
    expect(paths).toContain(".srp/contracts/contracts.json");
    const contract = JSON.parse(proposal.files[".srp/contracts/contracts.json"] ?? "{}") as {
      compatibility: string;
      consumers: string[];
      provenance: { source: string };
    };
    expect(contract.compatibility).toBe("unknown");
    expect(contract.consumers.length).toBeGreaterThan(0);
    expect(contract.provenance.source).toBe("packages/contracts/package.json");
    expect(proposal.unknowns.length).toBeGreaterThan(0);
    expect(proposal.evidence.agentDocs).toContain("AGENTS.md");
  });

  it("applies to a fixture repo and validates ok, then is idempotent", () => {
    const root = fixtureRepo();
    const proposal = generateProposal(root);
    expect(() => applyProposal(root, proposal, { approved: false })).toThrow();
    const first = applyProposal(root, proposal, { approved: true });
    expect(first.written.length).toBeGreaterThan(0);
    expect(first.conflicts).toEqual([]);
    const validation = validateSrp(root);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(validation.warnings.length).toBeGreaterThan(0);
    const second = applyProposal(root, generateProposal(root), { approved: true });
    expect(second.written).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(readSrp(root).status).toBe("declared");
  });

  it("preserves human edits as conflicts instead of overwriting", () => {
    const root = fixtureRepo();
    applyProposal(root, generateProposal(root), { approved: true });
    const identityPath = join(root, ".srp", "identity", "server.json");
    writeFileSync(identityPath, '{"identity":"urn:srp:example.com:component:fixture/server","name":"human"}\n');
    const result = applyProposal(root, generateProposal(root), { approved: true });
    expect(result.conflicts).toContain(".srp/identity/server.json");
    expect(readFileSync(identityPath, "utf8")).toContain('"human"');
  });

  it("preflight warns on a declared contract path without a System Change, quiet with one", () => {
    const root = fixtureRepo();
    applyProposal(root, generateProposal(root), { approved: true });
    const warned = preflight(root, ["packages/contracts/src/index.ts"]);
    expect(warned.touchedContracts.length).toBe(1);
    expect(warned.warnings.length).toBe(1);
    mkdirSync(join(root, ".srp", "changes"), { recursive: true });
    writeFileSync(
      join(root, ".srp", "changes", "add-field.json"),
      JSON.stringify({
        identity: "urn:srp:srp.example.org:system-change:fixture-monorepo/add-field",
        title: "Add optional field",
        affects: warned.touchedContracts,
        compatibility: "compatible",
        rollback: "Remove the field.",
      }),
    );
    const quiet = preflight(root, ["packages/contracts/src/index.ts"]);
    expect(quiet.warnings).toEqual([]);
    expect(quiet.coveredBy.length).toBe(1);
  });

  it("reports no declaration for a repo without .srp/", () => {
    const root = fixtureRepo();
    expect(readSrp(root).status).toBe("no-declaration");
    expect(preflight(root, ["packages/contracts/src/index.ts"]).status).toBe("no-declaration");
    expect(validateSrp(root).ok).toBe(false);
  });

  it("reads the fork overlay: 4 contracts, explicit unknowns", () => {
    const read = readSrp(forkRoot);
    expect(read.status).toBe("declared");
    expect(read.contracts.length).toBe(4);
    expect(read.unknowns.length).toBeGreaterThanOrEqual(6);
    const validation = validateSrp(forkRoot);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
  });
});
