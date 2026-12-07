import { describe, expect, it } from "vite-plus/test";

import { layoutRoutePage, parseLayoutPageLocation } from "./pageNavigation";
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
