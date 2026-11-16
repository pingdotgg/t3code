import { EnvironmentId } from "@t2code/contracts/baseSchemas";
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
  ["./report:42", "/workspace", "/workspace/report:42"],
  ["/workspace/report:42", undefined, "/workspace/report:42"],
  ["docs ", "/workspace", "/workspace/docs "],
  ["/workspace/docs ", undefined, "/workspace/docs "],
  ["file:///workspace/docs%20", undefined, "/workspace/docs "],
  ["~\\report:00042", "/workspace", "/workspace/~\\report:00042"],
  ["~\\notes.txt", "C:\\Users\\Alex\\repo", "c:\\users\\alex\\notes.txt"],
  [`/${"segment/".repeat(75)}deep.txt`, undefined, `/${"segment/".repeat(75)}deep.txt`],
])("stats the literal chip path %s in %s", (path, cwd, expected) => {
  expect(getFileMetadataQueryAtom(environmentId, path, cwd, null, true)).toBe(expected);
});

it("still strips line positions from terminal link references", () => {
  expect(getFileMetadataQueryAtom(environmentId, "report:42", "/workspace")).toBe(
    "/workspace/report",
  );
});
