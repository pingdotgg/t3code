import { IssueOperationError } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { SourceControlRequestError } from "../../services/SourceControlApi.ts";
import { readableFailure } from "./quickActions.ts";

describe("readableFailure", () => {
  it("shows an issue tracker's reason without the operation prefix", () => {
    const error = new SourceControlRequestError({
      operation: "commentOnIssue",
      cause: new IssueOperationError({
        operation: "comment",
        detail: "Comments are locked on this issue.",
      }),
    });
    assert.strictEqual(readableFailure(error), "Comments are locked on this issue.");
  });
});
