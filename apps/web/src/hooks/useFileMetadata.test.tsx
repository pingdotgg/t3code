import { EnvironmentId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../state/session"), () => ({ useEnvironmentScope: () => true }));
vi.mock(import("../state/query"), () => ({
  useEnvironmentQuery: (atom: unknown) => ({ data: atom }) as never,
}));
vi.mock(import("../state/projects"), () => ({
  projectEnvironment: {
    fileMetadata: ({ input }: { input: { path: string } }) => input.path,
  } as never,
}));

import { getFileMetadataQueryAtom, useFileMetadata } from "./useFileMetadata";

const environmentId = EnvironmentId.make("env-a");

function MetadataPath(props: { path: string; cwd?: string }) {
  return <>{String(useFileMetadata(environmentId, props.path, props.cwd))}</>;
}

it("stats the exact file a chip names, even when it ends in :<digits>", () => {
  expect(renderToStaticMarkup(<MetadataPath path="report:42" cwd="/workspace" />)).toBe(
    "/workspace/report:42",
  );
  expect(renderToStaticMarkup(<MetadataPath path="/workspace/report:42" />)).toBe(
    "/workspace/report:42",
  );
});

it("expands ~\\ as home only on Windows workspaces", () => {
  expect(
    renderToStaticMarkup(<MetadataPath path={"~\\notes.txt"} cwd={"C:\\Users\\Alex\\repo"} />),
  ).toBe("c:\\users\\alex\\notes.txt");
  expect(renderToStaticMarkup(<MetadataPath path={"~\\report:00042"} cwd="/workspace" />)).toBe(
    "/workspace/~\\report:00042",
  );
});

it("decodes file URI mentions without treating them as workspace-relative", () => {
  expect(
    renderToStaticMarkup(<MetadataPath path="file:///workspace/report%3A42" cwd="/workspace" />),
  ).toBe("/workspace/report:42");
});

it("still strips line positions from terminal link references", () => {
  expect(getFileMetadataQueryAtom(environmentId, "report:42", "/workspace")).toBe(
    "/workspace/report",
  );
});
