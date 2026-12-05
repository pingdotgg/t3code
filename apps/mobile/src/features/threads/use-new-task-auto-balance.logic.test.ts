import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { balancedProjectCopies, balancingCandidates } from "./use-new-task-auto-balance.logic";

const project = (
  environmentId: string,
  workspaceRoot = "/repo",
  archivedAt: string | null = null,
) =>
  ({
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(`project-${environmentId}${workspaceRoot.replaceAll("/", "-")}`),
    title: "Repo",
    workspaceRoot,
    repositoryIdentity: { canonicalKey: "github.com/acme/repo", rootPath: "/repo" },
    archivedAt,
  }) as EnvironmentProject;

it("balances only the same folder's unarchived copies", () => {
  const a = project("a");
  const b = project("b");
  // A repository group also holds sub-folder projects, listed here before B's root.
  const group = {
    projects: [a, project("b", "/repo/app"), b, project("c", "/repo", "2026-07-02T00:00:00.000Z")],
  };
  expect([...balancedProjectCopies(a, [group]).values()]).toEqual([a, b]);
  const archivedA = project("a", "/repo", "2026-07-02T00:00:00.000Z");
  expect(balancedProjectCopies(archivedA, [{ projects: [archivedA, b] }]).size).toBe(0);
});

it("skips machines that refuse new threads and waits for ones that have not answered", () => {
  const copies = new Map(
    ["a", "b", "c", "d", "e"].map((id) => [EnvironmentId.make(id), project(id)] as const),
  );
  const id = (value: string) => EnvironmentId.make(value);
  const result = balancingCandidates({
    copies,
    weights: { d: 0 },
    connected: new Set([id("a"), id("b"), id("c"), id("d")]),
    access: new Map([
      [id("a"), "granted"],
      [id("b"), "denied"],
      [id("c"), "pending"],
      [id("d"), "granted"],
      [id("e"), "granted"],
    ]),
    runs: () => true,
  });
  // b refuses, d is Manual only, e is offline.
  expect(result).toEqual({ environmentIds: [id("a"), id("c")], accessPending: true });
});
