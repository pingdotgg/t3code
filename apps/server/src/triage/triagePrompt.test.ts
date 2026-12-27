// oxlint-disable effecttsgo/node-builtin-import -- reads the repository playbook synchronously to compare it with the bundled copy
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { CABRICODE_TRIAGE_PLAYBOOK, TRIAGE_PLAYBOOK } from "./triagePrompt.ts";

it("stays byte-identical to .github/triage/PLAYBOOK.md", () => {
  // Older releases fetch the repository playbook.
  const canonicalPath = NodePath.join(
    import.meta.dirname,
    "../../../../.github/triage/PLAYBOOK.md",
  );
  assert.equal(TRIAGE_PLAYBOOK, NodeFS.readFileSync(canonicalPath, "utf8"));
});

it("never sends a session to T3 Code's repository or services", () => {
  assert.notMatch(CABRICODE_TRIAGE_PLAYBOOK, /pingdotgg|t3\.codes|T3 Code|newer playbook/);
  assert.include(CABRICODE_TRIAGE_PLAYBOOK, "repos/ElCabrii/CabriCode --jq");
  assert.include(CABRICODE_TRIAGE_PLAYBOOK, "## 4. Get the source");
});
