import { assert, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { formatReleaseSummary } from "./generate-release-notes.ts";

const commit = (subject: string) => ({ subject, authorName: "Ada" });

it("leaves mobile-only fixes out of the remaining count", () => {
  const summary = formatReleaseSummary(
    [
      commit("feat(web): add thing (#1)"),
      commit("fix(mobile): mobile only (#2)"),
      commit("perf(ios,android): mobile only (#3)"),
      commit("fix(web,mobile): shared (#4)"),
      commit("fix: unscoped (#5)"),
      commit("fix(mobile-nitro): mobile only (#6)"),
    ],
    [{ label: "Thing", detail: "Users can do the thing.", commits: [1] }],
  );

  assert.deepStrictEqual(
    summary,
    Option.some("- **Thing.** Users can do the thing.\n\n### Plus 2 more bug fixes."),
  );
});
