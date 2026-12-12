import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { ProjectActionsList } from "./ProjectActionsList";

describe("ProjectActionsList", () => {
  it("marks settle actions after the first as skipped", async () => {
    const scripts = ["stop-emulator", "clean-worktree"].map((id) => ({
      id,
      name: id,
      command: `echo ${id}`,
      icon: "play" as const,
      runOnWorktreeCreate: false,
      runOnSettle: true,
    }));
    await using screen = await render(
      <ProjectActionsList
        scripts={scripts}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        disabled={false}
        onEdit={() => {}}
      />,
    );

    const rows = screen.container.querySelectorAll("code");
    const [first, second] = [...rows].map((code) => code.closest("[class*='group']")?.textContent);
    expect(first).toContain("on settle");
    expect(first).not.toContain("skipped");
    expect(second).toContain("on settle · skipped");
  });
});
