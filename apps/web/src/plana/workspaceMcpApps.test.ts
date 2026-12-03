import { describe, expect, it } from "vite-plus/test";

import { parseWorkspaceMcpUiLink } from "./workspaceMcpApps";

describe("parseWorkspaceMcpUiLink", () => {
  it("parses root app and child item ui:// resource URIs", () => {
    expect(parseWorkspaceMcpUiLink("ui://executor/plana-mallar/index.html")).toEqual({
      slug: "plana-mallar",
      itemId: null,
    });
    expect(
      parseWorkspaceMcpUiLink("ui://executor/plana-demo-dashboard/items/prop_sodra_hamnen"),
    ).toEqual({
      slug: "plana-demo-dashboard",
      itemId: "prop_sodra_hamnen",
    });
    expect(parseWorkspaceMcpUiLink("https://example.test/docs")).toBeNull();
  });
});
