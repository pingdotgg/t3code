import { ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  formatProjectOptions,
  matchProjectTarget,
  type ProjectTargetCandidate,
} from "./projectTarget.ts";

const makeProject = (
  id: string,
  title: string,
  workspaceRoot: string,
  options?: {
    readonly repoName?: string;
    readonly repoDisplayName?: string;
    readonly archivedAt?: string | null;
  },
): ProjectTargetCandidate => ({
  id: ProjectId.make(id),
  title,
  workspaceRoot,
  archivedAt: options?.archivedAt ?? null,
  repositoryIdentity:
    options?.repoName === undefined && options?.repoDisplayName === undefined
      ? null
      : {
          canonicalKey: `github.com/${options.repoDisplayName ?? options.repoName}`,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://github.com/${options.repoDisplayName ?? options.repoName}.git`,
          },
          ...(options.repoName === undefined ? {} : { name: options.repoName }),
          ...(options.repoDisplayName === undefined
            ? {}
            : { displayName: options.repoDisplayName }),
        },
});

describe("matchProjectTarget", () => {
  const catalog: ReadonlyArray<ProjectTargetCandidate> = [
    makeProject("proj-1", "heyditto-stack", "/Users/dev/heyditto-stack", {
      repoName: "heyditto-stack",
      repoDisplayName: "ditto-assistant/heyditto-stack",
    }),
    makeProject("proj-2", "Backend API", "/Users/dev/work/backend", {
      repoName: "backend",
      repoDisplayName: "ditto-assistant/backend",
    }),
    makeProject("proj-3", "Archived Stack", "/Users/dev/archived", {
      archivedAt: "2026-01-01T00:00:00.000Z",
    }),
  ];

  it("matches exact title case-insensitively and ignores archived projects", () => {
    const match = matchProjectTarget("  BACKEND api  ", catalog);
    expect(match).toEqual({ kind: "matched", project: catalog[1] });

    const archived = matchProjectTarget("Archived Stack", catalog);
    expect(archived.kind).toBe("not_found");
    if (archived.kind === "not_found") {
      expect(archived.available.map((project) => project.id)).toEqual(["proj-1", "proj-2"]);
    }
  });

  it("matches workspace root, workspace basename, and repository displayName/name", () => {
    expect(matchProjectTarget("/Users/dev/work/backend/", catalog)).toEqual({
      kind: "matched",
      project: catalog[1],
    });
    expect(matchProjectTarget("backend", catalog)).toEqual({
      kind: "matched",
      project: catalog[1],
    });
    expect(matchProjectTarget("ditto-assistant/heyditto-stack", catalog)).toEqual({
      kind: "matched",
      project: catalog[0],
    });
  });

  it("matches a unique partial substring and reports ambiguity when multiple match", () => {
    expect(matchProjectTarget("heyditto", catalog)).toEqual({
      kind: "matched",
      project: catalog[0],
    });

    const ambiguousCatalog = [
      makeProject("proj-a", "Ditto Web", "/work/ditto-web"),
      makeProject("proj-b", "Ditto Mobile", "/work/ditto-mobile"),
    ];
    const ambiguous = matchProjectTarget("ditto", ambiguousCatalog);
    expect(ambiguous.kind).toBe("ambiguous");
    if (ambiguous.kind === "ambiguous") {
      expect(ambiguous.candidates.map((project) => project.id)).toEqual(["proj-a", "proj-b"]);
    }
  });

  it("prefers exact title match over partial matches on other projects", () => {
    const overlapping = [
      makeProject("proj-core", "ditto", "/work/ditto"),
      makeProject("proj-app", "ditto-app", "/work/ditto-app"),
    ];
    expect(matchProjectTarget("ditto", overlapping)).toEqual({
      kind: "matched",
      project: overlapping[0],
    });
  });

  it("does not match single-character partial queries", () => {
    expect(matchProjectTarget("b", catalog).kind).toBe("not_found");
  });

  it("formats available project options with a cap", () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      makeProject(`proj-${index + 1}`, `Project ${index + 1}`, `/work/p-${index + 1}`),
    );
    const formatted = formatProjectOptions(many, 10);
    expect(formatted).toContain('"Project 1" (id: proj-1)');
    expect(formatted).toContain('"Project 10" (id: proj-10)');
    expect(formatted).toContain("and 2 more");
    expect(formatted).not.toContain("Project 11");
  });
});
