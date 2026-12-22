import { expect, it } from "@effect/vitest";

import { workspaceHostPath } from "./fileActions.ts";

it("joins a slash-spelled Windows workspace with one kind of separator, as apps/web (#56043)", () => {
  expect(workspaceHostPath("C:/", "src/index.ts")).toBe("C:\\src\\index.ts");
  expect(workspaceHostPath("C:/work/app", "src/index.ts")).toBe("C:\\work\\app\\src\\index.ts");
  expect(workspaceHostPath("/home/a\\b", "c.ts")).toBe("/home/a\\b/c.ts");
});
