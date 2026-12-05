import { describe, expect, it } from "@effect/vitest";
import { projectCloneDisplayName } from "./projectClone.ts";

describe("projectCloneDisplayName", () => {
  const name = (destinationPath: string) =>
    projectCloneDisplayName({ repository: null, destinationPath });

  it("keeps literal backslashes in POSIX destination names", () => {
    expect(name("/tmp/t3-clone/team\\repo")).toBe("team\\repo");
  });

  it("splits Windows drive and UNC paths on either separator", () => {
    expect(name("C:\\Users\\dev\\repo")).toBe("repo");
    expect(name("\\\\server\\share\\repo\\")).toBe("repo");
  });
});
