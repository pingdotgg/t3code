import { describe, expect, it } from "vite-plus/test";

import { LAYOUT_PAGE_KINDS } from "./layoutModel";
import { layoutPageHref, layoutRoutePage } from "./pageNavigation";
import { WORKSPACE_PAGE_REGISTRY, WORKSPACE_TAB_PAGE_KINDS } from "./pageRegistry";

describe("WORKSPACE_PAGE_REGISTRY", () => {
  it("gives every page kind a route, default href, label, icon and renderer", () => {
    expect(Object.keys(WORKSPACE_PAGE_REGISTRY).toSorted()).toEqual(
      [...LAYOUT_PAGE_KINDS].toSorted(),
    );
    for (const kind of LAYOUT_PAGE_KINDS) {
      const page = WORKSPACE_PAGE_REGISTRY[kind];
      const href = layoutPageHref({ kind });
      expect(href.startsWith(page.path)).toBe(true);
      expect(page.label).not.toBe("");
      expect(page.Icon).toBeDefined();
      if (page.opensAs === "tab") {
        expect(page.Page).toBeDefined();
        expect(layoutRoutePage({ pathname: page.path, href })).toEqual({ kind, href });
      } else {
        expect(layoutRoutePage({ pathname: page.path, href })).toBeNull();
      }
    }
    expect(WORKSPACE_TAB_PAGE_KINDS).toEqual(["pull-requests", "issues", "workflows"]);
  });

  it("keeps the pane param only on pages that own it", () => {
    for (const kind of WORKSPACE_TAB_PAGE_KINDS) {
      const href = layoutPageHref({ kind, href: `/${kind}?pane=runs` });
      expect(href).toBe(
        WORKSPACE_PAGE_REGISTRY[kind].keepsPaneParam ? `/${kind}?pane=runs` : `/${kind}`,
      );
    }
  });
});
