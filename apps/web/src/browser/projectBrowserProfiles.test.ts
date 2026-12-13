import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  INCOGNITO_BROWSER_PROFILE_ID,
  ProjectId,
  type RepositoryIdentity,
  ThreadId,
} from "@t3tools/contracts";

import {
  projectBrowserProfileKey,
  projectProfileIdsForEnvironment,
  resolveDefaultBrowserProfileId,
  threadProject,
} from "./projectBrowserProfiles";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const repository = {
  canonicalKey: "github.com/acme/app",
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: "git@github.com:acme/app.git" },
} as unknown as RepositoryIdentity;
const checkout = (environmentId: EnvironmentId, workspaceRoot: string, identity = repository) => ({
  id: ProjectId.make(`${environmentId}:${workspaceRoot}`),
  environmentId,
  workspaceRoot,
  repositoryIdentity: identity,
});
const profileSettings = (browserProjectProfileIds: Record<string, string>) => ({
  browserProfiles: [
    { id: "work", name: "Work", kind: "persistent" as const },
    { id: "personal", name: "Personal", kind: "persistent" as const },
  ],
  browserDefaultProfileId: "personal",
  browserProjectProfileIds,
});

describe("project browser profiles", () => {
  const main = checkout(local, "/repo");
  const workKey = projectBrowserProfileKey(main);

  it("applies one repository choice to its worktrees and other environments", () => {
    const settings = profileSettings({ [workKey]: "work" });
    for (const project of [
      main,
      checkout(local, "/worktrees/app/feature"),
      checkout(remote, "/srv/app"),
    ])
      expect(resolveDefaultBrowserProfileId(settings, project)).toBe("work");
  });

  it("keys a folder without a repository by its checkout", () => {
    const folder = checkout(local, "/notes", null as unknown as RepositoryIdentity);
    const settings = profileSettings({ [projectBrowserProfileKey(folder)]: "work" });
    expect(resolveDefaultBrowserProfileId(settings, folder)).toBe("work");
    expect(
      resolveDefaultBrowserProfileId(
        settings,
        checkout(remote, "/notes", null as unknown as RepositoryIdentity),
      ),
    ).toBe("personal");
  });

  it("resolves a draft thread's project before its first message", () => {
    const draftRef = { environmentId: local, threadId: ThreadId.make("draft-thread") };
    const project = threadProject(draftRef, {
      readThreadShell: () => null,
      readDraftThread: () => ({ environmentId: local, projectId: main.id }),
      readProject: (ref) => (ref.projectId === main.id ? main : null),
    });
    expect(project).toBe(main);
  });

  it.each([
    ["no project", null, { [workKey]: "work" }],
    ["no choice", main, {}],
    ["a removed profile", main, { [workKey]: "deleted" }],
    ["incognito", main, { [workKey]: INCOGNITO_BROWSER_PROFILE_ID }],
  ])("falls back to the global default with %s", (_, project, choices) => {
    expect(resolveDefaultBrowserProfileId(profileSettings(choices), project)).toBe("personal");
  });

  it("reports an environment's projects by their ids, dropping unusable choices", () => {
    // On the reported environment, so its removed profile is what drops it.
    const other = checkout(remote, "/other", {
      ...repository,
      canonicalKey: "github.com/acme/other",
    });
    const settings = profileSettings({
      [workKey]: "work",
      [projectBrowserProfileKey(other)]: "deleted",
    });
    const remoteCheckout = checkout(remote, "/srv/app");
    expect(
      projectProfileIdsForEnvironment(settings, remote, [main, other, remoteCheckout]),
    ).toEqual({
      [remoteCheckout.id]: "work",
    });
  });
});
