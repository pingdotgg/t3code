import { type OrchestrationV2TurnItem, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  agentDelegateWorktrees,
  agentDirectoryGroups,
  agentWorkingDirectories,
  findAgentDirectoryMatch,
  findAgentReplyFile,
  pickCaseInsensitiveLinkMatch,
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

  it("matches a Windows path whatever its case only where no file is spelled that way", () => {
    const search = (root: string, ...paths: ReadonlyArray<string>) => ({
      root,
      entries: paths.map((path) => ({ path, kind: "file" as const })),
    });
    const chat = search("C:\\chat", "src/components/button.tsx");
    const app = search("C:\\app", "src/components/Button.tsx");
    const link = "components/Button.tsx";
    // The callers' order: the thread's workspace, then every project, then ignoring case.
    expect(pickWorkspaceLinkMatch(link, chat.root, chat.entries)).toBeNull();
    expect(pickProjectLinkMatch(link, [chat, app])).toBe("C:\\app\\src\\components\\Button.tsx");
    expect(pickProjectLinkMatch(link, [chat])).toBeNull();
    expect(pickCaseInsensitiveLinkMatch(link, chat, [])).toBe("src/components/button.tsx");
    expect(pickCaseInsensitiveLinkMatch("Components\\BUTTON.tsx", search("C:\\empty"), [app])).toBe(
      "C:\\app\\src\\components\\Button.tsx",
    );
    expect(
      pickCaseInsensitiveLinkMatch(
        link,
        search("C:\\chat", "src/components/button.tsx", "old/Components/button.tsx"),
        [],
      ),
    ).toBeNull();
    expect(
      pickCaseInsensitiveLinkMatch(
        link,
        search("/home/user/chat", "src/components/button.tsx"),
        [],
      ),
    ).toBeNull();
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

  it("finds the home directory after a bare cd but not a directory switch", () => {
    expect(directories("cd /work/repo && cd && pwd")).toEqual(["/home/user", "/work/repo"]);
    expect(directories("cd /tmp && cd --")).toEqual(["/home/user", "/tmp"]);
    expect(directories("cd -", "cd -- -")).toEqual([]);
  });

  // regression: #63956
  it("lists the folder a git -C command ran in", () => {
    expect(directories("git -C /work/guides log --stat")).toEqual(["/work/guides"]);
    expect(directories("git -c a=b -C ../guides -C docs log")).toEqual(["/home/user/guides/docs"]);
  });

  it("follows relative folders from where each command started", () => {
    expect(directories("cd ../guides && (cd docs && ls) && cd ./api/ && ls")).toEqual([
      "/home/user/guides/api",
      "/home/user/guides/docs",
      "/home/user/guides",
    ]);
    // Steps around the project would use up the few folders a bare name is searched in.
    expect(directories("cd ../guides", "cd src && cd ../docs", "git -C src log")).toEqual([
      "/home/user/guides",
    ]);
    expect(directories("cd $ELSEWHERE && cd docs", "cd - && cd docs")).toEqual([]);
    const reply = { sourceThreadId: "t", sourceItemId: "b" };
    const inFolder = (cwd: string, workspaceRoot: string) =>
      agentWorkingDirectories(
        [
          {
            sourceThreadId: "t",
            sourceItemId: "a",
            item: { type: "command_execution", input: "cd docs && ls", cwd },
          },
          { ...reply, item: { type: "assistant_message" } },
        ],
        reply,
        workspaceRoot,
      );
    expect(inFolder("/work/[guides]", "/work/app")).toEqual([
      "/work/[guides]/docs",
      "/work/[guides]",
    ]);
    expect(inFolder("..\\guides", "C:\\work\\app")).toEqual([
      "C:\\work\\guides\\docs",
      "C:\\work\\guides",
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
});

// regression: #63956 a path the agent cited next to one it only passed to a tool
describe("agentDirectoryGroups", () => {
  const at = DateTime.makeUnsafe(0);
  const base = {
    id: TurnItemId.make("item"),
    threadId: ThreadId.make("t"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const find = (item: OrchestrationV2TurnItem, link: string, file: string) => {
    const searchRoot = vi.fn(async (root: string) => ({ root, entries: [] }));
    const reply = { sourceThreadId: "t", sourceItemId: "reply" };
    return findAgentReplyFile(
      link,
      agentDirectoryGroups(
        [
          { sourceThreadId: "t", sourceItemId: "tool", item },
          { ...reply, item: { ...base, type: "system_notice", message: "" } },
        ],
        reply,
        "/work/app",
        async () => [],
      ),
      async (roots) => roots.map((root) => `${root}/${link}`).find((path) => path === file) ?? null,
      searchRoot,
    ).finally(() => expect(searchRoot).not.toHaveBeenCalled());
  };
  const file = "/work/guides/docs/setup.md";

  it.each<[string, OrchestrationV2TurnItem]>([
    ["ls", { ...base, type: "command_execution", input: "ls /work/guides/docs" }],
    ["cat", { ...base, type: "command_execution", input: "cat '../guides/docs/other.md'" }],
    ["read", { ...base, type: "dynamic_tool", toolName: "read", input: { path: file } }],
    ["grep", { ...base, type: "file_search", results: [{ fileName: file }] }],
    ["edit", { ...base, type: "file_change", fileName: file }],
  ])("finds a file by the path a %s call was given", async (_, item) => {
    expect(await find(item, "docs/setup.md", file)).toBe(file);
    expect(await find(item, "setup.md", file)).toBe(file);
    expect(await find(item, "docs/missing.md", file)).toBeNull();
    // A bare name is not searched for inside a folder a call only named.
    expect(await find(item, "missing.md", file)).toBeNull();
  });

  const delegate = {
    worktreePath: "/work/guides",
    createdAt: at,
    lineage: {
      parentThreadId: ThreadId.make("t"),
      relationshipToParent: "subagent" as const,
      rootThreadId: ThreadId.make("t"),
    },
  };

  it.each([
    ["a folder entered by cd", "cd /work/guides && ls docs", []],
    ["a delegate's worktree", "git -C /work/guides status", [delegate]],
  ])("searches %s after four others were passed through", async (_, first, threads) => {
    const commands = [first].concat(
      ["backend", "cli", "infra", "ui"].map((name) => `git -C /work/${name} status`),
    );
    const reply = { sourceThreadId: "t", sourceItemId: "reply" };
    const searchRoot = vi.fn(async (root: string) => ({
      root,
      entries: root === "/work/guides" ? [{ path: "docs/setup.md", kind: "file" as const }] : [],
    }));
    const groups = agentDirectoryGroups(
      [
        ...commands.map((input, index) => ({
          sourceThreadId: "t",
          sourceItemId: `${index}`,
          item: { ...base, type: "command_execution" as const, input },
        })),
        { ...reply, item: { ...base, type: "system_notice", message: "" } },
      ],
      reply,
      "/work/app",
      async () => threads,
    );
    expect(await findAgentReplyFile("setup.md", groups, async () => null, searchRoot)).toBe(file);
    expect(searchRoot.mock.calls.map(([root]) => root)).toEqual([
      "/work/ui",
      "/work/infra",
      "/work/cli",
      "/work/backend",
      "/work/guides",
    ]);
  });
});

// regression: #56754 a path the agent cited inside a worktree its delegate wrote
describe("agentDelegateWorktrees", () => {
  const at = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, day));
  const child = (worktreePath: string, day: number, parentThreadId = "source") => ({
    worktreePath,
    createdAt: at(day),
    lineage: {
      parentThreadId: ThreadId.make(parentThreadId),
      relationshipToParent: "subagent" as const,
      rootThreadId: ThreadId.make("source"),
    },
  });

  it("lists the source thread's delegates from before the reply, the latest first", () => {
    expect(
      agentDelegateWorktrees(
        [
          {
            sourceThreadId: "source",
            sourceItemId: "reply",
            item: { type: "assistant_message", completedAt: at(9) },
          },
        ],
        { sourceThreadId: "source", sourceItemId: "reply" },
        ["C:\\project", "C:\\wt\\visited\\"],
        [
          child("C:\\wt\\older", 2),
          child("C:/wt/visited", 3),
          child("C:\\wt\\latest", 4),
          child("C:/project/", 5),
          child("C:\\wt\\fork-own", 6, "fork"),
          child("C:\\wt\\after-reply", 10),
        ],
      ),
    ).toEqual(["C:\\wt\\latest", "C:\\wt\\older"]);
  });
});

describe("findAgentReplyFile", () => {
  it("finds a bare name where the agent worked before a delegate's file of that name", async () => {
    const readDelegates = vi.fn(async () => ["/child"]);
    const files = new Set(["/visited/src/report.ts", "/child/report.ts"]);
    expect(
      await findAgentReplyFile(
        "report.ts",
        [{ roots: () => ["/visited"] }, { roots: readDelegates }],
        async (roots) =>
          roots.map((root) => `${root}/report.ts`).find((path) => files.has(path)) ?? null,
        async (root) => ({
          root,
          entries: [...files]
            .filter((path) => path.startsWith(`${root}/`))
            .map((path) => ({ path: path.slice(root.length + 1), kind: "file" as const })),
        }),
      ),
    ).toBe("/visited/src/report.ts");
    expect(readDelegates).not.toHaveBeenCalled();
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
