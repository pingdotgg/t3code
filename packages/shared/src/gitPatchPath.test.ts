import { describe, expect, it } from "vite-plus/test";

import { quoteGitPatchPath, unquoteGitPatchPath } from "./gitPatchPath.ts";

describe("quoteGitPatchPath", () => {
  it("leaves a name a header can carry as itself", () => {
    expect(quoteGitPatchPath("src/app.ts")).toBe("src/app.ts");
    expect(quoteGitPatchPath("with space.txt")).toBe("with space.txt");
    expect(quoteGitPatchPath("café/résumé.ts")).toBe("café/résumé.ts");
    expect(quoteGitPatchPath("🚀.ts")).toBe("🚀.ts");
  });
});

describe("a name written into a header and read back out", () => {
  const names = ["with space.txt", "café/résumé.ts", 'quo"te.txt'];

  it.each(names)("is the name that went in: %j", (name) => {
    const written = quoteGitPatchPath(name);
    expect(unquoteGitPatchPath(written)).toBe(name);
    const unwrapped = written.startsWith('"') ? written.slice(1, -1) : written;
    expect(unquoteGitPatchPath(unwrapped)).toBe(name);
  });
});

describe("unquoteGitPatchPath", () => {
  it("reads the octal escapes a host with core.quotePath on writes", () => {
    expect(unquoteGitPatchPath('"caf\\303\\251/r\\303\\251sum\\303\\251.ts"')).toBe(
      "café/résumé.ts",
    );
    expect(unquoteGitPatchPath('"\\360\\237\\232\\200.ts"')).toBe("🚀.ts");
  });
});

describe("a name a parser handed back with its quotes already off", () => {
  it("is read for the escapes it still carries", () => {
    expect(unquoteGitPatchPath("tab\\tfile.txt")).toBe("tab\tfile.txt");
    expect(unquoteGitPatchPath("caf\\303\\251.ts")).toBe("café.ts");
  });
});
