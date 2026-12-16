import { describe, expect, it } from "vite-plus/test";

import { quoteGitPatchPath, tryUnquoteGitPatchPath, unquoteGitPatchPath } from "./gitPatchPath.ts";

describe("quoteGitPatchPath", () => {
  it("leaves a name a header can carry as itself", () => {
    expect(quoteGitPatchPath("src/app.ts")).toBe("src/app.ts");
    expect(quoteGitPatchPath("with space.txt")).toBe("with space.txt");
    expect(quoteGitPatchPath("café/résumé.ts")).toBe("café/résumé.ts");
    expect(quoteGitPatchPath("🚀.ts")).toBe("🚀.ts");
  });

  it("quotes every name carrying a quote, backslash, control byte or DEL", () => {
    expect(quoteGitPatchPath('quo"te')).toBe('"quo\\"te"');
    expect(quoteGitPatchPath("back\\slash")).toBe('"back\\\\slash"');
    expect(quoteGitPatchPath("tab\tfile")).toBe('"tab\\tfile"');
    expect(quoteGitPatchPath("nul\u0000x")).toBe('"nul\\000x"');
    expect(quoteGitPatchPath("unit\u001fsep")).toBe('"unit\\037sep"');
    expect(quoteGitPatchPath("del\u007fete")).toBe('"del\\177ete"');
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

  it("distinguishes a literal replacement character from invalid UTF-8", () => {
    expect(tryUnquoteGitPatchPath('"module-\\357\\277\\275"')).toBe("module-\uFFFD");
    expect(tryUnquoteGitPatchPath('"module-\\357\\277\\275\\377"')).toBeNull();
    expect(unquoteGitPatchPath('"module-\\377"')).toBe("module-\uFFFD");
  });
});

describe("a name a parser handed back with its quotes already off", () => {
  it("is read for the escapes it still carries", () => {
    expect(unquoteGitPatchPath("tab\\tfile.txt")).toBe("tab\tfile.txt");
    expect(unquoteGitPatchPath("caf\\303\\251.ts")).toBe("café.ts");
  });
});
