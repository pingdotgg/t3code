import { describe, expect, it } from "vite-plus/test";

import {
  deriveFolderBreadcrumbs,
  deriveRecentFolders,
  describeFolderSearch,
  folderSearchRequest,
  folderSearchRequestKey,
  folderSearchRequestQuery,
  parseFolderSearchRequestKey,
  projectRootsByRecency,
  rememberVisitedFolder,
  resolveActivePlaceId,
  revealScrollOffset,
} from "./FolderBrowser.logic";

const macPlaces = [
  { id: "home", label: "Home", path: "/Users/me", kind: "home" },
  { id: "documents", label: "Documents", path: "/Users/me/Documents", kind: "documents" },
  { id: "volume:/", label: "Macintosh HD", path: "/", kind: "volume" },
  { id: "volume:/Volumes/Secret", label: "Secret", path: "/Volumes/Secret", kind: "volume" },
] as const;

describe("deriveFolderBreadcrumbs", () => {
  it.each([
    {
      name: "collapses the host's home into one crumb",
      directoryPath: "/Users/me/Documents/Projects/",
      homePath: "/Users/me",
      crumbs: [
        { kind: "home", label: "me", path: "/Users/me/" },
        { kind: "folder", label: "Documents", path: "/Users/me/Documents/" },
        { kind: "folder", label: "Projects", path: "/Users/me/Documents/Projects/" },
      ],
    },
    {
      name: "starts a ~ path at home without knowing where home is",
      directoryPath: "~/code/app/",
      homePath: null,
      crumbs: [
        { kind: "home", label: "~", path: "~/" },
        { kind: "folder", label: "code", path: "~/code/" },
        { kind: "folder", label: "app", path: "~/code/app/" },
      ],
    },
    {
      name: "starts a mounted volume at its name",
      directoryPath: "/Volumes/Secret/Apps/",
      homePath: "/Users/me",
      crumbs: [
        { kind: "volume", label: "Secret", path: "/Volumes/Secret/" },
        { kind: "folder", label: "Apps", path: "/Volumes/Secret/Apps/" },
      ],
    },
    {
      name: "names the startup disk at the root",
      directoryPath: "/usr/local/",
      homePath: "/Users/me",
      crumbs: [
        { kind: "volume", label: "Macintosh HD", path: "/" },
        { kind: "folder", label: "usr", path: "/usr/" },
        { kind: "folder", label: "local", path: "/usr/local/" },
      ],
    },
    {
      name: "prefers a home that lives on an external volume",
      directoryPath: "/Volumes/Secret/Users/me/x/",
      homePath: "/Volumes/Secret/Users/me",
      crumbs: [
        { kind: "home", label: "me", path: "/Volumes/Secret/Users/me/" },
        { kind: "folder", label: "x", path: "/Volumes/Secret/Users/me/x/" },
      ],
    },
  ])("$name", ({ directoryPath, homePath, crumbs }) => {
    expect(deriveFolderBreadcrumbs({ directoryPath, homePath, places: macPlaces })).toEqual(crumbs);
  });

  it("reads a macOS mount as its volume and the root as / without a places list", () => {
    expect(
      deriveFolderBreadcrumbs({ directoryPath: "/Volumes/Secret/", homePath: null, places: [] }),
    ).toEqual([{ kind: "volume", label: "Secret", path: "/Volumes/Secret/" }]);
    expect(deriveFolderBreadcrumbs({ directoryPath: "/", homePath: null, places: [] })).toEqual([
      { kind: "volume", label: "/", path: "/" },
    ]);
  });

  it("follows Windows drives and a home whose case differs", () => {
    expect(
      deriveFolderBreadcrumbs({
        directoryPath: "C:\\users\\me\\code\\",
        homePath: "C:\\Users\\me",
        places: [{ label: "C:", path: "C:\\", kind: "volume" }],
      }),
    ).toEqual([
      { kind: "home", label: "me", path: "C:\\users\\me\\" },
      { kind: "folder", label: "code", path: "C:\\users\\me\\code\\" },
    ]);
    expect(
      deriveFolderBreadcrumbs({ directoryPath: "D:\\work\\", homePath: null, places: [] }),
    ).toEqual([
      { kind: "volume", label: "D:", path: "D:\\" },
      { kind: "folder", label: "work", path: "D:\\work\\" },
    ]);
  });

  it("has no trail for a path the browser cannot follow", () => {
    expect(deriveFolderBreadcrumbs({ directoryPath: "dev/", homePath: null, places: [] })).toEqual(
      [],
    );
  });
});

describe("resolveActivePlaceId", () => {
  it.each([
    ["/Users/me/Documents/app/", "documents"],
    ["/Users/me/", "home"],
    ["~/Documents/", "documents"],
    ["/Volumes/Secret/Apps/", "volume:/Volumes/Secret"],
    ["/usr/", "volume:/"],
    ["dev/", null],
  ])("lights up the place holding %s", (directoryPath, id) => {
    expect(resolveActivePlaceId({ directoryPath, homePath: "/Users/me", places: macPlaces })).toBe(
      id,
    );
  });

  it("keeps a rail place lit inside a recent folder, which the rail does not show", () => {
    const railPlaces = macPlaces;
    const places = [
      ...railPlaces,
      { id: "recent:/Users/me/Documents/app/", path: "/Users/me/Documents/app/" },
    ];
    const directoryPath = "/Users/me/Documents/app/";
    expect(resolveActivePlaceId({ directoryPath, homePath: "/Users/me", places })).toBe(
      "recent:/Users/me/Documents/app/",
    );
    expect(resolveActivePlaceId({ directoryPath, homePath: "/Users/me", places: railPlaces })).toBe(
      "documents",
    );
  });
});

describe("revealScrollOffset", () => {
  const rail = { viewportWidth: 300, contentWidth: 900, margin: 24 };
  it.each([
    { name: "leaves a visible chip alone", itemX: 100, itemWidth: 80, scrollX: 0, offset: null },
    {
      name: "brings a chip past the right edge in",
      itemX: 400,
      itemWidth: 80,
      scrollX: 0,
      offset: 204,
    },
    {
      name: "brings a chip before the left edge in",
      itemX: 100,
      itemWidth: 80,
      scrollX: 200,
      offset: 76,
    },
    { name: "stops at the rail's start", itemX: 10, itemWidth: 80, scrollX: 100, offset: 0 },
    { name: "stops at the rail's end", itemX: 850, itemWidth: 50, scrollX: 0, offset: 600 },
    {
      name: "starts a chip wider than the rail",
      itemX: 400,
      itemWidth: 400,
      scrollX: 0,
      offset: 376,
    },
  ])("$name", ({ itemX, itemWidth, scrollX, offset }) => {
    expect(revealScrollOffset({ ...rail, itemX, itemWidth, scrollX })).toBe(offset);
  });

  it.each([
    { viewportWidth: 200, itemX: 100, itemWidth: 190, scrollX: 0 },
    { viewportWidth: 24, itemX: 25, itemWidth: 1, scrollX: 27 },
    { viewportWidth: 200, itemX: 100, itemWidth: 200, scrollX: 99.5 },
  ])("reveals the full chip when only the chip fits ($viewportWidth pt)", (input) => {
    const offset = revealScrollOffset({ ...rail, ...input }) ?? input.scrollX;
    expect(offset).toBeLessThanOrEqual(input.itemX);
    expect(offset + input.viewportWidth).toBeGreaterThanOrEqual(input.itemX + input.itemWidth);
  });

  it("waits for the rail to be measured", () => {
    expect(
      revealScrollOffset({ ...rail, viewportWidth: 0, itemX: 400, itemWidth: 80, scrollX: 0 }),
    ).toBeNull();
  });
});

describe("deriveRecentFolders", () => {
  it("lists visited folders, then project folders, once each and never a place again", () => {
    expect(
      deriveRecentFolders({
        visitedPaths: ["~/code/app/", "/Users/me/Documents/", "/Volumes/Secret/Apps/"],
        projectRoots: [
          "/Users/me/code/app/web",
          "/Volumes/Secret/Apps/site",
          "/Users/me/work/api",
          "/Users/me/work/cli",
          "/Users/me/Documents/notes",
          "/srv/a/one",
          "/srv/b/two",
        ],
        homePath: "/Users/me",
        placePaths: macPlaces.map((place) => place.path),
      }).map((folder) => [folder.label, folder.path]),
    ).toEqual([
      ["app", "/Users/me/code/app/"],
      ["Apps", "/Volumes/Secret/Apps/"],
      ["work", "/Users/me/work/"],
      ["a", "/srv/a/"],
      ["b", "/srv/b/"],
    ]);
  });
});

describe("projectRootsByRecency", () => {
  it("orders the host's own live projects by recent activity", () => {
    const project = (workspaceRoot: string, updatedAt: string, extra: object = {}) => ({
      environmentId: "mac",
      workspaceRoot,
      updatedAt,
      ...extra,
    });
    expect(
      projectRootsByRecency(
        [
          project("/old", "2026-01-01T00:00:00.000Z"),
          project("/new", "2026-03-01T00:00:00.000Z"),
          project("/archived", "2026-04-01T00:00:00.000Z", { archivedAt: "2026-04-02T00:00:00Z" }),
          project("/scratch", "2026-04-01T00:00:00.000Z", { isScratch: true }),
          project("/other-host", "2026-04-01T00:00:00.000Z", { environmentId: "linux" }),
        ],
        "mac",
      ),
    ).toEqual(["/new", "/old"]);
  });
});

describe("rememberVisitedFolder", () => {
  it("keeps the newest destination first and drops the folders walked through to it", () => {
    let visited: ReadonlyArray<string> = [];
    for (const path of ["/work/", "/work/app", "/srv/", "/work/app/src/", "/srv/"]) {
      visited = rememberVisitedFolder(visited, path);
    }
    expect(visited).toEqual(["/srv/", "/work/app/src/"]);
    expect(rememberVisitedFolder(visited, "dev/")).toBe(visited);
  });

  it("keeps only the latest few", () => {
    let visited: ReadonlyArray<string> = [];
    for (let index = 0; index < 12; index++)
      visited = rememberVisitedFolder(visited, `/f${index}/`);
    expect(visited).toHaveLength(8);
    expect(visited[0]).toBe("/f11/");
  });
});

describe("folderSearchRequestQuery", () => {
  it.each([
    ["", null],
    [" a ", null],
    [" ap ", "ap"],
    ["x".repeat(200), "x".repeat(128)],
  ])("sends %j as %j", (query, request) => {
    expect(folderSearchRequestQuery(query)).toBe(request);
  });
});

describe("folderSearchRequest", () => {
  it("asks for a deep search below the open folder, and compares requests by value", () => {
    const request = folderSearchRequest("/work/", "  cli ");
    expect(request).toEqual({ rootPath: "/work/", query: "cli" });
    expect(parseFolderSearchRequestKey(folderSearchRequestKey(request))).toEqual(request);
    expect(folderSearchRequestKey(folderSearchRequest("/work/", "cli"))).toBe(
      folderSearchRequestKey(request),
    );
    expect(folderSearchRequest("/work/", "c")).toBeNull();
    expect(folderSearchRequest("", "cli")).toBeNull();
    expect(parseFolderSearchRequestKey(null)).toBeNull();
  });
});

describe("describeFolderSearch", () => {
  const entry = (relativePath: string) => ({
    name: relativePath.split("/").at(-1)!,
    fullPath: `/work/${relativePath}`,
    relativePath,
  });
  const request = (query: string, rootPath = "/work/") => ({ rootPath, query });

  it("only filters the open folder when the host cannot search deeper", () => {
    expect(
      describeFolderSearch({
        requested: null,
        settled: null,
        isPending: false,
        result: null,
        localPaths: [],
      }),
    ).toEqual({
      isSearching: false,
      entries: [],
      truncated: false,
      noMatches: true,
      incomplete: false,
      error: null,
    });
  });

  it.each([
    { name: "typing settles", settled: request("cl"), isPending: false },
    { name: "the host answers", settled: request("cli"), isPending: true },
  ])("holds off on no matches while $name", ({ settled, isPending }) => {
    expect(
      describeFolderSearch({
        requested: request("cli"),
        settled,
        isPending,
        result: null,
        localPaths: [],
      }),
    ).toMatchObject({ isSearching: true, noMatches: false });
  });

  it.each([
    { name: "typing settles", settled: request("cl") },
    { name: "another folder's search settles", settled: request("cli", "/elsewhere/") },
  ])("offers no stale matches or errors while $name", ({ settled }) => {
    expect(
      describeFolderSearch({
        requested: request("cli"),
        settled,
        isPending: false,
        result: { entries: [entry("apps/client")], truncated: true },
        error: "Search failed",
        localPaths: [],
      }),
    ).toEqual({
      isSearching: true,
      entries: [],
      truncated: false,
      noMatches: false,
      incomplete: false,
      error: null,
    });
  });

  it("matches the settled search to the open folder however its path is spelled", () => {
    expect(
      describeFolderSearch({
        requested: request("cli", "/work/"),
        settled: request("cli", "/work"),
        isPending: false,
        result: { entries: [entry("apps/client")], truncated: false },
        localPaths: [],
      }).entries,
    ).toEqual([entry("apps/client")]);
  });

  it("skips matches the folder already lists and notes a search cut short", () => {
    expect(
      describeFolderSearch({
        requested: request("cli"),
        settled: request("cli"),
        isPending: false,
        result: { entries: [entry("client"), entry("apps/client")], truncated: true },
        localPaths: ["/work/client/"],
      }),
    ).toEqual({
      isSearching: false,
      entries: [entry("apps/client")],
      truncated: true,
      noMatches: false,
      incomplete: false,
      error: null,
    });
  });

  it("calls a cut-short search that found nothing incomplete, not top matches", () => {
    expect(
      describeFolderSearch({
        requested: request("zz"),
        settled: request("zz"),
        isPending: false,
        result: { entries: [], truncated: true },
        localPaths: [],
      }),
    ).toMatchObject({ truncated: false, noMatches: true, incomplete: true });
  });

  it("shows the settled search's error", () => {
    expect(
      describeFolderSearch({
        requested: request("zz"),
        settled: request("zz"),
        isPending: false,
        result: null,
        error: "Search failed",
        localPaths: [],
      }).error,
    ).toBe("Search failed");
  });
});
