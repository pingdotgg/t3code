import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";

import {
  agentWorkingDirectories,
  findAgentDirectoryMatch,
  pickProjectLinkMatch,
  pickWorkspaceBasenameMatch,
  pickWorkspaceLinkMatch,
} from "@t3tools/client-runtime/workspace-basename-lookup";

describe("pickWorkspaceBasenameMatch", () => {
  const entries = [
    { path: "apps/web/src/components/ChatView.test.tsx", kind: "file" as const },
    { path: "apps/web/src/components/ChatView.tsx", kind: "file" as const },
  ];

  it("takes the first exact filename match, not the closest fuzzy one", () => {
    expect(pickWorkspaceBasenameMatch("ChatView.tsx", entries)).toBe(
      "apps/web/src/components/ChatView.tsx",
    );
  });
});

describe("chat file links an agent shortened", () => {
  const cwd = "/home/user/acme";
  const entries = [
    { path: "packages/server/src/cloud/http.ts", kind: "file" as const },
    { path: "packages/server/src/cloud", kind: "directory" as const },
    { path: "packages/web/src/api/http.ts", kind: "file" as const },
    { path: "packages/server/src/index.ts", kind: "file" as const },
    { path: "packages/web/src/index.ts", kind: "file" as const },
  ];

  it("opens the one file a package-relative path is the suffix of", () => {
    expect(pickWorkspaceLinkMatch("cloud/http.ts", cwd, entries)).toBe(
      "packages/server/src/cloud/http.ts",
    );
    expect(pickWorkspaceLinkMatch("acme/packages/web/src/index.ts", cwd, entries)).toBe(
      "packages/web/src/index.ts",
    );
  });

  it("opens nothing when the suffix names several files or splits a segment", () => {
    expect(pickWorkspaceLinkMatch("src/index.ts", cwd, entries)).toBeNull();
    expect(pickWorkspaceLinkMatch("ud/http.ts", cwd, entries)).toBeNull();
  });
});

describe("chat file links into another project", () => {
  const appB = {
    root: "/home/user/app-b",
    entries: [{ path: "src/api/rules/categories.ts", kind: "file" as const }],
  };

  // regression: #10553 a path the agent cited inside another registered project
  it("resolves to the absolute path in the one project that has the file", () => {
    expect(
      pickProjectLinkMatch("rules/categories.ts", [
        { root: "/home/user/app-c", entries: [] },
        appB,
      ]),
    ).toBe("/home/user/app-b/src/api/rules/categories.ts");
  });
});

// regression: #35337 a path the agent cited inside a checkout no project is rooted at
describe("agentWorkingDirectories", () => {
  const directories = (...commands: ReadonlyArray<string>) =>
    agentWorkingDirectories(
      [...commands, "the reply", "cd /work/later"].map((input, index) => ({
        sourceThreadId: "thread",
        sourceItemId: `item-${index}`,
        item: { type: "command_execution", input },
      })),
      { sourceThreadId: "thread", sourceItemId: `item-${commands.length}` },
      "/home/user/project",
    );

  it("lists the folders commands above the reply changed into, the latest first", () => {
    expect(
      directories(
        "cd /work/repo-c && cd /work/repo-b && git diff",
        "git status",
        `/bin/zsh -lc "cd '/work/my repo'; ls"`,
        'bash -ce "cd /work/repo-d && ls"',
        'sh -cl -- "cd /work/repo-e && ls"',
        'bash -- -ce "cd /work/ignored-after-dd"',
        'bash -co "cd /work/ignored-co"',
        "cd -P /work/repo-a # not this; cd /work/commented",
        'cat <<< "text"; cd /work/repo-c\npwd',
        "cd ~/repo-f:1-2 && cd '~/quoted' && cd ~other/repo",
      ),
    ).toEqual([
      "/home/user/repo-f:1-2",
      "/work/repo-c",
      "/work/repo-a",
      "/work/repo-e",
      "/work/repo-d",
      "/work/my repo",
      "/work/repo-b",
    ]);
  });

  it("reads cd ~ as the home folder, and cd ~\\folder only in a Windows workspace", () => {
    expect(directories("cd ~ && cd ~\\ignored")).toEqual(["/home/user"]);
    expect(
      agentWorkingDirectories(
        [
          {
            sourceThreadId: "t",
            sourceItemId: "a",
            item: { type: "command_execution", input: "cd ~; cd ~\\repo" },
          },
          { sourceThreadId: "t", sourceItemId: "b", item: { type: "agent_message" } },
        ],
        { sourceThreadId: "t", sourceItemId: "b" },
        "C:\\Users\\me\\project",
      ),
    ).toEqual(["C:\\Users\\me\\repo", "C:\\Users\\me"]);
  });

  // regression: #56754 a file a worktree delegate wrote, cited by its repo-relative path
  it("lists the worktrees of children delegated to above the reply after the agent's folders", () => {
    const row = (id: string, item: { type: string; input?: string; childThreadId?: ThreadId }) => ({
      sourceThreadId: "t",
      sourceItemId: id,
      item,
    });
    const child = (id: string) => row(id, { type: "subagent", childThreadId: ThreadId.make(id) });
    expect(
      agentWorkingDirectories(
        [
          row("a", { type: "command_execution", input: "cd /work/external" }),
          child("c1"),
          child("c2"),
          child("no-worktree"),
          child("c3"),
          child("c4"),
          row("reply", { type: "agent_message" }),
          child("later"),
        ],
        { sourceThreadId: "t", sourceItemId: "reply" },
        "/home/user/project",
        (threadId) => (threadId === "no-worktree" ? null : `/worktrees/${threadId}`),
      ),
    ).toEqual([
      "/work/external",
      "/worktrees/c4",
      "/worktrees/c3",
      "/worktrees/c2",
      "/worktrees/c1",
    ]);
  });
});

// regression: #35337 a bare file name the agent cited from a subfolder of an unregistered checkout
describe("findAgentDirectoryMatch", () => {
  const search = (found: Record<string, ReadonlyArray<string>>) => (root: string) =>
    Promise.resolve({
      root,
      entries: (found[root] ?? []).map((path) => ({ path, kind: "file" as const })),
    });

  it("opens the one file of that name in the latest folder the agent worked in", async () => {
    expect(
      await findAgentDirectoryMatch(
        "config.test.yaml",
        ["/work/repo-b/server", "/work/repo-b", "/work/repo-c"],
        search({
          "/work/repo-b/server": ["config.test.yaml"],
          "/work/repo-b": ["server/config.test.yaml"],
          "/work/repo-c": ["config.test.yaml"],
        }),
      ),
    ).toBe("/work/repo-b/server/config.test.yaml");
  });
});
