import { EnvironmentId, type McpAppPagesApp, type McpAppPagesState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { frameKey, keepAliveKeys, nextFramePool, poolKey, type PooledPageFrame } from "./framePool";
import { formatAppHeading, formatAppPageHeading, formatAppPageTitle } from "./pageLabels";
import { resolveMcpAppPageLink } from "./pageLinks";

const ALPHA = EnvironmentId.make("alpha");
const BETA = EnvironmentId.make("beta");
const CONNECTION = '["executor",{"url":"https://executor.test/mcp"}]';

const uri = (slug: string, own: string) => `ui://${slug}/${encodeURIComponent(own)}`;

/** An app with one sidebar page, `<id>.open`. */
const app = (id: string): McpAppPagesApp => ({
  id,
  hidden: false,
  rows: [],
  pages: [
    {
      pageTool: `${id}.open`,
      title: id,
      resourceUri: uri(id, `ui://${id}/index.html`),
      sidebar: true,
    },
  ],
});

const ready = (...apps: ReadonlyArray<McpAppPagesApp | string>): McpAppPagesState => ({
  _tag: "ready",
  server: "executor",
  apps: apps.map((entry) => (typeof entry === "string" ? app(entry) : entry)),
});

const opened = (
  app: string,
  options: {
    environmentId?: EnvironmentId;
    attachmentId?: string;
    connection?: string;
    rowId?: string;
  } = {},
) => ({
  environmentId: options.environmentId ?? ALPHA,
  connection: options.connection ?? CONNECTION,
  pageTool: `${app}.open`,
  rowId: options.rowId ?? null,
  document: {
    attachmentId: options.attachmentId ?? `doc-${app}`,
    server: "executor",
    tool: `${app}.open`,
    resourceUri: uri(app, `ui://${app}/index.html`),
  },
  toolCall: { arguments: {}, result: { content: [] } },
});

const keep = (
  state: McpAppPagesState,
  options: {
    environmentId?: EnvironmentId;
    hidden?: ReadonlyArray<string>;
    pool?: ReadonlyArray<PooledPageFrame>;
  } = {},
) =>
  keepAliveKeys({
    environmentId: options.environmentId ?? ALPHA,
    connection: CONNECTION,
    state,
    hidden: options.hidden ?? [],
    pool: options.pool ?? [],
  });

/** Opens each page in turn, the way navigating the sidebar does, and returns the pool. */
const visit = (
  pages: ReadonlyArray<ReturnType<typeof opened>>,
  state: McpAppPagesState,
  limit?: number,
  pool: ReadonlyArray<PooledPageFrame> = [],
) => pages.reduce((current, active) => nextFramePool(current, active, keep(state), limit), pool);

const tools = (pool: ReadonlyArray<PooledPageFrame>) => pool.map((entry) => entry.pageTool);

describe("framePool", () => {
  it("keeps visited pages mounted in the order they were first opened", () => {
    const state = ready("a", "b");
    const pool = visit([opened("a"), opened("b"), opened("a")], state);
    expect(tools(pool)).toEqual(["a.open", "b.open"]);
    expect(nextFramePool(pool, pool[0], keep(state))).toBe(pool);
  });

  it("evicts the least recently used page past the limit, never the open one", () => {
    const state = ready("a", "b", "c", "d");
    const pool = visit(
      ["a", "b", "c", "a", "d"].map((app) => opened(app)),
      state,
      3,
    );
    expect(tools(pool)).toEqual(["a.open", "c.open", "d.open"]);
    expect(tools(nextFramePool(pool, opened("b"), keep(state), 1))).toEqual(["b.open"]);
  });

  it("drops a page the server no longer lists or an app that is hidden", () => {
    const pool = visit([opened("a"), opened("b")], ready("a", "b"));
    expect(tools(nextFramePool(pool, undefined, keep(ready("b"))))).toEqual(["b.open"]);
    expect(tools(nextFramePool(pool, undefined, keep(ready("a", "b"), { hidden: ["a"] })))).toEqual(
      ["b.open"],
    );
  });

  it("keeps this server's frames while its listing fails, and no other server's", () => {
    const pool = visit(
      [opened("a"), opened("b", { connection: '["executor",{"url":"https://other.test/mcp"}]' })],
      ready("a", "b"),
    );
    const failed: McpAppPagesState = { _tag: "unreachable", server: "executor", detail: "down" };
    expect(tools(nextFramePool(pool, undefined, keep(failed, { pool })))).toEqual(["a.open"]);
    expect(nextFramePool(pool, undefined, keep(failed, { pool, hidden: ["a"] }))).toEqual([]);
    const denied: McpAppPagesState = { _tag: "denied", server: "executor", detail: "signed out" };
    expect(nextFramePool(pool, undefined, keep(denied, { pool }))).toEqual([]);
  });

  it("drops frames of another environment or of changed pages server settings", () => {
    const [alpha, beta] = [opened("a"), opened("a", { environmentId: BETA })];
    expect(poolKey(alpha)).not.toBe(poolKey(beta));
    const onBeta = keep(ready("a"), { environmentId: BETA });
    expect(nextFramePool(visit([alpha], ready("a")), beta, onBeta)).toEqual([
      { ...beta, lastUsed: 2 },
    ]);
    const pool = visit([opened("a"), opened("b")], ready("a", "b"));
    const elsewhere = keepAliveKeys({
      environmentId: ALPHA,
      connection: '["executor",{"url":"https://other.test/mcp"}]',
      state: ready("a", "b"),
      hidden: [],
      pool,
    });
    expect(nextFramePool(pool, undefined, elsewhere)).toEqual([]);
  });

  it("keeps the frame when only the row changes, with the row's call", () => {
    const state = ready("a");
    const pool = visit([opened("a")], state);
    const row = opened("a", { rowId: "r1" });
    const next = nextFramePool(pool, row, keep(state));
    expect(frameKey(next[0]!)).toBe(frameKey(pool[0]!));
    expect(next[0]!.rowId).toBe("r1");
    expect(next[0]!.toolCall).toBe(row.toolCall);
  });

  it("remounts a page whose document changed and keeps its place", () => {
    const state = ready("a", "b");
    const pool = visit([opened("a"), opened("b")], state);
    const redeployed = opened("a", { attachmentId: "doc-a-2" });
    const next = nextFramePool(pool, redeployed, keep(state));
    expect(tools(next)).toEqual(["a.open", "b.open"]);
    expect(frameKey(next[0]!)).not.toBe(frameKey(pool[0]!));
    expect(next[0]!.document).toBe(redeployed.document);
  });
});

describe("resolveMcpAppPageLink", () => {
  const items = ready(
    {
      id: "items",
      hidden: false,
      rows: [{ id: "1", title: "milk", pageTool: "items.show_item", arguments: { id: "1" } }],
      pages: [
        {
          pageTool: "items.show_item",
          title: "Item",
          resourceUri: uri("items", "ui://items/list.html"),
          sidebar: false,
        },
        {
          pageTool: "items.show_items",
          title: "Items",
          resourceUri: uri("items", "ui://items/list.html"),
          sidebar: true,
        },
      ],
    },
    "inbox",
  );

  it("matches the advertised resource or the app's own URI as Executor wraps it", () => {
    const listed = uri("inbox", "ui://inbox/index.html");
    const inbox = { pageTool: "inbox.open", rowId: null };
    expect(resolveMcpAppPageLink(items, listed, "items.show_items", [])).toEqual(inbox);
    expect(resolveMcpAppPageLink(items, "ui://inbox/index.html", "items.show_items", [])).toEqual(
      inbox,
    );
  });

  it("prefers the current page among pages sharing a resource, then a sidebar page", () => {
    const own = "ui://items/list.html";
    expect(resolveMcpAppPageLink(items, own, "items.show_item", [])?.pageTool).toBe(
      "items.show_item",
    );
    expect(resolveMcpAppPageLink(items, own, "inbox.open", [])?.pageTool).toBe("items.show_items");
  });

  it("opens a row named by #row= on the page the row belongs to", () => {
    expect(
      resolveMcpAppPageLink(items, "ui://items/list.html#row=1", "items.show_items", []),
    ).toEqual({ pageTool: "items.show_item", rowId: "1" });
    expect(
      resolveMcpAppPageLink(items, "ui://items/list.html#row=2", "items.show_items", []),
    ).toBeUndefined();
  });

  it("refuses hidden and unknown pages", () => {
    expect(
      resolveMcpAppPageLink(items, "ui://inbox/index.html", "items.show_items", ["inbox"]),
    ).toBeUndefined();
    expect(
      resolveMcpAppPageLink(items, "ui://nowhere/x.html", "items.show_items", []),
    ).toBeUndefined();
    expect(
      resolveMcpAppPageLink({ _tag: "off" }, "ui://inbox/index.html", "inbox.open", []),
    ).toBeUndefined();
  });
});

describe("app page labels", () => {
  it("strips raw tool name prefixes from row headings and humanizes raw tool names", () => {
    expect(
      formatAppPageHeading({
        pageTitle: "show_note",
        pageTool: "notes.show_note",
        rowTitle: "Site visit",
      }),
    ).toBe("Site visit");
    expect(
      formatAppPageHeading({
        pageTitle: "show_note",
        pageTool: "notes.show_note",
        rowTitle: "   ",
      }),
    ).toBe("Show note");
    expect(formatAppPageTitle("Inbox", "mcp-apps-inbox.list_inbox")).toBe("Inbox");
    expect(formatAppPageTitle(undefined, "notes.show_note")).toBe("Show note");
    expect(formatAppHeading("mcp-apps-inbox")).toBe("Inbox");
    expect(formatAppHeading("property-notes")).toBe("Property notes");
  });
});
