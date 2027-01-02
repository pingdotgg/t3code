import { expect, it } from "vite-plus/test";

import { withMenuActionIconColors } from "./menu-action-colors";

const colors = { icon: "#111", destructiveIcon: "#f00" };

it("passes a list without icons on as it is, so rows sharing it still share it", () => {
  const actions = [{ id: "heart", title: "heart", state: "on" as const }];
  expect(withMenuActionIconColors(actions, colors)).toBe(actions);
});

it("colors icons in submenus", () => {
  const [menu] = withMenuActionIconColors(
    [{ title: "More", subactions: [{ id: "delete", title: "Delete", image: "trash" }] }],
    colors,
  );
  expect(menu?.subactions?.[0]?.imageColor).toBe("#111");
});
