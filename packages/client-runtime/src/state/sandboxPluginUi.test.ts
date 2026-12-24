import { SandboxEntry, SandboxProfileInfo } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveSandboxPluginCatalog,
  svgToSafeDataUrl,
  type SandboxPluginCatalog,
} from "./sandboxMarks.ts";
import {
  buildSandboxTree,
  resolvePluginHttpsUrl,
  resolveSandboxPluginDecorations,
} from "./sandboxPluginUi.ts";

const PROFILE: SandboxProfileInfo = {
  name: "acme-agent",
  provider: "nitro",
  sandboxCount: 0,
  plugins: ["acme-plugin", "t3"],
  isDefault: false,
  source: null,
  shared: false,
  hasT3Plugin: true,
  hasSshPlugin: false,
  hasTailscalePlugin: false,
};

function makeSandbox(name: string, overrides: Partial<SandboxEntry> = {}): SandboxEntry {
  return {
    name,
    profile: "acme-agent",
    status: "awake",
    since: "1m",
    owner: "alex",
    repo: null,
    branch: null,
    kind: null,
    sshHost: null,
    provider: "nitro",
    hasT3Plugin: true,
    hasSshPlugin: false,
    ...overrides,
  };
}

function makeCatalog(): SandboxPluginCatalog {
  return resolveSandboxPluginCatalog({
    marks: {
      box: { name: "Sandbox", asset: "box.png" },
    },
    images: {
      "box.png": "data:image/png;base64,iVBORw0KGgo=",
    },
    plugins: {
      "acme-plugin": {
        displayName: "Acme Agent",
        markSvg: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
        markIcon: "acme",
        parentTag: "acme.parent",
        tags: [
          { key: "acme.team", label: "Team", tone: "info" },
          { key: "acme.page", label: "Page", tone: "neutral" },
          { key: "acme.access", label: "Access", tone: "warning" },
        ],
        links: [
          {
            label: "Open Page",
            tag: "acme.page",
            urlTemplate: "https://platform.example.test/pages/{value}",
          },
        ],
        actions: [
          {
            command: "acme-revoke",
            label: "Revoke Grant",
            confirm: true,
            scope: "sandbox",
            tone: "danger",
          },
        ],
      },
    },
  });
}

describe("svgToSafeDataUrl", () => {
  it("accepts clean inline SVGs and blocks active content", () => {
    const safe = svgToSafeDataUrl('<svg viewBox="0 0 16 16"><path d="M0 0h16"/></svg>');
    expect(safe).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);

    expect(svgToSafeDataUrl("<svg><script>alert(1)</script></svg>")).toBeUndefined();
    expect(svgToSafeDataUrl('<svg onload="alert(1)"></svg>')).toBeUndefined();
    expect(svgToSafeDataUrl('<svg><a href="javascript:alert(1)"></a></svg>')).toBeUndefined();
    expect(svgToSafeDataUrl("<div>not svg</div>")).toBeUndefined();
  });
});

describe("resolvePluginHttpsUrl", () => {
  it("resolves safe HTTPS templates segment by segment", () => {
    expect(
      resolvePluginHttpsUrl("https://platform.example.test/pages/{value}", "research/lab-page"),
    ).toBe("https://platform.example.test/pages/research/lab-page");

    expect(
      resolvePluginHttpsUrl("https://platform.example.test/pages/{value}", "research/a b?x=1"),
    ).toBe("https://platform.example.test/pages/research/a%20b%3Fx%3D1");
  });

  it("rejects non-HTTPS templates, traversal segments, and origin mismatches", () => {
    expect(resolvePluginHttpsUrl("http://platform.example.test/{value}", "ok")).toBeNull();
    expect(resolvePluginHttpsUrl("https://user@platform.example.test/{value}", "ok")).toBeNull();
    expect(resolvePluginHttpsUrl("https://platform.example.test/{value}", "../secret")).toBeNull();
    expect(resolvePluginHttpsUrl("https://platform.example.test/{value}", "team//slug")).toBeNull();
    expect(resolvePluginHttpsUrl("https://{value}.example.test", "evil")).toBeNull();
  });
});

describe("resolveSandboxPluginDecorations", () => {
  it("resolves mark, ordered tags, HTTPS links, and remote actions", () => {
    const catalog = makeCatalog();
    const sandbox = makeSandbox("root-agent", {
      tags: {
        "acme.team": "research",
        "acme.page": "research/overview",
        "acme.access": "read",
      },
    });

    const decorations = resolveSandboxPluginDecorations(sandbox, [PROFILE], catalog);
    expect(decorations.pluginDisplayName).toBe("Acme Agent");
    expect(decorations.mark?.src).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect(decorations.tags).toEqual([
      { key: "acme.team", label: "Team", value: "research", tone: "info" },
      { key: "acme.page", label: "Page", value: "research/overview", tone: "neutral" },
      { key: "acme.access", label: "Access", value: "read", tone: "warning" },
    ]);
    expect(decorations.links).toEqual([
      {
        label: "Open Page",
        tag: "acme.page",
        value: "research/overview",
        url: "https://platform.example.test/pages/research/overview",
      },
    ]);
    expect(decorations.actions).toEqual([
      {
        pluginId: "acme-plugin",
        command: "acme-revoke",
        label: "Revoke Grant",
        confirm: true,
        scope: "sandbox",
        tone: "danger",
      },
    ]);
  });

  it("matches plugins by sandbox tags even if profile list omits plugin ID", () => {
    const catalog = makeCatalog();
    const bareProfile: SandboxProfileInfo = { ...PROFILE, plugins: [] };
    const sandbox = makeSandbox("tagged-agent", {
      tags: { "acme.team": "bio" },
    });

    const decorations = resolveSandboxPluginDecorations(sandbox, [bareProfile], catalog);
    expect(decorations.tags).toEqual([
      { key: "acme.team", label: "Team", value: "bio", tone: "info" },
    ]);
    expect(decorations.actions).toHaveLength(1);
  });
});

describe("buildSandboxTree", () => {
  it("builds multi-level DFS tree and handles cycles safely", () => {
    const catalog = makeCatalog();
    const root = makeSandbox("root-1");
    const childA = makeSandbox("child-a", { tags: { "acme.parent": "root-1" } });
    const grandchild = makeSandbox("grandchild-1", { tags: { "sbx.parent": "child-a" } });
    const childB = makeSandbox("child-b", { tags: { "acme.parent": "root-1" } });
    const standalone = makeSandbox("standalone-1");

    const tree = buildSandboxTree(
      [grandchild, childB, standalone, root, childA],
      [PROFILE],
      catalog,
    );

    expect(
      tree.map((node) => ({
        name: node.sandbox.name,
        depth: node.depth,
        parentName: node.parentName,
        descendantCount: node.descendantCount,
      })),
    ).toEqual([
      { name: "standalone-1", depth: 0, parentName: null, descendantCount: 0 },
      { name: "root-1", depth: 0, parentName: null, descendantCount: 3 },
      { name: "child-b", depth: 1, parentName: "root-1", descendantCount: 0 },
      { name: "child-a", depth: 1, parentName: "root-1", descendantCount: 1 },
      { name: "grandchild-1", depth: 2, parentName: "child-a", descendantCount: 0 },
    ]);

    const cycleA = makeSandbox("cycle-a", { tags: { "acme.parent": "cycle-b" } });
    const cycleB = makeSandbox("cycle-b", { tags: { "acme.parent": "cycle-a" } });
    const cycleTree = buildSandboxTree([cycleA, cycleB], [PROFILE], catalog);
    expect(cycleTree.map((node) => node.sandbox.name)).toEqual(["cycle-a", "cycle-b"]);
  });
});
