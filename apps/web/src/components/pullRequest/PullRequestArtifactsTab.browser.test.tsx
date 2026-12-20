import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, type PullRequestRef } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { render } from "../../../test/render";
import PullRequestArtifactsTab from "./PullRequestArtifactsTab";

const environmentId = EnvironmentId.make("local");
const reference: PullRequestRef = {
  projectId: ProjectId.make("project"),
  repository: "owner/repo",
  number: 1,
};

it("resolves a relative link in a Markdown artifact against the artifact URL", async () => {
  const artifacts = "https://github.com/owner/repo/pull/1/artifacts";
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        pullRequestEnvironment.artifacts({
          environmentId,
          input: { ...reference, page: 1, headSha: "head" },
        }),
        AsyncResult.success({
          items: [
            {
              number: 7,
              name: "Report",
              author: null,
              commitSha: null,
              markdown: "[Details](./details.html)",
            },
          ],
          hasNextPage: false,
        } as never),
      ),
    ],
  });
  await using screen = await render(
    <RegistryContext value={registry}>
      <PullRequestArtifactsTab
        active
        refreshRef={{ current: null }}
        environmentId={environmentId}
        reference={reference}
        headSha="head"
        cwd="/repo"
        host={{ url: artifacts, openLabel: "Open on GitHub", threadRef: null }}
      />
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: /Report/ }).click();
  await expect
    .element(screen.getByRole("link", { name: "Details" }))
    .toHaveAttribute("href", `${artifacts}/details.html`);
});
