import { describe, expect, it } from "vite-plus/test";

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
      expected: { path: path("group/app"), host: "10.0.0.5", unconfirmed: true },
    },
    {
      name: "matches a project whatever its case",
      url: `https://code.acme.test/Group/Sub/App/uploads/${SECRET}/shot.png`,
      remotes: ["git@github.com:owner/repo.git", "ssh://git@code-alias/group/sub/app.git"],
      expected: { path: path("Group/Sub/App"), host: "code-alias", unconfirmed: true },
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
      name: "takes no other forge's remote for GitLab unless glab has a login there",
      url: `https://cdn.example.org/acme/app/uploads/${SECRET}/shot.png`,
      remotes: ["git@github.com:acme/app.git"],
      expected: { path: path("acme/app"), host: "github.com", unconfirmed: true },
    },
  ])("$name", ({ url, remotes, expected }) => {
    expect(gitLabUploadApiRequest(url, remotes)).toEqual(expected);
  });
});
