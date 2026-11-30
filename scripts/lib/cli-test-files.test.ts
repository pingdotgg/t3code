import { describe, expect, it } from "vite-plus/test";

import { cliTestFiles } from "./cli-test-files.ts";

const root = `${import.meta.dirname}/../..`;
const vitest = ["/bin/node", "/x/node_modules/vitest/vitest.mjs"];
const files = (...args: string[]) => cliTestFiles([...vitest, ...args], root);
const thisFile = "scripts/lib/cli-test-files.test.ts";

describe("cliTestFiles", () => {
  it("returns the named test files, skipping flags and their values", () => {
    expect(
      files("run", "--passWithNoTests", thisFile, "-t", "a name", "--project", "root"),
    ).toEqual([thisFile]);
    expect(files("run", `${thisFile}:12`, "--reporter=dot")).toEqual([thisFile]);
    expect(
      files("run", "--exclude", "apps/web/src/lib/assistantCitationNavigation.test.ts", thisFile),
    ).toEqual([thisFile]);
  });

  it("keeps every project unless each filter is an existing test file", () => {
    expect(files("run")).toBeUndefined();
    expect(files("run", "cli-test-files")).toBeUndefined();
    expect(files("run", thisFile, "cli-test-files")).toBeUndefined();
    expect(files("run", "scripts/lib/cli-test-files.ts")).toBeUndefined();
    expect(files("run", "scripts/lib/missing.test.ts")).toBeUndefined();
    // An unknown flag may take the next token as its value.
    expect(files("run", "--unknownFlag", "cli-test-files", thisFile)).toBeUndefined();
    expect(files("run", "--root", "apps/web", thisFile)).toBeUndefined();
    expect(files(thisFile)).toBeUndefined();
    expect(cliTestFiles(["/bin/node", "/x/vite.mjs", "run", thisFile], root)).toBeUndefined();
  });
});
