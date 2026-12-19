import { SourceControlProviderKind, type SourceControlRepositorySummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deduplicateRepositories,
  extractRepositoryPathFromQuery,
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
