// SRP engine demo — unofficial fork addition.
// SRP created by Marcus Frossard Teixeira (CC BY 4.0 / Apache-2.0).
// Usage: node packages/srp-engine/demo/demo.mjs [repository-path]
// Without a path it builds a small sample monorepo in a temp folder.
// It generates a proposal, applies it with explicit approval (this demo
// run is the approval), validates, then preflights a contract-touching
// change. Nothing outside the target repository's .srp/ is written.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyProposal,
  buildAgentContext,
  generateProposal,
  preflight,
  validateSrp,
} from "../src/engine.ts";

const sampleRepo = () => {
  const root = mkdtempSync(join(tmpdir(), "srp-demo-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "demo-monorepo", scripts: { build: "make build", test: "make test" } }),
  );
  writeFileSync(join(root, "AGENTS.md"), "# Demo\nRead me first.\n");
  writeFileSync(join(root, "LICENSE"), "MIT\n");
  mkdirSync(join(root, "packages", "contracts"), { recursive: true });
  writeFileSync(
    join(root, "packages", "contracts", "package.json"),
    JSON.stringify({ name: "@demo/contracts", exports: { ".": "./src/index.ts" } }),
  );
  mkdirSync(join(root, "apps", "server"), { recursive: true });
  writeFileSync(
    join(root, "apps", "server", "package.json"),
    JSON.stringify({ name: "@demo/server", dependencies: { "@demo/contracts": "workspace:*" } }),
  );
  return root;
};

const root = process.argv[2] ?? sampleRepo();
console.log(`Repository: ${root}\n`);

console.log("== Agent context before generation ==");
console.log(buildAgentContext(root).text, "\n");

const proposal = generateProposal(root);
console.log("== Proposal ==");
console.log(`Repository identity: ${proposal.repositoryId}`);
for (const file of Object.keys(proposal.files)) console.log(`  ${file}`);
console.log(`Formal unknowns: ${proposal.unknowns.length}`);
for (const unknown of proposal.unknowns) console.log(`  - ${unknown.question}`);

const applied = applyProposal(root, proposal, { approved: true });
console.log("\n== Apply (explicit approval) ==");
console.log(`written=${applied.written.length} unchanged=${applied.unchanged.length} conflicts=${applied.conflicts.length} stale=${applied.stale.length}`);

const again = applyProposal(root, generateProposal(root), { approved: true });
console.log(`Second run (idempotent): written=${again.written.length} unchanged=${again.unchanged.length}`);

const validation = validateSrp(root);
console.log("\n== Validation ==");
console.log(`ok=${validation.ok} filesChecked=${validation.filesChecked} errors=${validation.errors.length} warnings=${validation.warnings.length}`);
for (const warning of validation.warnings) console.log(`  warning: ${warning}`);

console.log("\n== Agent context after generation ==");
console.log(buildAgentContext(root).text);

const contractPath = Object.keys(proposal.files).find((f) => f.startsWith(".srp/contracts/"));
if (contractPath) {
  const record = JSON.parse(
    (await import("node:fs")).readFileSync(join(root, contractPath), "utf8"),
  );
  const touched = `${record.paths[0]}src/index.ts`;
  const result = preflight(root, [touched]);
  console.log("\n== Preflight ==");
  console.log(`Changed: ${touched}`);
  for (const warning of result.warnings) console.log(`  warning (${warning.severity}): ${warning.evidence}`);
  if (result.warnings.length === 0) console.log("  no warnings");
}
