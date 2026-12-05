import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { ProjectFavicon } from "./ProjectFavicon";

vi.mock(import("../lib/lucideIconByName"), () => {
  throw new TypeError("Failed to fetch dynamically imported module");
});

it("shows the folder icon when the lucide icon chunk fails to load", async () => {
  await using screen = await render(
    <ProjectFavicon
      project={{
        environmentId: EnvironmentId.make("test"),
        workspaceRoot: "/project",
        title: "Project",
        faviconPath: null,
        projectIcon: { kind: "lucide", name: "leaf", color: "green" },
      }}
    />,
  );
  await vi.waitFor(() => {
    expect(screen.container.querySelector("svg.lucide-folder-code.text-green-600")).not.toBeNull();
  });
});
