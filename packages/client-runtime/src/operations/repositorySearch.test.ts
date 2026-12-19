import {
  SourceControlProviderKind,
  SourceControlRepositoryListInput,
  SourceControlRepositorySearchInput,
  type SourceControlRepositorySummary,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  deduplicateRepositories,
  extractRepositoryPathFromQuery,
  extractRepositoryTargetFromQuery,
  isDirectRepositoryQuery,
  isRemoteCloneUrl,
  rankRemoteSearchRepositories,
  rankRepositories,
} from "./repositorySearch.ts";

const github = SourceControlProviderKind.make("github");

function makeRepo(
  nameWithOwner: string,
  options?: {
    readonly description?: string | null;
    readonly visibility?: "private" | "public";
    readonly updatedAt?: string | null;
  },
): SourceControlRepositorySummary {
  return {
    provider: github,
    nameWithOwner,
    url: `https://github.com/${nameWithOwner}`,
    sshUrl: `git@github.com:${nameWithOwner}.git`,
    ...(options?.description !== undefined ? { description: options.description } : {}),
    ...(options?.visibility !== undefined ? { visibility: options.visibility } : {}),
    ...(options?.updatedAt !== undefined ? { updatedAt: options.updatedAt } : {}),
  };
}

describe("repositorySearch", () => {
  it("matches single-word and space-separated multi-word queries across separators and camelCase", () => {
    const repositories = [
      makeRepo("SHKinsem/t3code", { description: "AI coding workspace" }),
      makeRepo("SHKinsem/plan-puzzle", {
        description: "Interactive schedule puzzle",
        visibility: "private",
      }),
      makeRepo("SHKinsem/PlanPuzzle", { description: "SwiftUI client" }),
      makeRepo("SHKinsem/my_plan_puzzle", { description: "Python prototype" }),
      makeRepo("SHKinsem/myplanpuzzle", { description: "Legacy archive" }),
      makeRepo("acme/billing-service", { description: "Stripe integration" }),
    ];

    const multiWord = rankRepositories(repositories, "plan puzzle");
    expect(multiWord.map((entry) => entry.repository.nameWithOwner)).toEqual([
      "SHKinsem/plan-puzzle",
      "SHKinsem/PlanPuzzle",
      "SHKinsem/my_plan_puzzle",
      "SHKinsem/myplanpuzzle",
    ]);
    expect(multiWord[0]?.nameRanges.length).toBeGreaterThan(0);

    const singleWord = rankRepositories(repositories, "puzzle");
    expect(singleWord.map((entry) => entry.repository.nameWithOwner)).toEqual([
      "SHKinsem/plan-puzzle",
      "SHKinsem/PlanPuzzle",
      "SHKinsem/my_plan_puzzle",
      "SHKinsem/myplanpuzzle",
    ]);

    const shortWord = rankRepositories(repositories, "t3");
    expect(shortWord.map((entry) => entry.repository.nameWithOwner)).toEqual(["SHKinsem/t3code"]);
  });

  it("matches across owner, repository name, and description", () => {
    const repositories = [
      makeRepo("SHKinsem/plan-puzzle", { description: "Daily constraint solver" }),
      makeRepo("octocat/hello-world", { description: "Sample starter repository" }),
    ];

    expect(
      rankRepositories(repositories, "shkinsem puzzle").map((e) => e.repository.nameWithOwner),
    ).toEqual(["SHKinsem/plan-puzzle"]);
    expect(
      rankRepositories(repositories, "constraint solver").map((e) => e.repository.nameWithOwner),
    ).toEqual(["SHKinsem/plan-puzzle"]);
  });

  it("ranks exact owner/repo and pasted clone URLs first", () => {
    const repositories = [
      makeRepo("SHKinsem/plan-puzzle-v2"),
      makeRepo("SHKinsem/plan-puzzle"),
      makeRepo("other/plan-puzzle"),
    ];

    const byFullPath = rankRepositories(repositories, "SHKinsem/plan-puzzle");
    expect(byFullPath[0]?.repository.nameWithOwner).toBe("SHKinsem/plan-puzzle");
    expect(byFullPath[0]?.exact).toBe(true);

    const byHttpsUrl = rankRepositories(
      repositories,
      "https://github.com/SHKinsem/plan-puzzle.git",
    );
    expect(byHttpsUrl[0]?.repository.nameWithOwner).toBe("SHKinsem/plan-puzzle");
    expect(byHttpsUrl[0]?.exact).toBe(true);

    const bySshUrl = rankRepositories(repositories, "git@github.com:SHKinsem/plan-puzzle.git");
    expect(bySshUrl[0]?.repository.nameWithOwner).toBe("SHKinsem/plan-puzzle");
    expect(bySshUrl[0]?.exact).toBe(true);
  });

  it("supports minor typos when no exact or word-start match exists", () => {
    const repositories = [makeRepo("SHKinsem/plan-puzzle"), makeRepo("acme/web")];
    const results = rankRepositories(repositories, "puzzel");
    expect(results.map((entry) => entry.repository.nameWithOwner)).toEqual([
      "SHKinsem/plan-puzzle",
    ]);
  });

  it("preserves original recency order when query is empty", () => {
    const repositories = [makeRepo("a/recent"), makeRepo("b/older")];
    const results = rankRepositories(repositories, "   ");
    expect(results.map((entry) => entry.repository.nameWithOwner)).toEqual(["a/recent", "b/older"]);
    expect(results.every((entry) => entry.nameRanges.length === 0 && !entry.exact)).toBe(true);
  });

  it("detects direct repository paths and clone URLs accurately", () => {
    expect(isRemoteCloneUrl("https://github.com/SHKinsem/plan-puzzle")).toBe(true);
    expect(isRemoteCloneUrl("git@github.com:SHKinsem/plan-puzzle.git")).toBe(true);
    expect(isRemoteCloneUrl("SHKinsem/plan-puzzle")).toBe(false);

    expect(extractRepositoryPathFromQuery("https://github.com/SHKinsem/plan-puzzle.git")).toBe(
      "SHKinsem/plan-puzzle",
    );
    expect(extractRepositoryPathFromQuery("git@github.com:SHKinsem/plan-puzzle.git")).toBe(
      "SHKinsem/plan-puzzle",
    );
    expect(extractRepositoryPathFromQuery("SHKinsem/plan-puzzle")).toBe("SHKinsem/plan-puzzle");
    expect(extractRepositoryPathFromQuery("group/sub/repo")).toBe("group/sub/repo");
    expect(extractRepositoryPathFromQuery("plan puzzle")).toBeNull();
    expect(extractRepositoryPathFromQuery("SHKinsem/")).toBeNull();

    expect(isDirectRepositoryQuery("SHKinsem/plan-puzzle")).toBe(true);
    expect(isDirectRepositoryQuery("https://github.com/SHKinsem/plan-puzzle")).toBe(true);
    expect(isDirectRepositoryQuery("plan puzzle")).toBe(false);
    expect(isDirectRepositoryQuery("puzzle")).toBe(false);
  });

  it("does not misclassify GitHub search qualifiers as SCP clone URLs or direct repository paths", () => {
    const qualifiers = [
      "org:acme",
      "org:acme puzzle",
      "user:SHKinsem",
      "is:private",
      "in:name puzzle",
      "language:typescript topic:cli",
      "repo:SHKinsem/plan-puzzle",
      "org:acme/team",
    ];
    for (const query of qualifiers) {
      expect(isRemoteCloneUrl(query), `isRemoteCloneUrl(${query})`).toBe(false);
      expect(isDirectRepositoryQuery(query), `isDirectRepositoryQuery(${query})`).toBe(false);
      expect(
        extractRepositoryTargetFromQuery(query),
        `extractRepositoryTargetFromQuery(${query})`,
      ).toBeNull();
    }

    expect(isRemoteCloneUrl("git@github.com:SHKinsem/plan-puzzle.git")).toBe(true);
    expect(isRemoteCloneUrl("git@ghe.corp.com:acme/app.git")).toBe(true);
    expect(isRemoteCloneUrl("git@corp-ssh-alias:acme/app")).toBe(true);
    expect(isRemoteCloneUrl("github.com:SHKinsem/plan-puzzle.git")).toBe(true);
    expect(isRemoteCloneUrl("https://ghe.corp.com/acme/app.git")).toBe(true);
    expect(isRemoteCloneUrl("ssh://git@ghe.corp.com:2222/acme/app.git")).toBe(true);
    expect(isRemoteCloneUrl("https://github.com/SHKinsem/plan-puzzle extra")).toBe(false);
  });

  it("never marks a repository on another host as an exact match for a pasted clone URL", () => {
    const repositories = [
      makeRepo("acme/app", { description: "Public GitHub repo" }),
      makeRepo("SHKinsem/plan-puzzle"),
    ];

    // Cross-host HTTPS, SCP, and host-prefixed paths must not match github.com/acme/app.
    expect(rankRepositories(repositories, "https://ghe.corp.com/acme/app.git")).toEqual([]);
    expect(rankRepositories(repositories, "git@ghe.corp.com:acme/app.git")).toEqual([]);
    expect(rankRepositories(repositories, "ghe.corp.com/acme/app")).toEqual([]);

    // Same-host URLs and hostless owner/repo still match github.com/acme/app as exact.
    const sameHostHttps = rankRepositories(repositories, "https://github.com/acme/app.git");
    expect(sameHostHttps[0]?.repository.nameWithOwner).toBe("acme/app");
    expect(sameHostHttps[0]?.exact).toBe(true);

    const sameHostSsh = rankRepositories(repositories, "git@github.com:acme/app.git");
    expect(sameHostSsh[0]?.repository.nameWithOwner).toBe("acme/app");
    expect(sameHostSsh[0]?.exact).toBe(true);

    const hostless = rankRepositories(repositories, "acme/app");
    expect(hostless[0]?.repository.nameWithOwner).toBe("acme/app");
    expect(hostless[0]?.exact).toBe(true);
  });

  it("enforces schema upper bounds on repository search query length and list/search limits", () => {
    const decodeSearch = Schema.decodeUnknownOption(SourceControlRepositorySearchInput);
    const decodeList = Schema.decodeUnknownOption(SourceControlRepositoryListInput);

    expect(decodeSearch({ provider: "github", query: "a".repeat(256), limit: 100 })._tag).toBe(
      "Some",
    );
    expect(decodeSearch({ provider: "github", query: "a".repeat(257) })._tag).toBe("None");
    expect(decodeSearch({ provider: "github", query: "puzzle", limit: 101 })._tag).toBe("None");
    expect(decodeList({ provider: "github", limit: 100 })._tag).toBe("Some");
    expect(decodeList({ provider: "github", limit: 101 })._tag).toBe("None");
  });

  it("deduplicates incoming remote repositories and retains non-name remote matches", () => {
    const local = [makeRepo("SHKinsem/plan-puzzle")];
    const remote = [
      makeRepo("shkinsem/plan-puzzle"),
      makeRepo("community/topic-only-hit", { description: "Matched by GitHub topic" }),
      makeRepo("community/plan-puzzle-cli", { description: "CLI helper" }),
    ];

    const uniqueRemote = deduplicateRepositories(local, remote);
    expect(uniqueRemote.map((repo) => repo.nameWithOwner)).toEqual([
      "community/topic-only-hit",
      "community/plan-puzzle-cli",
    ]);

    const rankedRemote = rankRemoteSearchRepositories(uniqueRemote, "plan puzzle");
    expect(rankedRemote.map((entry) => entry.repository.nameWithOwner)).toEqual([
      "community/plan-puzzle-cli",
      "community/topic-only-hit",
    ]);
  });
});
