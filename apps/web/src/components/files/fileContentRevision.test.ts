import { describe, expect, it } from "vite-plus/test";

import { projectFileCacheKey } from "./fileContentRevision";

describe("file cache identity", () => {
  it("changes for same-length edits", () => {
    expect(projectFileCacheKey("/repo", "file.json", "nodeVersion")).not.toBe(
      projectFileCacheKey("/repo", "file.json", "nodeVeasdrs"),
    );
    expect(projectFileCacheKey("/repo", "sample.js", "console.log('c475b532');\n")).not.toBe(
      projectFileCacheKey("/repo", "sample.js", "console.log('bb9b5e11');\n"),
    );
  });
});
