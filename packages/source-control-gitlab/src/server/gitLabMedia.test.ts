import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabMedia from "./gitLabMedia.ts";
import { gitLabUploadApiRequest } from "./gitLabMedia.ts";

const SECRET = "0123456789abcdef0123456789abcdef";
const path = (repository: string) =>
  `projects/${encodeURIComponent(repository)}/uploads/${SECRET}/shot.png`;

describe("gitLabUploadApiRequest", () => {
  it.each([
    {
      name: "asks the remote's host when the web host is another",
      url: `https://gitlab.lan/group/app/uploads/${SECRET}/shot.png?v=1`,
      remotes: ["git@10.0.0.5:group/app.git"],
      expected: { path: path("group/app"), host: "10.0.0.5", project: "projects/group%2Fapp" },
    },
    {
      name: "matches a project whatever its case",
      url: `https://code.acme.test/Group/Sub/App/uploads/${SECRET}/shot.png`,
      remotes: ["git@github.com:owner/repo.git", "ssh://git@code-alias/group/sub/app.git"],
      expected: {
        path: path("Group/Sub/App"),
        host: "code-alias",
        project: "projects/Group%2FSub%2FApp",
      },
    },
    {
      name: "reads another project on a GitLab host the checkout pushes to",
      url: `https://gitlab.com/upstream/app/uploads/${SECRET}/shot.png`,
      remotes: ["git@altssh.gitlab.com:fork/app.git"],
      expected: { path: path("upstream/app"), host: "gitlab.com" },
    },
    {
      name: "refuses a host and project the checkout does not name",
      url: `https://evil.example/other/app/uploads/${SECRET}/shot.png`,
      remotes: ["git@gitlab.com:group/app.git"],
      expected: null,
    },
    {
      name: "leaves another host with the project's path to the project's own web address",
      url: `https://cdn.example.org/acme/app/uploads/${SECRET}/shot.png`,
      remotes: ["git@gitlab.com:acme/app.git"],
      expected: { path: path("acme/app"), host: "gitlab.com", project: "projects/acme%2Fapp" },
    },
  ])("$name", ({ url, remotes, expected }) => {
    expect(gitLabUploadApiRequest(url, remotes)).toEqual(expected);
  });
});

describe("GitLabMedia.acceptsMedia", () => {
  const accepts = (remoteUrl: string, projectWebUrl: string, url: string) =>
    Effect.gen(function* () {
      const media = yield* GitLabMedia.make;
      return yield* media.acceptsMedia({ cwd: "/repo", url });
    }).pipe(
      Effect.provide(
        GitLabCli.layer.pipe(
          Layer.provideMerge(
            TestSourceControlHost.layer({
              // `glab` is signed in and reads the project on the remote's host.
              process: {
                run: () =>
                  Effect.succeed(
                    TestSourceControlHost.processOutput(JSON.stringify({ web_url: projectWebUrl })),
                  ),
              },
              git: {
                remotes: () =>
                  Effect.succeed(
                    Effect.succeed({
                      remotes: [
                        { name: "origin", url: remoteUrl, pushUrl: Option.none(), isPrimary: true },
                      ],
                      freshness: {
                        source: "live-local" as const,
                        observedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
                        expiresAt: Option.none(),
                      },
                    }),
                  ),
              },
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

  it.effect("takes a project's upload only at the project's own web address", () =>
    Effect.gen(function* () {
      expect(
        yield* accepts(
          "git@10.0.0.5:group/app.git",
          "https://gitlab.lan/Group/App",
          `https://gitlab.lan/group/app/uploads/${SECRET}/shot.png`,
        ),
      ).toBe(true);
      // A signed-in remote with the same project path says nothing about another host's image.
      expect(
        yield* accepts(
          "git@gitlab.com:acme/app.git",
          "https://gitlab.com/acme/app",
          `https://cdn.example.org/acme/app/uploads/${SECRET}/shot.png`,
        ),
      ).toBe(false);
    }),
  );
});
