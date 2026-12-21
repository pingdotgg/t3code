import { describe, expect, it } from "vite-plus/test";
import { menuActionsFromAppBarItems } from "./menuActionItems";

describe("menuActionsFromAppBarItems", () => {
  it("propagates disabled state on submenu containers and their child items", () => {
    const actions = menuActionsFromAppBarItems([
      {
        id: "auto-merge-settle",
        title: "Merge & settle when checks pass",
        icon: "folder",
        disabled: true,
        items: [
          {
            id: "auto-merge-settle:https://github.com/acme/web/pull/1",
            title: "#1 First PR",
            disabled: true,
            onPress: () => {},
          },
          {
            id: "auto-merge-settle:https://github.com/acme/web/pull/2",
            title: "#2 Second PR",
            disabled: true,
            onPress: () => {},
          },
        ],
      },
    ]);

    expect(actions).toMatchObject([
      {
        id: "auto-merge-settle",
        attributes: { disabled: true },
        subactions: [
          {
            id: "auto-merge-settle:https://github.com/acme/web/pull/1",
            attributes: { disabled: true },
          },
          {
            id: "auto-merge-settle:https://github.com/acme/web/pull/2",
            attributes: { disabled: true },
          },
        ],
      },
    ]);
  });
});
