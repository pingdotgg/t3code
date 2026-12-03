import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import { actionSuccess, changeRequestTerm } from "./presentation.ts";

it("each host's change requests are worded as that host words them", () => {
  assert.strictEqual(changeRequestTerm(SourceControlProviderKind.make("gitlab")), "mr");
  assert.strictEqual(changeRequestTerm(SourceControlProviderKind.make("github")), "pr");
  assert.strictEqual(changeRequestTerm(undefined), "pr");
  assert.strictEqual(
    mFallback(actionSuccess("close", changeRequestTerm(SourceControlProviderKind.make("gitlab")))),
    "Merge request closed",
  );
});
