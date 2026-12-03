import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { repositoryNameFromRemoteUrl } from "./ForgejoSourceControlProvider.ts";
import { ForgejoPullRequestSchema, toForgejoChangeRequest } from "./forgejoPullRequests.ts";

const decodeForgejoPullRequest = Schema.decodeEffect(ForgejoPullRequestSchema);

it.effect("names a mounted server's heads by owner and repository, apart from forks", () =>
  Effect.gen(function* () {
    for (const { owner, repository, isCrossRepository } of [
      { owner: "maria", repository: "maria/project", isCrossRepository: false },
      { owner: "Maria", repository: "Maria/Project", isCrossRepository: false },
      { owner: "reviewer", repository: "reviewer/project", isCrossRepository: true },
    ]) {
      const changeRequest = toForgejoChangeRequest(
        yield* decodeForgejoPullRequest({
          number: 42,
          title: "Greeting",
          html_url: "https://forgejo.example/forgejo/maria/project/pulls/42",
          state: "open",
          merged: false,
          base: {
            ref: "main",
            sha: "base",
            repo: { full_name: "maria/project", owner: { login: "maria" } },
          },
          head: {
            ref: "greeting",
            sha: "head",
            repo: { full_name: repository, owner: { login: owner } },
          },
        }),
      );
      expect(changeRequest).toMatchObject({
        headRefName: "greeting",
        isCrossRepository,
        headRepositoryNameWithOwner: repository,
        headRepositoryOwnerLogin: owner,
      });
      expect(
        repositoryNameFromRemoteUrl(`https://forgejo.example/forgejo/${owner}/project.git`),
      ).toBe(`${owner}/project`);
    }
    expect(repositoryNameFromRemoteUrl("git@forgejo.example:maria/project.git")).toBe(
      "maria/project",
    );
  }),
);

it.effect("treats a deleted fork as cross-repository", () =>
  Effect.gen(function* () {
    const changeRequest = toForgejoChangeRequest(
      yield* decodeForgejoPullRequest({
        number: 42,
        title: "PR from deleted fork",
        html_url: "https://forgejo.example/maria/project/pulls/42",
        state: "closed",
        merged: true,
        base: {
          ref: "main",
          sha: "base",
          repo: { full_name: "maria/project", owner: { login: "maria" } },
        },
        head: { ref: "refs/pull/42/head", label: "feature", sha: "head", repo: null },
      }),
    );
    expect(changeRequest).toMatchObject({
      headRefName: "refs/pull/42/head",
      isCrossRepository: true,
      headRepositoryNameWithOwner: null,
      headRepositoryOwnerLogin: null,
    });
  }),
);
