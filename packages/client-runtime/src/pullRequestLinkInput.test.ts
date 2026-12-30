import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import { sourceControlClients } from "./sourceControlClients.ts";

import {
  parsePullRequestReference,
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "./pullRequestLinkInput.ts";

const changeRequestWebUrl = (kind: string, host: string, repository: string, number: number) =>
  sourceControlClients.get(kind).changeRequestUrl({ host, repository, number });

const project = {
  host: "github.com",
  repository: "acme/web",
  terminology: sourceControlClients.get("github").changeRequest,
  webUrl: (number: number) => changeRequestWebUrl("github", "github.com", "acme/web", number),
};

describe("resolveLinkPullRequestInput", () => {
  it.each(["git.cafe"])("canonicalizes both GitCafe routes on %s", (host) => {
    for (const [repository, route] of [
      ["web", "pull"],
      ["web", "pulls"],
      ["pull", "pull"],
      ["pull", "pulls"],
      ["pulls", "pull"],
      ["pulls", "pulls"],
    ]) {
      const url = `https://${host}/acme/${repository}/${route}/42`;
      expect(
        sourceControlClients.get("gitcafe").parseChangeRequestUrl(new URL(url)),
      ).not.toBeNull();
      expect(parsePullRequestReference(url)).toBe(url);
      expect(
        resolveLinkPullRequestInput({ reference: url, project: null, hasProject: () => true }),
      ).toEqual({
        link: {
          host,
          repository: `acme/${repository}`,
          number: 42,
          url: `https://${host}/acme/${repository}/pulls/42`,
        },
      });
    }
  });

  it.each([
    ["https://bitbucket.org/acme/web/pull-requests/42", "bitbucket.org"],
    ["https://github.acme.test/acme/web/pull/42", "github.acme.test"],
    ["https://git.acme.test/acme/web/-/merge_requests/42", "git.acme.test"],
  ])("links supported host URL %s without a thread project", (url, host) => {
    expect(
      resolveLinkPullRequestInput({
        reference: ` ${url} `,
        project: null,
        hasProject: (candidate) => candidate.host === host,
      }),
    ).toEqual({ link: { host, repository: "acme/web", number: 42, url } });
  });

  it("validates the full Azure repository when resolving a browser URL", () => {
    const hasProject = (reference: { host: string; repository: string }) =>
      reference.host === "dev.azure.com" && reference.repository === "org-a/project/_git/web";
    expect(
      resolveLinkPullRequestInput({
        reference: "https://dev.azure.com/org-a/project/_git/web/pullrequest/42",
        project: null,
        hasProject,
      }),
    ).toMatchObject({ link: { repository: "org-a/project/_git/web", number: 42 } });
    expect(
      resolveLinkPullRequestInput({
        reference: "https://dev.azure.com/org-b/project/_git/web/pullrequest/42",
        project: null,
        hasProject,
      }),
    ).toMatchObject({ error: expect.stringContaining("org-b/project/_git/web") });
  });

  it("resolves a bare number against the thread's own repository", () => {
    expect(
      resolveLinkPullRequestInput({ reference: "#42", project, hasProject: () => true }),
    ).toEqual({
      link: {
        host: "github.com",
        repository: "acme/web",
        number: 42,
        url: "https://github.com/acme/web/pull/42",
      },
    });
  });

  it("links a URL from another repository on a host with a project", () => {
    expect(
      resolveLinkPullRequestInput({
        reference: "https://github.com/acme/api/pull/7",
        project,
        hasProject: (reference) => reference.host === "github.com",
      }),
    ).toEqual({
      link: {
        host: "github.com",
        repository: "acme/api",
        number: 7,
        url: "https://github.com/acme/api/pull/7",
      },
    });
  });

  it("refuses a URL on a host nothing is checked out from", () => {
    const result = resolveLinkPullRequestInput({
      reference: "https://gitlab.com/acme/api/-/merge_requests/7",
      project,
      hasProject: () => false,
    });
    expect(result).toMatchObject({ error: expect.stringContaining("gitlab.com") });
  });

  it.each([
    ["http://git.example.test:3000/acme/web/pulls/12", "git.example.test:3000", "acme/web", 12],
    [
      "http://scm.example.test:8080/tfs/Collection/Project/_git/Repo/pullrequest/124",
      "scm.example.test:8080",
      "tfs/collection/project/_git/repo",
      124,
    ],
    [
      "http://stash.example.test:7990/projects/ACME/repos/web/pull-requests/7",
      "stash.example.test:7990",
      "acme/web",
      7,
    ],
  ])("preserves port authority for self-hosted URL %s", (url, host, repository, number) => {
    expect(
      resolveLinkPullRequestInput({
        reference: url,
        project: null,
        hasProject: (candidate) => candidate.host === host,
      }),
    ).toEqual({
      link: { host, repository, number, url },
    });
    expect(
      resolveLinkPullRequestInput({
        reference: url,
        project: null,
        hasProject: () => false,
      }),
    ).toMatchObject({ error: expect.stringContaining(`${host}/${repository}`) });
  });

  it("preserves port authority when resolving a bare number on a self-hosted project", () => {
    const identity = {
      canonicalKey: "git.example.test/acme/web",
      provider: SourceControlProviderKind.make("forgejo"),
      displayName: "acme/web",
      webUrl: "http://git.example.test:3000/acme/web",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "http://git.example.test:3000/acme/web.git",
      },
    } satisfies RepositoryIdentity;
    const selfHostedProject = pullRequestLinkProject(identity);
    expect(selfHostedProject?.host).toBe("git.example.test:3000");
    expect(
      resolveLinkPullRequestInput({
        reference: "#12",
        project: selfHostedProject,
        hasProject: () => true,
      }),
    ).toEqual({
      link: {
        host: "git.example.test:3000",
        repository: "acme/web",
        number: 12,
        url: "http://git.example.test:3000/acme/web/pulls/12",
      },
    });
  });
});

describe("parsePullRequestReference", () => {
  it("accepts gh pr checkout commands with raw numbers", () => {
    expect(parsePullRequestReference("gh pr checkout 42")).toBe("42");
    expect(parsePullRequestReference("gh pr co 42")).toBe("42");
    expect(parsePullRequestReference("gh co 42")).toBe("42");
  });

  it("accepts cafe pr checkout commands with numbers and GitCafe URLs", () => {
    expect(parsePullRequestReference("cafe pr checkout #42")).toBe("42");
    expect(parsePullRequestReference("cafe pr checkout https://git.cafe/acme/api/pulls/7")).toBe(
      "https://git.cafe/acme/api/pulls/7",
    );
  });

  it("accepts fj pr checkout commands", () => {
    expect(parsePullRequestReference("fj pr checkout 42")).toBe("42");
  });

  it("accepts Azure DevOps Server pull request URLs on any host", () => {
    const url = "http://scm.example.test:8080/tfs/Collection/Project/_git/Repo/pullrequest/124";
    expect(parsePullRequestReference(url)).toBe(url);
    expect(
      parsePullRequestReference("https://dev.azure.com/acme/project/_git/repo/pullrequest/0"),
    ).toBeNull();
  });

  it("rejects non-pull-request input", () => {
    expect(parsePullRequestReference("feature/my-branch")).toBeNull();
  });

  it.each([
    "#0",
    "gh pr checkout 0",
    "9007199254740992",
    "https://github.com/acme/web/pull/0",
    "https://gitlab.com/acme/web/-/merge_requests/0",
  ])("rejects %s, which names no pull request", (input) => {
    expect(parsePullRequestReference(input)).toBeNull();
  });

  it("accepts the largest safe pull request number", () => {
    expect(parsePullRequestReference("9007199254740991")).toBe("9007199254740991");
  });
});
