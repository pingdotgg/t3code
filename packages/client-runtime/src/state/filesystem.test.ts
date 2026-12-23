import { describe, expect, it } from "vite-plus/test";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";

import {
  composerBrowseEntries,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
  isComposerBrowseQuery,
  resolveFilesystemReadAccess,
} from "./filesystem.ts";

const SPLIT_SCOPES_SERVER = { serverUpdateScope: "environment:maintain" } as const;

describe("filesystem read access", () => {
  it.each([true])(
    "preserves a cached file grant offline with catalog ready=%s",
    (isCatalogReady) => {
      const input = {
        isCatalogReady,
        connection: { phase: "offline", error: null },
        session: { authenticated: true, scopes: [AuthFilesystemReadScope] },
        sessionError: null,
      } as const;
      expect(resolveFilesystemReadAccess(input)).toEqual({
        canReadFiles: true,
        isPending: false,
        error: null,
      });
      expect(
        resolveFilesystemReadAccess({ ...input, sessionError: "The session has expired." }),
      ).toEqual({ canReadFiles: false, isPending: false, error: "The session has expired." });
    },
  );

  it.each([
    { authenticated: true, scopes: [AuthOrchestrationReadScope], auth: SPLIT_SCOPES_SERVER },
    { authenticated: false, scopes: [AuthFilesystemReadScope], auth: SPLIT_SCOPES_SERVER },
  ] as const)("does not infer file access from an ungranted session", (session) => {
    expect(
      resolveFilesystemReadAccess({
        isCatalogReady: true,
        connection: { phase: "connected", error: null },
        session,
        sessionError: null,
      }),
    ).toEqual({ canReadFiles: false, isPending: false, error: null });
  });

  it("falls back to the orchestration grant on a server that predates filesystem:read", () => {
    expect(
      resolveFilesystemReadAccess({
        isCatalogReady: true,
        connection: { phase: "connected", error: null },
        session: { authenticated: true, scopes: [AuthOrchestrationReadScope], auth: {} },
        sessionError: null,
      }),
    ).toEqual({ canReadFiles: true, isPending: false, error: null });
  });
});

describe("filesystem browse model", () => {
  it("derives the browse target and navigation state", () => {
    expect(getFilesystemBrowsePath("~/projects/t3")).toEqual({
      isBrowsing: true,
      directoryPath: "~/projects/",
      filterQuery: "t3",
      parentPath: "~/",
      canBrowseUp: true,
    });
    expect(getFilesystemBrowsePath("D:", "Win32")).toEqual({
      isBrowsing: true,
      directoryPath: "D:\\",
      filterQuery: "",
      parentPath: null,
      canBrowseUp: false,
    });
    expect(getFilesystemBrowsePath("C:\\Users\\test", "MacIntel").isBrowsing).toBe(false);
    expect(getFilesystemBrowsePath("~/projects/", "", false).isBrowsing).toBe(false);
  });

  it.each([
    ["/", "", true],
    ["/etc/pac", "", true],
    ["~/", "", true],
    ["C:\\Users", "windows", true],
    ["C:\\Users", "linux", false],
    ["~", "", false],
    ["./src", "", false],
    ["../src", "", false],
    ["src/index.ts", "", false],
  ])("decides whether @%s on %j browses the host", (query, platform, expected) => {
    expect(isComposerBrowseQuery(query, platform)).toBe(expected);
  });

  it("builds the composer's rows for a listing", () => {
    const rows = (
      query: string,
      parentPath: string,
      names: ReadonlyArray<readonly [string, ("file" | "directory")?]>,
      platform = "linux",
    ) =>
      composerBrowseEntries(query, platform, {
        parentPath,
        entries: names.map(([name, kind]) => ({ name, fullPath: `${parentPath}/${name}`, kind })),
      }).map((entry) => [entry.name, entry.kind, entry.openQuery]);

    expect(
      rows("~/pac", "/home/me", [
        ["pacman.d", "directory"],
        ["pac docs", "directory"],
        ["pacman.conf", "file"],
        ["other", "file"],
      ]),
    ).toEqual([
      ["pacman.d", "directory", "~/pacman.d/"],
      ["pac docs", "directory", null],
      ["pacman.conf", "file", null],
    ]);
    // On POSIX a backslash is part of a name under `~/` too; on Windows it separates folders.
    expect(rows("~/a\\b", "/home/me", [["a\\b", "directory"]])).toEqual([
      ["a\\b", "directory", "~/a\\b/"],
    ]);
    expect(rows("~/a\\b", "C:\\Users\\me\\a", [["bin", "directory"]], "windows")).toEqual([
      ["bin", "directory", "~/a\\bin\\"],
    ]);
    // An older server sends folders without a kind, hidden ones included.
    expect(rows("/etc/", "/etc", [[".git"], ["ssl"]])).toEqual([
      [".", "directory", null],
      ["ssl", "directory", "/etc/ssl/"],
    ]);
    expect(rows("/home/me/.", "/home", [["me"]])).toEqual([]);
    expect(rows("/", "/", [["etc", "directory"]])).toEqual([["etc", "directory", "/etc/"]]);
    expect(rows("C:\\", "C:\\", [["Users", "directory"]], "windows")).toEqual([
      ["Users", "directory", "C:\\Users\\"],
    ]);
  });

  it("completes Tab like a shell", () => {
    const entry = (name: string) => ({ name, fullPath: `/Users/me/${name}` });
    expect(getFilesystemBrowseTabCompletion([entry("Creations")], "Creation")).toEqual({
      name: "Creations",
      isComplete: true,
    });
    expect(getFilesystemBrowseTabCompletion([entry("OpenSourced"), entry("OpenAI")], "op")).toEqual(
      { name: "Open", isComplete: false },
    );
    expect(getFilesystemBrowseTabCompletion([entry("Open"), entry("Opal")], "Op")).toBeNull();
    expect(getFilesystemBrowseTabCompletion([entry("openAI"), entry("OpenSource")], "o")).toEqual({
      name: "open",
      isComplete: false,
    });
    expect(getFilesystemBrowseTabCompletion([entry("😀one"), entry("😁two")], "")).toBeNull();
    expect(getFilesystemBrowseTabCompletion([entry("ΟΣα"), entry("οσβ")], "ο")).toBeNull();
    expect(getFilesystemBrowseTabCompletion([entry("İfoo"), entry("İfar")], "i\u0307")).toEqual({
      name: "İf",
      isComplete: false,
    });
    expect(getFilesystemBrowseTabCompletion([entry("😀one"), entry("😀other")], "😀")).toEqual({
      name: "😀o",
      isComplete: false,
    });
    expect(getFilesystemBrowseTabCompletion([], "x")).toBeNull();
    // The list also shows substring and fuzzy matches; Tab completes only the typed name.
    expect(getFilesystemBrowseTabCompletion([entry("t3code"), entry("my-t3code")], "t3")).toEqual({
      name: "t3code",
      isComplete: true,
    });
    expect(
      getFilesystemBrowseTabCompletion(
        [entry("OpenSourced"), entry("OpenAI"), entry("reopen"), entry("photos")],
        "op",
      ),
    ).toEqual({ name: "Open", isComplete: false });
    expect(getFilesystemBrowseTabCompletion([entry("t3code")], "tcd")).toBeNull();
    // A decomposed and a composed name share their composed prefix.
    expect(
      getFilesystemBrowseTabCompletion([entry("e\u0301clair"), entry("\u00e9cole")], "\u00e9"),
    ).toEqual({ name: "\u00e9c", isComplete: false });
    // Names that already share a raw prefix keep their own spelling.
    expect(getFilesystemBrowseTabCompletion([entry("e\u0301"), entry("e\u0301cole")], "e")).toEqual(
      { name: "e\u0301", isComplete: false },
    );
    // Names that differ only in normalization are two folders on Linux; Tab never picks one.
    expect(
      getFilesystemBrowseTabCompletion([entry("e\u0301"), entry("\u00e9")], "\u00e9"),
    ).toBeNull();
    // The composed comparison must still extend what was typed.
    expect(
      getFilesystemBrowseTabCompletion([entry("e\u0301\u0323a"), entry("e\u0323\u0301b")], "e"),
    ).toBeNull();
    // A decomposed raw prefix that only respells the composed query is not a completion.
    expect(
      getFilesystemBrowseTabCompletion([entry("E\u0301"), entry("e\u0301a")], "\u00e9"),
    ).toBeNull();
    // The shared prefix never ends inside a flag or a joined emoji.
    expect(
      getFilesystemBrowseTabCompletion(
        [entry("\u{1f1fa}\u{1f1f8} docs"), entry("\u{1f1fa}\u{1f1e6} docs")],
        "",
      ),
    ).toBeNull();
    expect(
      getFilesystemBrowseTabCompletion(
        [entry("\u{1f469}\u200d\u{1f4bb} work"), entry("\u{1f469}\u200d\u{1f52c} lab")],
        "",
      ),
    ).toBeNull();
    expect(
      getFilesystemBrowseTabCompletion(
        [entry("\u{1f1fa}\u{1f1f8} a"), entry("\u{1f1fa}\u{1f1f8} b")],
        "",
      ),
    ).toEqual({
      name: "\u{1f1fa}\u{1f1f8} ",
      isComplete: false,
    });
    // Accents fold like the visible list, but a name spelled as typed wins.
    expect(getFilesystemBrowseTabCompletion([entry("Café")], "cafe")).toEqual({
      name: "Café",
      isComplete: true,
    });
    expect(
      getFilesystemBrowseTabCompletion([entry("Café-a"), entry("Cafe\u0301-b")], "cafe"),
    ).toEqual({
      name: "Café-",
      isComplete: false,
    });
    expect(getFilesystemBrowseTabCompletion([entry("cafe-old"), entry("Café")], "cafe")).toEqual({
      name: "cafe-old",
      isComplete: true,
    });
  });
});

describe("browse navigation", () => {
  it("only commits the latest valid navigation", async () => {
    const navigation = createBrowseNavigationCoordinator();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const commits: string[] = [];
    const commit = (name: string) => () => commits.push(name);
    const firstRun = navigation.run(() => first.promise, commit("first"));
    const secondRun = navigation.run(() => second.promise, commit("second"));

    second.resolve();
    await expect(secondRun).resolves.toBe(true);
    first.resolve();
    await expect(firstRun).resolves.toBe(false);

    const invalidated = Promise.withResolvers<void>();
    const invalidatedRun = navigation.run(() => invalidated.promise, commit("stale"));
    navigation.invalidate();
    invalidated.resolve();

    await expect(invalidatedRun).resolves.toBe(false);
    expect(commits).toEqual(["second"]);
  });
});

describe("browse entry filtering", () => {
  const entries = ["my-t3code", "t3code", "cotton", "T3Code-old", ".t3", "docs"].map((name) => ({
    name,
    fullPath: `~/code/${name}`,
  }));
  const names = (query: string) =>
    filterFilesystemBrowseEntries(entries, query).visibleEntries.map((entry) => entry.name);

  it("matches substrings and subsequences, best match first", () => {
    expect(names("code")).toEqual(["t3code", "T3Code-old", "my-t3code"]);
    expect(names("t3c")).toEqual(["t3code", "T3Code-old", "my-t3code"]);
    expect(names("tcd")).toEqual(["t3code", "T3Code-old", "my-t3code"]);
    expect(names("xyz")).toEqual([]);
  });

  it("matches across NFD and NFC spellings of a name", () => {
    const decomposed = [{ name: "Cafe\u0301", fullPath: "~/Cafe\u0301" }];
    const composed = [{ name: "Caf\u00e9", fullPath: "~/Caf\u00e9" }];
    expect(filterFilesystemBrowseEntries(decomposed, "caf\u00e9").visibleEntries).toEqual(
      decomposed,
    );
    expect(filterFilesystemBrowseEntries(composed, "cafe\u0301").visibleEntries).toEqual(composed);
  });
});
