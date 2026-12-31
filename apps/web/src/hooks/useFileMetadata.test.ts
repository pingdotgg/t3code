import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../state/session"), () => ({ useEnvironmentScope: () => true }));
vi.mock(import("../state/query"), () => ({
  useEnvironmentQuery: () => ({ data: undefined }) as never,
}));
vi.mock(import("../state/projects"), () => ({
  projectEnvironment: {
    fileMetadata: ({ input }: { input: { path: string } }) => input.path,
  } as never,
}));

import { getFileMetadataQueryAtom } from "./useFileMetadata";

const environmentId = EnvironmentId.make("env-a");

it.each([
  ["report:42", "/workspace", "/workspace/report:42"],
  ["/workspace/report:42", undefined, "/workspace/report:42"],
])("stats the literal chip path %s in %s", (path, cwd, expected) => {
  expect(getFileMetadataQueryAtom(environmentId, path, cwd, null, true)).toBe(expected);
});

it.each([
  ["file:///c%3A/Users/alice/project/src/app.ts#L42", "c:\\users\\alice\\project\\src\\app.ts"],
  [
    "file:///c%3A%5CUsers%5Calice%5Cproject%5Csrc%5Capp.ts#L42",
    "c:\\users\\alice\\project\\src\\app.ts",
  ],
])("strips the URL slash from encoded Windows drive paths %s", (path, expected) => {
  expect(getFileMetadataQueryAtom(environmentId, path, undefined, null, true)).toBe(expected);
});

it("still strips line positions from terminal link references", () => {
  expect(getFileMetadataQueryAtom(environmentId, "report:42", "/workspace")).toBe(
    "/workspace/report",
  );
});
