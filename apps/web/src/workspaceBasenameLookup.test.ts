import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  agentDelegateWorktrees,
  agentGitDirectories,
  agentWorkingDirectories,
  findAgentDirectoryMatch,
  findAgentReplyFile,
  pickCaseInsensitiveLinkMatch,
  pickProjectLinkMatch,
  pickWorkspaceBasenameMatch,
  pickWorkspaceLinkMatch,
  workspaceLinkLookupQuery,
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

  // regression: #6297 a bare filename resolves to a file, never a same-named directory
  it("ignores directories", () => {
    expect(
      pickWorkspaceBasenameMatch("components", [
        { path: "apps/web/src/components", kind: "directory" },
        { path: "apps/web/src/components/components", kind: "file" },
      ]),
    ).toBe("apps/web/src/components/components");
  });

  it("prefers the exactly-cased file over a case-only twin", () => {
    expect(
      pickWorkspaceBasenameMatch("foo.ts", [
        { path: "src/Foo.ts", kind: "file" },
        { path: "src/foo.ts", kind: "file" },
      ]),
    ).toBe("src/foo.ts");
  });

  it("falls back to case-insensitive when only the casing differs", () => {
    expect(pickWorkspaceBasenameMatch("chatview.tsx", entries)).toBe(
      "apps/web/src/components/ChatView.tsx",
    );
  });

  it("returns null when the case-insensitive fallback is ambiguous", () => {
    expect(
      pickWorkspaceBasenameMatch("FOO.ts", [
        { path: "src/Foo.ts", kind: "file" },
        { path: "src/foo.ts", kind: "file" },
      ]),
    ).toBeNull();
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

  it("searches for package-relative paths and repeated prefixes, not exact ones", () => {
    expect(workspaceLinkLookupQuery("cloud/http.ts", cwd)).toBe("cloud/http.ts");
    expect(workspaceLinkLookupQuery("acme/packages/web/src/index.ts", cwd)).toBe(
      "packages/web/src/index.ts",
    );
    expect(workspaceLinkLookupQuery("./cloud/http.ts", cwd)).toBeNull();
    expect(workspaceLinkLookupQuery("~/acme/src/config.ts", cwd)).toBeNull();
    expect(workspaceLinkLookupQuery("packages/server/", cwd)).toBeNull();
  });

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

  it.each([
    {
      outer: "/home/user/reports",
      inner: "/home/user/reports/docs",
      found: "/home/user/reports/docs/handoff.txt",
    },
    { outer: "C:\\Reports", inner: "C:/Reports/docs/", found: "C:\\Reports\\docs\\handoff.txt" },
  ])("resolves one file that a project nested in $outer also lists", ({ outer, inner, found }) => {
    expect(
      pickProjectLinkMatch("handoff.txt", [
        { root: outer, entries: [{ path: "docs/handoff.txt", kind: "file" }] },
        { root: inner, entries: [{ path: "handoff.txt", kind: "file" }] },
      ]),
    ).toBe(found);
  });

  it("opens nothing when several projects have the file", () => {
    expect(
      pickProjectLinkMatch("rules/categories.ts", [appB, { ...appB, root: "/home/user/app-c" }]),
    ).toBeNull();
  });

  it("opens nothing when a project left ambiguous by case also has the name", () => {
    expect(
      pickProjectLinkMatch("handoff.txt", [
        { root: "/reports", entries: [{ path: "notes/HANDOFF.txt", kind: "file" }] },
        {
          root: "/support",
          entries: [
            { path: "current/Handoff.txt", kind: "file" },
            { path: "archive/HANDOFF.txt", kind: "file" },
          ],
        },
      ]),
    ).toBeNull();
  });

  it("opens nothing when overlapping projects also list a second suffix match", () => {
    expect(
      pickProjectLinkMatch("docs/handoff.txt", [
        {
          root: "/home/user/reports",
          entries: [
            { path: "quarter/docs/handoff.txt", kind: "file" },
            { path: "archive/docs/handoff.txt", kind: "file" },
          ],
        },
        {
          root: "/home/user/reports/quarter",
          entries: [{ path: "docs/handoff.txt", kind: "file" }],
        },
        {
          root: "/home/user/reports/quarter/docs",
          entries: [{ path: "handoff.txt", kind: "file" }],
        },
      ]),
    ).toBeNull();
  });

  it.each([
    { cited: "handoff.txt", other: "archive/handoff.txt" },
    { cited: "HANDOFF.txt", other: "archive/Handoff.txt" },
  ])("opens nothing when overlapping projects also list $other", ({ cited, other }) => {
    expect(
      pickProjectLinkMatch("handoff.txt", [
        {
          root: "/home/user/reports",
          entries: [
            { path: `team/docs/${cited}`, kind: "file" },
            { path: other, kind: "file" },
          ],
        },
        { root: "/home/user/reports/team", entries: [{ path: `docs/${cited}`, kind: "file" }] },
        { root: "/home/user/reports/team/docs", entries: [{ path: cited, kind: "file" }] },
      ]),
    ).toBeNull();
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
        "cd /work/repo-c\npwd",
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

  it("skips operands only the shell can resolve and words that are not the command", () => {
    expect(
      directories(
        "cd docs && cd ../other && cd $ROOT/x && cd /work/*/src",
        "abcd /work/a; echo cd /work/b; git -C /work/c status; cd /work/d",
        `echo "cd /work/g"; echo 'x; cd /work/h' && grep -c "cd /work/i" notes`,
        "echo bash -c 'cd /work/j'; cd -",
        `sh "cd /work/l"`,
        "cat <<EOF > notes\ncd /work/k\nEOF",
        "cd /work/e\\ f && cd `pwd`/x",
      ),
    ).toEqual(["/work/d"]);
  });

  it("reads cd through every sh-family wrapper an agent runs", () => {
    expect(
      directories(
        `bash -c -- "cd /work/a"`,
        `bash -Ec 'cd /work/b'`,
        `ksh -c 'cd /work/c'`,
        `/bin/ash -c "cd /work/d"`,
        `mksh -c 'cd /work/e'`,
      ),
    ).toEqual(["/work/e", "/work/d", "/work/c", "/work/b", "/work/a"]);
  });

  it("leaves network shares out of the search roots", () => {
    expect(
      directories(
        "cd //files.example/share",
        String.raw`cd '\\files.example\share'; cd C:\work\repo`,
      ),
    ).toEqual([String.raw`C:\work\repo`]);
  });

  it("finds the home directory after a bare cd but not a directory switch", () => {
    expect(directories("cd /work/repo && cd && pwd")).toEqual(["/home/user", "/work/repo"]);
    expect(directories("cd /tmp && cd --")).toEqual(["/home/user", "/tmp"]);
    expect(directories("cd -", "cd -- -")).toEqual([]);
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

// regression: #63956 a path the agent cited after running Git in another checkout with `git -C`
describe("agentGitDirectories", () => {
  const directories = (...commands: ReadonlyArray<string>) =>
    agentGitDirectories(
      [...commands, "the reply", "git -C /work/later status"].map((input, index) => ({
        sourceThreadId: "thread",
        sourceItemId: `item-${index}`,
        item: { type: "command_execution", input },
      })),
      { sourceThreadId: "thread", sourceItemId: `item-${commands.length}` },
      "/home/user/project",
      ["/home/user/project", "/work/visited/"],
    );

  it("lists the folders git -C named above the reply, the latest first", () => {
    expect(
      directories(
        "git -C /work/repo-a log --stat && git -C /work/visited status",
        "git -c core.pager=cat -C '/work/my repo' --no-pager diff",
        `bash -lc "GIT_PAGER=cat /usr/bin/git -C ~/repo-b status"`,
        "git -C /work/first -C /work/repo-c status",
        "git -C /work/base -C nested status",
        "git log -C /work/not-global; git -C ../relative status; git -C $REPO status",
        "cd /work/changed-into && git status",
      ),
    ).toEqual(["/work/repo-c", "/home/user/repo-b", "/work/my repo", "/work/repo-a"]);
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

  it("passes over a folder without the file, and opens nothing when none has it", async () => {
    const found = search({ "/work/repo-c": ["etc/config.test.yaml"] });
    expect(
      await findAgentDirectoryMatch("config.test.yaml", ["/work/repo-b", "/work/repo-c"], found),
    ).toBe("/work/repo-c/etc/config.test.yaml");
    expect(await findAgentDirectoryMatch("config.test.yaml", ["/work/repo-b"], found)).toBeNull();
  });
});
