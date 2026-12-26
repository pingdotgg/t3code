import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { copyPaths, duplicablePath, projectRelativePath } from "./canvasCopies.ts";
import type { CanvasVisual } from "@t3tools/client-runtime/preview/canvas-rows";

const threadId = ThreadId.make("thread-1");
const page = (path: string): CanvasVisual => ({
  kind: "page",
  id: "write#0",
  title: path,
  resource: { _tag: "media-file", threadId, path },
});

describe("canvas copies", () => {
  it("names a copy as the next version beside its file", () => {
    expect(copyPaths("/work/demo/banners/hiring-05-ascii.html", 3)).toEqual([
      "/work/demo/banners/hiring-05-ascii-v2.html",
      "/work/demo/banners/hiring-05-ascii-v3.html",
      "/work/demo/banners/hiring-05-ascii-v4.html",
    ]);
    // A copy of a copy takes the version after it, not a second suffix.
    expect(copyPaths("/work/demo/sale-v2.html", 2)).toEqual([
      "/work/demo/sale-v3.html",
      "/work/demo/sale-v4.html",
    ]);
    expect(copyPaths("/work/demo/.hidden", 1)).toEqual(["/work/demo/.hidden-v2"]);
  });

  it("copies only page files inside the project", () => {
    expect(projectRelativePath("/work/demo/pages/a.html", "/work/demo/")).toBe("pages/a.html");
    expect(projectRelativePath("/work/demo-old/a.html", "/work/demo")).toBeNull();
    expect(projectRelativePath("/work/demo/../secrets/a.html", "/work/demo")).toBeNull();
    expect(projectRelativePath("C:\\Work\\Demo\\pages\\a.html", "c:\\work\\demo")).toBe(
      "pages/a.html",
    );
    expect(projectRelativePath("C:\\Work\\Demo-old\\a.html", "C:\\Work\\Demo")).toBeNull();
    expect(duplicablePath(page("/work/demo/a.html"), "/work/demo")).toBe("/work/demo/a.html");
    expect(duplicablePath(page("/tmp/a.html"), "/work/demo")).toBeNull();
    expect(duplicablePath(page("/work/demo/a.html"), null)).toBeNull();
    expect(
      duplicablePath(
        {
          kind: "image",
          id: "image#0",
          title: "logo.png",
          media: { resource: { _tag: "media-file", threadId, path: "/work/demo/logo.png" } },
        },
        "/work/demo",
      ),
    ).toBeNull();
  });
});
