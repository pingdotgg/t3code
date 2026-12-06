import { describe, expect, it } from "vite-plus/test";

import { layoutPageHref, layoutRoutePage, parseLayoutPageLocation } from "./pageNavigation";
import { WORKSPACE_TAB_PAGE_KINDS } from "./pageRoutes";

describe("layoutRoutePage", () => {
  it("shows every pull requests URL as the layout's page tab", () => {
    for (const href of ["/pull-requests?state=open", "/pull-requests?pane=1&state=open"]) {
      expect(layoutRoutePage({ pathname: "/pull-requests", href })).toEqual({
        kind: "pull-requests",
        href,
      });
    }
  });

  it("opens each page tab from the href it links to", () => {
    for (const kind of WORKSPACE_TAB_PAGE_KINDS) {
      const { pathname, href } = parseLayoutPageLocation({ kind });
      expect(layoutRoutePage({ pathname, href })).toEqual({ kind, href });
    }
  });

  it("leaves Settings and Usage to their modals", () => {
    for (const pathname of ["/settings/general", "/usage"]) {
      expect(layoutRoutePage({ pathname, href: pathname })).toBeNull();
    }
  });
});

describe("layoutPageHref", () => {
  it("keeps the pane param only on pages that own it", () => {
    expect(layoutPageHref({ kind: "workflows", href: "/workflows?pane=runs" })).toBe(
      "/workflows?pane=runs",
    );
    expect(layoutPageHref({ kind: "pull-requests", href: "/pull-requests?pane=runs" })).toBe(
      "/pull-requests",
    );
    expect(layoutPageHref({ kind: "issues", href: "/issues?pane=runs&state=open" })).toBe(
      "/issues?state=open",
    );
    expect(layoutPageHref({ kind: "usage", href: "/usage?pane=runs" })).toBe("/usage");
  });
});
