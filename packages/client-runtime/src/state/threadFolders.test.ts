import { EnvironmentId, ThreadFolderId, ThreadId, type ThreadFolderRule } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createThreadFolderMemberKeysAtom,
  type EnvironmentThreadFolder,
  layoutThreadFolders,
  readThreadFolderMembers,
  resolveFolderReorder,
  resolveThreadFolderBlockPlacement,
  resolveThreadFolderPlacement,
  threadFolderBlockThreads,
  threadFolderCollect,
  type ThreadFolderCollectChoice,
  threadFolderCollectChoices,
  threadFolderCollectUpdate,
  threadFolderDestinations,
  withSubfolderThreads,
} from "./threadFolders.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const thread = (environmentId: EnvironmentId, id: string) => ({
  environmentId,
  id: ThreadId.make(id),
});
const folder = (
  environmentId: EnvironmentId,
  id: string,
  threadIds: ReadonlyArray<string>,
): EnvironmentThreadFolder => ({
  environmentId,
  id: ThreadFolderId.make(id),
  name: id,
  icon: null,
  rule: null,
  autoFile: false,
  ruleSetAt: null,
  workspaceRoot: null,
  pinnedAt: null,
  parentFolderId: null,
  threadIds: threadIds.map((id) => ThreadId.make(id)),
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});
const subfolder = (parent: string, id: string, threadIds: ReadonlyArray<string>) => ({
  ...folder(local, id, threadIds),
  parentFolderId: ThreadFolderId.make(parent),
});
const pinnedAt = "2026-01-02T00:00:00.000Z";

describe("layoutThreadFolders", () => {
  it("keeps thread order inside folders, keeps empty folders, and scopes membership by environment", () => {
    const threads = [
      thread(local, "b"),
      thread(remote, "a"),
      thread(local, "a"),
      thread(local, "c"),
    ];
    const layout = layoutThreadFolders({
      threads,
      folders: [folder(local, "reviews", ["a", "b", "missing"]), folder(local, "empty", [])],
    });
    expect(layout.blocks.map((block) => [block.key, block.threads.map((t) => t.id)])).toEqual([
      ["local:reviews", ["b", "a"]],
      ["local:empty", []],
    ]);
    expect(layout.unfiled.map((t) => `${t.environmentId}:${t.id}`)).toEqual([
      "remote:a",
      "local:c",
    ]);
  });

  it("puts pinned folders first, each group in folder order", () => {
    const pinned = (id: string, at: string) => ({ ...folder(local, id, []), pinnedAt: at });
    const layout = layoutThreadFolders({
      threads: [],
      folders: [
        folder(local, "plain", []),
        pinned("later", "2026-01-03T00:00:00.000Z"),
        pinned("earlier", "2026-01-02T00:00:00.000Z"),
      ],
    });
    expect(layout.blocks.map((block) => block.folder.id)).toEqual(["later", "earlier", "plain"]);
  });

  it("nests subfolders under their parent and pins them only among siblings", () => {
    const layout = layoutThreadFolders({
      threads: [thread(local, "a"), thread(local, "b"), thread(local, "c")],
      folders: [
        subfolder("pay", "api", ["b"]),
        folder(local, "ops", []),
        folder(local, "pay", ["a"]),
        { ...subfolder("pay", "client", ["c"]), pinnedAt },
        { ...folder(local, "late", []), pinnedAt },
        // Bad data never makes a third level or loses a folder.
        subfolder("missing", "orphan", []),
        subfolder("api", "third", []),
      ],
    });
    expect(
      layout.blocks.map((block) => [block.folder.id, block.children.map((c) => c.folder.id)]),
    ).toEqual([
      ["late", []],
      ["ops", []],
      ["pay", ["client", "api"]],
      ["orphan", []],
      ["third", []],
    ]);
    const pay = layout.blocks[2]!;
    expect(pay.threads.map((t) => t.id)).toEqual(["a"]);
    expect(pay.children.map((child) => child.threads.map((t) => t.id))).toEqual([["c"], ["b"]]);
    // A collapsed parent counts its subfolders' threads too.
    expect(threadFolderBlockThreads(pay).map((t) => t.id)).toEqual(["a", "c", "b"]);
    expect(layout.unfiled).toEqual([]);
  });
});

describe("resolveThreadFolderBlockPlacement", () => {
  it("places a parent by every thread in it, subfolders included", () => {
    const [pay] = layoutThreadFolders({
      threads: [thread(local, "a"), thread(local, "b")],
      folders: [folder(local, "pay", ["a"]), subfolder("pay", "api", ["b"])],
    }).blocks;
    const sections =
      (own: "active" | "snoozed" | "settled", sub: "active" | "snoozed" | "settled") =>
      (t: { readonly id: ThreadId }) =>
        t.id === "a" ? own : sub;
    expect(resolveThreadFolderBlockPlacement(pay!, sections("snoozed", "snoozed"))).toBe("snoozed");
    // One open thread in a subfolder keeps the whole parent, subfolder and all, on top.
    expect(resolveThreadFolderBlockPlacement(pay!, sections("settled", "active"))).toBe("open");
    expect(resolveThreadFolderBlockPlacement(pay!, sections("active", "settled"))).toBe("open");
    expect(
      resolveThreadFolderBlockPlacement(
        { ...pay!, folder: { ...pay!.folder, pinnedAt } },
        sections("settled", "settled"),
      ),
    ).toBe("open");
  });
});

describe("threadFolderDestinations", () => {
  const folders = [
    folder(local, "pay", ["t"]),
    subfolder("pay", "api", []),
    folder(local, "ops", []),
    folder(remote, "far", []),
  ];
  const destinations = (subject: Parameters<typeof threadFolderDestinations>[1]) =>
    threadFolderDestinations(folders, subject).map((entry) => [
      entry.path,
      entry.current,
      entry.disabled,
    ]);

  it("lists a thread's environment's folders with subfolders by full path", () => {
    expect(destinations({ thread: thread(local, "t") })).toEqual([
      ["pay", true, false],
      ["pay / api", false, false],
      ["ops", false, false],
    ]);
  });

  it("lets a folder go only where it keeps two levels at most", () => {
    expect(destinations({ folder: folders[1]! })).toEqual([
      ["pay", true, false],
      ["pay / api", false, true],
      ["ops", false, false],
    ]);
    expect(destinations({ folder: folders[2]! })).toEqual([
      ["pay", false, false],
      ["pay / api", false, true],
      ["ops", false, true],
    ]);
    // A folder with subfolders stays at the top level.
    expect(destinations({ folder: folders[0]! }).every(([, , disabled]) => disabled)).toBe(true);
  });

  it("adds subfolder threads for actions on the whole folder", () => {
    expect(withSubfolderThreads(folders, folders[0]!).threadIds).toEqual(["t"]);
    const filled = [...folders, subfolder("pay", "client", ["u", "v"])];
    expect(withSubfolderThreads(filled, filled[0]!).threadIds).toEqual(["t", "u", "v"]);
    expect(withSubfolderThreads(filled, filled[2]!)).toBe(filled[2]);
  });
});

describe("resolveThreadFolderPlacement", () => {
  it("moves a folder to a shelf only when every member is on it", () => {
    expect(resolveThreadFolderPlacement([])).toBe("open");
    expect(resolveThreadFolderPlacement(["active", "active"])).toBe("open");
    expect(resolveThreadFolderPlacement(["snoozed", "snoozed"])).toBe("snoozed");
    expect(resolveThreadFolderPlacement(["settled"])).toBe("settled");
    expect(resolveThreadFolderPlacement(["snoozed", "active"])).toBe("open");
    expect(resolveThreadFolderPlacement(["active", "pinned"])).toBe("open");
    expect(resolveThreadFolderPlacement(["pinned", "pinned"])).toBe("open");
    expect(resolveThreadFolderPlacement(["settled"], { folderPinned: true })).toBe("open");
  });
});

describe("resolveFolderReorder", () => {
  it.each([
    [0, { beforeFolderId: "a" }],
    [1, null],
    [2, null],
    [3, { beforeFolderId: "d" }],
    [4, { beforeFolderId: null }],
  ])("drops b at slot %i", (index, expected) => {
    expect(resolveFolderReorder(["a", "b", "c", "d"], ["a", "b", "c", "d"], "b", index)).toEqual(
      expected,
    );
  });

  it("orders within the section the folder shows in", () => {
    const order = ["settled", "b", "c", "late"];
    expect(resolveFolderReorder(order, ["b", "c"], "b", 2)).toEqual({ beforeFolderId: "late" });
    expect(resolveFolderReorder(order, ["c", "b"], "b", 0)).toEqual({ beforeFolderId: "c" });
  });
});

describe("threadFolderCollect", () => {
  const base = folder(local, "f", []);
  const off = { topic: false, branches: [], worktrees: [], custom: false };
  it.each([
    [null, true, off],
    [{ smart: true }, false, off],
    [{ smart: true }, true, { ...off, topic: true }],
    [{ branches: ["a", "b"] }, true, { ...off, branches: ["a", "b"] }],
    [
      { smart: true, branches: ["a"], worktrees: ["t3-1"] },
      true,
      { topic: true, branches: ["a"], worktrees: ["t3-1"], custom: false },
    ],
    [{ smart: true, titleKeywords: ["x"] }, true, { ...off, custom: true }],
  ] as const)("%j autoFile=%s", (rule, autoFile, expected) => {
    expect(threadFolderCollect({ ...base, rule, autoFile })).toEqual(expected);
  });

  it("toggles one option at a time and turns off when none is left", () => {
    const update = (
      rule: ThreadFolderRule | null,
      autoFile: boolean,
      choice: ThreadFolderCollectChoice,
    ) => threadFolderCollectUpdate({ ...base, rule, autoFile }, choice);
    expect(update({ smart: true }, true, { by: "branch", value: "main" })).toEqual({
      type: "folder.update",
      folderId: base.id,
      rule: { smart: true, branches: ["main"] },
      autoFile: true,
    });
    expect(update({ smart: true, branches: ["main"] }, true, { by: "topic" })).toMatchObject({
      rule: { branches: ["main"] },
    });
    expect(update({ branches: ["main"] }, true, { by: "branch", value: "main" })).toEqual({
      type: "folder.update",
      folderId: base.id,
      rule: null,
      autoFile: false,
    });
    expect(update({ branches: ["main"] }, false, { by: "worktree", value: "t3-1" })).toMatchObject({
      rule: { worktrees: ["t3-1"] },
      autoFile: true,
    });
    expect(update({ titleKeywords: ["x"] }, true, { by: "topic" })).toMatchObject({
      rule: { smart: true },
    });
    expect(update({ smart: true }, true, { by: "off" })).toMatchObject({ autoFile: false });
    expect(update(null, false, { by: "off" })).toBeNull();
  });
});

describe("threadFolderCollectChoices", () => {
  const shell = (id: string, branch: string | null, worktreePath: string | null, at: string) => ({
    ...thread(local, id),
    branch,
    worktreePath,
    updatedAt: at,
    archivedAt: null,
  });
  it("lists the folder's own branches first, then recent ones, keeping the current value", () => {
    const choices = threadFolderCollectChoices(
      { ...folder(local, "f", ["member"]), rule: { branches: ["old/*"] }, autoFile: true },
      [
        shell("recent", "feat/b", "/w/t3-2/", "2026-01-03"),
        shell("member", "feat/a", "/w/t3-1", "2026-01-01"),
        shell("dupe", "feat/b", null, "2026-01-02"),
        { ...shell("remote", "remote", null, "2026-01-09"), environmentId: remote },
        shell("long", "x".repeat(201), null, "2026-01-10"),
      ],
    );
    expect(choices).toEqual({
      branches: ["old/*", "feat/a", "feat/b"],
      worktrees: ["t3-1", "t3-2"],
    });
  });
});

describe("readThreadFolderMembers", () => {
  it("loads missing members once per family and excludes other folders and environments", async () => {
    const loaded = thread(local, "loaded");
    const old = thread(local, "old");
    const sibling = thread(local, "sibling");
    const reads: ThreadId[] = [];
    const result = await readThreadFolderMembers(
      folder(local, "f", ["loaded", "old", "sibling", "archived"]),
      [loaded, thread(remote, "old")],
      async (id) => {
        reads.push(id);
        return id === old.id ? [old, sibling, thread(local, "unfiled"), thread(remote, "old")] : [];
      },
    );
    expect(result).toEqual([loaded, old, sibling]);
    expect(reads).toEqual([old.id, ThreadId.make("archived")]);
    await expect(
      readThreadFolderMembers(folder(local, "f", ["missing"]), [], async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
  });
});

it("retains only folder members omitted from each environment's shell", () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const folders = Atom.make([folder(local, "a", ["live", "old"]), folder(remote, "b", ["live"])]);
  const localSnapshot = Atom.make({ threads: [{ id: ThreadId.make("live") }] });
  const remoteSnapshot = Atom.make({ threads: [] as ReadonlyArray<{ readonly id: ThreadId }> });
  const keys = createThreadFolderMemberKeysAtom(folders, (environmentId) =>
    environmentId === local ? localSnapshot : remoteSnapshot,
  );
  const read = () => JSON.parse(registry.get(keys));
  expect(read()).toEqual([
    { environmentId: local, threadId: "old" },
    { environmentId: remote, threadId: "live" },
  ]);
  registry.set(localSnapshot, {
    threads: [{ id: ThreadId.make("live") }, { id: ThreadId.make("old") }],
  });
  expect(read()).toEqual([{ environmentId: remote, threadId: "live" }]);
  registry.set(folders, []);
  expect(read()).toEqual([]);
});
