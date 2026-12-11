import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { ThreadChipHoverCard } from "./ThreadChipHoverCard";

vi.mock(import("./ProjectFavicon"), () => ({ ProjectFavicon: () => <span /> }));

it("lays a right-to-left project name out right to left", async () => {
  const projectName = "مشروع الموقع الجديد";
  await using screen = await render(
    <ThreadChipHoverCard
      title="Fix the login page"
      project={{ title: projectName } as never}
      shell={null}
      unreadable={false}
    />,
  );

  await expect.element(screen.getByText(projectName)).toHaveAttribute("dir", "rtl");
});
