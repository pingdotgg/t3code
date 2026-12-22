import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  addProjectRemoteSources,
  buildPaletteGroups,
  inlineDescriptionOf,
  NO_CAPABILITIES,
  paletteBrowse,
  type PaletteCapabilities,
  type PaletteInput,
} from "./paletteLogic.ts";
import { sidebarThreadOf, type SidebarProject } from "./sidebarLogic.ts";

const project = (id: string, title: string, workspaceRoot: string): SidebarProject => ({
  id: ProjectId.make(id),
  environmentId: LOCAL_ENVIRONMENT_ID,
  title,
  workspaceRoot,
  defaultProvider: null,
  defaultModel: null,
  ref: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make(id) },
});

const thread = (title: string) =>
  sidebarThreadOf({
    id: ThreadId.make(`thread-${title}`),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: ProjectId.make("app"),
    title,
    status: "idle",
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    updatedAt: "2026-12-01T12:00:00.000Z",
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
  });

const input = (overrides: Partial<PaletteInput> = {}): PaletteInput => ({
  activeThread: null,
  projects: [project("app", "App", "/work/app"), project("scratch", "Scratch", "/scratch")],
  threads: [],
  archivedThreads: [],
  theme: "dark",
  query: "",
  submenu: null,
  messageMatches: [],
  now: "2026-12-02T12:00:00.000Z",
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  ...overrides,
});

const capabilities = (overrides: Partial<PaletteCapabilities>): PaletteCapabilities => ({
  ...NO_CAPABILITIES,
  ...overrides,
});

const ids = (palette: PaletteInput) =>
  buildPaletteGroups(palette).flatMap((group) => group.items.map((item) => item.id));

describe("command palette rows", () => {
  it("toggle the boring sidebar once Labs is accepted, as apps/web", () => {
    assert.notInclude(ids(input()), "action:toggle-boring-sidebar");
    assert.notInclude(ids(input({ boringSidebar: null })), "action:toggle-boring-sidebar");
    const row = (boringSidebar: boolean) =>
      buildPaletteGroups(input({ boringSidebar }))
        .flatMap((group) => group.items)
        .find((item) => item.id === "action:toggle-boring-sidebar");
    assert.strictEqual(row(false)?.label, "Turn on boring sidebar");
    assert.deepStrictEqual(row(false)?.action, { _tag: "SetBoringSidebar", enabled: true });
    assert.strictEqual(row(true)?.label, "Turn off boring sidebar");
  });

  it("offer only what the servers' configs allow, as apps/web gates them", () => {
    const before = ids(input());
    for (const gated of [
      "action:new-thread-without-project",
      "action:pull-requests",
      "action:issues",
      "action:workflows",
      "action:new-project",
    ]) {
      assert.notInclude(before, gated);
    }
    const after = ids(
      input({
        environments: [{ id: LOCAL_ENVIRONMENT_ID, label: "Local", primary: true }],
        capabilities: capabilities({
          pullRequests: true,
          issues: true,
          workflows: true,
          newProjects: [LOCAL_ENVIRONMENT_ID],
          scratchEnvironmentId: LOCAL_ENVIRONMENT_ID,
          scratchRoots: [{ environmentId: LOCAL_ENVIRONMENT_ID, root: "/scratch" }],
        }),
      }),
    );
    assert.includeMembers(after, [
      "action:new-thread-without-project",
      "action:pull-requests",
      "action:issues",
      "action:workflows",
      "action:new-project",
    ]);
  });

  it("offer the right panel's link to copy on the Pull Requests and Issues pages, as apps/web", () => {
    assert.notInclude(ids(input()), "action:copy-thread-reference");
    const row = buildPaletteGroups(
      input({
        panelCopy: {
          title: "Copy issue link",
          description: "https://github.com/pingdotgg/t3code/issues/7",
          keywords: ["copy", "issue", "link", "url", "reference"],
        },
      }),
    )
      .flatMap((group) => group.items)
      .find((item) => item.id === "action:copy-thread-reference");
    assert.strictEqual(row?.label, "Copy issue link");
    assert.strictEqual(row?.description, "https://github.com/pingdotgg/t3code/issues/7");
    assert.deepStrictEqual(row?.action, { _tag: "CopyPanelReference" });
  });

  it("offer the thread link beside a copy-reference row that copies something else, as apps/web", () => {
    const open = thread("Open");
    const rows = (panelCopy: PaletteInput["panelCopy"]) =>
      buildPaletteGroups(input({ activeThread: open.ref, threads: [open], panelCopy }))
        .flatMap((group) => group.items)
        .filter(
          (item) =>
            item.id.startsWith("action:copy-thread") || item.id === "thread-action:copy-thread",
        )
        .map((item) => item.id);
    assert.deepStrictEqual(rows(undefined), ["action:copy-thread-reference"]);
    assert.deepStrictEqual(
      rows({ title: "Copy file path", description: "src/app.ts", keywords: ["copy"] }),
      ["action:copy-thread-reference", "action:copy-thread-link"],
    );
  });

  it("offer Open WSL folder for the desktop's WSL backend, browsing a path on it", () => {
    assert.notInclude(ids(input()), "action:add-project:wsl-folder");
    const wslId = EnvironmentId.make("wsl-ubuntu");
    const groups = buildPaletteGroups(
      input({
        environments: [
          { id: LOCAL_ENVIRONMENT_ID, label: "Local", primary: true },
          { id: wslId, label: "Ubuntu", primary: false, desktopLocal: true, wsl: true },
        ],
      }),
    );
    const row = groups
      .flatMap((group) => group.items)
      .find((item) => item.id === "action:add-project:wsl-folder");
    assert.strictEqual(row?.label, "Open WSL folder");
    assert.strictEqual(row?.description, "Ubuntu");
    assert.deepStrictEqual(row?.action, {
      _tag: "EnterInput",
      mode: "add-project-path",
      environmentId: wslId,
    });
  });

  it("pin the add-project environments, pinned first, and keep a held order while open", () => {
    const studio = EnvironmentId.make("studio");
    const environments = [
      { id: LOCAL_ENVIRONMENT_ID, label: "Local", primary: true },
      { id: studio, label: "Studio", primary: false, pinned: true },
    ];
    const rows = (overrides: Partial<PaletteInput>) =>
      buildPaletteGroups(input({ submenu: "add-project", environments, ...overrides })).flatMap(
        (group) => group.items,
      );
    assert.deepStrictEqual(
      rows({}).map((item) => item.pin),
      [
        { _tag: "Environment", environmentId: studio, name: "Studio", pinned: true },
        { _tag: "Environment", environmentId: LOCAL_ENVIRONMENT_ID, name: "Local", pinned: false },
      ],
    );
    assert.deepStrictEqual(
      rows({ heldEnvironmentOrder: [LOCAL_ENVIRONMENT_ID, studio] }).map((item) => item.label),
      ["Local", "Studio"],
    );
  });

  it("offer Find on page in browser only while the thread's preview is in front", () => {
    const activeThread = {
      environmentId: LOCAL_ENVIRONMENT_ID,
      threadId: ThreadId.make("thread-a"),
    };
    assert.notInclude(ids(input({ activeThread })), "action:find-in-browser-page");
    assert.include(
      ids(input({ activeThread, previewInFront: true })),
      "action:find-in-browser-page",
    );
    // Its Mod+F applies only while the browser has focus, which the palette took.
    const row = buildPaletteGroups(input({ activeThread, previewInFront: true }))
      .flatMap((group) => group.items)
      .find((item) => item.id === "action:find-in-browser-page");
    assert.isString(row?.shortcut);
  });

  it("offer Show subagents only once the open thread has subagents, as apps/web (#49751)", () => {
    const open = thread("A");
    const disabled = (activeThreadHasSubagents: boolean) =>
      buildPaletteGroups(
        input({ activeThread: open.ref, threads: [open], activeThreadHasSubagents }),
      )
        .flatMap((group) => group.items)
        .find((item) => item.id === "action:open-thread-subagents")?.disabled;
    assert.strictEqual(disabled(false), true);
    assert.strictEqual(disabled(true), false);
  });

  it("offer Continue on another machine for the open thread when its machine offers links", () => {
    const open = thread("A");
    const activeThread = open.ref;
    const rows = (threadMoves: boolean, handoffActive = false) =>
      ids(
        input({
          activeThread,
          threads: [{ ...open, handoffActive }],
          capabilities: capabilities({ threadMoves }),
        }),
      );
    assert.notInclude(rows(false), "thread-action:continue-elsewhere");
    assert.include(rows(true), "thread-action:continue-elsewhere");
    assert.notInclude(rows(true, true), "thread-action:continue-elsewhere");
  });

  it("open a message match's thread with find on the matched word, from its message", () => {
    const matched = thread("Unrelated title");
    const row = buildPaletteGroups(
      input({
        threads: [matched],
        query: "migration",
        messageMatches: [
          { thread: matched.ref, snippet: "the Migrations ran twice", messageId: "message-7" },
        ],
      }),
    )
      .find((group) => group.id === "messages")
      ?.items.at(0);
    assert.deepStrictEqual(row?.action, {
      _tag: "SelectThread",
      thread: matched.ref,
      find: {
        query: "Migration",
        entryId: "message-7",
        near: { before: "the ", after: "s ran twice" },
      },
    });
    // With the excerpt on the second line, the project shows beside the title, as apps/web.
    assert.strictEqual(row?.context, "App");
  });

  it("isolates a right-to-left project name beside a message match, as apps/web (#54904)", () => {
    const matched = thread("Unrelated title");
    const row = buildPaletteGroups(
      input({
        projects: [project("app", "פרויקט 2", "/work/app")],
        threads: [matched],
        query: "migration",
        messageMatches: [{ thread: matched.ref, snippet: "the Migrations ran", messageId: "m-1" }],
      }),
    )
      .find((group) => group.id === "messages")
      ?.items.at(0);
    assert.strictEqual(row?.context, "\u2067פרויקט 2\u2069");
  });

  it("rank an exact phrase in a thread's messages above a partial name match, as apps/web", () => {
    const named = thread("Fix flaky tests");
    const phrase = thread("Unrelated");
    const groups = buildPaletteGroups(
      input({
        threads: [named, phrase],
        query: "flaky test",
        messageMatches: [{ thread: phrase.ref, snippet: "the flaky test failed", quality: 1.25 }],
      }),
    );
    const threadGroups = groups
      .filter((group) => group.items.some((item) => item.thread))
      .map((group) => [group.id, group.items.map((item) => item.label)]);
    assert.deepStrictEqual(threadGroups.slice(0, 2), [
      ["message-phrases", ["Unrelated"]],
      ["threads", ["Fix flaky tests"]],
    ]);
  });

  it("keep the open thread below an exact phrase in another thread's messages, as apps/web", () => {
    const open = thread("Flaky test");
    const phrase = thread("Unrelated");
    const groups = buildPaletteGroups(
      input({
        activeThread: open.ref,
        threads: [open, phrase],
        query: "flaky test",
        messageMatches: [{ thread: phrase.ref, snippet: "the flaky test failed", quality: 1.25 }],
      }),
    );
    const threadGroups = groups
      .filter((group) => group.items.some((item) => item.thread))
      .map((group) => [group.id, group.items.map((item) => item.label)]);
    assert.deepStrictEqual(threadGroups.slice(0, 2), [
      ["message-phrases", ["Unrelated"]],
      ["threads", ["Flaky test"]],
    ]);
  });

  it("list forwarded ports with their actions, and forward a thread's server or a typed port", () => {
    assert.notInclude(ids(input()), "action:port-forwards");
    const remote = EnvironmentId.make("devbox");
    const portForwards = {
      forwards: [
        { environmentId: remote, remotePort: 3000, localPort: 3001, url: "http://localhost:3001/" },
      ],
      sources: [{ id: remote, label: "Devbox" }],
      threadServers: [{ environmentId: remote, port: 5173, processName: "vite" }],
    };
    const environments = [{ id: remote, label: "Devbox", primary: false }];
    assert.include(ids(input({ portForwards, environments })), "action:port-forwards");

    const submenu = buildPaletteGroups(
      input({ portForwards, environments, submenu: "port-forwards" }),
    );
    assert.deepStrictEqual(
      submenu.map((group) => [group.label, group.items.map((item) => item.label)]),
      [
        ["Forwarded", ["localhost:3001"]],
        ["Forward a port", ["Forward localhost:5173"]],
      ],
    );
    const typed = buildPaletteGroups(
      input({ portForwards, environments, submenu: "port-forwards", query: "8080" }),
    ).flatMap((group) => group.items);
    assert.deepStrictEqual(
      typed.map((item) => item.action),
      [{ _tag: "ForwardPort", environmentId: remote, port: 8080 }],
    );

    const actions = buildPaletteGroups(
      input({ portForwards, environments, submenu: `port-forward:${remote}:3000` }),
    ).flatMap((group) => group.items);
    assert.deepStrictEqual(
      actions.map((item) => item.label),
      ["Open in browser", "Copy address", "Stop forwarding"],
    );
  });

  it("list No project among the picker's projects, which take the jump keys", () => {
    const [projects] = buildPaletteGroups(
      input({
        submenu: "new-thread-in",
        capabilities: capabilities({
          scratchEnvironmentId: LOCAL_ENVIRONMENT_ID,
          scratchRoots: [{ environmentId: LOCAL_ENVIRONMENT_ID, root: "/scratch" }],
        }),
      }),
    );
    assert.deepStrictEqual(
      projects?.items.map((item) => [item.label, item.command]),
      [
        ["App", "thread.jump.1"],
        ["No project", "chat.newWithoutProject"],
      ],
    );
  });

  it("search everything when a submenu's query matches none of its options", () => {
    const groups = buildPaletteGroups(input({ submenu: "appearance", query: "usage" }));
    assert.include(
      groups.flatMap((group) => group.items.map((item) => item.id)),
      "action:usage",
    );
  });

  it("cap Actions at three rows once threads match too", () => {
    const groups = buildPaletteGroups(
      input({ query: "open", threads: [thread("Open the door"), thread("Open a window")] }),
    );
    const actions = groups.find((group) => group.id === "actions");
    assert.isAtMost(actions?.items.length ?? 0, 3);
    assert.isTrue(groups.some((group) => group.id === "threads"));
  });

  it("lists in messages only threads whose titles don't match, as apps/web's withoutTitleMatches", () => {
    // More title matches than the threads group shows: the last ones' rows are cut, not freed.
    const threads = Array.from({ length: 25 }, (_, index) => thread(`Zebra ${index}`));
    const groups = buildPaletteGroups(
      input({
        query: "zebra",
        threads: [...threads, thread("Quiet")],
        messageMatches: [threads[24]!, thread("Quiet")].map((match) => ({
          thread: match.ref,
          snippet: "a zebra",
          source: "user" as const,
        })),
      }),
    );
    assert.deepStrictEqual(
      groups.find((group) => group.id === "messages")?.items.map((item) => item.label),
      ["Quiet"],
    );
  });

  it("search matches a thread's machine as its row names it once two machines are saved", () => {
    const labels = (environmentCount: number) =>
      buildPaletteGroups(
        input({
          query: "local",
          threads: [thread("Ported")],
          environments: [{ id: LOCAL_ENVIRONMENT_ID, label: "Studio", primary: true }],
          environmentCount,
        }),
      ).flatMap((group) => group.items.map((item) => item.label));
    // One machine connected of two saved: apps/web still matches its location, "Local".
    assert.include(labels(2), "Ported");
    assert.notInclude(labels(1), "Ported");
  });

  it("search leaves out delegated and departed threads, a home folder and No project's name", () => {
    const delegated = { ...thread("Delegated port"), delegated: true };
    const departed = {
      ...thread("Departed port"),
      handoff: {
        state: "departed" as const,
        handoffId: "handoff-1",
        environmentId: EnvironmentId.make("studio"),
        label: "Studio",
        threadId: ThreadId.make("moved"),
      },
    };
    const inScratch = {
      ...thread("Quick question"),
      groupProject: project("scratch", "Scratch", "/scratch").ref,
    };
    const labels = (query: string) =>
      buildPaletteGroups(
        input({
          query,
          threads: [thread("Ported"), delegated, departed, inScratch],
          projects: [
            project("app", "App", "/Users/julius/work/app"),
            project("scratch", "Scratch", "/scratch"),
          ],
          capabilities: capabilities({
            scratchRoots: [{ environmentId: LOCAL_ENVIRONMENT_ID, root: "/scratch" }],
          }),
        }),
      ).flatMap((group) => group.items.map((item) => item.label));
    const port = labels("port");
    assert.include(port, "Ported");
    assert.notInclude(port, "Delegated port");
    assert.notInclude(port, "Departed port");
    assert.notInclude(labels("julius"), "App");
    assert.include(labels("work"), "App");
    assert.notInclude(labels("scratch"), "Quick question");
  });

  it("name a scratch thread's project in the app language unless renamed, as apps/web (#51697)", () => {
    const inScratch = {
      ...thread("Quick question"),
      groupProject: project("scratch", "Scratch", "/scratch").ref,
    };
    const subtitle = (scratch: SidebarProject) =>
      buildPaletteGroups(
        input({
          threads: [inScratch],
          projects: [scratch],
          capabilities: capabilities({
            scratchRoots: [{ environmentId: LOCAL_ENVIRONMENT_ID, root: "/scratch" }],
          }),
        }),
      )
        .flatMap((group) => group.items)
        .find((item) => item.label === "Quick question")?.subtitle?.projectTitle;
    assert.strictEqual(subtitle(project("scratch", "Scratch", "/scratch")), "No project");
    assert.strictEqual(
      subtitle({ ...project("scratch", "Sketches", "/scratch"), hasCustomTitle: true }),
      "Sketches",
    );
  });

  it("check the auto-settle option the open thread uses, as apps/web (#52197)", () => {
    const open = thread("Open");
    const options = buildPaletteGroups(
      input({
        threads: [open],
        activeThread: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: open.id },
        submenu: "thread:auto-settle",
      }),
    ).flatMap((group) => group.items);
    assert.deepStrictEqual(
      options.map((item) => [item.label, item.checked === true]),
      [
        ["Follow settings", true],
        ["Never", false],
      ],
    );
  });

  it("set a short description beside the title, and a project's path below, as apps/web (#53133)", () => {
    const items = buildPaletteGroups(input({ query: "app" })).flatMap((group) => group.items);
    const projectRow = items.find((item) => item.description === "/work/app");
    assert.isDefined(projectRow);
    assert.isNull(projectRow === undefined ? null : inlineDescriptionOf(projectRow));
    const row = {
      id: "a",
      label: "Copy",
      description: "Thread ID",
      keywords: [],
      action: { _tag: "OpenSettings" as const },
    };
    assert.strictEqual(inlineDescriptionOf(row), "Thread ID");
    assert.isNull(inlineDescriptionOf({ ...row, disabled: true }));
  });

  it("offer the desktop's custom frontend switch, restoring only from a custom one (#51722)", () => {
    assert.notInclude(ids(input()), "action:custom-frontend");
    assert.include(ids(input({ customFrontend: { running: false } })), "action:custom-frontend");
    const rows = (running: boolean) =>
      buildPaletteGroups(
        input({ customFrontend: { running }, submenu: "custom-frontend" }),
      ).flatMap((group) => group.items);
    assert.deepStrictEqual(
      rows(false).map((item) => [item.label, item.disabled === true]),
      [
        ["Configure…", false],
        ["Restore bundled frontend", true],
      ],
    );
    assert.isFalse(rows(true)[1]?.disabled === true);
  });

  it("offer the open thread's groups to join, a new one, and leaving, as apps/web (#51000)", () => {
    const open = { ...thread("Open"), group: { id: "g1", name: "Launch" } };
    const other = { ...thread("Other"), group: { id: "g2", name: "Docs" } };
    const ref = { environmentId: LOCAL_ENVIRONMENT_ID, threadId: open.id };
    const rows = (submenu: string | null, enabled: boolean) =>
      buildPaletteGroups(
        input({
          threads: [open, other],
          activeThread: ref,
          submenu,
          ...(enabled ? { threadGroupEnvironments: [LOCAL_ENVIRONMENT_ID] } : {}),
        }),
      ).flatMap((group) => group.items.map((item) => item.label));
    assert.notInclude(rows(null, false), "Move to group");
    assert.includeMembers(rows(null, true), ["Move to group", "Remove from group"]);
    assert.deepStrictEqual(rows("thread:groups", true), ["Docs", "New group…"]);
  });

  it("describe a thread row as apps/web's subtitle and status pill do", () => {
    const row = (id: string, worktreePath: string | null) =>
      sidebarThreadOf({
        id: ThreadId.make(id),
        environmentId: LOCAL_ENVIRONMENT_ID,
        projectId: ProjectId.make("app"),
        title: `Thread ${id}`,
        status: "idle",
        provider: ProviderInstanceId.make("codex"),
        model: "m",
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: "feature",
        updatedAt: "2026-12-01T00:00:00.000Z",
        latestMessagePreview: null,
        hasPendingApproval: false,
        lastError: null,
        worktreePath,
        lastVisitedAt: "2026-11-30T00:00:00.000Z",
        latestRunCompletedAt: id === "b" ? "2026-12-01T00:00:00.000Z" : null,
      });
    const groups = buildPaletteGroups(
      input({
        threads: [row("a", "/repo/wt"), row("b", null)],
        environments: [{ id: LOCAL_ENVIRONMENT_ID, label: "Laptop", primary: true }],
      }),
    );
    const recent = groups.find((group) => group.id === "recent-threads")?.items ?? [];
    assert.deepStrictEqual(
      recent.map((item) => ({
        project: item.subtitle?.projectTitle,
        environment: item.subtitle?.environment,
        branch: item.subtitle?.branch,
        worktree: item.subtitle?.worktree,
        status: item.status?.label,
      })),
      [
        {
          project: "App",
          environment: "Local",
          branch: "feature",
          worktree: true,
          status: undefined,
        },
        {
          project: "App",
          environment: "Local",
          branch: "feature",
          worktree: false,
          status: "Completed",
        },
      ],
    );
  });
});

describe("command palette folder browsing", () => {
  const browse = (query: string, overrides: Partial<Parameters<typeof paletteBrowse>[0]> = {}) =>
    paletteBrowse({
      query,
      enabled: true,
      platform: "MacIntel",
      cwd: null,
      listing: {
        parentPath: "/Users/me",
        entries: [
          { name: "projects", fullPath: "/Users/me/projects" },
          { name: "photos", fullPath: "/Users/me/photos" },
          { name: ".config", fullPath: "/Users/me/.config" },
        ],
      },
      pending: false,
      pinned: "",
      highlighted: undefined,
      ...overrides,
    });

  it("list a typed path's folders under .., and Tab completes the one that matches", () => {
    const listed = browse("/Users/me/");
    assert.deepStrictEqual(listed.target, { partialPath: "/Users/me/", cwd: null });
    assert.deepStrictEqual(
      listed.groups.flatMap((group) => group.items.map((item) => item.label)),
      ["..", "projects", "photos"],
    );
    // A trailing separator adds the listed folder itself.
    assert.strictEqual(listed.resolvedPath, "/Users/me");
    assert.isFalse(listed.createsFolder);
    assert.deepStrictEqual(browse("~/pr").tab, { _tag: "Query", query: "~/projects/" });
  });

  it("offer to create a folder the listing lacks, and hold relative paths without a project", () => {
    assert.isTrue(browse("~/new-app").createsFolder);
    assert.strictEqual(browse("~/projects").resolvedPath, "/Users/me/projects");
    const relative = browse("./src");
    assert.isTrue(relative.relativeNeedsProject);
    assert.isNull(relative.target);
    assert.deepStrictEqual(relative.groups, []);
    assert.isFalse(browse("projects").browsing);
  });
});

describe("add project sources", () => {
  it("list a Git URL and every offered host, which needs setup until discovery reports it", () => {
    const sources = addProjectRemoteSources(null, undefined);
    assert.deepStrictEqual(
      sources.map((source) => [source.source, source.ready]),
      [
        ["url", true],
        ["github", false],
      ],
    );
    const [group] = buildPaletteGroups(
      input({
        submenu: "add-project",
        environments: [{ id: LOCAL_ENVIRONMENT_ID, label: "Local", primary: true }],
        remoteSources: sources,
      }),
    );
    assert.strictEqual(group?.label, "Sources");
    const github = group?.items.find((item) => item.id === "add:github:not-ready");
    assert.isDefined(github?.setupRequired);
    assert.deepStrictEqual(github?.action, {
      _tag: "OpenSettingsSection",
      section: "source-control",
    });
  });
});

describe("the palette's settings rows", () => {
  it("list Tools and Secrets only when a server offers them, as apps/web", () => {
    const search = (overrides: Partial<PaletteInput>) =>
      ["tools", "secrets", "mcp servers"].flatMap((query) => ids(input({ query, ...overrides })));
    const none = search({});
    for (const id of ["settings:tools", "settings:secrets", "setting:mcp-servers"]) {
      assert.notInclude(none, id);
    }
    const offered = search({
      settingsAvailability: {
        hasEnvironment: true,
        agentFeedback: false,
        fastWorktreeCheckout: false,
        textGenerators: false,
        secretProviders: true,
        mcpGateway: true,
      },
    });
    for (const id of ["settings:tools", "settings:secrets", "setting:mcp-servers"]) {
      assert.include(offered, id);
    }
  });
});

describe("the palette's settings results", () => {
  it("name only their section under the Settings group, as apps/web (#53311)", () => {
    const rows = buildPaletteGroups(input({ query: "privacy policy" })).flatMap(
      (group) => group.items,
    );
    const row = rows.find((item) => item.id === "setting:privacy-policy");
    assert.strictEqual(row?.description, "About");
  });
});

describe("the palette's project rows", () => {
  const keyed = (id: string, title: string, root: string, pinned = false): SidebarProject => ({
    ...project(id, title, root),
    ...(pinned ? { pinned: true } : {}),
    layoutKeys: {
      project: `${LOCAL_ENVIRONMENT_ID}:${root}`,
      expansion: [],
      order: [`${LOCAL_ENVIRONMENT_ID}:${root}`],
    },
  });
  const rows = [
    keyed("a", "Alpha", "/work/a"),
    keyed("b", "Beta", "/work/b"),
    keyed("c", "Gamma", "/work/c", true),
  ];
  // The "New thread in..." submenu lists every project.
  const projectRows = (palette: PaletteInput) =>
    ids({ ...palette, submenu: "new-thread-in" }).filter(
      (id) => id.startsWith("new-in:") && id !== "new-in:no-project",
    );

  it("follow apps/web's Manual order, pinned projects first, as its project picker", () => {
    assert.deepStrictEqual(
      projectRows(
        input({
          projects: rows,
          projectSortOrder: "manual",
          projectOrder: [`${LOCAL_ENVIRONMENT_ID}:/work/b`, `${LOCAL_ENVIRONMENT_ID}:/work/a`],
        }),
      ),
      [
        `new-in:${LOCAL_ENVIRONMENT_ID}\u0000c`,
        `new-in:${LOCAL_ENVIRONMENT_ID}\u0000b`,
        `new-in:${LOCAL_ENVIRONMENT_ID}\u0000a`,
      ],
    );
  });
});
