import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isHomeFolderProject } from "./homeFolder";

const desktop = EnvironmentId.make("desktop");
const miniPc = EnvironmentId.make("mini-pc");
const roots = new Map([
  [desktop, ["/Users/me/Home"]],
  [miniPc, ["/srv/home", "/srv/homes/automations"]],
]);

describe("isHomeFolderProject", () => {
  it("matches a project in the Home folder of its own environment, chosen or not", () => {
    expect(isHomeFolderProject({ environmentId: miniPc, workspaceRoot: "/srv/home" }, roots)).toBe(
      true,
    );
    expect(
      isHomeFolderProject({ environmentId: desktop, workspaceRoot: "/Users/me/Home" }, roots),
    ).toBe(true);
  });

  it("matches the folder of any Home in the environment, groups included", () => {
    expect(
      isHomeFolderProject(
        { environmentId: miniPc, workspaceRoot: "/srv/homes/automations" },
        roots,
      ),
    ).toBe(true);
  });

  it("checks each project against its own environment's root only", () => {
    expect(isHomeFolderProject({ environmentId: desktop, workspaceRoot: "/srv/home" }, roots)).toBe(
      false,
    );
    expect(isHomeFolderProject({ environmentId: miniPc, workspaceRoot: "/code/app" }, roots)).toBe(
      false,
    );
  });

  it("is false in an environment without Home", () => {
    expect(
      isHomeFolderProject(
        { environmentId: EnvironmentId.make("cloud"), workspaceRoot: "/srv/home" },
        roots,
      ),
    ).toBe(false);
  });
});
