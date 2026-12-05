import { describe, expect, it } from "vite-plus/test";

import { cliTestFiles } from "./cli-test-files.ts";

const root = `${import.meta.dirname}/../..`;
const vitest = ["/bin/node", "/x/node_modules/vitest/vitest.mjs"];
const files = (...args: string[]) => cliTestFiles([...vitest, ...args], root);
const thisFile = "scripts/lib/cli-test-files.test.ts";
const otherFile = "apps/web/src/lib/assistantCitationNavigation.test.ts";

describe("cliTestFiles", () => {
  it("returns the named test files, not flag values", async () => {
    expect(await files("run", "--passWithNoTests", `${thisFile}:12`, "-t", "a name")).toEqual([
      thisFile,
    ]);
    expect(await files("run", "--exclude", otherFile, thisFile)).toEqual([thisFile]);
  });

  it("keeps every project unless each filter is an existing test file", async () => {
    expect(await files("run")).toBeUndefined();
    expect(await files("run", thisFile, "cli-test-files")).toBeUndefined();
    expect(await files("run", "scripts/lib/missing.test.ts")).toBeUndefined();
    expect(await files("run", "--unknownFlag", thisFile)).toBeUndefined();
    expect(await files("run", "--root", "apps/web", thisFile)).toBeUndefined();
    expect(await files(thisFile)).toBeUndefined();
  });
});
