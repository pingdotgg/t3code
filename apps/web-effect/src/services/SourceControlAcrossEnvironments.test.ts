import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { issueListErrors } from "./SourceControlAcrossEnvironments.ts";

it("shows a repository's issue errors once when two environments hold it", () => {
  const repository = "github.com/acme/api";
  // A fork fails its own and its upstream's scope separately.
  const failing = (projectId: string) => ({
    errors: ["api (me/api)", "api (acme/api)"].map((projectTitle) => ({
      projectId: ProjectId.make(projectId),
      projectTitle,
      repository,
      message: "Repository not found.",
    })),
  });
  const errors = issueListErrors([
    { environmentId: EnvironmentId.make("env-1"), value: failing("api") },
    { environmentId: EnvironmentId.make("env-2"), value: failing("other") },
  ]);
  assert.deepStrictEqual(
    errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ["api (me/api): Repository not found.", "api (acme/api): Repository not found."],
  );
});
