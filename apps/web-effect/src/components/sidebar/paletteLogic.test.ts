import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  buildPaletteGroups,
  inlineDescriptionOf,
  NO_CAPABILITIES,
  type PaletteCapabilities,
  type PaletteInput,
  threadStatusPill,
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

const threadItem = (title: string, projectId = "app") =>
  ({
    id: ThreadId.make(`thread-${title}`),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: ProjectId.make(projectId),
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
  }) satisfies Parameters<typeof sidebarThreadOf>[0];

const thread = (title: string, projectId = "app") => sidebarThreadOf(threadItem(title, projectId));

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

  it("put a thread whose message names the searched project above that project's threads, as apps/web (#62632)", () => {
    const mention = thread("Tune the cache", "other");
    const groups = buildPaletteGroups(
      input({
        projects: [
          project("app", "codething-mvp", "/work/app"),
          project("other", "infra", "/work/infra"),
        ],
        threads: [thread("Port the sidebar"), thread("Wire keybindings"), mention],
        query: "codething",
        messageMatches: [
          { thread: mention.ref, snippet: "deploy codething today", messageId: "m-1", quality: 1 },
        ],
      }),
    );
    const threads = groups.find((group) => group.id === "threads")?.items ?? [];
    assert.strictEqual(threads[0]?.thread, mention);
    assert.strictEqual(threads[0]?.match?.snippet, "deploy codething today");
    assert.lengthOf(threads, 3);
    assert.isUndefined(groups.find((group) => group.id === "messages"));
  });

  it("put a thread whose title holds the search above a message that mentions it, as apps/web (#67290)", () => {
    const titled = thread("Fix the mobile build flake");
    const mention = thread("Tune the cache");
    const groups = buildPaletteGroups(
      input({
        threads: [titled, mention],
        query: "mobile build",
        // Both threads have a message with the phrase; the title holds it too.
        messageMatches: [
          { thread: mention.ref, snippet: "check the mobile build", messageId: "m-1", quality: 2 },
          { thread: titled.ref, snippet: "the mobile build is red", messageId: "m-2", quality: 2 },
        ],
      }),
    );
    const rows = groups.flatMap((group) => group.items.map((item) => item.thread));
    assert.strictEqual(rows[0], titled);
    assert.strictEqual(rows[1], mention);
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
});

describe("the palette's thread status", () => {
  it.each([
    [{ status: "preparing" }, "Setting up"],
    [{ status: "running" }, "Working"],
    [{ status: "running", goalActive: true }, "Goal"],
    [{ status: "waiting" }, "Waiting"],
    [{ status: "failed", lastError: "limit", lastErrorClass: "usage_limit" }, "Limited"],
    [{ status: "failed", lastError: "boom" }, "Failed"],
  ] as const)("says what the sidebar row says for %o, as apps/web (#67817)", (fields, label) => {
    const row = sidebarThreadOf({ ...threadItem("Status"), ...fields });
    assert.strictEqual(threadStatusPill(row, mSource)?.label, label);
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
