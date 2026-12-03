import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pickProjectOriginTarget, resolveOriginInput } from "./projectOrigin.logic";

describe("resolveOriginInput", () => {
  it("turns owner/repo and a repository page into its clone address", () => {
    expect(resolveOriginInput(" owner/app ")).toBe("https://github.com/owner/app.git");
    expect(resolveOriginInput("https://github.com/owner/app/tree/main")).toBe(
      "https://github.com/owner/app",
    );
  });

  it("keeps a full address as typed", () => {
    expect(resolveOriginInput("git@github.com:owner/app.git")).toBe("git@github.com:owner/app.git");
    expect(resolveOriginInput("https://gitlab.example.com/group/app.git")).toBe(
      "https://gitlab.example.com/group/app.git",
    );
  });

  it("has nothing for an empty value, a bare name or a local path", () => {
    expect(resolveOriginInput("  ")).toBeNull();
    expect(resolveOriginInput("app")).toBeNull();
    expect(resolveOriginInput("/home/me/app")).toBeNull();
  });
});

describe("pickProjectOriginTarget", () => {
  const here = EnvironmentId.make("environment:here");
  const there = EnvironmentId.make("environment:there");
  const member = (environmentId: EnvironmentId, id: string, isScratch = false) => ({
    environmentId,
    id: ProjectId.make(id),
    isScratch,
  });

  it("prefers the checkout on this machine", () => {
    expect(
      pickProjectOriginTarget(
        [member(there, "project:there"), member(here, "project:here")],
        () => true,
        here,
      ),
    ).toEqual({ environmentId: here, projectId: ProjectId.make("project:here") });
  });

  it("skips No project and servers that cannot set a remote", () => {
    expect(
      pickProjectOriginTarget([member(here, "project:scratch", true)], () => true, here),
    ).toBeNull();
    expect(
      pickProjectOriginTarget(
        [member(here, "project:here"), member(there, "project:there")],
        (environmentId) => environmentId === there,
        here,
      ),
    ).toEqual({ environmentId: there, projectId: ProjectId.make("project:there") });
  });
});
