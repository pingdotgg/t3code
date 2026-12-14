import { describe, expect, it } from "vite-plus/test";

import { gitLabUploadApiRequest } from "./gitLabMedia.ts";

const SECRET = "0123456789abcdef0123456789abcdef";
const path = (repository: string) =>
  `projects/${encodeURIComponent(repository)}/uploads/${SECRET}/shot.png`;

describe("gitLabUploadApiRequest", () => {
  it.each([
    {
      name: "leaves the host to glab when the web host is not the remote's",
      url: `https://gitlab.lan/group/app/uploads/${SECRET}/shot.png`,
      remotes: ["git@10.0.0.5:group/app.git"],
      expected: { path: path("group/app") },
    },
    {
      name: "matches a project whatever its case",
      url: `https://code.acme.test/Group/Sub/App/uploads/${SECRET}/shot.png`,
      remotes: ["git@github.com:owner/repo.git", "ssh://git@code-alias/group/sub/app.git"],
      expected: { path: path("Group/Sub/App") },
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
      name: "refuses a path on a host that is not known to be GitLab",
      url: `https://github.com/owner/repo/wiki/uploads/${SECRET}/shot.png`,
      remotes: ["https://github.com/owner/repo.git"],
      expected: null,
    },
  ])("$name", ({ url, remotes, expected }) => {
    expect(gitLabUploadApiRequest(url, remotes)).toEqual(expected);
  });
});
