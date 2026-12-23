import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  agentDelegateWorktrees,
  agentDirectoryGroups,
  agentReplyDirectories,
  agentSearchedDirectories,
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
        [() => ["/visited"], readDelegates],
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

// regression: #63956 a file in a folder the agent reached without `cd /full/path`
describe("a reply's file in a folder a tool call named", () => {
  const file = "/work/guides/docs/setup.md";

  it.each([
    { type: "command_execution", input: "ls /work/guides/docs" },
    { type: "dynamic_tool", toolName: "read", input: { path: file } },
    {
      type: "file_search",
      pattern: "**/*.md",
      results: [{ fileName: "/work/guides", preview: file }],
    },
  ])("opens after $type %#", async (item) => {
    const reply = { sourceThreadId: "thread", sourceItemId: "reply" };
    const directories = agentWorkingDirectories(
      [
        { sourceThreadId: "thread", sourceItemId: "tool", item },
        { ...reply, item: { type: "assistant_message" } },
      ],
      reply,
      "/work/app",
    );
    expect(
      await findAgentReplyFile(
        "docs/setup.md",
        [() => directories],
        async (roots) =>
          roots.map((root) => `${root}/docs/setup.md`).find((path) => path === file) ?? null,
        async (root) => ({ root, entries: [] }),
      ),
    ).toBe(file);
  });
});

// regression: #63956 which folder wins once more than `cd /full/path` counts
describe("agentReplyDirectories", () => {
  const reply = { sourceThreadId: "thread", sourceItemId: "reply" };
  const read = (
    ...items: ReadonlyArray<{ readonly type: string; readonly [key: string]: unknown }>
  ) =>
    agentReplyDirectories(
      [
        ...items.map((item, index) => ({
          sourceThreadId: "thread",
          sourceItemId: `tool-${index}`,
          item,
        })),
        { ...reply, item: { type: "assistant_message" } },
      ],
      reply,
      "/work/app",
    );
  const command = (input: string, cwd?: string) => ({ type: "command_execution", input, cwd });

  it("follows a relative cd, git -C and the folder a command ran in", () => {
    expect(
      read(
        command("cd ../guides && ls docs; cd src; cd $HOME/x && cd nowhere"),
        command("git -c core.pager=cat -C /work/site -C themes log"),
        command("cd ./sub && ls", "/work/tools/"),
      ),
    ).toEqual({
      changed: [],
      ran: [
        "/work/tools/sub",
        "/work/tools",
        "/work/site/themes",
        "/work/guides/src",
        "/work/guides",
      ],
      named: [],
    });
  });

  it("keeps full-path cd folders apart from folders that were only named", () => {
    expect(read(command("cd /old && ls /work/guides/docs //host/share /work/app/src"))).toEqual({
      changed: ["/old"],
      ran: [],
      named: ["/work/guides/docs", "/work/guides", "/work"],
    });
  });

  // Delegates come from the real selector, so what a client leaves out of it is under test too.
  const find = (
    relativePath: string,
    items: ReadonlyArray<ReturnType<typeof command>>,
    searched: Array<string>,
  ) => {
    const files = new Set(["/work/docs/setup.md", "/delegate/docs/setup.md"]);
    const directories = read(...items);
    return findAgentReplyFile(
      relativePath,
      agentDirectoryGroups(directories, () =>
        agentDelegateWorktrees(
          [{ ...reply, item: { type: "assistant_message", completedAt: null } }],
          reply,
          ["/work/app", ...agentSearchedDirectories(directories)],
          [
            {
              worktreePath: "/delegate",
              createdAt: DateTime.makeUnsafe(0),
              lineage: {
                parentThreadId: ThreadId.make("thread"),
                relationshipToParent: "subagent" as const,
                rootThreadId: ThreadId.make("thread"),
              },
            },
          ],
        ),
      ),
      async (roots) =>
        roots.map((root) => `${root}/${relativePath}`).find((path) => files.has(path)) ?? null,
      async (root) => {
        searched.push(root);
        return {
          root,
          entries: [...files]
            .filter((path) => path.startsWith(`${root}/`))
            .map((path) => ({ path: path.slice(root.length + 1), kind: "file" as const })),
        };
      },
    );
  };

  it("searches only where the agent ran commands, before a delegate's folder", async () => {
    const searched: Array<string> = [];
    const visits = ["/old", "/a", "/b", "/c", "/d"].map((folder) => command(`cd ${folder} && ls`));
    expect(
      await find("setup.md", [...visits, command("cat /work/guides/notes.md")], searched),
    ).toBe("/delegate/docs/setup.md");
    expect(searched).toEqual(["/d", "/c", "/b", "/a", "/delegate"]);
  });

  it("opens a delegate's file before one above a path the agent only named", async () => {
    expect(await find("docs/setup.md", [command("cat /work/guides/notes.md")], [])).toBe(
      "/delegate/docs/setup.md",
    );
  });

  it("still searches a delegate's folder the agent ran in but the search never reached", async () => {
    const searched: Array<string> = [];
    const visits = ["/delegate", "/a", "/b", "/c", "/d"].map((folder) =>
      command(`git -C ${folder} status`),
    );
    expect(await find("setup.md", visits, searched)).toBe("/delegate/docs/setup.md");
    expect(searched).toEqual(["/d", "/c", "/b", "/a", "/delegate"]);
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
