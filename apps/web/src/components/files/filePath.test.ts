import { describe, expect, it } from "vite-plus/test";

import { fileBreadcrumbChildren, fileBreadcrumbs, joinHostPath } from "./filePath";

describe("fileBreadcrumbs", () => {
  it("starts host paths outside the workspace at the filesystem root", () => {
    expect(fileBreadcrumbs("dume", "/tmp/dume-cleanup/report.md")).toEqual([
      { label: "tmp", path: "/tmp", kind: "directory" },
      { label: "dume-cleanup", path: "/tmp/dume-cleanup", kind: "directory" },
      { label: "report.md", path: "/tmp/dume-cleanup/report.md", kind: "file" },
    ]);
    expect(fileBreadcrumbs("dume", "C:\\Temp\\report.md")).toEqual([
      { label: "C:", path: "C:\\", kind: "directory" },
      { label: "Temp", path: "C:\\Temp", kind: "directory" },
      { label: "report.md", path: "C:\\Temp\\report.md", kind: "file" },
    ]);
    expect(fileBreadcrumbs("dume", "\\\\server\\share\\report.md").map((c) => c.path)).toEqual([
      "\\\\server",
      "\\\\server\\share",
      "\\\\server\\share\\report.md",
    ]);
  });
});

describe("literal tilde project folders", () => {
  it("keeps breadcrumb labels plain and project navigation workspace-relative", () => {
    expect(fileBreadcrumbs("project", "./~/notes.txt")).toEqual([
      { label: "project", path: "", kind: "project" },
      { label: "~", path: "~", kind: "directory" },
      { label: "notes.txt", path: "./~/notes.txt", kind: "file" },
    ]);
  });
});

describe("fileBreadcrumbChildren", () => {
  const entries = [
    { path: "README.md", kind: "file" as const },
    { path: "src", kind: "directory" as const },
    { path: "src-old", kind: "directory" as const },
    { path: "src/index.ts", kind: "file" as const },
    { path: "src/lib", kind: "directory" as const },
    { path: "src/lib/file10.ts", kind: "file" as const },
    { path: "src/lib/file2.ts", kind: "file" as const },
    { path: "src-old/index.ts", kind: "file" as const },
  ];

  it("honors segment boundaries and sorts folders before files", () => {
    expect(fileBreadcrumbChildren(entries, "src")).toEqual([
      { path: "src/lib", kind: "directory", label: "lib" },
      { path: "src/index.ts", kind: "file", label: "index.ts" },
    ]);
  });
});

describe("joinHostPath", () => {
  it("joins a slash-spelled Windows drive root with one separator", () => {
    expect(joinHostPath("C:/", "src/index.ts")).toBe("C:\\src\\index.ts");
    expect(joinHostPath("/home/a\\b", "c.ts")).toBe("/home/a\\b/c.ts");
  });
});
