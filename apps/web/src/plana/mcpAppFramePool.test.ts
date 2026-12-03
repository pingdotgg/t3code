import { describe, expect, it } from "vite-plus/test";

import {
  keepAliveFrameKeys,
  nextFramePool,
  visibleWorkspaceMcpPage,
  type PooledMcpAppFrame,
} from "./mcpAppFramePool";
import type { WorkspaceMcpAppPage } from "./workspaceMcpApps";

const page = (slug: string, version: string | null = "dpl_1", workspace = "w1") =>
  ({
    slug,
    label: slug,
    section: "Appar",
    icon: "app-window",
    uri: `ui://executor/${slug}/index.html`,
    mimeType: "text/html;profile=mcp-app",
    ...(version === null ? {} : { version }),
    uiUrl: `/api/workspace-mcp-apps/ui?slug=${slug}&w=${workspace}${version ? `&v=${version}` : ""}`,
  }) satisfies WorkspaceMcpAppPage;

/** Opens each page in turn, the way navigating the sidebar does, and returns the pool. */
const visit = (
  pages: ReadonlyArray<WorkspaceMcpAppPage>,
  hidden: ReadonlyArray<string> = [],
  limit?: number,
  pool: ReadonlyArray<PooledMcpAppFrame> = [],
) =>
  pages.reduce(
    (current, active) => nextFramePool(current, active, keepAliveFrameKeys(pages, hidden), limit),
    pool,
  );

const slugs = (pool: ReadonlyArray<PooledMcpAppFrame>) => pool.map((entry) => entry.slug);

describe("mcpAppFramePool", () => {
  it("keeps visited apps mounted in the order they were first opened", () => {
    const [a, b] = [page("a"), page("b")];
    const pool = visit([a, b, a]);
    expect(slugs(pool)).toEqual(["a", "b"]);
    expect(nextFramePool(pool, a, keepAliveFrameKeys([a, b], []))).toBe(pool);
  });

  it("evicts the least recently used app past the limit", () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map((slug) => page(slug));
    const pool = visit([a!, b!, c!, a!, d!], [], 3);
    expect(slugs(pool)).toEqual(["a", "c", "d"]);
  });

  it("drops an app that discovery no longer lists", () => {
    const [a, b] = [page("a"), page("b")];
    const pool = visit([a, b]);
    expect(slugs(nextFramePool(pool, b, keepAliveFrameKeys([b], [])))).toEqual(["b"]);
  });

  it("drops an app hidden by policy or the user", () => {
    const [a, b] = [page("a"), page("b")];
    const pool = visit([a, b]);
    expect(slugs(nextFramePool(pool, b, keepAliveFrameKeys([a, b], ["a"])))).toEqual(["b"]);
  });

  it("opens no page for a hidden app, so its frame leaves the pool", () => {
    const [a, b] = [page("a"), page("b")];
    expect(visibleWorkspaceMcpPage([a, b], "a", [])).toBe(a);
    const hiddenA = visibleWorkspaceMcpPage([a, b], "a", ["a"]);
    expect(hiddenA).toBeUndefined();
    expect(nextFramePool(visit([a]), hiddenA, keepAliveFrameKeys([a, b], ["a"]))).toEqual([]);
  });

  it("drops every frame when the workspace URL changes", () => {
    const pool = visit([page("a"), page("b")]);
    const elsewhere = [page("a", "dpl_1", "w2"), page("b", "dpl_1", "w2")];
    expect(nextFramePool(pool, undefined, keepAliveFrameKeys(elsewhere, []))).toEqual([]);
  });

  it("replaces a frame whose UI version changed", () => {
    const pool = visit([page("a", "dpl_1")]);
    const redeployed = page("a", "dpl_2");
    const next = nextFramePool(pool, redeployed, keepAliveFrameKeys([redeployed], []));
    expect(next.map((entry) => entry.key)).toEqual([redeployed.uiUrl]);
  });

  it("does not keep an unversioned UI mounted once the user leaves it", () => {
    const [a, b] = [page("a", null), page("b")];
    expect(slugs(visit([a]))).toEqual(["a"]);
    expect(slugs(visit([a, b]))).toEqual(["b"]);
  });
});
